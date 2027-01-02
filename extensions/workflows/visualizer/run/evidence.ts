import path from "node:path";
import { readWorkflowRunJournalState } from "../../runtime/records/journal.js";
import type { WorkflowJournalLine } from "../../runtime/records/journal-format.js";
import { readWorkflowLaunchBinding } from "../../runtime/scripts/launch-binding.js";
import {
  projectWorkflowDisposition,
  readWorkflowRunResult,
  workflowResultFile,
  type WorkflowDispositionStatus,
} from "../../runtime/records/result.js";
import { projectOutcome, readPrimaryReport, type ViewerOutcome } from "./outcome.js";
import {
  assertWorkflowRunId,
  readWorkflowRunFile,
  resolveWorkflowRunDir,
  workflowRunArtifactsDir,
  workflowRunDir,
  workflowRunFileExists,
  workflowRunRuntimeDir,
  workflowRunRuntimeFile,
  workflowStorageRootRunId,
} from "../../runtime/workflow-run-layout.js";
import { readWorkflowRunScriptSnapshot } from "../../runtime/lifecycle/run-snapshot.js";
import { sha256WorkflowBytes } from "../../runtime/scripts/script-identity.js";
import { extractWorkflowGraph, flattenGraph, type GraphNode, type WorkflowGraph } from "../graph.js";

export interface ViewerRun {
  projectRoot: string;
  runId: string;
  /** Supply on settlement even if the runtime could not persist result.json. */
  settledStatus?: WorkflowDispositionStatus;
}
export interface AttemptEvidence {
  runDir: string;
  evidenceRunId: string;
  callId: string;
  startedAt: string;
  terminal: boolean;
  record: WorkflowJournalLine;
  groupNodeId?: string;
  startOrder?: number;
  endOrder?: number;
}
interface ChildLink {
  key: string;
  runId: string;
  sha: string;
  skipped: boolean;
}
export interface RunEvidence {
  sourceNodes?: GraphNode[];
  graph: WorkflowGraph;
  runDir: string;
  status: string;
  attempts: AttemptEvidence[];
  outcome?: ViewerOutcome;
  incompleteJournal?: boolean;
  authorizedRunIds: ReadonlySet<string>;
  watchDirs: readonly string[];
}

function childLink(line: WorkflowJournalLine): ChildLink | undefined {
  if (line.kind !== "log" || line.source !== "runtime") return;
  const match =
    /^\[workflow:child-(start|skip)\] key=("(?:[^"\\]|\\.)*") (runId|sourceRunId)=(\S+) childScriptSha256=([a-f0-9]{64})$/u.exec(
      line.message ?? "",
    );
  if (!match) return;
  const skipped = match[1] === "skip";
  if (skipped !== (match[3] === "sourceRunId")) return;
  try {
    return { key: JSON.parse(match[2]!), runId: assertWorkflowRunId(match[4]), sha: match[5]!, skipped };
  } catch {
    return;
  }
}

function physicalAttempts(runDir: string, lines: WorkflowJournalLine[], settled: boolean) {
  const calls = new Map<string, AttemptEvidence>();
  for (const [order, line] of lines.entries()) {
    if (
      line.kind === "log" &&
      line.source === "runtime" &&
      line.message === "[workflow:choice]" &&
      line.choiceDecision !== undefined
    ) {
      let target = line.callId ? calls.get(line.callId) : undefined;
      if (!line.callId && line.label !== undefined) {
        // Legacy choices lack call IDs. Multiple open candidates with the
        // same label (e.g. parallel branches) cannot be ordered by start.
        const candidates = [...calls.values()].filter((c) => c.record.label === line.label && !c.record.choiceDecision);
        if (candidates.length === 1) target = candidates[0];
      }
      if (target && (!line.label || !target.record.label || target.record.label === line.label))
        target.record = { ...target.record, choiceDecision: line.choiceDecision };
      continue;
    }
    const { callId, kind } = line;
    if (!callId || !["agent_queued", "agent_start", "agent_end", "error"].includes(kind)) continue;
    const previous = calls.get(callId);
    if (previous?.terminal) continue;
    const terminal = kind === "agent_end" || kind === "error";
    const record = { ...previous?.record, ...line };
    // Thinking at admission is only the requested level.
    if (terminal && line.thinking === undefined) delete record.thinking;
    calls.set(callId, {
      runDir,
      evidenceRunId: line.runId,
      callId,
      startOrder: previous?.startOrder ?? order,
      ...(terminal ? { endOrder: order } : {}),
      startedAt: kind === "agent_start" ? line.ts : (previous?.startedAt ?? line.ts),
      terminal,
      record,
    });
  }
  if (settled) {
    for (const call of calls.values()) {
      if (!call.terminal) {
        call.terminal = true;
        delete call.record.thinking;
      }
    }
  }
  return [...calls.values()];
}

