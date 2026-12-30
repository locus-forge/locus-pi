import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  getOsc8LinkAtColumn,
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type Terminal,
} from "@earendil-works/pi-tui";
import { createPersistedRunFixtures, digest } from "../../../fixtures/workflow-persisted-run.js";
import { createWorkflowArtifactStore } from "../../../../extensions/workflows/runtime/records/artifacts.js";
import {
  createWorkflowLaunchBinding,
  writeWorkflowLaunchBinding,
} from "../../../../extensions/workflows/runtime/scripts/launch-binding.js";
import { resolveWorkflowWorkspaceDirectory } from "../../../../extensions/workflows/runtime/workflow-output.js";
import { workflowSemanticInputIdentity } from "../../../../extensions/workflows/runtime/lifecycle/run-resume.js";
import { createWorkflowScriptSnapshot } from "../../../../extensions/workflows/runtime/scripts/script-identity.js";
import {
  ensureWorkflowRunDir,
  workflowRunRuntimeDir,
  workflowRunArtifactsDir,
  workflowJournalFile,
  type WorkflowRunLocation,
} from "../../../../extensions/workflows/runtime/workflow-run-layout.js";
import { workflowJournalLineProblem } from "../../../../extensions/workflows/runtime/records/journal-format.js";
import { embeddedJson } from "../../../../extensions/workflows/visualizer/document.js";
import { writeWorkflowRunSnapshotHtml, type ViewerState } from "../../../../extensions/workflows/visualizer/index.js";

export const roots = createPersistedRunFixtures("workflow-viewer-");
export const simple = 'export default async function run({agent}) {return agent("review", {label:"review"})}';
export const hostile =
  "</script><script>globalThis.leaked=true</script><!--<img onerror=alert(1)><svg onload=alert(2)>javascript:evil data:text/html,v vbscript:evil & \u2028\u2029";
export function embedded(file: string): ViewerState {
  return JSON.parse(
    readFileSync(file, "utf8").match(/<script id="state" type="application\/json">([^<]*)<\/script>/u)![1]!,
  );
}
export function runFixture(
  source = simple,
  runId = "root",
  projectRoot = roots.temporaryRoot(),
  location?: WorkflowRunLocation,
) {
  const runDir = ensureWorkflowRunDir(projectRoot, runId, location);
  const sourcePath = path.join(projectRoot, runId + ".workflow.mjs");
  writeFileSync(sourcePath, source);
  const scriptIdentity = createWorkflowScriptSnapshot(sourcePath, workflowRunRuntimeDir(runDir));
  const target = { kind: "scriptPath", ref: path.basename(sourcePath), source: "project" } as const;
  if (location?.kind !== "child") {
    const binding = createWorkflowLaunchBinding({
      runId,
      rootLineageId: location?.storageRootRunId ?? runId,
      recoveryInputSha256: digest("input"),
      target,
      scriptIdentity,
      workspace: resolveWorkflowWorkspaceDirectory(projectRoot, "viewer-workspace", runId, projectRoot),
      workspaceExplicit: true,
      semanticInput: workflowSemanticInputIdentity(undefined),
    });
    writeWorkflowLaunchBinding(runDir, binding);
  }
  const input = { projectRoot, runId };
  const store = createWorkflowArtifactStore({ ...input, runDir });
  function log(kind: string, fields: Record<string, unknown>) {
    const line = {
      kind,
      ts: new Date().toISOString(),
      runId,
      ...(kind.startsWith("agent_") ? { executionMode: "bare", label: "review" } : {}),
      ...fields,
    };
    const problem = workflowJournalLineProblem(line, runId);
    if (problem) throw Error(problem + JSON.stringify(line));
    appendFileSync(workflowJournalFile(runDir), JSON.stringify(line) + "\n");
  }
  function live(callId: string, content: string) {
    const directory = path.join(workflowRunArtifactsDir(runDir), "transcripts", callId, ".sessions");
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "active.jsonl");
    writeFileSync(file, content);
    return file;
  }
  function end(callId: string, content: string, extra = {}) {
    const folder = path.join(workflowRunArtifactsDir(runDir), "transcripts", callId);
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "settled.jsonl");
    writeFileSync(file, content);
    const { transcript } = store.recordAgentEvidence({ callId, name: callId, replayed: false, childTracePath: file });
    log("agent_end", { callId, status: "completed", transcriptArtifact: transcript, ...extra });
    return file;
  }
  function settle(status = "completed", fields: Record<string, unknown> = {}) {
    const disposition =
      status === "awaiting_operator"
        ? { status, detail: "review" }
        : status === "cancelled"
          ? { status, reason: "operator_stop" }
          : { status };
    roots.writeResult(
      runDir,
      scriptIdentity.snapshotPath,
      scriptIdentity.scriptSha256,
      { ...target, path: sourcePath },
      {
        ok: status === "completed" || status === "awaiting_operator",
        disposition,
        scriptIdentity,
        storageRootRunId: location?.storageRootRunId ?? runId,
        ...fields,
      },
    );
  }
  return { input, sourcePath, runDir, scriptIdentity, log, live, end, settle, store };
}
export function jsonl(...entries: unknown[]) {
  return entries.map((e) => JSON.stringify(e) + "\n").join("");
}
export function conversation(text: string) {
  return jsonl(
    { type: "session", id: "s", timestamp: new Date().toISOString(), version: 3, cwd: "." },
    { type: "message", id: "u", parentId: null, message: { role: "user", content: text, timestamp: 1 } },
  );
}
export function assistant(id: string, parentId: string, stopReason = "stop", totalTokens = 17) {
  return {
    type: "message",
    id,
    parentId,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
      stopReason,
      usage: { input: totalTokens - 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens },
    },
  };
}

