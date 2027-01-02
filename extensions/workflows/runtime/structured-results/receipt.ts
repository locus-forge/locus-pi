/** Immutable structured replay provenance, identities and cumulative ledger validation. */
import type {
  AgentStructuredReceipt,
  AgentExecutionLedger,
  AgentFailureCause,
} from "../../../_shared/agent-runtime/agent-runner.js";
import {
  immutableJSON,
  type WorkflowSchemaValidator,
  canonicalWorkflowJSON,
  WORKFLOW_RAW_OBSERVER_REVISION,
  type WorkflowStructuredContract,
  type WorkflowJSONValue,
} from "./schema.js";

export function verifyWorkflowStructuredReceipt(
  receipt: AgentStructuredReceipt,
  text: string,
  expected: {
    contract: WorkflowStructuredContract;
    limits: { maxTurns?: number | undefined; maxToolCalls?: number | undefined; timeoutMs?: number | undefined };
    sourceIdentity: string;
    prefixIdentity?: string | undefined;
    allowPrefixIdentityMatch?: boolean | undefined;
    inputIdentity: string;
  },
): AgentStructuredReceipt {
  const { contract, limits, sourceIdentity, inputIdentity } = expected;
  try {
    // Disk/caller input gets a detached immutable snapshot before either consumer sees it.
    receipt = immutableJSON(receipt) as unknown as AgentStructuredReceipt;
    if (receipt.version !== 4)
      throw new Error("Historical native v5 output cannot be replayed as a current tool result");
    const allowance = receipt.allowances;
    const spent = receipt.spent;
    if (
      allowance === undefined ||
      spent === undefined ||
      receipt.customValidation !== "absent" ||
      allowance.outputAttempts !== contract.maxAttempts ||
      allowance.assistantTurns !== (limits.maxTurns ?? "unbounded") ||
      allowance.toolCalls !== (limits.maxToolCalls ?? "unbounded") ||
      allowance.timeoutMs !== (limits.timeoutMs ?? "unbounded") ||
      !Number.isSafeInteger(spent.outputAttempts) ||
      spent.outputAttempts < 1 ||
      spent.outputAttempts > contract.maxAttempts ||
      !Number.isSafeInteger(spent.assistantTurns) ||
      spent.assistantTurns < 1 ||
      !Number.isSafeInteger(spent.toolCalls) ||
      spent.toolCalls < 1 ||
      typeof spent.elapsedMs !== "number" ||
      !Number.isFinite(spent.elapsedMs) ||
      spent.elapsedMs < 0 ||
      (limits.maxTurns !== undefined && spent.assistantTurns > limits.maxTurns) ||
      (limits.maxToolCalls !== undefined && spent.toolCalls > limits.maxToolCalls) ||
      (limits.timeoutMs !== undefined && spent.elapsedMs > limits.timeoutMs) ||
      !Array.isArray(receipt.rawTurns) ||
      receipt.rawTurns.length !== spent.assistantTurns
    )
      throw new Error("Invalid allowance/spent ledger");
    const responses = new Set<string>();
    const ids = new Set<string>();
    let counted = 0;
    let proposal: string | undefined;
    for (const turn of receipt.rawTurns) {
      if (
        turn.terminal !== "completed" ||
        typeof turn.responseId !== "string" ||
        turn.responseId === "" ||
        responses.has(turn.responseId) ||
        typeof turn.workTools !== "boolean" ||
        !Array.isArray(turn.calls)
      )
        throw new Error("Invalid raw terminal provenance");
      if (proposal !== undefined) throw new Error("Raw generation followed accepted output");
      responses.add(turn.responseId);
      const mixed = turn.workTools && turn.calls.length > 0;
      if (mixed) counted++;
      if (turn.calls.length === 0 && (!turn.workTools || counted > 0)) counted++;
      for (const call of turn.calls) {
        if (
          typeof call.callId !== "string" ||
          call.callId === "" ||
          ids.has(call.callId) ||
          typeof call.arguments !== "string"
        )
          throw new Error("Invalid raw call identity");
        ids.add(call.callId);
        if (mixed && call.validation !== "rejected") throw new Error("Mixed batch cannot supply accepted output");
        if (call.validation === "rejected" && proposal === undefined) {
          if (!mixed) counted++;
          continue;
        }
        const raw = JSON.parse(call.arguments) as unknown;
        if (
          raw === null ||
          typeof raw !== "object" ||
          Array.isArray(raw) ||
          Object.keys(raw).length !== 1 ||
          !Object.hasOwn(raw, "value")
        )
          throw new Error("Invalid accepted raw envelope");
        const canonical = canonicalWorkflowJSON((raw as { value: unknown }).value);
        if (call.validation === "accepted" && proposal === undefined) {
          proposal = canonical;
          counted++;
        } else if (call.validation !== "duplicate" || canonical !== proposal)
          throw new Error("Invalid accepted raw proposal sequence");
      }
    }
    if (proposal !== text || counted !== spent.outputAttempts) throw new Error("Raw proposal/ledger mismatch");
  } catch (error) {
    throw new Error(`replay-contract-failure: ${String(error)}`);
  }
  if (
    sourceIdentity === "unavailable" ||
    inputIdentity === "unavailable" ||
    receipt.inputIdentity !== inputIdentity ||
    receipt.version !== contract.version ||
    receipt.validation !== "accepted" ||
    (receipt.sourceIdentity !== sourceIdentity &&
      !(
        expected.allowPrefixIdentityMatch === true &&
        expected.prefixIdentity !== undefined &&
        receipt.prefixIdentity === expected.prefixIdentity
      )) ||
    canonicalWorkflowJSON(receipt.contract) !== canonicalWorkflowJSON(contract) ||
    receipt.observerRevision !== WORKFLOW_RAW_OBSERVER_REVISION
  )
    throw new Error("replay-contract-failure: structured receipt/source identity mismatch");
  return receipt;
}