function snapshot(projectRoot: string, runId: string, runDir: string, useResultSnapshot: boolean, child?: ChildLink) {
  if (useResultSnapshot) {
    const frozen = readWorkflowRunScriptSnapshot(projectRoot, runId, runDir);
    if (frozen.kind !== "ready" || (child && child.sha !== frozen.sha256)) throw new Error("Invalid settled snapshot");
    return { source: frozen.source, ref: frozen.target.ref };
  }
  const binding = child ? null : readWorkflowLaunchBinding(projectRoot, runId, runDir);
  const sha = child?.sha ?? binding?.scriptIdentity.scriptSha256;
  if (!sha) throw new Error("Missing admitted identity");
  const file = workflowRunRuntimeFile(runDir, `script-${sha}.workflow.mjs`);
  if (binding && path.resolve(binding.scriptIdentity.snapshotPath) !== path.resolve(file))
    throw new Error("Invalid binding");
  const bytes = readWorkflowRunFile(runDir, file);
  if (sha256WorkflowBytes(bytes) !== sha) throw new Error("Invalid live snapshot");
  return { source: bytes.toString("utf8"), ref: binding?.target.ref ?? child!.key };
}

function indexGroupTree(nodes: GraphNode[]) {
  const groupPhases = new Map<string, string | undefined>();
  const groupAncestors = new Map<string, GraphNode[]>();
  const walk = (list: GraphNode[], startPhase: string | undefined, stack: GraphNode[]) => {
    let phase = startPhase;
    for (const node of list) {
      if (node.kind === "phase") phase = node.title;
      groupAncestors.set(node.id, [...stack].reverse());
      if (node.kind === "parallel" || node.kind === "pipeline") groupPhases.set(node.id, phase);
      const nextStack = node.kind === "parallel" || node.kind === "pipeline" ? [...stack, node] : stack;
      for (const lane of node.lanes) walk(lane, phase, nextStack);
    }
  };
  walk(nodes, undefined, []);
  return { groupPhases, groupAncestors };
}

export function matchStaticAgent(agents: readonly GraphNode[], record: WorkflowJournalLine): GraphNode | undefined {
  const matches = agents.filter((node) => node.label === record.label);
  if (matches.length === 1) return matches[0];
  if (!record.title) return undefined;
  const byTitle = matches.filter((n) => n.title === record.title);
  return byTitle.length === 1 ? byTitle[0] : undefined;
}

function sameGroupKeys(staticKeys: unknown, runtimeKeys: readonly string[] | undefined): boolean {
  return (
    Array.isArray(staticKeys) &&
    runtimeKeys !== undefined &&
    staticKeys.length === runtimeKeys.length &&
    staticKeys.every((key, i) => String(key) === runtimeKeys[i])
  );
}

