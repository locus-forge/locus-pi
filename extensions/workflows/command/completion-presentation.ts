import { fleetMenuState } from "../../_shared/agent-runtime/ui/fleet-menu.js";
import { stripVTControlCharacters } from "node:util";
import { canonicalWorkflowJSON } from "../runtime/structured-results/schema.js";
import type { WorkflowInputFields } from "../runtime/dsl/input.js";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { CustomUiComponent, ExtensionAPI, ThemeLike } from "../../_shared/host/pi-api.js";
import { WORKFLOW_RESULT_CUSTOM_TYPE, WORKFLOW_RUN_CUSTOM_TYPE } from "./receipts.js";
import type { RunWorkflowScriptResult } from "../runtime/workflow-runner.js";
import { WORKFLOW_SAVED_SOURCE_RELATIVE_ROOT } from "../runtime/workflow-run-layout.js";
import type { WorkflowDispositionProjection, WorkflowResultPersistence } from "../runtime/records/result.js";
import { formatTerminalViewerLines } from "../visualizer/index.js";

/** Link to persisted evidence without interpreting the workflow's own result object. */
export function workflowResultNavigation(
  runId: string,
  status: WorkflowDispositionProjection["status"],
  resultTextPath?: string,
  persistence?: WorkflowResultPersistence,
): { fileLine?: string; commandLine: string } {
  if (resultTextPath !== undefined && resultTextPath !== "") {
    return {
      fileLine: `full result: ${resultTextPath}`,
      commandLine:
        persistence?.ok === true
          ? `read full result: /workflows result ${shortWorkflowRunId(runId)}`
          : `inspect run: /workflows status ${shortWorkflowRunId(runId)}`,
    };
  }
  return {
    ...(status === "completed" && persistence?.ok ? { fileLine: `result record: ${persistence.path}` } : {}),
    commandLine: `${status === "completed" ? "inspect run" : "read full reason"}: /workflows status ${shortWorkflowRunId(runId)}`,
  };
}

export function workflowFailureReceiptFields(
  result: RunWorkflowScriptResult,
  target: string,
  disposition: WorkflowDispositionProjection,
  phase: string | undefined,
  elapsed: string,
): { failurePreview?: string; unpersistedFailure?: string } {
  if (disposition.status !== "failed") return {};
  const failurePreview = workflowFailurePreview(
    result.runId,
    target,
    disposition.summary,
    result.failureDiagnostic?.stage ?? phase,
    elapsed,
    result.resultPersistence,
  );
  if (result.resultPersistence.ok) return { failurePreview };
  return {
    failurePreview,
    unpersistedFailure: result.error ?? JSON.stringify(result.result, null, 2) ?? disposition.summary,
  };
}

export function workflowFailurePreview(
  runId: string,
  workflow: string,
  reason: string,
  stage: string | undefined,
  elapsed: string,
  persistence?: WorkflowResultPersistence,
): string {
  const summary = compactTranscriptText(stripVTControlCharacters(reason).trimStart()) || "No reason was recorded.";
  return [
    `${workflow} · #${shortWorkflowRunId(runId)}${elapsed ? ` · ${elapsed}` : ""}`,
    `Reason: ${summary}`,
    ...(stage ? [`Last stage: ${compactTranscriptText(stage)}`] : []),
    ...(persistence?.ok ? [] : [persistence ? `Result not saved: ${persistence.code}` : "Result not saved"]),
    `Inspect: /workflows status ${runId}`,
  ].join("\n");
}

export interface WorkflowCompletionPresentation {
  generatedRunCommand?: string;
  nextAction?: string;
}

/** Package-specific human continuation, derived from existing run evidence. */
export function workflowCompletionPresentation(
  res: RunWorkflowScriptResult,
  safeTarget: string,
): WorkflowCompletionPresentation {
  const ref = packageTaskRef(res, safeTarget);
  if (ref === undefined || res.workspaceDir === undefined || res.workspaceDir === "") return {};
  return {
    nextAction:
      ref === "task/draft"
        ? "Open the exact assigned draft file and check its complete requirements, then pass its accepted bytes and explicit destination instructions to /workflows run task/plan. Native completion alone does not attest the file."
        : `Open the exact assigned source file, verify its current bytes and source checks, then copy it to ${WORKFLOW_SAVED_SOURCE_RELATIVE_ROOT}/<name>/<name>.workflow.mjs and run the saved name. Do not infer a path from returned prose.`,
  };
}

