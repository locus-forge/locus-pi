import { embeddedJson, renderWorkflowDocument } from "./document.js";
import { readViewerEvidence, type AttemptEvidence, type ViewerRun } from "./run/evidence.js";
import { flattenGraph, type GraphNode, type WorkflowGraph } from "./graph.js";
import { layoutWorkflowGraph, type Scene } from "./layout.js";
import { readConversation, type DialogueItem, type ViewerDisplayLookup } from "./sessions.js";
import { replaceWorkflowRunFileAtomically, workflowRunViewerHtmlPath } from "../runtime/workflow-run-layout.js";

export interface ViewerOptions extends ViewerRun {
  lookup?: ViewerDisplayLookup;
}
interface Excerpt {
  evidenceRunId: string;
  callId: string;
  items: DialogueItem[];
}
interface LogicalCall {
  id: string;
  nodeId: string;
  evidenceRunId: string;
  slotKey: string;
  iteration: number;
  attempts: ReturnType<typeof presentAttempt>[];
}
export interface ViewerState {
  graph: WorkflowGraph;
  scene: Scene;
  runId?: string;
  status: string;
  calls: LogicalCall[];
  excerpts?: Excerpt[];
  truncated?: boolean;
}

function presentAttempt(input: ViewerOptions, attempt: AttemptEvidence, dialogues?: Excerpt[]) {
  const { evidenceRunId, callId, startedAt, record: r, terminal } = attempt;
  const { items, telemetry } = readConversation(input.projectRoot, attempt, input.lookup);
  if (dialogues && items.length) dialogues.push({ evidenceRunId, callId, items });
  const status =
    r.kind === "error"
      ? "failed"
      : r.kind === "agent_end"
        ? r.replayed
          ? "replayed"
          : r.status!
        : terminal
          ? "unavailable"
          : r.kind === "agent_queued"
            ? "queued"
            : "running";
  return {
    evidenceRunId,
    callId,
    startedAt,
    status,
    telemetry,
    terminal,
    logicalCallId: r.logicalCallId,
    label: r.label,
    round: r.round,
    attempt: r.attempt,
    attempts: r.attempts,
    outputAcceptance: r.outputAcceptance,
    choiceDecision: r.choiceDecision,
    durationMs: r.durationMs,
    error: r.message,
    failureCause: r.failureCause,
    requestedModel: r.requestedModel,
    modelRole: r.modelRole,
    requireModelRole: r.requireModelRole,
    modelRoleFallback: r.modelRoleFallback,
    replayed: r.replayed,
    ...(r.replayed
      ? { replaySourceRunId: telemetry.replaySourceRunId }
      : {
          executedModel: r.executedModel ?? telemetry.executedModel,
          thinking: terminal ? r.thinking : telemetry.thinking,
          usage: r.usage,
        }),
  };
}

function project(input: ViewerOptions, dialogues?: Excerpt[]) {
  const evidence = readViewerEvidence(input);
  const { graph, attempts, status, runDir } = evidence;
  const agents = flattenGraph(graph.nodes).filter((node) => node.kind === "agent");
  const logical = new Map<string, LogicalCall>();
  const iterations = new Map<string, number>();
  for (const attempt of attempts) {
    const { evidenceRunId, record, callId } = attempt;
    const id = JSON.stringify([
      evidenceRunId,
      record.logicalCallId === undefined ? "physical" : "logical",
      record.logicalCallId ?? callId,
    ]);
    let call = logical.get(id);
    if (!call) {
      const slotKey = record.slotKey ?? id;
      const slot = JSON.stringify([evidenceRunId, slotKey]);
      const iteration = (iterations.get(slot) ?? 0) + 1;
      iterations.set(slot, iteration);
      const matches = agents.filter((node) => node.evidenceRunId === evidenceRunId && node.label === record.label);
      let node = matches.length === 1 ? matches[0] : matches.find((n) => record.title && n.title === record.title);
      if (!node) {
        // Dynamic or ambiguous labels cannot safely be assigned to a static source line.
        const extra: GraphNode = {
          id: "observed-" + logical.size,
          kind: "agent",
          title: record.title ?? record.label ?? callId,
          badge: "Recorded call · source unknown",
          line: 0,
          endLine: 0,
          lanes: [],
          evidenceRunId,
        };
        graph.nodes.push(extra);
        node = extra;
      }
      call = { id, nodeId: node.id, evidenceRunId, slotKey, iteration, attempts: [] };
      logical.set(id, call);
    }
    call.attempts.push(presentAttempt(input, attempt, dialogues));
  }
  const calls = [...logical.values()];
  for (const node of flattenGraph(graph.nodes)) {
    const related = calls.filter((call) => call.nodeId === node.id).map((c) => c.attempts.at(-1)!);
    const active = related.find((a) => !a.terminal);
    const latest = active ?? related.at(-1);
    if (latest) {
      node.status = latest.status;
      if (latest.choiceDecision) {
        for (const route of node.lanes.flat()) {
          if (route.kind === "route" && route.title === latest.choiceDecision.value) route.status = "completed";
        }
      }
    }
  }
  const state: ViewerState = { graph, scene: layoutWorkflowGraph(graph.nodes), status, runId: input.runId, calls };
  return { runDir, state, watchDirs: evidence.watchDirs, authorizedRunIds: evidence.authorizedRunIds };
}

