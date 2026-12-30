import { describeError } from "../../../_shared/host/error-text.js";
import { pathToFileURL } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import {
  errorResult,
  getProjectRoot,
  getWorkingDirectory,
  registerToolWithErrorResults,
  textResult,
  type CommandArgumentCompletion,
  type CustomUiComponent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "../../../_shared/host/pi-api.js";
import { prepareValidatedParams, validateParams } from "../../../_shared/host/validation.js";
import { setCommandWidget } from "../../../_shared/operator/command-ui.js";
import { setOperatorWidget } from "../../../_shared/operator/widget-render.js";
import { formatWorkflowCommandToken, parseWorkflowCommandToken } from "../../command/command-parser.js";
import { ambiguousWorkflowRunBlock, listExampleNames, workflowWarningBlock } from "../../operator/operator-ui.js";
import { listWorkflowCatalogTargets } from "../../runtime/workflow-discovery.js";
import { listWorkflowRunIds, resolveWorkflowRunId } from "../../runtime/records/journal.js";
import {
  resolveWorkflowRunDir,
  WORKFLOW_RUN_GROUP_STORAGE_PATTERN,
  workflowRunViewerHtmlPath,
} from "../../runtime/workflow-run-layout.js";
import { renderWorkflowSourcePreview } from "../index.js";
import { liveWorkflowDisplayLookup, type WorkflowViewerController } from "../run/lifecycle.js";
import { writeWorkflowRunSnapshotHtml } from "../projection.js";

const VIEW_USAGE =
  "Usage: /workflows view source <name|path> | /workflows view snapshot [runId|last] | /workflows view [live] [runId|last]";

const WorkflowViewParams = Type.Object(
  {
    mode: Type.Union([Type.Literal("source"), Type.Literal("live"), Type.Literal("snapshot")]),
    target: Type.Optional(Type.String({ minLength: 1 })),
    runId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface TerminalViewerLineOptions {
  plain?: boolean;
  continuationIndent?: string;
}

interface ViewerWidgetEntry {
  label: string;
  value: string;
  link?: boolean;
}

function isSafeViewerUrl(url: string): boolean {
  return !/[\u0000-\u001f\u007f]/u.test(url) && (url.startsWith("http://127.0.0.1:") || url.startsWith("file://"));
}

function sliceToVisibleWidth(value: string, maxWidth: number): { head: string; rest: string } {
  let used = 0;
  let cut = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(value)) {
    const w = visibleWidth(segment);
    if (used + w > maxWidth) break;
    used += w;
    cut += segment.length;
  }
  return { head: value.slice(0, cut), rest: value.slice(cut) };
}

/** Soft-wrap a labeled viewer URL or path to fit `width` without dropping characters, preserving full OSC 8 targets. */
export function formatTerminalViewerLines(
  label: string,
  target: string,
  width: number,
  options: TerminalViewerLineOptions = {},
): string[] {
  const safeTarget = target.replace(/[\u0000-\u001f\u007f]/gu, "");
  const safeLabel = label.replace(/[\u0000-\u001f\u007f]/gu, "");
  const prefix = safeLabel === "" ? "" : `${safeLabel}: `;
  const link = options.plain !== true && isSafeViewerUrl(safeTarget);
  const decorate = (chunk: string): string =>
    link && chunk.length > 0 ? `\u001b]8;;${safeTarget}\u0007${chunk}\u001b]8;;\u0007` : chunk;
  const maxWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : Number.POSITIVE_INFINITY;
  if (maxWidth === Number.POSITIVE_INFINITY || visibleWidth(prefix) + visibleWidth(safeTarget) <= maxWidth) {
    return [`${prefix}${decorate(safeTarget)}`];
  }
  const lines: string[] = [];
  let remaining = safeTarget;
  const prefixWidth = visibleWidth(prefix);
  if (prefix !== "" && prefixWidth < maxWidth) {
    const first = sliceToVisibleWidth(remaining, maxWidth - prefixWidth);
    if (first.head.length > 0) {
      lines.push(`${prefix}${decorate(first.head)}`);
      remaining = first.rest;
    } else {
      lines.push(sliceToVisibleWidth(prefix.trimEnd(), maxWidth).head);
    }
  } else if (prefix !== "") {
    lines.push(sliceToVisibleWidth(prefix.trimEnd(), maxWidth).head);
  }
  const preferredIndent = options.continuationIndent ?? (maxWidth >= 6 ? "  " : "");
  const indent = visibleWidth(preferredIndent) < maxWidth ? preferredIndent : "";
  const chunkWidth = Math.max(1, maxWidth - visibleWidth(indent));
  while (remaining.length > 0) {
    const next = sliceToVisibleWidth(remaining, chunkWidth);
    if (next.head.length === 0) break;
    lines.push(`${indent}${decorate(next.head)}`);
    remaining = next.rest;
  }
  return lines.length > 0 ? lines : [sliceToVisibleWidth(prefix.trimEnd(), maxWidth).head];
}

/** Format one dedicated, never-truncated viewer URL line with OSC 8 hyperlink when supported. */
export function formatTerminalViewerLine(url: string, label = "Live view", plain = false): string {
  return formatTerminalViewerLines(label, url, Number.POSITIVE_INFINITY, { plain })[0]!;
}

function presentViewerLines(ctx: ExtensionContext, entries: readonly ViewerWidgetEntry[], plainLines: string[]): void {
  if (ctx.hasUI === false) return;
  if (ctx.mode === "tui") {
    const component: CustomUiComponent = {
      render: (width: number) =>
        entries.flatMap((entry) =>
          formatTerminalViewerLines(entry.label, entry.value, width, { plain: entry.link !== true }),
        ),
      invalidate() {},
    };
    setCommandWidget(ctx, "workflows", () => component, { placement: "belowEditor" });
    return;
  }
  setCommandWidget(ctx, "workflows", plainLines, { placement: "belowEditor" });
}

type RunSelectionResult =
  { ok: true; runId: string; runDir: string } | { ok: false; message: string; recovery: string };

function resolveViewRun(projectRoot: string, selector: string): RunSelectionResult {
  const resolved = resolveWorkflowRunId(projectRoot, selector);
  if (resolved.status === "ambiguous") {
    const block = ambiguousWorkflowRunBlock(selector, resolved);
    return { ok: false, message: block.primary, recovery: block.controls?.[0] ?? "Inspect runs: /workflows status" };
  }
  if (resolved.status === "legacy") {
    return {
      ok: false,
      message: resolved.message,
      recovery: `New run groups are stored under ${WORKFLOW_RUN_GROUP_STORAGE_PATTERN}`,
    };
  }
  if (resolved.status === "not-found") {
    return {
      ok: false,
      message:
        selector === "last" || selector === ""
          ? "No workflow run with persisted evidence was found."
          : `Workflow run not found: ${selector}`,
      recovery: "List runs: /workflows status",
    };
  }
  try {
    return { ok: true, runId: resolved.runId, runDir: resolveWorkflowRunDir(projectRoot, resolved.runId) };
  } catch (error) {
    return { ok: false, message: describeError(error), recovery: "List runs: /workflows status" };
  }
}

function buildSnapshot(projectRoot: string, runId: string, isLive: boolean): { htmlPath: string; url: string } {
  const htmlPath = writeWorkflowRunSnapshotHtml({
    projectRoot,
    runId,
    ...(isLive ? { lookup: liveWorkflowDisplayLookup } : {}),
  });
  return { htmlPath, url: pathToFileURL(htmlPath).href };
}

export async function handleWorkflowViewCommand(
  text: string,
  ctx: ExtensionCommandContext,
  projectRoot: string,
  viewer?: WorkflowViewerController,
): Promise<void> {
  const tail = text.slice("view".length).trim();
  const warn = (message: string, recovery = VIEW_USAGE): void => {
    setOperatorWidget(ctx, "workflows", workflowWarningBlock(message, recovery));
  };

  if (tail === "source" || /^source\s/u.test(tail)) {
    const rawTarget = tail.slice("source".length).trim();
    const parsed = rawTarget === "" ? undefined : parseWorkflowCommandToken(rawTarget);
    if (parsed === undefined || parsed.value === "" || parsed.rest !== "") {
      warn("Workflow source preview requires one workflow name or project-relative .workflow.mjs path.");
      return;
    }
    try {
      const preview = renderWorkflowSourcePreview({
        projectRoot,
        target: parsed.value,
        workingDirectory: getWorkingDirectory(ctx),
      });
      presentViewerLines(
        ctx,
        [
          { label: "Preview ready", value: preview.htmlPath },
          { label: "Open", value: preview.url, link: true },
        ],
        [`Preview ready: ${preview.htmlPath}`, preview.url],
      );
    } catch (error) {
      warn(`Workflow source preview failed: ${describeError(error)}`);
    }
    return;
  }

  if (tail === "snapshot" || /^snapshot\s/u.test(tail)) {
    const rawSelector = tail.slice("snapshot".length).trim();
    const parsed = rawSelector === "" ? { value: "last", rest: "" } : parseWorkflowCommandToken(rawSelector);
    if (parsed === undefined || parsed.value === "" || parsed.rest !== "") {
      warn("Workflow snapshot accepts at most one run id or `last`.");
      return;
    }
    const selected = resolveViewRun(projectRoot, parsed.value);
    if (!selected.ok) {
      warn(selected.message, selected.recovery);
      return;
    }
    try {
      const isLive = viewer?.liveRun(selected.runId) !== undefined;
      const snapshot = buildSnapshot(projectRoot, selected.runId, isLive);
      presentViewerLines(
        ctx,
        [
          { label: "Snapshot ready", value: snapshot.htmlPath },
          { label: "Open", value: snapshot.url, link: true },
        ],
        [`Snapshot ready: ${snapshot.htmlPath}`, snapshot.url],
      );
    } catch (error) {
      warn(`Workflow snapshot failed: ${describeError(error)}`, "Inspect runs: /workflows status");
    }
    return;
  }

  let selector = "last";
  if (tail !== "") {
    const first = parseWorkflowCommandToken(tail);
    if (first === undefined || first.value === "") {
      warn("Invalid arguments for /workflows view.");
      return;
    }
    if (first.value === "live") {
      if (first.rest !== "") {
        const second = parseWorkflowCommandToken(first.rest);
        if (second === undefined || second.value === "" || second.rest !== "") {
          warn("Workflow live view accepts at most one run id or `last`.");
          return;
        }
        selector = second.value;
      }
    } else if (first.rest !== "") {
      warn("Too many arguments for /workflows view.");
      return;
    } else {
      selector = first.value;
    }
  }

  if (viewer === undefined) {
    warn("Workflow live viewer is unavailable in this session.", "Build a static snapshot: /workflows view snapshot");
    return;
  }

  if (selector === "last") {
    const active = viewer.liveRun();
    if (active !== undefined) {
      const htmlPath = active.htmlPath ?? workflowRunViewerHtmlPath(active.runDir);
      presentViewerLines(
        ctx,
        [
          { label: "Live view", value: active.url, link: true },
          { label: "Snapshot", value: htmlPath },
        ],
        [`Live view: ${active.url}`, `Snapshot: ${htmlPath}`],
      );
      return;
    }
  }

  const selected = resolveViewRun(projectRoot, selector);
  if (!selected.ok) {
    warn(selected.message, selected.recovery);
    return;
  }
  try {
    const opened = await viewer.openHistorical({ projectRoot, runId: selected.runId, runDir: selected.runDir });
    const label = opened.live ? "Live view" : "Viewer";
    presentViewerLines(
      ctx,
      [
        { label, value: opened.url, link: true },
        { label: "Snapshot", value: opened.htmlPath },
      ],
      [`${label}: ${opened.url}`, `Snapshot: ${opened.htmlPath}`],
    );
  } catch (error) {
    warn(`Workflow viewer failed: ${describeError(error)}`, "Try static snapshot: /workflows view snapshot");
  }
}

export function workflowViewCompletions(
  prefix: string,
  projectRoot: string,
  workingDirectory = projectRoot,
): CommandArgumentCompletion[] | null {
  const tail = prefix.slice("view ".length);
  const runIds = (): string[] => listWorkflowRunIds(projectRoot).slice(0, 20);
  const workflowNames = (): string[] => {
    try {
      return listWorkflowCatalogTargets(projectRoot, workingDirectory).map((target) => target.ref);
    } catch {
      return listExampleNames();
    }
  };
  if (tail.startsWith("source ")) {
    const namePrefix = tail.slice("source ".length).toLowerCase();
    return workflowNames()
      .filter((name) => name.toLowerCase().startsWith(namePrefix))
      .map((name) => ({ value: `view source ${formatWorkflowCommandToken(name)}`, label: name }));
  }
  if (tail.startsWith("snapshot ") || tail.startsWith("live ")) {
    const mode = tail.startsWith("snapshot ") ? "snapshot" : "live";
    const idPrefix = tail.slice(mode.length + 1).toLowerCase();
    return [
      { value: `view ${mode} last`, label: "last", description: "Most recently started run" },
      ...runIds().map((runId) => ({ value: `view ${mode} ${runId}`, label: runId })),
    ].filter((item) => item.label.toLowerCase().startsWith(idPrefix));
  }
  if (tail.includes(" ")) return null;
  const lowered = tail.toLowerCase();
  return [
    { value: "view source ", label: "source", description: "Build pre-run offline HTML preview from workflow source" },
    { value: "view live ", label: "live", description: "Open live or historical loopback viewer" },
    { value: "view snapshot ", label: "snapshot", description: "Build static HTML snapshot for a run" },
    { value: "view last", label: "last", description: "Open viewer for the latest run" },
    ...runIds().map((runId) => ({ value: `view ${runId}`, label: runId })),
  ].filter((item) => item.label.toLowerCase().startsWith(lowered));
}

export function registerWorkflowViewTool(pi: ExtensionAPI, viewer: WorkflowViewerController): void {
  registerToolWithErrorResults(pi, {
    name: "workflow_view",
    label: "workflow_view",
    description:
      'Build an offline pre-run HTML preview from workflow source without executing it (`mode: "source"`), ' +
      'write a static post-run HTML snapshot (`mode: "snapshot"`), or return a live/historical capability-gated ' +
      'loopback viewer URL (`mode: "live"`).',
    parameters: WorkflowViewParams,
    prepareArguments: (args) => prepareValidatedParams(WorkflowViewParams, args),
    approval: "read",
    async execute(_toolCallId, params, _signal, _update, ctx) {
      const valid = validateParams(WorkflowViewParams, params);
      if (!valid.ok) return valid.result;
      const { mode, target, runId: requestedRunId } = valid.value;
      const projectRoot = getProjectRoot(ctx);
      const workingDirectory = getWorkingDirectory(ctx);

      if (mode === "source") {
        if (target === undefined) {
          return errorResult('workflow_view: mode "source" requires target', { owner: "workflows", mode });
        }
        if (requestedRunId !== undefined) {
          return errorResult('workflow_view: mode "source" does not accept runId', { owner: "workflows", mode });
        }
        try {
          const preview = renderWorkflowSourcePreview({ projectRoot, target, workingDirectory });
          return textResult(`Preview ready: ${preview.htmlPath}\n${preview.url}`, {
            owner: "workflows",
            mode,
            target,
            workflowName: preview.graph.meta.name,
            htmlPath: preview.htmlPath,
            url: preview.url,
          });
        } catch (error) {
          return errorResult(`workflow_view: ${describeError(error)}`, { owner: "workflows", mode, target });
        }
      }

      if (target !== undefined) {
        return errorResult(`workflow_view: mode "${mode}" does not accept target`, { owner: "workflows", mode });
      }
      const selector = requestedRunId ?? "last";

      if (mode === "live" && selector === "last") {
        const active = viewer.liveRun();
        if (active !== undefined) {
          const htmlPath = active.htmlPath ?? workflowRunViewerHtmlPath(active.runDir);
          return textResult(`Live view: ${active.url}\nSnapshot: ${htmlPath}`, {
            owner: "workflows",
            mode,
            runId: active.runId,
            live: true,
            url: active.url,
            htmlPath,
          });
        }
      }

      const selected = resolveViewRun(projectRoot, selector);
      if (!selected.ok) {
        return errorResult(`workflow_view: ${selected.message}`, { owner: "workflows", mode, runId: selector });
      }

      if (mode === "snapshot") {
        try {
          const isLive = viewer.liveRun(selected.runId) !== undefined;
          const snapshot = buildSnapshot(projectRoot, selected.runId, isLive);
          return textResult(`Snapshot ready: ${snapshot.htmlPath}\n${snapshot.url}`, {
            owner: "workflows",
            mode,
            runId: selected.runId,
            htmlPath: snapshot.htmlPath,
            url: snapshot.url,
          });
        } catch (error) {
          return errorResult(`workflow_view: ${describeError(error)}`, {
            owner: "workflows",
            mode,
            runId: selected.runId,
          });
        }
      }

      try {
        const opened = await viewer.openHistorical({ projectRoot, runId: selected.runId, runDir: selected.runDir });
        const label = opened.live ? "Live view" : "Viewer";
        return textResult(`${label}: ${opened.url}\nSnapshot: ${opened.htmlPath}`, {
          owner: "workflows",
          mode,
          runId: selected.runId,
          live: opened.live,
          url: opened.url,
          htmlPath: opened.htmlPath,
        });
      } catch (error) {
        return errorResult(`workflow_view: ${describeError(error)}`, {
          owner: "workflows",
          mode,
          runId: selected.runId,
        });
      }
    },
  });
}
