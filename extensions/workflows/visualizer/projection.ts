import { embeddedJson, renderWorkflowDocument } from "./document.js";
import {
  matchStaticAgent,
  readViewerEvidence,
  type AttemptEvidence,
  type RunEvidence,
  type ViewerRun,
} from "./run/evidence.js";
import { flattenGraph, type GraphNode, type WorkflowGraph } from "./graph.js";
import { layoutRunScene } from "./render/run-scene.js";
import { layoutWorkflowGraph, type Scene } from "./layout.js";
import {
  readConversation,
  readVerifiedAnswer,
  type DialogueItem,
  type SessionTelemetry,
  type ViewerDisplayLookup,
} from "./sessions.js";
import { replaceWorkflowRunFileAtomically, workflowRunViewerHtmlPath } from "../runtime/workflow-run-layout.js";

const INLINE_RESULT_BYTES = 12 * 1024;
const INLINE_REQUEST_BYTES = 8 * 1024;
const DIALOGUE_BUDGET_BYTES = 256 * 1024;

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
  loop?: { round: number; limit: number };
  attempts: ReturnType<typeof presentAttempt>[];
}
export interface ViewerState {
  graph: WorkflowGraph;
  scene: Scene;
  runScene?: Scene;
  runOverview?: Scene;
  outcome?: RunEvidence["outcome"];
  outcomeDeferred?: true;
  runId?: string;
  status: string;
  calls: LogicalCall[];
  excerpts?: Excerpt[];
  truncated?: boolean;
}

interface AttemptText {
  requestText?: string;
  resultText?: string;
  requestDeferred?: boolean;
  resultDeferred?: boolean;
  choiceReasonDeferred?: boolean;
  resultPartial?: boolean;
  resultUnavailable?: boolean;
}

function resultFields(projectRoot: string, attempt: AttemptEvidence, trailingAssistantText?: string): AttemptText {
  const answer = readVerifiedAnswer(projectRoot, attempt);
  if (answer.status === "ready") return { resultText: answer.text };
  if (answer.status === "unavailable") return { resultUnavailable: true };
  if ((attempt.record.kind === "error" || attempt.record.status === "failed") && trailingAssistantText) {
    return { resultText: trailingAssistantText, resultPartial: true };
  }
  return {};
}

function presentAttempt(input: ViewerOptions, attempt: AttemptEvidence, dialogues?: Excerpt[]) {
  const { evidenceRunId, callId, startedAt, record: r, terminal } = attempt;
  const { items, telemetry, requestText, trailingAssistantText } = readConversation(
    input.projectRoot,
    attempt,
    input.lookup,
  );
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

  const text: AttemptText = {
    ...resultFields(input.projectRoot, attempt, trailingAssistantText),
    ...(requestText !== undefined ? { requestText } : {}),
  };

  return {
    evidenceRunId,
    callId,
    startedAt,
    startOrder: attempt.startOrder,
    endOrder: attempt.endOrder,
    groupId: r.groupId,
    groupKind: r.groupKind,
    itemPath: r.itemPath,
    phase: r.phase,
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
    ...text,
    ...(r.replayed
      ? { replaySourceRunId: telemetry.replaySourceRunId }
      : {
          executedModel: r.executedModel ?? telemetry.executedModel,
          thinking: terminal ? r.thinking : telemetry.thinking,
          usage: r.usage,
        }),
  };
}

function collectDescendantStatuses(list: GraphNode[]): string[] {
  const out: string[] = [];
  for (const n of list) {
    if (n.kind === "invokeWorkflow") {
      const inner = flattenGraph(n.lanes.flat()).filter((c) => c.kind === "agent");
      const st = n.status || (inner.length === 1 ? inner[0]!.status : "");
      if (st) out.push(st);
      continue;
    }
    if (["agent", "parallel", "pipeline"].includes(n.kind) && n.status) out.push(n.status);
    if (n.kind === "agent") continue;
    for (const lane of n.lanes) out.push(...collectDescendantStatuses(lane));
  }
  return out;
}

const PAR_RANK = "running queued awaiting_operator failed blocked unavailable cancelled completed replayed".split(" ");
const statusRank = (s: string) => (PAR_RANK.includes(s) ? PAR_RANK.indexOf(s) : 99);
function reconcileGroupStatuses(nodes: GraphNode[]): void {
  for (const node of nodes) {
    for (const lane of node.lanes) reconcileGroupStatuses(lane);
    if (node.kind !== "parallel" && node.kind !== "pipeline") continue;
    const all = node.lanes.flatMap((lane) => collectDescendantStatuses(lane));
    if (all.some((s) => s === "running" || s === "queued")) node.status = "running";
    else if (all.some((s) => s === "awaiting_operator")) node.status = "awaiting_operator";
    else if (node.status === undefined && all.length > 0) {
      const worst = ["failed", "unavailable", "cancelled"].find((s) => all.includes(s));
      if (worst) node.status = worst;
    }
  }
}

