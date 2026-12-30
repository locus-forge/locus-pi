import { formatWorkflowBudgetStop, WORKFLOW_BUDGET_AXES, type WorkflowBudget } from "../../runtime/dsl/budget.js";
import { sameWorkflowArtifactRef } from "../../runtime/records/artifact-format.js";
import { readWorkflowArtifactIndex, readWorkflowArtifactRecord } from "../../runtime/records/artifacts.js";
import { isRecord, type WorkflowJournalLine } from "../../runtime/records/journal-format.js";
import {
  classifyWorkflowReturnedFailure,
  isWorkflowResultDiagnostic,
  type WorkflowReturnedFailureKind,
  type WorkflowReturnedFailureStatus,
  type WorkflowRunResultEnvelope,
} from "../../runtime/records/result.js";

export interface ViewerOutcome {
  decision?: string;
  reason?: string;
  failure?: WorkflowReturnedFailureKind;
  returnedStatus?: WorkflowReturnedFailureStatus;
  partial?: true;
  executionError?: true;
  budgetStop?: keyof WorkflowBudget;
  structured?: true;
  text?: string;
  primary?: "unavailable" | { name: string; text: string } | { name: string; sameAsReturn: true };
}

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function terminalBudgetStop(lines: WorkflowJournalLine[], error: string | undefined) {
  if (error === undefined) return;
  const stops = WORKFLOW_BUDGET_AXES.filter((axis) => {
    if (axis === "concurrency") return false;
    const message = formatWorkflowBudgetStop(axis, error);
    return lines.some((line) => line.kind === "log" && line.source === "runtime" && line.message === message);
  });
  return stops.length === 1 ? stops[0] : undefined;
}

/** Keep the root return independent of all calls. A failed group can itself
 * produce an error envelope with ok:false. That is not an authored verdict. */
export function projectOutcome(
  result: WorkflowRunResultEnvelope,
  lines: WorkflowJournalLine[],
  status: string,
): ViewerOutcome {
  const value = result.result;
  const record = isRecord(value) ? value : undefined;
  const text = nonblank(value) ?? nonblank(record?.summary);
  const outcome: ViewerOutcome = {};
  if (status === "cancelled") {
    // Cancellation wins settlement, but a return captured before the
    // operator stopped the run may still be readable.
    if (text && record?.kind !== "workflow_group_failure") {
      outcome.text = text;
      if (record) outcome.structured = true;
    }
    return outcome;
  }
  if (isWorkflowResultDiagnostic(value)) return { executionError: true };
  if (result.error !== undefined || result.failureDiagnostic) {
    const budgetStop = terminalBudgetStop(lines, result.error);
    if (budgetStop) return { budgetStop };
    outcome.executionError = true;
    // Finalization can fail after the script returned. Keep saved prose
    // and runtime-confirmed returns, never a thrown group's diagnostics.
    if (
      record?.kind === "workflow_group_failure" ||
      (typeof value !== "string" && result.failureDiagnostic?.origin !== "runtime")
    )
      return outcome;
  }
  if (value != null && typeof value !== "string") outcome.structured = true;
  const failure = classifyWorkflowReturnedFailure(value);
  if (failure) outcome.failure = failure.kind;
  if (failure?.status) outcome.returnedStatus = failure.status;
  if (record?.partial === true) outcome.partial = true;
  const decision = nonblank(record?.decision);
  const reason = nonblank(record?.reason);
  if (decision) outcome.decision = decision;
  if (reason) outcome.reason = reason;
  if (text) outcome.text = text;
  return outcome;
}

/** Only the declared primary document is a report. A matching filename, a
 * supporting publication or the last agent's answer is insufficient. */
export function readPrimaryReport(
  projectRoot: string,
  runId: string,
  runDir: string,
  result: WorkflowRunResultEnvelope,
  text?: string,
): ViewerOutcome["primary"] {
  const index = readWorkflowArtifactIndex(projectRoot, runId, runDir);
  if (index.status === "missing") return;
  if (index.status !== "ready") return "unavailable";
  const outputs = index.index.artifacts.filter((record) => record.kind === "primary" || record.kind === "published");
  const primaries = outputs.filter((record) => record.kind === "primary");
  const primary = primaries[0];
  if (!primary) return;
  if (primaries.length !== 1) return "unavailable";
  // The envelope projects the newest published refs. An older primary
  // may legitimately fall before that window, but a conflict is unsafe.
  if (result.artifactRefs) {
    const refs = result.artifactRefs.filter((record) => record.artifactId === primary.artifactId);
    if (refs.length > 1 || (refs[0] && !sameWorkflowArtifactRef(refs[0], primary))) return "unavailable";
    if (!refs.length && outputs.indexOf(primary) >= (result.artifactRefsOmitted ?? 0)) return "unavailable";
  }
  const read = readWorkflowArtifactRecord(projectRoot, runId, primary.artifactId, runDir);
  if (
    read.status !== "ready" ||
    !sameWorkflowArtifactRef(read.record, primary) ||
    read.record.kind !== "primary" ||
    read.record.provenance !== "published" ||
    read.record.mediaType !== "text/markdown; charset=utf-8"
  )
    return "unavailable";
  const content = read.bytes.toString("utf8");
  if (!content.trim()) return "unavailable";
  return content === text ? { name: primary.name, sameAsReturn: true } : { name: primary.name, text: content };
}