export interface WorkflowStructuredRawTurn {
  workTools: boolean;
  responseId: string;
  terminal?: "completed";
  calls: Map<string, string>;
  items: Map<string, WorkflowRawToolIdentity>;
  rejectedBatch?: string;
}
/** The one serialized provenance projection. Runtime maps never escape into disk/journal values. */
export function createWorkflowStructuredReceipt(input: {
  contract: WorkflowStructuredContract;
  schemaSha256: string;
  sourceIdentity: string;
  prefixIdentity?: string | undefined;
  inputIdentity: string;
  value: WorkflowJSONValue;
  limits: { maxTurns?: number | undefined; maxToolCalls?: number | undefined; timeoutMs?: number | undefined };
  ledger: AgentExecutionLedger;
  attempts: number;
  elapsedMs: number;
  turns: readonly WorkflowStructuredRawTurn[];
  callValidation(callId: string): "accepted" | "rejected" | "duplicate";
}): AgentStructuredReceipt {
  return immutableJSON({
    version: input.contract.version,
    contract: input.contract,
    schemaSha256: input.schemaSha256,
    sourceIdentity: input.sourceIdentity,
    ...(input.prefixIdentity && { prefixIdentity: input.prefixIdentity }),
    inputIdentity: input.inputIdentity,
    observerRevision: WORKFLOW_RAW_OBSERVER_REVISION,
    value: input.value,
    allowances: {
      outputAttempts: input.contract.maxAttempts,
      assistantTurns: input.limits.maxTurns ?? "unbounded",
      toolCalls: input.limits.maxToolCalls ?? "unbounded",
      timeoutMs: input.limits.timeoutMs ?? "unbounded",
    },
    spent: {
      outputAttempts: input.attempts,
      assistantTurns: input.ledger.assistantTurns,
      toolCalls: input.ledger.admittedToolCalls,
      elapsedMs: input.elapsedMs,
    },
    rawTurns: input.turns.map((turn) => ({
      responseId: turn.responseId,
      terminal: turn.terminal!,
      workTools: turn.workTools,
      calls: [...turn.calls].map(([callId, args]) => ({
        callId,
        arguments: args,
        validation: input.callValidation(callId),
      })),
    })),
    validation: "accepted",
    customValidation: "absent",
  }) as unknown as AgentStructuredReceipt;
}