function markProgress(
  rootNodes: GraphNode[],
  lines: WorkflowJournalLine[],
  attempts: AttemptEvidence[],
  settled: boolean,
) {
  const nodes = flattenGraph(rootNodes);
  const phases = lines.filter((l) => l.kind === "phase");
  for (const n of nodes) {
    if (n.kind === "phase" && phases.some((p) => p.phase === n.title))
      n.status = !settled && phases.at(-1)?.phase === n.title ? "running" : "completed";
  }
  const groups = nodes.filter((n) => n.kind === "parallel" || n.kind === "pipeline");
  if (!groups.length) return;
  const agents = nodes.filter((n) => n.kind === "agent");
  const invocations = nodes.filter((n) => n.kind === "invokeWorkflow");
  const { groupPhases, groupAncestors } = indexGroupTree(rootNodes);
  const nodeByCallId = new Map<string, GraphNode>();
  for (const attempt of attempts) {
    const matched = matchStaticAgent(agents, attempt.record);
    if (matched) nodeByCallId.set(attempt.callId, matched);
  }
  interface GroupSpan {
    order: number;
    groupId: string;
    groupKind: "parallel" | "pipeline";
    groupKeys: readonly string[] | undefined;
    parentGroupId: string | undefined;
    phase: string | undefined;
    startIdx: number;
    endIdx: number;
    endLine: WorkflowJournalLine | undefined;
  }
  const usedEnds = new Set<number>();
  const spans: GroupSpan[] = [];
  const parentByRuntimeId = new Map<string, string>();
  let activePhase: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.kind === "phase" && line.phase && !line.groupId) activePhase = line.phase;
    if (line.kind !== "group_start" || !line.groupId || !line.groupKind) continue;
    if (line.parentGroupId) parentByRuntimeId.set(line.groupId, line.parentGroupId);
    let endIdx = lines.length;
    let endLine: WorkflowJournalLine | undefined;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j]!;
      if (candidate.kind === "group_end" && candidate.groupId === line.groupId && !usedEnds.has(j)) {
        usedEnds.add(j);
        endIdx = j;
        endLine = candidate;
        break;
      }
    }
    spans.push({
      order: spans.length,
      groupId: line.groupId,
      groupKind: line.groupKind,
      groupKeys: line.groupKeys,
      parentGroupId: line.parentGroupId,
      phase: line.phase ?? activePhase,
      startIdx: i,
      endIdx,
      endLine,
    });
  }
  const isWithinRuntimeGroup = (lineGroupId: string | undefined, targetGroupId: string): boolean => {
    if (lineGroupId === undefined) return true;
    let cur: string | undefined = lineGroupId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      if (cur === targetGroupId) return true;
      seen.add(cur);
      cur = parentByRuntimeId.get(cur);
    }
    return false;
  };
  const resolvedByOrder = new Map<number, GraphNode>();
  const ordered = [...spans].sort((a, b) => a.endIdx - a.startIdx - (b.endIdx - b.startIdx) || b.startIdx - a.startIdx);
  for (const span of ordered) {
    const descendants: GraphNode[] = [];
    const seenIds = new Set<string>();
    for (let i = span.startIdx + 1; i < span.endIdx; i += 1) {
      const line = lines[i]!;
      if (!isWithinRuntimeGroup(line.groupId, span.groupId)) continue;
      let matched: GraphNode | undefined;
      if (line.callId && ["agent_queued", "agent_start", "agent_end", "error"].includes(line.kind)) {
        matched = nodeByCallId.get(line.callId);
      } else {
        const link = childLink(line);
        if (link) {
          const byKey = invocations.filter((n) => n.key === link.key);
          if (byKey.length === 1) matched = byKey[0];
        }
      }
      if (matched && !seenIds.has(matched.id)) {
        seenIds.add(matched.id);
        descendants.push(matched);
      }
    }
    const nestedChildGroups = ordered
      .filter(
        (other) =>
          other !== span &&
          other.groupKind === span.groupKind &&
          (other.parentGroupId === span.groupId ||
            (other.parentGroupId === undefined && other.startIdx > span.startIdx && other.endIdx < span.endIdx)),
      )
      .map((other) => resolvedByOrder.get(other.order))
      .filter((g): g is GraphNode => g !== undefined);
    const ancestorLists = descendants
      .map((n) => (groupAncestors.get(n.id) ?? []).filter((g) => g.kind === span.groupKind))
      .filter((list) => list.length > 0);
    for (const childGroup of nestedChildGroups) {
      ancestorLists.push((groupAncestors.get(childGroup.id) ?? []).filter((g) => g.kind === span.groupKind));
    }
    let target: GraphNode | undefined;
    if (ancestorLists.length > 0) {
      let common = ancestorLists[0]!;
      for (const list of ancestorLists.slice(1)) {
        const allowed = new Set(list.map((g) => g.id));
        common = common.filter((g) => allowed.has(g.id));
      }
      if (common.length > 1 && span.groupKeys?.length) {
        const byKeys = common.filter((g) => sameGroupKeys(g.options?.keys, span.groupKeys));
        if (byKeys.length > 0) common = byKeys;
      }
      if (common.length > 0) target = common[0];
    } else {
      let candidates = groups.filter((g) => g.kind === span.groupKind);
      if (candidates.length > 1 && span.groupKeys?.length) {
        const byKeys = candidates.filter((g) => sameGroupKeys(g.options?.keys, span.groupKeys));
        if (byKeys.length > 0) candidates = byKeys;
      }
      if (candidates.length > 1 && span.phase !== undefined) {
        const byPhase = candidates.filter((g) => groupPhases.get(g.id) === span.phase);
        if (byPhase.length > 0) candidates = byPhase;
      }
      if (candidates.length === 1) target = candidates[0];
    }
    if (target) resolvedByOrder.set(span.order, target);
  }
  const occurrences = new Map<string, Array<{ active: boolean; status: string }>>();
  for (const span of spans) {
    const target = resolvedByOrder.get(span.order);
    if (!target) continue;
    const active = span.endLine === undefined && !settled;
    const status = span.endLine?.status ?? (settled ? "unavailable" : "running");
    occurrences.set(target.id, [...(occurrences.get(target.id) ?? []), { active, status }]);
  }
  for (const group of groups) {
    const history = occurrences.get(group.id);
    if (!history?.length) continue;
    const active = history.find((entry) => entry.active);
    group.status = active ? "running" : history.at(-1)!.status;
  }
  const resolvedByGroupId = new Map<string, GraphNode | null>();
  for (const span of spans) {
    const target = resolvedByOrder.get(span.order) ?? null;
    const prev = resolvedByGroupId.get(span.groupId);
    if (prev === undefined) resolvedByGroupId.set(span.groupId, target);
    else if (prev !== target) resolvedByGroupId.set(span.groupId, null);
  }
  // Independent calls may overlap a group. Only the journal can establish membership.
  for (const attempt of attempts) {
    const { groupId } = attempt.record;
    if (groupId === undefined) continue;
    const resolved = resolvedByGroupId.get(groupId);
    if (resolved) attempt.groupNodeId = resolved.id;
  }
}