function project(input: ViewerOptions, dialogues?: Excerpt[]) {
  const evidence = readViewerEvidence(input);
  const { graph, attempts, status, runDir } = evidence;
  const allNodes = flattenGraph(graph.nodes);
  const agents = allNodes.filter((node) => node.kind === "agent");
  const groupsById = new Map(
    allNodes.filter((node) => node.kind === "parallel" || node.kind === "pipeline").map((node) => [node.id, node]),
  );
  const logical = new Map<string, LogicalCall>();
  const iterations = new Map<string, number>();
  for (const attempt of attempts) {
    const { evidenceRunId, record, callId, groupNodeId } = attempt;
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
      const groupNode = groupNodeId !== undefined ? groupsById.get(groupNodeId) : undefined;
      const candidates = (groupNode ? flattenGraph(groupNode.lanes.flat()) : agents).filter(
        (node) => node.kind === "agent" && node.evidenceRunId === evidenceRunId,
      );
      let node = matchStaticAgent(candidates, record);
      if (!node) {
        // Dynamic or ambiguous labels cannot safely be assigned to a static source line.
        node = {
          id: "observed-" + logical.size,
          kind: "agent",
          title: record.title ?? record.label ?? callId,
          badge: "Recorded call · source unknown",
          line: 0,
          endLine: 0,
          lanes: [],
          evidenceRunId,
        };
        graph.nodes.push(node);
      }
      call = { id, nodeId: node.id, evidenceRunId, slotKey, iteration, attempts: [] };
      logical.set(id, call);
    }
    call.attempts.push(presentAttempt(input, attempt, dialogues));
  }
  const calls = [...logical.values()];
  for (const node of flattenGraph(graph.nodes)) {
    const visits = calls.filter((call) => call.nodeId === node.id);
    const related = visits.map((c) => c.attempts.at(-1)!);
    const latest = related.find((a) => !a.terminal) ?? related.at(-1);
    if (!latest) continue;
    const limit = node.roundLimit;
    if (
      limit &&
      visits.length <= limit &&
      !evidence.incompleteJournal &&
      node.evidenceRunId === input.runId &&
      agents.every((other) => other === node || (other.label && other.label !== node.label)) &&
      related.every((a, i) => !a.groupId && (a.round === undefined || a.round === i + 1))
    ) {
      for (const [i, call] of visits.entries()) call.loop = { round: i + 1, limit };
    }
    if (related.length > 1 && latest.groupKind === "parallel") {
      const batch = related.filter((a) => (latest.groupId ? a.groupId === latest.groupId : a.groupKind === "parallel"));
      node.status = batch.reduce((b, a) => (statusRank(a.status) < statusRank(b) ? a.status : b), latest.status);
    } else node.status = latest.status;
    const decision = latest.choiceDecision;
    if (!decision) continue;
    for (const route of node.lanes.flat()) {
      if (route.kind !== "route" || route.title !== decision.value) continue;
      route.status = "completed";
      if (decision.source === "fallback") route.fallback = true;
    }
  }
  reconcileGroupStatuses(graph.nodes);
  const scene = layoutWorkflowGraph(evidence.sourceNodes ?? graph.nodes);
  const state: ViewerState = { graph, scene, status, runId: input.runId, calls };
  if (!evidence.incompleteJournal && !allNodes.some((n) => n.kind === "invokeWorkflow" || n.kind === "awaitOperator")) {
    const path = layoutRunScene(scene, calls);
    if (path) state.runScene = path;
  }
  if (!state.runScene) state.runOverview = layoutWorkflowGraph(graph.nodes, "run");
  if (evidence.outcome) state.outcome = evidence.outcome;
  return { runDir, state, watchDirs: evidence.watchDirs, authorizedRunIds: evidence.authorizedRunIds };
}

export function projectWorkflowRun(input: ViewerOptions): ViewerState {
  return project(input).state;
}