export function workflowStructuredSourceIdentities(identity?: {
  sha256: string;
  covered: boolean;
  inputSha256?: string;
}) {
  return {
    sourceIdentity:
      identity?.covered === true && /^[a-f0-9]{64}$/u.test(identity.sha256) ? identity.sha256 : "unavailable",
    inputIdentity:
      identity?.covered === true && /^[a-f0-9]{64}$/u.test(identity.inputSha256 ?? "")
        ? identity!.inputSha256!
        : "unavailable",
  };
}

/** Revalidation belongs beside persisted provenance checks, using the same canonical validator. */
export function revalidateWorkflowStructuredValue(
  receipt: AgentStructuredReceipt,
  text: string,
  schemaSha256: string,
  schema: WorkflowSchemaValidator,
): WorkflowJSONValue {
  try {
    const value = immutableJSON(receipt.value);
    if (
      receipt.schemaSha256 !== schemaSha256 ||
      text !== canonicalWorkflowJSON(value) ||
      schema.errors(value).length !== 0
    )
      throw new Error("structured value failed revalidation");
    return value;
  } catch (error) {
    throw new Error(`replay-contract-failure: ${String(error)}`);
  }
}

export interface WorkflowRawToolIdentity {
  name: string;
  callId: string;
  arguments?: string;
  done?: boolean;
}
/** Pure finalized-item proof; the controller applies the returned evidence to its current turn. */
export function verifyWorkflowRawToolItem(
  item: Record<string, unknown>,
  turn: WorkflowStructuredRawTurn,
  turns: readonly WorkflowStructuredRawTurn[],
  finalItem: boolean,
):
  | { identity: WorkflowRawToolIdentity; evidence: { arguments: string; done?: boolean } }
  | { reason: string; failureCause: AgentFailureCause } {
  const identity = typeof item.id === "string" ? turn.items.get(item.id) : undefined;
  if (
    identity === undefined ||
    identity.name !== item.name ||
    identity.callId !== item.call_id ||
    typeof item.arguments !== "string"
  )
    return {
      reason: "Finalized tool lacks matching observed identity/arguments",
      failureCause: "output-protocol-unknown",
    };
  if (
    turns.some((prior) =>
      [...prior.items].some(([id, call]) => call.callId === identity.callId && (prior !== turn || id !== item.id)),
    )
  )
    return { reason: "Call identity reused across raw responses", failureCause: "output-protocol-unknown" };
  if (finalItem && identity.done)
    return { reason: "Repeated raw tool item finalization", failureCause: "output-protocol-unknown" };
  if (identity.arguments !== undefined && identity.arguments !== item.arguments)
    return { reason: "Conflicting finalized tool arguments", failureCause: "output-contract-conflict" };
  return { identity, evidence: { arguments: item.arguments, ...(finalItem ? { done: true } : {}) } };
}
export function workflowRawRefusal(output: unknown): boolean {
  return (
    Array.isArray(output) &&
    output.some(
      (item) =>
        item?.type === "message" &&
        Array.isArray(item.content) &&
        item.content.some(
          (part: unknown) => part !== null && typeof part === "object" && "type" in part && part.type === "refusal",
        ),
    )
  );
}

/** A terminal frame confirms exactly the finalized tool items already observed. */
export function verifyWorkflowRawTerminal(
  output: unknown,
  observed: ReadonlyMap<string, WorkflowRawToolIdentity>,
): { reason: string; failureCause: AgentFailureCause } | undefined {
  const unknown = (reason: string) => ({ reason, failureCause: "output-protocol-unknown" as const });
  if (!Array.isArray(output)) return unknown("Raw terminal output unavailable");
  if (workflowRawRefusal(output))
    return { reason: "Provider refused structured output", failureCause: "output-refused" };
  const seen = new Set<string>();
  for (const entry of output) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry))
      return unknown("Malformed raw terminal output item");
    const item = entry as Record<string, unknown>;
    if (item.type === "function_call") {
      const identity = typeof item.id === "string" ? observed.get(item.id) : undefined;
      if (
        identity === undefined ||
        seen.has(item.id as string) ||
        identity.name !== item.name ||
        identity.callId !== item.call_id ||
        identity.arguments === undefined ||
        identity.arguments !== item.arguments
      )
        return unknown("Terminal tool does not match finalized raw evidence");
      seen.add(item.id as string);
    }
  }
  if (seen.size !== observed.size) return unknown("Terminal output omitted observed tool evidence");
  return undefined;
}