const CHILD_STATUS_ORDER =
  "failed interrupted cancelled running awaiting_operator awaiting-operator unavailable unknown completed skipped".split(
    " ",
  );
const statusRank = (s: string) => (CHILD_STATUS_ORDER.includes(s) ? CHILD_STATUS_ORDER.indexOf(s) : 6);
const normRef = (v: string) => v.replaceAll("\\", "/").replace(/^\.\//u, "");
const childStem = (v: string) => path.posix.basename(normRef(v)).replace(/\.workflow\.mjs$/iu, "");
function matchChildCandidate(candidates: GraphNode[], ref?: string): GraphNode | undefined {
  if (!ref || candidates.some((n) => !n.child)) return undefined;
  const exact = candidates.filter((n) => normRef(n.child!) === normRef(ref));
  if (exact.length === 1) return exact[0];
  const stemHits = candidates.filter((n) => childStem(n.child!) === childStem(ref));
  const hit = stemHits.length === 1 ? stemHits[0] : undefined;
  return hit && !hit.options?.name && !hit.options?.packageName && !hit.options?.scriptPath ? hit : undefined;
}

/** Only a runtime-authored parent association can admit a child. The request never
 * contributes a directory or artifact id. A skipped child must already be settled. */
export function readViewerEvidence(input: ViewerRun, scope: "run" | "call" = "run"): RunEvidence {
  const { projectRoot, runId, settledStatus } = input;
  const runDir = resolveWorkflowRunDir(projectRoot, runId);
  const storageRootRunId = workflowStorageRootRunId(projectRoot, runId);
  const hasResult = workflowRunFileExists(runDir, workflowResultFile(runDir));
  const settled = hasResult || settledStatus !== undefined;
  const result = hasResult ? readWorkflowRunResult(projectRoot, runId, runDir) : null;
  const recordedStatus =
    result?.ok !== undefined && !result.runIdInvalid
      ? projectWorkflowDisposition({ ...result, ok: result.ok, result: result.result }).status
      : undefined;
  const status = settledStatus ?? recordedStatus ?? (settled ? "unavailable" : "running");
  const { lines, diagnostics } = readWorkflowRunJournalState(projectRoot, runId, runDir);
  const authorizedRunIds = new Set<string>([runId]);
  const watchDirs = new Set<string>([workflowRunRuntimeDir(runDir)]);
  let graph: WorkflowGraph;
  try {
    const frozen = snapshot(projectRoot, runId, runDir, hasResult);
    graph = extractWorkflowGraph(frozen.source, frozen.ref);
  } catch {
    graph = extractWorkflowGraph("", runId);
    graph.warnings = ["Workflow snapshot unavailable"];
    return { graph, status, runDir, attempts: [], authorizedRunIds, watchDirs: [...watchDirs] };
  }
  if (diagnostics.length) graph.warnings.push("Some journal records are unavailable");
  const watchSessions = (dir: string, list: AttemptEvidence[]) => {
    for (const a of list)
      if (!a.terminal) watchDirs.add(path.join(workflowRunArtifactsDir(dir), "transcripts", a.callId, ".sessions"));
  };
  const attempts = physicalAttempts(runDir, lines, settled);
  watchSessions(runDir, attempts);
  const nodes = flattenGraph(graph.nodes);
  for (const node of nodes) node.evidenceRunId = runId;
  markProgress(graph.nodes, lines, attempts, settled);
  const invocations = nodes.filter((n) => n.kind === "invokeWorkflow");
  const links = lines.map(childLink).filter((link): link is ChildLink => !!link);
  // A child selected by the journal is run evidence, not a declaration
  // in the parent snapshot. Retain the unexpanded invocation for Workflow.
  const sourceNodes = links.length ? structuredClone(graph.nodes) : undefined;
  const childStatuses = new Map<GraphNode, string[]>();
  const recordChildStatus = (node: GraphNode, next: string, singleBadge: string) => {
    const list = [...(childStatuses.get(node) ?? []), next];
    childStatuses.set(node, list);
    const worst = list.reduce((a, b) => (statusRank(b) < statusRank(a) ? b : a));
    node.status = worst;
    node.badge = list.every((s) => s === "unavailable")
      ? "unavailable"
      : list.length === 1
        ? singleBadge
        : worst === "completed" || worst === "skipped"
          ? `${list.length} children · ${worst}`
          : `${list.length} children · ${list.filter((s) => s === worst).length} ${worst}`;
  };
  const markUnavailable = (list: GraphNode[]) =>
    list.forEach((n) => recordChildStatus(n, "unavailable", "unavailable"));
  for (const link of links) {
    const keyed = invocations.filter((n) => n.key === link.key);
    const candidates = keyed.length ? keyed : invocations.filter((n) => !n.key);
    if (
      links.some((other) => other !== link && (other.key === link.key || other.runId === link.runId)) ||
      link.runId === runId ||
      !candidates.length
    ) {
      markUnavailable(candidates);
      continue;
    }
    let invocation = candidates.length === 1 ? candidates[0] : undefined;
    try {
      const childId = link.runId;
      const group = link.skipped ? workflowStorageRootRunId(projectRoot, childId) : storageRootRunId;
      const childDir = workflowRunDir(projectRoot, childId, { kind: "child", storageRootRunId: group });
      if (path.resolve(resolveWorkflowRunDir(projectRoot, childId)) !== path.resolve(childDir))
        throw new Error("Invalid child location");
      const childHasResult = workflowRunFileExists(childDir, workflowResultFile(childDir));
      const done = settled || link.skipped || childHasResult;
      const frozen = snapshot(projectRoot, childId, childDir, link.skipped || childHasResult, link);
      if (!invocation) {
        invocation =
          matchChildCandidate(candidates, link.skipped || childHasResult ? frozen.ref : undefined) ??
          matchChildCandidate(candidates, extractWorkflowGraph(frozen.source, "", 1, "").meta.name);
        if (!invocation) {
          markUnavailable(candidates);
          continue;
        }
      }
      const child = extractWorkflowGraph(frozen.source, frozen.ref, 1, invocation.id + "-" + childId);
      const journal = readWorkflowRunJournalState(projectRoot, childId, childDir);
      const childAttempts = physicalAttempts(childDir, journal.lines, done);
      markProgress(child.nodes, journal.lines, childAttempts, done);
      for (const node of flattenGraph(child.nodes)) node.evidenceRunId = childId;
      const outcome = childHasResult ? readWorkflowRunResult(projectRoot, childId, childDir) : null;
      const childStatus = link.skipped
        ? "skipped"
        : outcome?.ok !== undefined
          ? projectWorkflowDisposition({ ...outcome, ok: outcome.ok, result: outcome.result }).status
          : done
            ? "unavailable"
            : "running";
      recordChildStatus(invocation, childStatus, [link.key, childStatus, ...child.warnings].join(" · "));
      if (child.meta.description) invocation.description = child.meta.description;
      invocation.lanes.push(child.nodes);
      authorizedRunIds.add(childId);
      attempts.push(...childAttempts);
      if (!done) {
        watchDirs.add(workflowRunRuntimeDir(childDir));
        watchSessions(childDir, childAttempts);
      }
    } catch {
      markUnavailable(invocation ? [invocation] : candidates);
    }
  }
  // The settled snapshot above validates the root binding and envelope.
  let outcome: ViewerOutcome | undefined;
  if (scope === "run" && result?.runId === runId && recordedStatus === status && status !== "unknown") {
    outcome = projectOutcome(result, lines, status);
    const primary = readPrimaryReport(projectRoot, runId, runDir, result, outcome.text);
    if (primary) outcome.primary = primary;
  }
  return {
    graph,
    ...(sourceNodes ? { sourceNodes } : {}),
    runDir,
    status,
    attempts,
    authorizedRunIds,
    watchDirs: [...watchDirs],
    ...(outcome ? { outcome } : {}),
    incompleteJournal: diagnostics.length > 0,
  };
}