/** Replace Pi's raw custom-message fallback with distinct operator cards. */
export function registerWorkflowTranscriptRenderers(pi: ExtensionAPI): void {
  if (pi.registerMessageRenderer === undefined) return;
  pi.registerMessageRenderer(WORKFLOW_RUN_CUSTOM_TYPE, (message, { outputPad, expanded }, theme) => {
    if (typeof message.content !== "string") return undefined;
    if (message.details?.eventKind === "workflow_start" && typeof message.details.displayLabel === "string") {
      const label = compactTranscriptText(stripVTControlCharacters(message.details.displayLabel));
      const runId = detailText(message.details.runId);
      const agents = fleetMenuState.emptyEditorFocusAvailable ? " · ← Agents (empty editor)" : "";
      const started = theme.fg("accent", theme.bold("▶ Started"));
      const viewerUrl = detailText(message.details.viewerUrl);
      return {
        invalidate() {},
        render: (width: number) => {
          const safeWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 80;
          return [
            truncateToWidth(
              `${started} · ${label}${runId ? ` · #${shortWorkflowRunId(runId)}` : ""}${agents}`,
              safeWidth,
            ),
            ...(viewerUrl === undefined ? [] : formatTerminalViewerLines("Live view", viewerUrl, safeWidth)),
          ];
        },
      };
    }
    if (!expanded && message.details?.eventKind === "workflow_rejected") {
      return new Text("Workflow not started · expand for details", outputPad, 0);
    }
    const failed = message.details?.eventKind === "workflow_end" && message.details.workflowStatus === "failed";
    if (failed && !expanded && typeof message.details?.failurePreview === "string") {
      const html = detailText(message.details.viewerHtmlPath);
      const preview = html ? `${message.details.failurePreview}\nviewer: ${html}` : message.details.failurePreview;
      return workflowTranscriptCard("Workflow failed", stripVTControlCharacters(preview), outputPad, theme);
    }
    const title = failed ? "Workflow failed" : workflowRunTitle(message.details?.eventKind);
    // Only the run card gets digest tone: its content is the digest, whose line
    // vocabulary is known. The result card below carries the workflow's own prose,
    // where a leading `✓` is the agent's sentence and not a status marker.
    const fullReason =
      failed && typeof message.details?.unpersistedFailure === "string"
        ? message.details.unpersistedFailure
        : undefined;
    const content =
      fullReason === undefined
        ? message.content
        : `${message.content}\nRecorded in this conversation:\n${stripVTControlCharacters(fullReason)}`;
    return workflowTranscriptCard(title, content, outputPad, theme, undefined, true);
  });
  pi.registerMessageRenderer(WORKFLOW_RESULT_CUSTOM_TYPE, (message, { outputPad }, theme) => {
    if (typeof message.content !== "string") return undefined;
    const savedPath = detailText(message.details?.primaryFilePath) ?? detailText(message.details?.resultTextPath);
    const nextAction = detailText(message.details?.nextAction);
    return workflowTranscriptCard(
      savedPath === undefined ? "Workflow result" : `Workflow result (${savedPath})`,
      message.content,
      outputPad,
      theme,
      nextAction === undefined ? undefined : { title: "Next action (after review and approval)", text: nextAction },
    );
  });
}

function workflowRunTitle(eventKind: unknown): string {
  if (eventKind === "workflow_start") return "Workflow started";
  if (eventKind === "workflow_rejected") return "Workflow rejected";
  if (eventKind === "workflow_end") return "Workflow finished";
  return "Workflow run";
}

/** Group labels the digest writes on a line of their own (`appendTranscriptGroup`). */
const WORKFLOW_DIGEST_GROUP_TONES: ReadonlyMap<string, string> = new Map<string, string>([
  ["Files", "accent"],
  ["Commands", "accent"],
  ["Failure", "error"],
]);

/**
 * The digest's status markers, each taking the tone its status already carries in
 * the live panel (`workflowProgressDonePresentation`), so one glyph never means
 * two different things across two surfaces.
 */
const WORKFLOW_DIGEST_MARKER_TONES: ReadonlyMap<string, string> = new Map<string, string>([
  ["✓", "success"],
  ["✗", "error"],
  ["◐", "warning"],
  ["⊘", "warning"],
  ["■", "warning"],
  ["↻", "accent"],
  ["●", "accent"],
]);

/**
 * Tone for the digest, added HERE and nowhere else. The digest string itself is
 * plain by contract — it enters model context and the session JSONL, where colour
 * is forbidden (workflow-transcript.ts) — so the card paints a copy at render
 * time. Structure only: a group label gains weight, a status marker gains its
 * status colour, and not one character of the text changes.
 */
function paintWorkflowDigest(digest: string, theme: ThemeLike): string {
  return digest
    .split("\n")
    .map((line) => paintWorkflowDigestLine(line, theme))
    .join("\n");
}

function paintWorkflowDigestLine(line: string, theme: ThemeLike): string {
  const groupTone = WORKFLOW_DIGEST_GROUP_TONES.get(line);
  if (groupTone !== undefined) return theme.fg(groupTone, theme.bold(line));
  const marker = line.slice(0, 1);
  const markerTone = WORKFLOW_DIGEST_MARKER_TONES.get(marker);
  if (markerTone === undefined || !line.startsWith(`${marker} `)) return line;
  return `${theme.fg(markerTone, marker)}${line.slice(1)}`;
}

