import path from "node:path";
import { readWorkflowRunJournalState } from "../../runtime/workflow-journal.js";
import type { WorkflowJournalLine } from "../../runtime/workflow-journal-format.js";
import { readWorkflowLaunchBinding } from "../../runtime/workflow-launch-binding.js";
import {
  projectWorkflowDisposition,
  readWorkflowRunResult,
  workflowResultFile,
  type WorkflowDispositionStatus,
} from "../../runtime/workflow-result.js";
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
import { readWorkflowRunScriptSnapshot } from "../../runtime/workflow-run-snapshot.js";
import { sha256WorkflowBytes } from "../../runtime/workflow-script-identity.js";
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
}
interface ChildLink {
  key: string;
  runId: string;
  sha: string;
  skipped: boolean;
}
export interface RunEvidence {
  graph: WorkflowGraph;
  runDir: string;
  status: string;
  attempts: AttemptEvidence[];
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
  for (const line of lines) {
    if (
      line.kind === "log" &&
      line.source === "runtime" &&
      line.message === "[workflow:choice]" &&
      line.choiceDecision !== undefined
    ) {
      const target = line.callId
        ? calls.get(line.callId)
        : line.label !== undefined
          ? [...calls.values()].filter((call) => call.record.label === line.label).at(-1)
          : undefined;
      if (target) target.record = { ...target.record, choiceDecision: line.choiceDecision };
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

function markProgress(nodes: GraphNode[], lines: WorkflowJournalLine[], settled: boolean) {
  const phases = lines.filter((l) => l.kind === "phase");
  const groups = nodes.filter((n) => n.kind === "parallel" || n.kind === "pipeline");
  const starts = lines.filter((l) => l.kind === "group_start");
  for (const n of nodes) {
    if (n.kind === "phase" && phases.some((p) => p.phase === n.title))
      n.status = !settled && phases.at(-1)?.phase === n.title ? "running" : "completed";
  }
  for (const [i, start] of starts.entries()) {
    const group = groups[i];
    if (!group || group.kind !== start.groupKind) continue;
    const end = lines.find((l) => l.kind === "group_end" && l.groupId === start.groupId);
    group.status = end?.status ?? (settled ? "unavailable" : "running");
  }
}

/** Only a runtime-authored parent association can admit a child. The request never
 * contributes a directory or artifact id. A skipped child must already be settled. */
export function readViewerEvidence(input: ViewerRun): RunEvidence {
  const { projectRoot, runId, settledStatus } = input;
  const runDir = resolveWorkflowRunDir(projectRoot, runId);
  const storageRootRunId = workflowStorageRootRunId(projectRoot, runId);
  const hasResult = workflowRunFileExists(runDir, workflowResultFile(runDir));
  const settled = hasResult || settledStatus !== undefined;
  const result = hasResult ? readWorkflowRunResult(projectRoot, runId, runDir) : null;
  const status =
    settledStatus ??
    (result?.ok !== undefined
      ? projectWorkflowDisposition({ ...result, ok: result.ok, result: result.result }).status
      : settled
        ? "unavailable"
        : "running");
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
  const attempts = physicalAttempts(runDir, lines, settled);
  for (const attempt of attempts) {
    if (!attempt.terminal)
      watchDirs.add(path.join(workflowRunArtifactsDir(runDir), "transcripts", attempt.callId, ".sessions"));
  }
  const nodes = flattenGraph(graph.nodes);
  for (const node of nodes) node.evidenceRunId = runId;
  markProgress(nodes, lines, settled);
  const invocations = nodes.filter((n) => n.kind === "invokeWorkflow");
  const links = lines.map(childLink).filter((link): link is ChildLink => !!link);
  const markUnavailable = (node: GraphNode) => {
    node.status = "unavailable";
    node.badge = "unavailable";
  };
  for (const link of links) {
    const keyed = invocations.filter((n) => n.key === link.key);
    const candidates = keyed.length ? keyed : invocations.filter((n) => !n.key);
    if (
      links.some((other) => other !== link && (other.key === link.key || other.runId === link.runId)) ||
      link.runId === runId ||
      candidates.length !== 1
    ) {
      for (const candidate of candidates) markUnavailable(candidate);
      continue;
    }
    const invocation = candidates[0]!;
    try {
      const childId = link.runId;
      const group = link.skipped ? workflowStorageRootRunId(projectRoot, childId) : storageRootRunId;
      const childDir = workflowRunDir(projectRoot, childId, { kind: "child", storageRootRunId: group });
      if (path.resolve(resolveWorkflowRunDir(projectRoot, childId)) !== path.resolve(childDir))
        throw new Error("Invalid child location");
      const childHasResult = workflowRunFileExists(childDir, workflowResultFile(childDir));
      const done = settled || link.skipped || childHasResult;
      const frozen = snapshot(projectRoot, childId, childDir, link.skipped || childHasResult, link);
      const child = extractWorkflowGraph(frozen.source, frozen.ref, 1, invocation.id + "-" + childId);
      const journal = readWorkflowRunJournalState(projectRoot, childId, childDir);
      const childNodes = flattenGraph(child.nodes);
      markProgress(childNodes, journal.lines, done);
      for (const node of childNodes) node.evidenceRunId = childId;
      const outcome = childHasResult ? readWorkflowRunResult(projectRoot, childId, childDir) : null;
      const childStatus = link.skipped
        ? "skipped"
        : outcome?.ok !== undefined
          ? projectWorkflowDisposition({ ...outcome, ok: outcome.ok, result: outcome.result }).status
          : done
            ? "unavailable"
            : "running";
      invocation.status = childStatus;
      invocation.badge = [link.key, childStatus, ...child.warnings].join(" · ");
      invocation.lanes.push(child.nodes);
      authorizedRunIds.add(childId);
      const childAttempts = physicalAttempts(childDir, journal.lines, done);
      attempts.push(...childAttempts);
      if (!done) {
        watchDirs.add(workflowRunRuntimeDir(childDir));
        for (const attempt of childAttempts) {
          if (!attempt.terminal)
            watchDirs.add(path.join(workflowRunArtifactsDir(childDir), "transcripts", attempt.callId, ".sessions"));
        }
      }
    } catch {
      markUnavailable(invocation);
    }
  }
  return { graph, runDir, status, attempts, authorizedRunIds, watchDirs: [...watchDirs] };
}