export function projectWorkflowRunForServer(
  input: ViewerOptions,
  terminal = false,
): {
  state: ViewerState;
  watchDirs: readonly string[];
  authorizedRunIds: ReadonlySet<string>;
} {
  const { state, watchDirs, authorizedRunIds } = project(input);
  // Both historical and live viewers receive one terminal event. Send
  // large workflow results there, once, separately from agent transcripts.
  if (!terminal && state.outcome && serializedBytes(state.outcome) > INLINE_RESULT_BYTES) {
    delete state.outcome;
    state.outcomeDeferred = true;
  }
  // Avoid repeating long text on every live update. Opening a call reads its
  // first user message and its verified answer through the transcript route.
  for (const call of state.calls) {
    for (const attempt of call.attempts) {
      if (attempt.requestText && Buffer.byteLength(attempt.requestText) > INLINE_REQUEST_BYTES) {
        delete attempt.requestText;
        attempt.requestDeferred = true;
      }
      const choice = attempt.choiceDecision;
      if (choice?.agentReason && Buffer.byteLength(choice.agentReason) > INLINE_RESULT_BYTES) {
        // The first transcript page already carries the verified answer for this exact attempt.
        attempt.choiceReasonDeferred = true;
        delete choice.agentReason;
      }
      if (attempt.resultText && Buffer.byteLength(attempt.resultText) > INLINE_RESULT_BYTES) {
        delete attempt.resultText;
        attempt.resultDeferred = true;
      }
    }
  }
  return { state, watchDirs, authorizedRunIds };
}

export function readAuthorizedWorkflowAttempt(input: ViewerOptions & { evidenceRunId: string; callId: string }) {
  const evidence = readViewerEvidence(input, "call");
  if (!evidence.authorizedRunIds.has(input.evidenceRunId)) return { authorized: false as const };
  const attempt = evidence.attempts.find((a) => a.evidenceRunId === input.evidenceRunId && a.callId === input.callId);
  return { authorized: true as const, attempt };
}

interface TranscriptPage {
  status: SessionTelemetry["status"];
  telemetry?: SessionTelemetry;
  requestText?: string;
  resultText?: string;
  items: DialogueItem[];
  nextCursor: number | null;
}

export function readAuthorizedWorkflowTranscript(
  input: ViewerOptions & { evidenceRunId: string; callId: string; cursor?: number; limit?: number },
) {
  const { cursor = 0, limit = 40 } = input;
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new RangeError("Invalid transcript page");
  const resolved = readAuthorizedWorkflowAttempt(input);
  if (!resolved.authorized) return { authorized: false as const };
  const { attempt } = resolved;
  if (!attempt)
    return {
      authorized: true as const,
      page: { status: "unavailable" as const, items: [] as DialogueItem[], nextCursor: null as number | null },
    };
  const { items, telemetry, requestText, trailingAssistantText } = readConversation(
    input.projectRoot,
    attempt,
    input.lookup,
  );
  // A literal skill block is split for the dialogue. Only then does the
  // transcript's first user text differ from the deferred request.
  const splitRequest =
    cursor === 0 &&
    requestText &&
    Buffer.byteLength(requestText) > INLINE_REQUEST_BYTES &&
    items.find((item) => item.kind === "user")?.text !== requestText;
  const answer = cursor === 0 ? resultFields(input.projectRoot, attempt, trailingAssistantText) : undefined;
  return {
    authorized: true as const,
    page: {
      status: telemetry.status,
      telemetry,
      ...(splitRequest ? { requestText } : {}),
      ...(answer?.resultText && Buffer.byteLength(answer.resultText) > INLINE_RESULT_BYTES
        ? { resultText: answer.resultText }
        : {}),
      items: items.slice(cursor, cursor + limit),
      nextCursor: cursor + limit < items.length ? cursor + limit : null,
    },
  };
}