export function projectWorkflowRun(input: ViewerOptions): ViewerState {
  return project(input).state;
}

export function projectWorkflowRunForServer(input: ViewerOptions): {
  state: ViewerState;
  watchDirs: readonly string[];
  authorizedRunIds: ReadonlySet<string>;
} {
  const { state, watchDirs, authorizedRunIds } = project(input);
  return { state, watchDirs, authorizedRunIds };
}

export function readAuthorizedWorkflowTranscript(
  input: ViewerOptions & { evidenceRunId: string; callId: string; cursor?: number; limit?: number },
) {
  const { cursor = 0, limit = 40 } = input;
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new RangeError("Invalid transcript page");
  const evidence = readViewerEvidence(input);
  if (!evidence.authorizedRunIds.has(input.evidenceRunId)) return { authorized: false as const };
  const attempt = evidence.attempts.find((a) => a.evidenceRunId === input.evidenceRunId && a.callId === input.callId);
  if (!attempt)
    return {
      authorized: true as const,
      page: { status: "unavailable" as const, items: [] as DialogueItem[], nextCursor: null as number | null },
    };
  const { items, telemetry } = readConversation(input.projectRoot, attempt, input.lookup);
  return {
    authorized: true as const,
    page: {
      status: telemetry.status,
      telemetry,
      items: items.slice(cursor, cursor + limit),
      nextCursor: cursor + limit < items.length ? cursor + limit : null,
    },
  };
}

export function readWorkflowTranscript(
  input: ViewerOptions & { evidenceRunId: string; callId: string; cursor?: number; limit?: number },
) {
  const read = readAuthorizedWorkflowTranscript(input);
  return read.authorized ? read.page : { status: "unavailable" as const, items: [], nextCursor: null };
}

const excerptLimit = 256 * 1024;
function serializedBytes(value: unknown) {
  return Buffer.byteLength(embeddedJson(value));
}
function fitExcerpt(excerpt: Excerpt, budget: number): Excerpt | undefined {
  if (serializedBytes(excerpt) <= budget) return excerpt;
  const items = excerpt.items;
  const last = items.map((item) => item.kind === "assistant" || item.kind === "recorded answer").lastIndexOf(true);
  const priority = new Set([0, last < 0 ? items.length - 1 : last]);
  // Bound item count as well as text. Retain both ends before adding middle turns.
  const selected = items.filter((_, i) => priority.has(i) || i < Math.floor(budget / 256));
  let lo = 0,
    hi = Math.min(budget, Math.max(...selected.map((item) => item.text.length)));
  let best: Excerpt | undefined;
  while (lo <= hi) {
    const size = Math.floor((lo + hi) / 2);
    const candidate = {
      ...excerpt,
      items: selected.map((item) => ({
        kind: item.kind.slice(0, 80),
        text: item.text.length > size ? item.text.slice(0, size) + "…" : item.text,
      })),
    };
    if (serializedBytes(candidate) <= budget) {
      best = candidate;
      lo = size + 1;
    } else hi = size - 1;
  }
  return best;
}
export function writeWorkflowRunSnapshotHtml(input: ViewerOptions): string {
  const dialogues: Excerpt[] = [];
  const { runDir, state } = project(input, dialogues);
  if (state.status === "running") state.status = "running / initial snapshot";
  const share = Math.floor((excerptLimit - 2) / Math.max(1, dialogues.length)) - 1;
  state.excerpts = [];
  for (const dialogue of dialogues) {
    const fitted = fitExcerpt(dialogue, share);
    if (fitted !== dialogue) state.truncated = true;
    if (fitted) state.excerpts.push(fitted);
  }
  const file = workflowRunViewerHtmlPath(runDir);
  replaceWorkflowRunFileAtomically(runDir, file, renderWorkflowDocument(state));
  return file;
}
