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
  boundUtf8Text,
  readConversation,
  readVerifiedAnswer,
  type DialogueItem,
  type ViewerDisplayLookup,
} from "./sessions.js";
import { replaceWorkflowRunFileAtomically, workflowRunViewerHtmlPath } from "../runtime/workflow-run-layout.js";

const RESULT_TEXT_MAX_BYTES = 12 * 1024;
const REQUEST_TEXT_MAX_BYTES = 8 * 1024;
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
  attempts: ReturnType<typeof presentAttempt>[];
}
export interface ViewerState {
  graph: WorkflowGraph;
  scene: Scene;
  runScene?: Scene;
  runOverview?: Scene;
  returnedFailure?: RunEvidence["returnedFailure"];
  runId?: string;
  status: string;
  calls: LogicalCall[];
  excerpts?: Excerpt[];
  truncated?: boolean;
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

  const verifiedAnswer = readVerifiedAnswer(input.projectRoot, attempt);
  let resultFields: {
    resultText?: string;
    resultTruncated?: boolean;
    resultPartial?: boolean;
    resultUnavailable?: boolean;
  } = {};
  if (verifiedAnswer.status === "ready") {
    const bounded = boundUtf8Text(verifiedAnswer.text, RESULT_TEXT_MAX_BYTES);
    resultFields = {
      resultText: bounded.text,
      ...(bounded.truncated ? { resultTruncated: true } : {}),
    };
  } else if (verifiedAnswer.status === "unavailable") {
    resultFields = { resultUnavailable: true };
  } else if (status === "failed" && trailingAssistantText) {
    const bounded = boundUtf8Text(trailingAssistantText, RESULT_TEXT_MAX_BYTES);
    resultFields = {
      resultText: bounded.text,
      resultPartial: true,
      ...(bounded.truncated ? { resultTruncated: true } : {}),
    };
  }