export function readWorkflowTranscript(
  input: ViewerOptions & { evidenceRunId: string; callId: string; cursor?: number; limit?: number },
): TranscriptPage {
  const read = readAuthorizedWorkflowTranscript(input);
  return read.authorized ? read.page : { status: "unavailable" as const, items: [], nextCursor: null };
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(embeddedJson(value));
}
function trimSurrogateTail(value: string, cut: number): number {
  return cut > 0 && value.charCodeAt(cut - 1) >= 0xd800 && value.charCodeAt(cut - 1) <= 0xdbff ? cut - 1 : cut;
}
function serializedDialogueBytes(state: ViewerState): number {
  const answersAndPrompts = state.calls.flatMap((call) =>
    call.attempts.map((attempt) => ({
      ...(attempt.resultText !== undefined ? { resultText: attempt.resultText } : {}),
      ...(attempt.requestText !== undefined ? { requestText: attempt.requestText } : {}),
    })),
  );
  return serializedBytes({ excerpts: state.excerpts ?? [], answersAndPrompts, outcome: state.outcome });
}
function compactDialogueItem(item: DialogueItem, size: number, includeExtras: boolean): DialogueItem {
  const meta: Partial<DialogueItem> = {
    ...(item.timestamp ? { timestamp: item.timestamp.slice(0, 40) } : {}),
    ...(item.toolCallId ? { toolCallId: item.toolCallId.slice(0, 80) } : {}),
    ...(item.toolName ? { toolName: item.toolName.slice(0, 60) } : {}),
    ...(item.toolSummary ? { toolSummary: item.toolSummary.slice(0, 140) } : {}),
    ...(item.isError ? { isError: true } : {}),
    ...(item.skillName ? { skillName: item.skillName.slice(0, 80) } : {}),
    ...(item.hidden ? { hidden: true } : {}),
  };
  const clip = (value: string) => {
    if (value.length <= size) return value;
    return value.slice(0, trimSurrogateTail(value, size)) + "…";
  };
  return {
    ...meta,
    kind: item.kind.slice(0, 80),
    text: clip(item.text),
    ...(includeExtras && item.diff ? { diff: clip(item.diff) } : {}),
    ...(includeExtras && item.skillBody ? { skillBody: clip(item.skillBody) } : {}),
  };
}
function fitExcerpt(excerpt: Excerpt, budget: number): Excerpt | undefined {
  if (budget <= 0 || !excerpt.items.length) return undefined;
  if (serializedBytes(excerpt) <= budget) return excerpt;
  const items = excerpt.items;
  const firstUser = items.findIndex((item) => item.kind === "user");
  const last = items.map((item) => item.kind === "assistant" || item.kind === "recorded answer").lastIndexOf(true);
  const tailIndex = last < 0 ? items.length - 1 : last;
  const priority = new Set([firstUser >= 0 ? firstUser : 0, tailIndex]);
  // Bound item count as well as text. Retain both ends before adding middle turns.
  const candidateSets: DialogueItem[][] = [
    items.filter((_, i) => priority.has(i) || i < Math.floor(budget / 256)),
    [items[tailIndex]!],
  ];
  for (const selected of candidateSets) {
    for (const includeExtras of [true, false]) {
      let lo = 0;
      let hi = Math.min(budget, Math.max(0, ...selected.map((item) => item.text.length)));
      let best: Excerpt | undefined;
      while (lo <= hi) {
        const size = Math.floor((lo + hi) / 2);
        const candidate: Excerpt = {
          ...excerpt,
          items: selected.map((item) => compactDialogueItem(item, size, includeExtras)),
        };
        if (serializedBytes(candidate) <= budget) {
          best = candidate;
          lo = size + 1;
        } else hi = size - 1;
      }
      if (best) return best;
    }
  }
  return undefined;
}
// Never trade away an agent's task or outcome for transcript history. If
// those alone exceed the target, keep them intact and omit the extra activity.
function fitDialogueBudget(state: ViewerState, dialogues: Excerpt[]): void {
  state.excerpts = [];
  if (!dialogues.length) return;
  const excerptBudget = DIALOGUE_BUDGET_BYTES - serializedDialogueBytes(state);
  if (excerptBudget <= 0) {
    state.truncated = true;
    return;
  }
  const indexed = dialogues
    .map((dialogue, index) => ({ dialogue, index, cost: serializedBytes(dialogue) }))
    .sort((a, b) => a.cost - b.cost);
  if (indexed.reduce((total, entry) => total + entry.cost, indexed.length - 1) <= excerptBudget) {
    state.excerpts = dialogues;
    return;
  }
  const fittedByIndex = new Map<number, Excerpt>();
  let remaining = excerptBudget;
  for (let i = 0; i < indexed.length; i += 1) {
    const { dialogue, index } = indexed[i]!;
    const share = Math.floor(remaining / (indexed.length - i)) - 1;
    const fitted = fitExcerpt(dialogue, share);
    if (fitted !== dialogue) state.truncated = true;
    if (fitted) {
      fittedByIndex.set(index, fitted);
      remaining = Math.max(0, remaining - (serializedBytes(fitted) + 1));
    }
  }
  state.excerpts = dialogues.flatMap((_, index) => {
    const entry = fittedByIndex.get(index);
    return entry ? [entry] : [];
  });
  while (state.excerpts.length > 0 && serializedDialogueBytes(state) > DIALOGUE_BUDGET_BYTES) {
    state.excerpts.pop();
    state.truncated = true;
  }
}

export function projectWorkflowRunWithExcerpts(input: ViewerOptions): {
  runDir: string;
  state: ViewerState;
  watchDirs: readonly string[];
  authorizedRunIds: ReadonlySet<string>;
} {
  const dialogues: Excerpt[] = [];
  const projected = project(input, dialogues);
  fitDialogueBudget(projected.state, dialogues);
  return projected;
}

export function writeWorkflowRunSnapshotHtml(input: ViewerOptions): string {
  const { runDir, state } = projectWorkflowRunWithExcerpts(input);
  if (state.status === "running") state.status = "running / initial snapshot";
  const file = workflowRunViewerHtmlPath(runDir);
  replaceWorkflowRunFileAtomically(runDir, file, renderWorkflowDocument(state));
  return file;
}
