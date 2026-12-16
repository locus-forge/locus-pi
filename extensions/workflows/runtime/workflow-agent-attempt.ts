/**
 * workflow-agent-attempt.ts — ONE physical child execution inside a logical call.
 *
 * What a CHILD costs and leaves behind is owned here: the invocation charge, the `callId`
 * that names its transcript and result directories, the leaf-agent permit taken and
 * released around the runner, the deadline checks before and inside that permit, the
 * `agent_queued`/`agent_start`/`agent_end` trio, evidence adoption, and the three
 * terminal-by-throw records that stand in for an `agent_end` that never happens.
 *
 * No replay cursor and no ordinal. Which attempt this is, and whether another follows, is
 * the logical call's decision (`workflow-agent-call.ts`); this module is handed the position
 * it occupies and reports back a result rather than a retry.
 *
 * Pure host-agnostic execution: no fs / process / network. Part of the DSL core's
 * `node:fs`-free value closure that rule 7 of `scripts/check-extension-layers.ts` proves.
 */

import {
  defaultArtifactName,
  liveModelFromSelector,
  thrownAgentFailureCause,
  workflowAgentDisplayName,
  workflowAgentFailureCause,
  workflowExecutionIdentity,
  FUSION_INVOCATION_RESERVATION,
  WORKFLOW_SHAPED_TRANSPORT_REFUSAL,
  type AgentSchemaCheck,
  type PhysicalAgentAttempt,
  type PhysicalAgentAttemptInput,
  type WorkflowAgentRequest,
  type WorkflowAgentResult,
  type WorkflowAgentRunner,
} from "./workflow-agent-contract.js";
import { formatWorkflowBudgetStop, type WorkflowBudget } from "./workflow-budget.js";
import type { WorkflowSharedExecutionState } from "./workflow-execution-state.js";
import type { WorkflowAgentFailureCause, WorkflowJournalLine } from "./workflow-journal-format.js";
import { isChoiceRejection } from "./workflow-return.js";
import type { WorkflowArtifactPorts } from "./workflow-artifacts.js";

/** The narrow ports one physical attempt needs. Named capabilities, not a context bag. */
export interface WorkflowAgentAttemptDeps {
  readonly runId: string;
  readonly now: () => string;
  /** The runtime's one journal fan-out (mirror + sink + progress callback). */
  readonly emit: (line: WorkflowJournalLine, required?: boolean) => void;
  /** The injected agent-execution callback. This module never imports the SDK. */
  readonly agentRunner: WorkflowAgentRunner;
  /** The run's ONE counter, leaf-agent gate and deadline. */
  readonly sharedExecution: WorkflowSharedExecutionState;
  /** Branch phase when a branch is running, the run phase otherwise. */
  readonly currentPhase: () => string | undefined;
  /** Group correlation fields for any journal line emitted inside a group. */
  readonly activeGroupFields: () => Pick<WorkflowJournalLine, "groupId" | "groupKind" | "groupLabel">;
  /** Runs one budget check and journals the axis that stopped the run before it throws. */
  readonly journalBudgetStop: <T>(check: () => T, phase: string | undefined) => T;
  readonly artifactPorts?: WorkflowArtifactPorts | undefined;
  readonly replaySourceRunId?: string | undefined;
  readonly retainLogicalCallIdentity?: boolean;
}

/**
 * The execution evidence a post-child failure still owns.
 *
 * The two `error` lines that carry this are emitted after a result exists — either from
 * a fresh child or replay. Fresh results may hold real host readback; replayed results do
 * not. Project only facts the result actually carries, while the emitter persists the
 * separate request-owned capability declaration and replay origin.
 *
 * `modelRoleFallback` rides along because the bridge already gates it on the same
 * readback (`workflow-agent-bridge.ts`), so it is never a claim this line invents.
 */
function executedModelEvidence(
  result: Pick<
    WorkflowAgentResult,
    "model" | "modelRole" | "executedModel" | "modelRoleFallback" | "thinking" | "activeToolNames"
  >,
): Pick<
  WorkflowJournalLine,
  "model" | "modelRole" | "executedModel" | "modelRoleFallback" | "thinking" | "activeToolNames"