  let requestFields: { requestText?: string; requestTruncated?: boolean } = {};
  if (requestText !== undefined) {
    const bounded = boundUtf8Text(requestText, REQUEST_TEXT_MAX_BYTES);
    requestFields = {
      requestText: bounded.text,
      ...(bounded.truncated ? { requestTruncated: true } : {}),
    };
  }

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
    ...resultFields,
    ...requestFields,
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

function reconcileGroupStatuses(nodes: GraphNode[]): void {
  for (const node of nodes) {
    for (const lane of node.lanes) reconcileGroupStatuses(lane);
    if (node.kind !== "parallel" && node.kind !== "pipeline") continue;
    const all = node.lanes.flatMap((lane) => collectDescendantStatuses(lane));
    if (all.some((s) => s === "running" || s === "queued")) {
      node.status = "running";
    } else if (all.some((s) => s === "awaiting_operator")) {
      node.status = "awaiting_operator";
    } else if (node.status === undefined && all.length > 0) {
      if (all.some((s) => s === "failed")) node.status = "failed";
      else if (all.some((s) => s === "unavailable")) node.status = "unavailable";
      else if (all.some((s) => s === "cancelled")) node.status = "cancelled";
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
    const latest = related.find((a) => !a.terminal) ?? related.at(-1);
    if (!latest) continue;
    node.status = latest.status;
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
  if (evidence.returnedFailure) state.returnedFailure = evidence.returnedFailure;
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

export function readAuthorizedWorkflowAttempt(input: ViewerOptions & { evidenceRunId: string; callId: string }) {
  const evidence = readViewerEvidence(input);
  if (!evidence.authorizedRunIds.has(input.evidenceRunId)) return { authorized: false as const };
  const attempt = evidence.attempts.find((a) => a.evidenceRunId === input.evidenceRunId && a.callId === input.callId);
  return { authorized: true as const, attempt };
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

const ELLIPSIS_SERIALIZED_BYTES = Buffer.byteLength(embeddedJson("…"));
function serializedBytes(value: unknown): number {
  return Buffer.byteLength(embeddedJson(value));
}
function trimSurrogateTail(value: string, cut: number): number {
  return cut > 0 && value.charCodeAt(cut - 1) >= 0xd800 && value.charCodeAt(cut - 1) <= 0xdbff ? cut - 1 : cut;
}
function boundEmbeddedString(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (serializedBytes(value) <= maxBytes) return { text: value, truncated: false };
  if (maxBytes < ELLIPSIS_SERIALIZED_BYTES) return { text: "", truncated: true };
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const cut = trimSurrogateTail(value, mid);
    if (serializedBytes(value.slice(0, cut) + "…") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  const cut = trimSurrogateTail(value, lo);
  return { text: value.slice(0, cut) + "…", truncated: true };
}
function serializedDialogueBytes(state: ViewerState): number {
  const answersAndPrompts = state.calls.flatMap((call) =>
    call.attempts.map((attempt) => ({
      ...(attempt.resultText !== undefined ? { resultText: attempt.resultText } : {}),
      ...(attempt.requestText !== undefined ? { requestText: attempt.requestText } : {}),
    })),
  );
  return serializedBytes({ excerpts: state.excerpts ?? [], answersAndPrompts });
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
function fitAttemptField(
  attempts: LogicalCall["attempts"],
  field: "resultText" | "requestText",
  flag: "resultTruncated" | "requestTruncated",
  budget: number,
  state: ViewerState,
): number {
  const overhead = field.length + 4;
  const entries = attempts
    .filter((attempt) => attempt[field] !== undefined)
    .map((attempt) => ({ attempt, cost: serializedBytes(attempt[field]!) + overhead }))
    .sort((a, b) => a.cost - b.cost);
  let remaining = Math.max(0, budget);
  for (let i = 0; i < entries.length; i += 1) {
    const { attempt, cost } = entries[i]!;
    const share = Math.floor(remaining / (entries.length - i));
    if (cost <= share) {
      remaining -= cost;
      continue;
    }
    const valueBudget = share - overhead;
    if (valueBudget < ELLIPSIS_SERIALIZED_BYTES) {
      delete attempt[field];
      attempt[flag] = true;
      state.truncated = true;
      continue;
    }
    const bounded = boundEmbeddedString(attempt[field]!, valueBudget);
    attempt[field] = bounded.text;
    attempt[flag] = true;
    state.truncated = true;
    remaining = Math.max(0, remaining - (serializedBytes(bounded.text) + overhead));
  }
  return remaining;
}
function fitDialogueBudget(state: ViewerState, dialogues: Excerpt[]): void {
  state.excerpts = dialogues;
  if (serializedDialogueBytes(state) <= DIALOGUE_BUDGET_BYTES) return;
  const attempts = state.calls.flatMap((call) => call.attempts);
  state.excerpts = [];
  const wrapperOverhead = serializedBytes({ excerpts: [], answersAndPrompts: attempts.map(() => ({})) });
  const netBudget = Math.max(0, DIALOGUE_BUDGET_BYTES - wrapperOverhead);
  const currentTextUsed = Math.max(0, serializedDialogueBytes(state) - wrapperOverhead);
  const targetTextBudget = dialogues.length === 0 ? netBudget : Math.min(currentTextUsed, Math.floor(netBudget * 0.45));
  if (currentTextUsed > targetTextBudget && attempts.length > 0) {
    const hasResult = attempts.some((a) => a.resultText !== undefined);
    const hasRequest = attempts.some((a) => a.requestText !== undefined);
    const resultShare = hasResult ? (hasRequest ? Math.floor(targetTextBudget * 0.65) : targetTextBudget) : 0;
    const requestShare = targetTextBudget - resultShare;
    const resultSurplus = fitAttemptField(attempts, "resultText", "resultTruncated", resultShare, state);
    fitAttemptField(attempts, "requestText", "requestTruncated", requestShare + resultSurplus, state);
  }
  const excerptBudget = Math.max(0, DIALOGUE_BUDGET_BYTES - serializedDialogueBytes(state));
  const indexed = dialogues
    .map((dialogue, index) => ({ dialogue, index, cost: serializedBytes(dialogue) }))
    .sort((a, b) => a.cost - b.cost);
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
  for (const field of ["requestText", "resultText"] as const) {
    const flag = field === "requestText" ? "requestTruncated" : "resultTruncated";
    for (let i = attempts.length - 1; i >= 0 && serializedDialogueBytes(state) > DIALOGUE_BUDGET_BYTES; i -= 1) {
      const attempt = attempts[i]!;
      if (attempt[field] === undefined) continue;
      delete attempt[field];
      attempt[flag] = true;
      state.truncated = true;
    }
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