function workflowTranscriptCard(
  title: string,
  content: string,
  outputPad: number,
  theme: ThemeLike,
  footer?: { title: string; text: string },
  decorateDigest = false,
): CustomUiComponent {
  return new WorkflowTranscriptCard(title, content, outputPad, theme, footer, decorateDigest);
}

class WorkflowTranscriptCard implements CustomUiComponent {
  constructor(
    private readonly title: string,
    private readonly content: string,
    private readonly outputPad: number,
    private readonly theme: ThemeLike,
    private readonly footer: { title: string; text: string } | undefined,
    private readonly decorateDigest: boolean,
  ) {}

  render(width: number): readonly string[] {
    const safeWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
    const contentWidth = Math.max(1, safeWidth - Math.max(0, this.outputPad) * 2);
    const content = this.decorateDigest
      ? paintWorkflowDigest(renderWorkflowRunRules(this.content, contentWidth), this.theme)
      : this.content;
    const footerText =
      this.footer === undefined
        ? ""
        : `\n\n${this.theme.fg("accent", this.theme.bold(this.footer.title))}\n${this.footer.text}`;
    const box = new Box(this.outputPad, 1, (text) => this.theme.bg("customMessageBg", text));
    box.addChild(
      new Text(
        `${this.theme.fg(this.title === "Workflow failed" ? "error" : "accent", this.theme.bold(this.title))}\n${content}${footerText}`,
        0,
        0,
      ),
    );
    return box.render(safeWidth);
  }

  invalidate(): void {
    // Stateless projection: width-specific rules are rebuilt on every render.
  }
}

function renderWorkflowRunRules(digest: string, width: number): string {
  return digest
    .split("\n")
    .map((line) => (line.startsWith("workflow ") ? workflowRunRule(line, width) : line))
    .join("\n");
}

function workflowRunRule(header: string, width: number): string {
  const prefix = `── ${header} `;
  const fill = "─".repeat(Math.max(0, width - visibleWidth(prefix)));
  return truncateToWidth(`${prefix}${fill}`, width);
}

function detailText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text === "" ? undefined : text;
}

function packageTaskRef(
  res: RunWorkflowScriptResult,
  safeTarget: string,
): "task/draft" | "task/plan" | "task/plan-light" | undefined {
  const ref = res.target !== undefined ? (res.target.source === "package" ? res.target.ref : undefined) : safeTarget;
  return ref === "task/draft" || ref === "task/plan" || ref === "task/plan-light" ? ref : undefined;
}

export function shortWorkflowRunId(runId: string): string {
  const compact = runId.replace(/[^a-zA-Z0-9]/gu, "");
  if (compact === "") return runId;
  return compact.slice(-4);
}

function formatContinuationLine(res: RunWorkflowScriptResult, input: string | undefined): string[] {
  const originRunId = res.continuation?.originRunId;
  if (originRunId === undefined || originRunId === "") return [];
  const answer = (input ?? "").trim();
  const answerPart = answer === "" ? "" : ` · operator answered: "${compactTranscriptText(truncateAnswer(answer))}"`;
  return [firstTranscriptLine(`↳ continues run #${shortWorkflowRunId(originRunId)}${answerPart}`)];
}

function truncateAnswer(value: string): string {
  const line = value.replace(/\s+/gu, " ").trim();
  return line.length <= TRANSCRIPT_ANSWER_MAX_CHARS ? line : `${line.slice(0, TRANSCRIPT_ANSWER_MAX_CHARS - 3)}...`;
}

export function compactTranscriptText(value: string): string {
  const line = firstTranscriptLine(value);
  return line.length <= TRANSCRIPT_LINE_MAX_CHARS ? line : `${line.slice(0, TRANSCRIPT_LINE_MAX_CHARS - 3)}...`;
}

export function firstTranscriptLine(value: string): string {
  return (value.split(/\r?\n/u, 1)[0] ?? "").trim();
}

/** Only admitted successful typed continuation displays the separate accepted answer. */
export function workflowInputPresentation(
  res: RunWorkflowScriptResult,
  input: WorkflowInputFields & { operatorAnswer?: string },
): string[] {
  const answer =
    res.typedInput === undefined
      ? input.input
      : res.ok && res.typedInput.operatorContext?.originRunId === res.continuation?.originRunId
        ? input.operatorAnswer
        : undefined;
  return [
    ...(res.typedInput !== undefined && Object.hasOwn(input, "inputValue")
      ? [compactTranscriptText(`Input (JSON): ${canonicalWorkflowJSON(input.inputValue)}`)]
      : []),
    ...formatContinuationLine(res, answer),
  ];
}

const TRANSCRIPT_LINE_MAX_CHARS = 160;
const TRANSCRIPT_ANSWER_MAX_CHARS = 96;