> {
  return {
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(result.modelRole === undefined ? {} : { modelRole: result.modelRole }),
    ...(result.executedModel !== undefined ? { executedModel: result.executedModel } : {}),
    ...(result.modelRoleFallback !== undefined ? { modelRoleFallback: result.modelRoleFallback } : {}),
    ...(result.thinking !== undefined ? { thinking: result.thinking } : {}),
    ...(result.activeToolNames !== undefined ? { activeToolNames: result.activeToolNames } : {}),
  };
}

/**
 * The per-call failure causes that mean "an explicit budget stopped this", mapped
 * to the axis an operator would recognise.
 *
 * Deliberately a closed table rather than a prefix match on the cause name: every
 * other cause here is a real failure — the provider broke, the host could not spawn,
 * the answer did not satisfy its contract — and calling one of those a budget stop
 * would hide it behind a reassuring word.
 */
const PER_CALL_BUDGET_STOPS: Readonly<Partial<Record<WorkflowAgentFailureCause, keyof WorkflowBudget>>> = Object.freeze(
  {
    "call-timeout": "timeoutMs",
    "host-turn-timeout": "timeoutMs",
    "tool-call-budget": "toolCalls",
    "assistant-turn-budget": "turns",
  },
);

export function createWorkflowAgentAttempt(
  deps: WorkflowAgentAttemptDeps,
): (input: PhysicalAgentAttemptInput) => Promise<PhysicalAgentAttempt> {
  const { runId, emit, agentRunner, sharedExecution } = deps;
  const nowFn = deps.now;
  const currentPhase = deps.currentPhase;
  const activeGroupFields = deps.activeGroupFields;
  const journalBudgetStop = deps.journalBudgetStop;
  const artifactPorts = deps.artifactPorts;
  const replaySourceRunId = deps.replaySourceRunId;

  // Discarded transport attempts still pay for an invocation and keep their own evidence.
  async function runPhysicalAgentAttempt(input: PhysicalAgentAttemptInput): Promise<PhysicalAgentAttempt> {
    const { permissionMode, workspaceMode, opts, checkSchema, replayedText, attempt, attempts } = input;
    // Typed replay needs logical admission identity even when async receipt reuse
    // reorders physical starts. Legacy single-attempt evidence remains unchanged.
    const attemptFields =
      attempts > 1 || deps.retainLogicalCallIdentity === true
        ? { attempt, attempts, logicalCallId: input.logicalCallId }
        : {};
    // Allocate evidence identity before queueing. The root owner charges a fresh
    // invocation atomically only after admission, immediately before the runner.
    const invocation = sharedExecution.createInvocation(
      replayedText === undefined ? "fresh" : "replayed",
      opts?.[FUSION_INVOCATION_RESERVATION],
    );
    const physicalInvocation = invocation.identity.sequence;
    // Refuse an already-expired attempt before it occupies a concurrency slot or
    // inflates the gate-owned peak. Fresh work checks again after any queue wait,
    // immediately before execution; a replay has no gate and this is its only check.
    journalBudgetStop(() => {
      sharedExecution.assertDeadline();
    }, currentPhase());
    const callId = `call-${String(physicalInvocation).padStart(4, "0")}`;
    // `callId` is deliberately absent from `canonicalAgentRequest`, so giving each physical
    // attempt its own identity leaves the logical call's replay key untouched.
    const req: WorkflowAgentRequest = { ...input.req, callId };
    const replayed = replayedText !== undefined;
    let rejections = 0;
    if (checkSchema && !replayed) {
      req.onChoiceRejection = (choiceRejection) => {
        if (!isChoiceRejection(choiceRejection) || choiceRejection.attempt !== rejections + 1)
          throw new Error("Invalid choice rejection sequence");
        emit(
          {
            ts: nowFn(),
            runId,
            callId,
            kind: "log",
            source: "runtime",
            message: "[workflow:choice-rejected]",
            choiceRejection: { attempt: choiceRejection.attempt, reason: choiceRejection.reason },
            ...(req.label === undefined ? {} : { label: req.label }),
            ...(req.phase === undefined ? {} : { phase: req.phase }),
            ...(req.itemPath === undefined ? {} : { itemPath: req.itemPath }),
            ...activeGroupFields(),
          },
          true,
        );
        rejections++;
      };
    }
    const requestedLiveModel = liveModelFromSelector(req.model);
    const emitAdmission = (kind: "agent_queued" | "agent_start"): void =>
      emit({
        ts: nowFn(),
        runId,
        kind,
        ...workflowExecutionIdentity(req),
        ...(replayed ? { replayed: true } : {}),
        ...(req.capabilityMode !== undefined ? { capabilityMode: req.capabilityMode } : {}),
        permissionMode,
        workspaceMode,
        ...(req.workspaceHandle !== undefined ? { workspaceHandle: req.workspaceHandle } : {}),
        ...activeGroupFields(),
        // Both facts, neither fabricated: `model` keeps its documented live-row display
        // meaning for existing readers, `requestedModel` says out loud that at this point
        // in the run the value is a request and nothing has executed yet.
        ...(requestedLiveModel?.model !== undefined ? { model: requestedLiveModel.model } : {}),
        ...(requestedLiveModel?.model !== undefined ? { requestedModel: requestedLiveModel.model } : {}),
        ...(req.modelRole !== undefined && req.model === undefined ? { modelRole: req.modelRole } : {}),
        ...(req.requireModelRole === true ? { requireModelRole: true } : {}),
        ...(requestedLiveModel?.thinking !== undefined ? { thinking: requestedLiveModel.thinking } : {}),
        ...(req.label !== undefined ? { label: req.label } : {}),
        ...(req.title !== undefined ? { title: req.title } : {}),
        ...(req.itemPath !== undefined ? { itemPath: req.itemPath } : {}),
        callId,
        ...attemptFields,
        ...(req.phase !== undefined ? { phase: req.phase } : {}),
        // Slot descriptor for round correlation (REQ-009); only labelled agents anchor a slot.
        ...(req.workflowSlot !== undefined ? { slotKey: req.workflowSlot.key } : {}),
      });
    emitAdmission(replayed ? "agent_start" : "agent_queued");
    let executionStartedAtMs = Date.now();
    let finalResult: WorkflowAgentResult;
    if (replayedText !== undefined) {
      // No child runs. The recorded answer is projected into the same result
      // shape a fresh child would produce, minus `usage` — a replayed call cost
      // nothing, and claiming otherwise would inflate the run budget.
      finalResult = {
        ok: true,
        status: "completed",
        summary: "Replayed from a recorded run.",
        text: replayedText,
        ...(input.replayedAcceptance === undefined ? {} : { outputAcceptance: input.replayedAcceptance }),
        diagnostics: [],
        ...workflowExecutionIdentity(req),
        permissionMode,
        workspaceMode,
        ...(req.label !== undefined ? { label: req.label } : {}),
        ...(req.title !== undefined ? { title: req.title } : {}),
        ...(req.itemPath !== undefined ? { itemPath: req.itemPath } : {}),
      };
    } else {
      try {
        finalResult = await invocation.run(async () => {
          executionStartedAtMs = Date.now();
          const startupEpoch = agentRunner.captureStartupEpoch?.();
          emitAdmission("agent_start");
          return agentRunner(
            req,
            (startup) =>
              emit({
                ts: startup.ts,
                runId,
                kind: "log",
                source: "runtime",
                callId,
                ...(req.label === undefined ? {} : { label: req.label }),
                ...(req.phase === undefined ? {} : { phase: req.phase }),
                ...(req.itemPath === undefined ? {} : { itemPath: req.itemPath }),
                ...activeGroupFields(),
                startup,
                message: `Agent startup ${startup.stage}: wall ${startup.wallMs.toFixed(1)} ms, CPU user ${startup.cpuUserMs.toFixed(1)} ms, system ${startup.cpuSystemMs.toFixed(1)} ms, event-loop max ${startup.eventLoopDelayMs.toFixed(1)} ms`,
              }),
            startupEpoch,
          );
        });
      } catch (err) {
        const durationMs = Date.now() - executionStartedAtMs;
        // A thrown transport failure never reaches an `agent_end`, so this IS the terminal
        // journal record of the call. Carrying the declared cause here is what makes
        // `sdk-unavailable` readable end to end without matching on the message.
        //
        const thrownCause = thrownAgentFailureCause(err);
        emit({
          ts: nowFn(),
          runId,
          kind: "error",
          ...workflowExecutionIdentity(req),
          callId,
          replayed: false,
          ...(req.capabilityMode !== undefined ? { capabilityMode: req.capabilityMode } : {}),
          ...attemptFields,
          ...(req.label !== undefined ? { label: req.label } : {}),
          ...(req.title !== undefined ? { title: req.title } : {}),
          ...(req.itemPath !== undefined ? { itemPath: req.itemPath } : {}),
          ...(req.phase !== undefined ? { phase: req.phase } : {}),
          ...(thrownCause !== undefined ? { failureCause: thrownCause } : {}),
          message: err instanceof Error ? err.message : String(err),
          durationMs,
        });
        journalBudgetStop(() => {
          throw err;
        }, currentPhase());
        throw err;
      }
    }
    // Fallback requires two recorded rejections from this physical child.
    if (
      checkSchema &&
      finalResult.failureCause === "output-contract-exhausted" &&
      rejections !== req.returnContract?.maxAttempts
    )
      finalResult = {
        ...finalResult,
        ok: false,
        status: "failed",
        failureCause: "output-protocol-unknown",
        summary: "Choice exhaustion lacks rejection evidence",
      };
    if (
      !replayed &&
      req.returnContract !== undefined &&
      finalResult.ok &&
      finalResult.status === "completed" &&
      (finalResult.outputAcceptance?.source !== "tool" ||
        finalResult.outputAcceptance.toolName !== "workflow_return" ||
        (checkSchema &&
          (finalResult.outputAcceptance.structuredReceipt !== undefined ||
            finalResult.outputAcceptance.contractVersion !== undefined ||
            finalResult.outputAcceptance.attempts !== rejections + 1 ||
            finalResult.outputAcceptance.attempts > req.returnContract.maxAttempts)))
    ) {
      finalResult = {
        ...finalResult,
        ok: false,
        status: "failed",
        failureCause: "output-contract-unavailable",
        summary: WORKFLOW_SHAPED_TRANSPORT_REFUSAL,
      };
    }
    if (opts?.sandbox !== undefined) {
      finalResult.diagnostics = finalResult.diagnostics ?? [];
      finalResult.diagnostics.push(
        "`sandbox` is deprecated; it remains a compatible alias — file isolation only, not a security boundary",
      );
    }
    if (
      finalResult.ok &&
      finalResult.status === "completed" &&
      (finalResult.text === undefined || finalResult.text.trim() === "")
    ) {
      finalResult = {
        ...finalResult,
        ok: false,
        status: "failed",
        // An empty answer is the clearest signal a stage is under-decomposed. Naming the
        // cause keeps it OUT of the transport class rather than leaving it unclassified.
        failureCause: "empty-answer",
        summary: "Agent result text is empty.",
        diagnostics: [...finalResult.diagnostics, "Agent result text is empty."],
      };
    }
    if (checkSchema && (!finalResult.ok || finalResult.status !== "completed") && finalResult.outputAcceptance) {
      const { outputAcceptance: _uncommitted, ...failure } = finalResult;
      finalResult = failure;
    }
    // NO answer-size gate. A complete answer the child already paid for is never refused
    // for its length: the runtime owns no output budget. The only consumer contract left is
    // a choice's membership, checked below from the accepted receipt.
    // Only a completed answer can have a choice verdict.
    const schemaCheck: AgentSchemaCheck | undefined =
      checkSchema !== undefined && finalResult.ok && finalResult.status === "completed"
        ? checkSchema(finalResult.text ?? "")
        : undefined;
    const durationMs = Date.now() - executionStartedAtMs;
    let artifactEvidence;
    try {
      artifactEvidence = artifactPorts?.recordAgentEvidence({
        callId,
        name: opts?.artifact ?? defaultArtifactName(req.label ?? workflowAgentDisplayName(req), callId),
        ...(req.phase !== undefined ? { stage: req.phase } : {}),
        ...(finalResult.text !== undefined ? { text: finalResult.text } : {}),
        replayed,
        ...(replayed && replaySourceRunId !== undefined ? { replaySourceRunId } : {}),
        ...(finalResult.childSessionId !== undefined ? { childSessionId: finalResult.childSessionId } : {}),
        ...(finalResult.childTrace?.path !== undefined ? { childTracePath: finalResult.childTrace.path } : {}),
        ...(finalResult.resultArtifact !== undefined ? { resultArtifactPath: finalResult.resultArtifact } : {}),
      });
    } catch (err) {
      // The other terminal-by-throw record of an attempt: evidence writing failed, so no
      // agent_end follows. It carries the attempt trio plus explicit replay origin. The
      // failure belongs to the store after an answer was available; host readback rides
      // along only when that answer came from a fresh result that carries it.
      emit({
        ts: nowFn(),
        runId,
        kind: "error",
        source: "runtime",
        ...workflowExecutionIdentity(req),
        callId,
        ...attemptFields,
        replayed,
        ...(req.label !== undefined ? { label: req.label } : {}),
        ...(req.title !== undefined ? { title: req.title } : {}),
        ...(req.itemPath !== undefined ? { itemPath: req.itemPath } : {}),
        ...(req.phase !== undefined ? { phase: req.phase } : {}),
        ...(req.capabilityMode !== undefined ? { capabilityMode: req.capabilityMode } : {}),
        // The call already HAD a classification when adoption failed — this record is the
        // only terminal line it gets, so dropping the cause here would turn a classified
        // timeout into an unclassified store error and leave the operator matching prose.
        ...(finalResult.status !== "completed" ? { failureCause: workflowAgentFailureCause(finalResult) } : {}),
        ...executedModelEvidence(finalResult),
        ...(finalResult.usage !== undefined ? { usage: finalResult.usage } : {}),
        message: err instanceof Error ? err.message : String(err),
        durationMs,
      });
      throw err;
    }
    // One line, one wording, for every axis that actually stopped something. The
    // `agent_end` below already carries the machine-readable cause; this says in the
    // operator's words that a limit they set was reached, not that the child answered
    // badly — and that whatever the child had already produced is still stored.
    const stoppedAxis = PER_CALL_BUDGET_STOPS[workflowAgentFailureCause(finalResult)];
    if (finalResult.status !== "completed" && stoppedAxis !== undefined) {
      emit({
        ts: nowFn(),
        runId,
        kind: "log",
        source: "runtime",
        message: formatWorkflowBudgetStop(stoppedAxis, finalResult.summary),
        ...(req.phase !== undefined ? { phase: req.phase } : {}),
      });
    }
    const terminal: WorkflowJournalLine = {
      ts: nowFn(),
      runId,
      kind: "agent_end",
      ...workflowExecutionIdentity(req),
      callId,
      ...attemptFields,
      replayed,
      ...(finalResult.readOnly !== undefined ? { readOnly: finalResult.readOnly } : {}),
      ...(finalResult.displayName !== undefined ? { displayName: finalResult.displayName } : {}),
      ...(req.capabilityMode !== undefined ? { capabilityMode: req.capabilityMode } : {}),
      ...(finalResult.activeToolNames !== undefined ? { activeToolNames: finalResult.activeToolNames } : {}),
      status: finalResult.status,
      ...(finalResult.status !== "completed" ? { message: finalResult.summary } : {}),
      // Machine-readable cause on every non-completed call, so a reader never has to
      // match on `summary` prose to tell a timeout from a cancellation.
      ...(finalResult.status !== "completed" ? { failureCause: workflowAgentFailureCause(finalResult) } : {}),
      // Choice verdict for THIS attempt; absent on every call that declared no choice.
      ...(schemaCheck !== undefined ? { schemaValidation: schemaCheck.validation } : {}),
      ...(finalResult.outputAcceptance === undefined
        ? {}
        : {
            outputAcceptance: {
              attempts: finalResult.outputAcceptance.attempts,
              ...(finalResult.outputAcceptance.source === "native"
                ? { source: "native" as const, contractVersion: 5 as const }
                : {
                    source: "tool" as const,
                    toolName: finalResult.outputAcceptance.toolName,
                    ...(finalResult.outputAcceptance.structuredReceipt === undefined
                      ? {}
                      : { contractVersion: 4 as const }),
                  }),
            },
          }),
      permissionMode: finalResult.permissionMode ?? permissionMode,
      workspaceMode: finalResult.workspaceMode ?? workspaceMode,
      ...activeGroupFields(),
      ...(finalResult.model !== undefined ? { model: finalResult.model } : {}),
      // The two model facts this line can honestly carry: what the host said the child
      // ran on, and — when a declared tier had nothing assigned — that it degraded.
      ...(finalResult.modelRole === undefined ? {} : { modelRole: finalResult.modelRole }),
      ...(finalResult.executedModel !== undefined ? { executedModel: finalResult.executedModel } : {}),
      ...(finalResult.modelRoleFallback !== undefined ? { modelRoleFallback: finalResult.modelRoleFallback } : {}),
      ...(finalResult.thinking !== undefined ? { thinking: finalResult.thinking } : {}),
      ...(finalResult.evidence !== undefined ? { evidence: finalResult.evidence } : {}),
      ...(finalResult.evidence?.warnings !== undefined && finalResult.evidence.warnings.length > 0
        ? { evidenceWarnings: finalResult.evidence.warnings }
        : {}),
      ...(finalResult.childSessionId !== undefined ? { childSessionId: finalResult.childSessionId } : {}),
      ...(finalResult.childTrace !== undefined ? { childTrace: finalResult.childTrace } : {}),
      ...(finalResult.resultArtifact !== undefined ? { resultArtifact: finalResult.resultArtifact } : {}),
      ...(artifactEvidence?.answer !== undefined ? { answerArtifact: artifactEvidence.answer } : {}),
      ...(artifactEvidence?.transcript !== undefined ? { transcriptArtifact: artifactEvidence.transcript } : {}),
      ...(artifactEvidence?.result !== undefined ? { resultEnvelopeArtifact: artifactEvidence.result } : {}),
      ...(req.workspaceHandle !== undefined ? { workspaceHandle: req.workspaceHandle } : {}),
      ...(req.label !== undefined ? { label: req.label } : {}),
      ...(req.title !== undefined ? { title: req.title } : {}),
      ...(req.itemPath !== undefined ? { itemPath: req.itemPath } : {}),
      ...(req.phase !== undefined ? { phase: req.phase } : {}),
      // Round record for the drill submenu (REQ-009): (slotKey,round,usage) from the bridge.
      // Absent on old journals ⇒ read side treats the run as no-rounds (submenu hidden).
      ...(finalResult.slotKey !== undefined ? { slotKey: finalResult.slotKey } : {}),
      ...(finalResult.round !== undefined ? { round: finalResult.round } : {}),
      ...(finalResult.usage !== undefined ? { usage: finalResult.usage } : {}),
      ...(finalResult.worktreePath !== undefined ? { worktreePath: finalResult.worktreePath } : {}),
      durationMs,
    };
    emit(terminal, checkSchema !== undefined);
    if (!finalResult.ok || finalResult.status !== "completed" || finalResult.text === undefined) {
      return { ok: false, result: finalResult, callId, replayed };
    }
    return {
      ok: true,
      text: finalResult.text,
      outcome: {
        text: finalResult.text,
        callId,
        replayed,
        ...(finalResult.outputAcceptance === undefined ? {} : { outputAcceptance: finalResult.outputAcceptance }),
        ...(schemaCheck !== undefined ? { schemaCheck } : {}),
      },
    };
  }

  return runPhysicalAgentAttempt;
}