class RecordingTerminal implements Terminal {
  readonly writes: string[] = [];
  readonly kittyProtocolActive = false;
  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {}
  start(): void {}
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}

/** Mount a TUI component in Pi's real TuiMainScreen, run initial + differential frames, and assert width safety. */
export async function renderThroughTuiMainScreen(
  width: number,
  build: (tui: TuiMainScreen) => Component,
  onLiveUpdate?: (tui: TuiMainScreen) => void,
): Promise<readonly string[]> {
  const terminal = new RecordingTerminal(width, 24);
  const tui = new TuiMainScreen(terminal, false);
  const component = build(tui);
  tui.addChild(component);
  try {
    tui.renderNow(true);
    const writesAfterInitial = terminal.writes.length;
    if (writesAfterInitial === 0) {
      throw new Error("Expected initial TuiMainScreen renderNow(true) to write to terminal");
    }
    if (onLiveUpdate) {
      onLiveUpdate(tui);
      tui.renderNow(false);
      if (terminal.writes.length <= writesAfterInitial) {
        throw new Error("Expected differential TuiMainScreen renderNow(false) to write to terminal");
      }
    }
    const rendered = component.render(width);
    for (const line of rendered) {
      if (visibleWidth(line) > width) {
        throw new Error(`Line exceeded width ${width}: (${visibleWidth(line)}) ${stripTerminalSequences(line)}`);
      }
    }
    return rendered;
  } finally {
    tui.stop();
  }
}

