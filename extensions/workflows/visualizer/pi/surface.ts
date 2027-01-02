import { spawn } from "node:child_process";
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
  "Usage: /workflows view source <name|path> [--open] | /workflows view snapshot [runId|last] [--open] | /workflows view [live] [runId|last] [--open]";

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

export type BrowserOpenResult =
  | { status: "opened" }
  | { status: "skipped"; reason: "unsafe_url" | "headless" | "unsupported_platform" | "spawn_failed"; notice: string };

export interface BrowserOpenEnv {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnProcess?: (
    cmd: string,
    args: readonly string[],
    opts: { detached: true; stdio: "ignore"; windowsHide?: true },
  ) => { on(event: "error", listener: (error: Error) => void): unknown; unref(): void };
}

export interface WorkflowViewCommandOptions {
  openBrowser?: (url: string) => BrowserOpenResult;
}

export function isSafeViewerUrl(url: string): boolean {
  if (/[\u0000-\u001f\u007f\s"]/u.test(url)) return false;
  try {
    const parsed = new URL(url);
    if (url.startsWith("file:///"))
      return parsed.protocol === "file:" && parsed.hostname === "" && !parsed.pathname.startsWith("//");
    if (url.startsWith("http://127.0.0.1:")) {
      const { protocol, hostname, username, password, port } = parsed;
      return protocol === "http:" && hostname === "127.0.0.1" && !username && !password && /^\d+$/u.test(port);
    }
    return false;
  } catch {
    return false;
  }
}

export function openViewerInBrowser(url: string, runtime: BrowserOpenEnv = {}): BrowserOpenResult {
  const skip = (
    reason: Extract<BrowserOpenResult, { status: "skipped" }>["reason"],
    notice: string,
  ): BrowserOpenResult => ({ status: "skipped", reason, notice });
  if (!isSafeViewerUrl(url)) return skip("unsafe_url", "Skipped browser launch: unsupported viewer URL.");
  const platform = runtime.platform ?? process.platform;
  const env = runtime.env ?? process.env;
  const ci = Boolean(env.CI) && !/^(?:0|false)$/iu.test(env.CI ?? "");
  if (ci || env.SSH_CONNECTION || env.SSH_TTY || (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY))
    return skip("headless", "Skipped browser launch in headless/SSH session; open the link manually.");
  const cmd =
    platform === "darwin"
      ? (["open", url] as const)
      : platform === "linux"
        ? (["xdg-open", url] as const)
        : platform === "win32"
          ? (["rundll32.exe", "url.dll,FileProtocolHandler", url] as const)
          : undefined;
  if (!cmd)
    return skip("unsupported_platform", `Browser launch is unavailable on ${platform}; open the link manually.`);
  try {
    const win = platform === "win32" ? { windowsHide: true as const } : {};
    const child = (runtime.spawnProcess ?? spawn)(cmd[0], cmd.slice(1), { detached: true, stdio: "ignore", ...win });
    child.on("error", () => {});
    child.unref();
    return { status: "opened" };
  } catch {
    return skip("spawn_failed", "Could not launch browser; open the link manually.");
  }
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
  const err = (message: string, recovery = "List runs: /workflows status"): RunSelectionResult => ({
    ok: false,
    message,
    recovery,
  });
  const resolved = resolveWorkflowRunId(projectRoot, selector);
  if (resolved.status === "ambiguous") {
    const block = ambiguousWorkflowRunBlock(selector, resolved);
    return err(block.primary, block.controls?.[0] ?? "Inspect runs: /workflows status");
  }
  if (resolved.status === "legacy")
    return err(resolved.message, `New run groups are stored under ${WORKFLOW_RUN_GROUP_STORAGE_PATTERN}`);
  if (resolved.status === "not-found") {
    return err(
      selector === "last" || selector === ""
        ? "No workflow run with persisted evidence was found."
        : `Workflow run not found: ${selector}`,
    );
  }
  try {
    return { ok: true, runId: resolved.runId, runDir: resolveWorkflowRunDir(projectRoot, resolved.runId) };
  } catch (error) {
    return err(describeError(error));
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

type ParsedViewCommand =
  | { ok: true; mode: "source"; target: string; open: boolean }
  | { ok: true; mode: "snapshot" | "live"; selector: string; open: boolean }
  | { ok: false; message: string };

function scanViewTokens(tail: string, allowPartial: boolean) {
  const endsWithSpace = /\s$/u.test(tail);
  const completed: string[] = [];
  const positional: string[] = [];
  let partial = "";
  let open = false;
  for (let remaining = tail.trimStart(); remaining !== "";) {
    const quoted = remaining.startsWith('"');
    const parsed = parseWorkflowCommandToken(remaining);
    if (parsed === undefined) {
      if (allowPartial && quoted) {
        partial = remaining.slice(1);
        break;
      }
      return { ok: false as const, message: "Invalid arguments for /workflows view." };
    }
    if (allowPartial && parsed.rest === "" && !endsWithSpace) {
      partial = parsed.value;
      break;
    }
    if (parsed.value === "") return { ok: false as const, message: "Invalid arguments for /workflows view." };
    completed.push(quoted ? JSON.stringify(parsed.value) : formatWorkflowCommandToken(parsed.value));
    if (!quoted && parsed.value === "--open") {
      if (open) return { ok: false as const, message: "Duplicate --open flag for /workflows view." };
      open = true;
    } else if (!quoted && parsed.value.startsWith("-")) {
      return { ok: false as const, message: `Unknown option for /workflows view: ${parsed.value}` };
    } else {
      positional.push(parsed.value);
    }
    remaining = parsed.rest;
  }
  return { ok: true as const, completed, positional, partial, open };
}

function parseViewCommand(tail: string): ParsedViewCommand {
  const scanned = scanViewTokens(tail, false);
  if (!scanned.ok) return scanned;
  const { positional, open } = scanned;
  const [first, second] = positional;
  if (first === "source") {
    if (positional.length === 2 && second) return { ok: true, mode: "source", target: second, open };
    return {
      ok: false,
      message: "Workflow source preview requires one workflow name or project-relative .workflow.mjs path.",
    };
  }
  if (first === "snapshot" || first === "live") {
    if (positional.length <= 2) return { ok: true, mode: first, selector: second ?? "last", open };
    const label = first === "snapshot" ? "Workflow snapshot" : "Workflow live view";
    return { ok: false, message: `${label} accepts at most one run id or \`last\`.` };
  }
  if (positional.length > 1) return { ok: false, message: "Too many arguments for /workflows view." };
  return { ok: true, mode: "live", selector: first ?? "last", open };
}

export async function handleWorkflowViewCommand(
  text: string,
  ctx: ExtensionCommandContext,
  projectRoot: string,
  viewer?: WorkflowViewerController,
  options?: WorkflowViewCommandOptions,
): Promise<void> {
  const warn = (message: string, recovery = VIEW_USAGE): void =>
    setOperatorWidget(ctx, "workflows", workflowWarningBlock(message, recovery));
  const parsed = parseViewCommand(text.slice("view".length));
  if (!parsed.ok) return warn(parsed.message);
  const present = (url: string, a: ViewerWidgetEntry, b: ViewerWidgetEntry, plainLines: string[]): void => {
    const entries = [a, b];
    if (parsed.open) {
      const outcome = (options?.openBrowser ?? openViewerInBrowser)(url);
      const notice = outcome.status === "opened" ? "Opened in default browser." : outcome.notice;
      entries.push({ label: "Browser", value: notice });
      plainLines.push(`Browser: ${notice}`);
    }
    presentViewerLines(ctx, entries, plainLines);
  };
  const showFile = (label: string, htmlPath: string, url: string) =>
    present(url, { label, value: htmlPath }, { label: "Open", value: url, link: true }, [`${label}: ${htmlPath}`, url]);
  const showLive = (label: string, url: string, htmlPath: string) =>
    present(url, { label, value: url, link: true }, { label: "Snapshot", value: htmlPath }, [
      `${label}: ${url}`,
      `Snapshot: ${htmlPath}`,
    ]);

  if (parsed.mode === "source") {
    try {
      const workingDirectory = getWorkingDirectory(ctx);
      const p = renderWorkflowSourcePreview({ projectRoot, target: parsed.target, workingDirectory });
      showFile("Preview ready", p.htmlPath, p.url);
    } catch (error) {
      warn(`Workflow source preview failed: ${describeError(error)}`);
    }
    return;
  }
  if (parsed.mode === "snapshot") {
    const selected = resolveViewRun(projectRoot, parsed.selector);
    if (!selected.ok) return warn(selected.message, selected.recovery);
    try {
      const s = buildSnapshot(projectRoot, selected.runId, viewer?.liveRun(selected.runId) !== undefined);
      showFile("Snapshot ready", s.htmlPath, s.url);
    } catch (error) {
      warn(`Workflow snapshot failed: ${describeError(error)}`, "Inspect runs: /workflows status");
    }
    return;
  }
  if (viewer === undefined)
    return warn(
      "Workflow live viewer is unavailable in this session.",
      "Build a static snapshot: /workflows view snapshot",
    );
  if (parsed.selector === "last") {
    const active = viewer.liveRun();
    if (active !== undefined)
      return showLive("Live view", active.url, active.htmlPath ?? workflowRunViewerHtmlPath(active.runDir));
  }
  const selected = resolveViewRun(projectRoot, parsed.selector);
  if (!selected.ok) return warn(selected.message, selected.recovery);
  try {
    const opened = await viewer.openHistorical({ projectRoot, runId: selected.runId, runDir: selected.runDir });
    showLive(opened.live ? "Live view" : "Viewer", opened.url, opened.htmlPath);
  } catch (error) {
    warn(`Workflow viewer failed: ${describeError(error)}`, "Try static snapshot: /workflows view snapshot");
  }
}

export function workflowViewCompletions(
  prefix: string,
  projectRoot: string,
  workingDirectory = projectRoot,
): CommandArgumentCompletion[] | null {
  const scanned = scanViewTokens(prefix.slice("view ".length), true);
  if (!scanned.ok) return null;
  const { completed, positional, partial, open } = scanned;
  const stem = `view ${completed.length === 0 ? "" : `${completed.join(" ")} `}`;
  const lowered = partial.toLowerCase();
  const openOpt: CommandArgumentCompletion[] = open
    ? []
    : [{ value: `${stem}--open`, label: "--open", description: "Open viewer in default browser" }];
  const filter = (items: CommandArgumentCompletion[]) => items.filter((i) => i.label.toLowerCase().startsWith(lowered));
  const runItems = () =>
    listWorkflowRunIds(projectRoot)
      .slice(0, 20)
      .map((id) => ({ value: `${stem}${id}`, label: id }));
  if (positional.length === 0) {
    const srcDesc = "Build pre-run offline HTML preview from workflow source";
    return filter([
      { value: `${stem}source `, label: "source", description: srcDesc },
      { value: `${stem}live `, label: "live", description: "Open live or historical loopback viewer" },
      { value: `${stem}snapshot `, label: "snapshot", description: "Build static HTML snapshot for a run" },
      { value: `${stem}last`, label: "last", description: "Open viewer for the latest run" },
      ...openOpt,
      ...runItems(),
    ]);
  }
  const [first] = positional;
  if (positional.length === 1) {
    if (first === "source") {
      let names: string[];
      try {
        names = listWorkflowCatalogTargets(projectRoot, workingDirectory).map((target) => target.ref);
      } catch {
        names = listExampleNames();
      }
      const fmt = (n: string) => (n.startsWith("-") ? JSON.stringify(n) : formatWorkflowCommandToken(n));
      return filter([...names.map((n) => ({ value: `${stem}${fmt(n)}`, label: n })), ...openOpt]);
    }
    if (first === "snapshot" || first === "live") {
      const lastItem = { value: `${stem}last`, label: "last", description: "Most recently started run" };
      return filter([lastItem, ...openOpt, ...runItems()]);
    }
    return open ? null : filter(openOpt);
  }
  return positional.length === 2 && (first === "source" || first === "snapshot" || first === "live") && !open
    ? filter(openOpt)
    : null;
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
      const fail = (message: string, extra?: Record<string, unknown>) =>
        errorResult(`workflow_view: ${message}`, { owner: "workflows", mode, ...extra });
      const ok = (text: string, extra: Record<string, unknown>) =>
        textResult(text, { owner: "workflows", mode, ...extra });

      if (mode === "source") {
        if (target === undefined) return fail('mode "source" requires target');
        if (requestedRunId !== undefined) return fail('mode "source" does not accept runId');
        try {
          const { htmlPath, url, graph } = renderWorkflowSourcePreview({ projectRoot, target, workingDirectory });
          return ok(`Preview ready: ${htmlPath}\n${url}`, { target, workflowName: graph.meta.name, htmlPath, url });
        } catch (error) {
          return fail(describeError(error), { target });
        }
      }
      if (target !== undefined) return fail(`mode "${mode}" does not accept target`);
      const selector = requestedRunId ?? "last";
      if (mode === "live" && selector === "last") {
        const active = viewer.liveRun();
        if (active !== undefined) {
          const { runId, url } = active;
          const htmlPath = active.htmlPath ?? workflowRunViewerHtmlPath(active.runDir);
          return ok(`Live view: ${url}\nSnapshot: ${htmlPath}`, { runId, live: true, url, htmlPath });
        }
      }
      const selected = resolveViewRun(projectRoot, selector);
      if (!selected.ok) return fail(selected.message, { runId: selector });
      const { runId, runDir } = selected;
      if (mode === "snapshot") {
        try {
          const { htmlPath, url } = buildSnapshot(projectRoot, runId, viewer.liveRun(runId) !== undefined);
          return ok(`Snapshot ready: ${htmlPath}\n${url}`, { runId, htmlPath, url });
        } catch (error) {
          return fail(describeError(error), { runId });
        }
      }
      try {
        const { live, url, htmlPath } = await viewer.openHistorical({ projectRoot, runId, runDir });
        return ok(`${live ? "Live view" : "Viewer"}: ${url}\nSnapshot: ${htmlPath}`, { runId, live, url, htmlPath });
      } catch (error) {
        return fail(describeError(error), { runId });
      }
    },
  });
}