/** Recover a soft-wrapped labeled URL/path across rendered TUI lines (stripping rail prefix, ANSI, and indent). */
export function recoverWrappedTerminalValue(lines: readonly string[], label = "Live view"): string {
  const stripped = lines.map((line) => stripTerminalSequences(line).replace(/^│ /u, ""));
  const prefix = `${label}: `;
  const start = stripped.findIndex((line) => line.startsWith(prefix) || line === `${label}:`);
  if (start < 0) return "";
  const parts: string[] = [];
  if (stripped[start]!.startsWith(prefix)) parts.push(stripped[start]!.slice(prefix.length));
  for (let i = start + 1; i < stripped.length; i += 1) {
    const line = stripped[i]!;
    if (!line.startsWith("  ") || /^  (?:waiting|○|●|✓|✗|↳|\(|[a-z]+:)/u.test(line)) break;
    parts.push(line.slice(2));
  }
  return parts.join("");
}

/** Assert every visible chunk of a wrapped OSC 8 hyperlink resolves to the complete URL. */
export function osc8LinksOnWrappedLines(lines: readonly string[], label = "Live view"): string[] {
  const found: string[] = [];
  const prefix = `${label}: `;
  let active = false;
  for (const line of lines) {
    const plain = stripTerminalSequences(line);
    const hasRail = plain.startsWith("│ ");
    const content = hasRail ? plain.slice(2) : plain;
    const baseCol = hasRail ? 2 : 0;
    if (!active) {
      if (content.startsWith(prefix)) {
        active = true;
        const col = baseCol + visibleWidth(prefix);
        if (col < visibleWidth(line)) {
          const link = getOsc8LinkAtColumn(line, col);
          if (link) found.push(link);
        }
      }
      continue;
    }
    if (!content.startsWith("  ")) break;
    const col = baseCol + 2;
    if (col < visibleWidth(line)) {
      const link = getOsc8LinkAtColumn(line, col);
      if (link) found.push(link);
    }
  }
  return found;
}

/** A finalized run where primary texts compete with auxiliary activity for snapshot space. */
export function buildDialogueBudgetSnapshot(callCount: number, fillChar: string) {
  const makeSized = (bytes: number) => fillChar.repeat(Math.max(1, Math.floor(bytes / Buffer.byteLength(fillChar))));
  const answerBody = makeSized(12 * 1024);
  const promptBody = makeSized(8 * 1024);
  const toolBody = makeSized(4 * 1024);
  const fixture = runFixture(simple, `budget-${callCount}-${fillChar.codePointAt(0)}`);
  for (let i = 0; i < callCount; i += 1) {
    const cid = `call-${String(i + 1).padStart(4, "0")}`;
    const ev = fixture.store.recordAgentEvidence({ callId: cid, name: "review", text: answerBody, replayed: false });
    fixture.log("agent_start", { callId: cid, slotKey: `slot-${i}` });
    const tool = {
      type: "message",
      id: "t",
      parentId: "u",
      message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: toolBody }] },
    };
    fixture.end(cid, conversation(promptBody) + jsonl(tool, assistant("a", "t")), {
      slotKey: `slot-${i}`,
      answerArtifact: ev.answer,
    });
  }
  fixture.settle("completed");
  const file = writeWorkflowRunSnapshotHtml(fixture.input);
  const state = embedded(file);
  const answersAndPrompts = state.calls.flatMap((c) =>
    c.attempts.map((a) => ({
      ...(a.resultText !== undefined ? { resultText: a.resultText } : {}),
      ...(a.requestText !== undefined ? { requestText: a.requestText } : {}),
    })),
  );
  const combinedBytes = Buffer.byteLength(embeddedJson({ excerpts: state.excerpts, answersAndPrompts }));
  const primaryBytes = Buffer.byteLength(embeddedJson({ excerpts: [], answersAndPrompts }));
  return { file, state, combinedBytes, primaryBytes, promptBody, answerBody };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function writeProjectWorkflow(
  projectRoot: string,
  name: string,
  source = `export const meta = { name: ${JSON.stringify(name)}, profile: "standard" }; export default async function run() { return "ok"; }\n`,
): void {
  const dir = path.join(projectRoot, ".locus-pi", "workflows", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.workflow.mjs`), source, "utf8");
}

export function settledRunResult(run: ReturnType<typeof runFixture>, resultText = "ok") {
  run.settle("completed");
  return {
    runId: run.input.runId,
    runDir: run.runDir,
    ok: true,
    result: resultText,
    journal: [],
    resultPersistence: { ok: true as const, path: path.join(run.runDir, "runtime", "result.json") },
  };
}

export async function fetchViewerStateFromUrl(
  url: string,
): Promise<{ status: string; runId?: string; bootstrap: string }> {
  const parsed = new URL(url);
  const port = Number(parsed.port);
  const request = (opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  const bootstrap = await request({ path: parsed.pathname, headers: { Host: `127.0.0.1:${port}` } });
  if (bootstrap.status !== 200 || bootstrap.body.includes('id="state"')) {
    throw new Error(`Unexpected bootstrap response: ${bootstrap.status}`);
  }
  const auth = await request({
    method: "POST",
    path: `${parsed.pathname}api/auth`,
    headers: { Host: `127.0.0.1:${port}`, Origin: parsed.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ capability: parsed.hash.slice(1) }),
  });
  if (auth.status !== 200) throw new Error(`Auth failed: ${auth.status}`);
  const cookie = auth.headers["set-cookie"]![0]!.split(";")[0]!;
  const state = await request({
    path: `${parsed.pathname}api/state`,
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookie },
  });
  if (state.status !== 200) throw new Error(`State failed: ${state.status}`);
  return { ...(JSON.parse(state.body) as { status: string; runId?: string }), bootstrap: bootstrap.body };
}
