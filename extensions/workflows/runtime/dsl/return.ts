import type { AgentFailureCause, AgentResponseAcceptance } from "../../../_shared/agent-runtime/agent-runner.js";
import type { ReadOnlyAgentCustomTool } from "../../../_shared/agent-runtime/agent-read-only-policy.js";
import type { AgentTurnContext, BeforeToolCallContext } from "@earendil-works/pi-agent-core";

/** Choice is still v3. The policy revision changes canonical replay identity independently
 * of the v4 JSON contract and the retired native format. */
export type WorkflowReturnContract =
  WorkflowChoiceReturnContract | import("../structured-results/schema.js").WorkflowStructuredContract;

export const WORKFLOW_RETURN_CONTRACT_VERSION = 3 as const;

/**
 * Same-session correction turns the runtime allows after the first submission.
 *
 * One, and deliberately visible rather than implicit: a correction turn reuses the
 * evidence the child already has, so it is not a second generation of the work. Zero
 * would mean a single mistyped argument throws away a completed child; more than one
 * would be a hidden loop. There is no author override: the package owns this bound.
 */
export const DEFAULT_WORKFLOW_RETURN_CLARIFICATIONS = 1;

export interface WorkflowChoiceReturnContract {
  version: typeof WORKFLOW_RETURN_CONTRACT_VERSION;
  policyRevision: 2;
  choices: readonly string[];
  /** Submissions this contract accepts, counting the first. Always the package default. */
  maxAttempts: number;
}

export function normalizeWorkflowReturnContract(input: { choices: readonly string[] }): WorkflowChoiceReturnContract {
  const extra = Object.keys(input).filter((key) => key !== "choices");
  if (extra.length > 0)
    throw new Error(`a workflow return contract carries only choices; unsupported field(s): ${extra.join(", ")}`);
  const { choices } = input;
  if (!Array.isArray(choices) || choices.some((choice) => typeof choice !== "string" || choice.trim() === ""))
    throw new Error("a workflow return contract requires an array of non-empty choice strings");
  return Object.freeze({
    version: WORKFLOW_RETURN_CONTRACT_VERSION,
    policyRevision: 2,
    choices: Object.freeze([...choices]),
    maxAttempts: DEFAULT_WORKFLOW_RETURN_CLARIFICATIONS + 1,
  });
}

/** How many same-session correction turns this contract allows after the first submission. */
export function workflowReturnClarificationTurns(contract: WorkflowChoiceReturnContract): number {
  return contract.maxAttempts - 1;
}

/** Exact membership: one declared string, nothing else — no array, object or free text. */
export function workflowReturnValueError(value: unknown, contract: WorkflowChoiceReturnContract): string | undefined {
  if (typeof value !== "string") return `value must be one exact declared string, not ${describeValueType(value)}`;
  if (!contract.choices.includes(value)) return `value must exactly match one of ${JSON.stringify(contract.choices)}`;
  return undefined;
}

function describeValueType(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  if (value === null) return "null";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** V3 includes the original value-only instructions in its replay key. Only the agent sees the current wording. */
export function workflowReturnInstructions(
  contract: WorkflowChoiceReturnContract,
  purpose: "agent" | "v3-replay" = "agent",
): string {
  const clarifications = workflowReturnClarificationTurns(contract);
  const examples = contract.choices.map((choice) => JSON.stringify({ value: choice })).join(" or ");
  const legacy = purpose === "v3-replay";
  return (
    "Return your choice using workflow_return({ value: ... }), not by formatting a final message. " +
    `value must be exactly one of these declared strings: ${contract.choices.map((choice) => JSON.stringify(choice)).join(", ")}. ` +
    (legacy ? `Valid tool arguments are ${examples}; ` : `Examples without a reason are ${examples}; `) +
    "these argument shapes do not recommend a branch, so select the member supported by your evidence. " +
    (legacy
      ? "Do not wrap the choice in an object, list, explanation, prefix or Markdown. "
      : "For any choice you may include reason alongside value. Use workflow_return({ value, reason }) " +
        "with a brief, nonblank public explanation of the outcome. Keep value itself an exact member. ") +
    `After the first submission you get ${String(clarifications)} same-session correction turn(s) to fix the form of the choice. ` +
    "Finish all work first. Submit workflow_return alone. It ends the turn. If asked to correct the choice, " +
    "use only workflow_return and do not repeat work."
  );
}

const CHOICE_REJECTIONS = [
  "missing-return",
  "invalid-arguments",
  "nonmember",
  "mixed-tools",
  "work-during-repair",
] as const;
export interface ChoiceRejection {
  attempt: number;
  reason: (typeof CHOICE_REJECTIONS)[number];
}

export function isChoiceRejection(input: unknown): input is ChoiceRejection {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const keys = Object.keys(input);
  if (keys.length !== 2 || !keys.includes("attempt") || !keys.includes("reason")) return false;
  const { attempt, reason } = input as ChoiceRejection;
  return (attempt === 1 || attempt === 2) && CHOICE_REJECTIONS.includes(reason);
}

type Inspection = ReturnType<AgentResponseAcceptance["inspect"]>;
const end = { action: "end" } as const;

export function isChoiceReason(input: unknown): input is string {
  return typeof input === "string" && input.trim() !== "";
}

/** The tool takes a member and, optionally, a public explanation alongside it. */
export function isChoiceSubmission(input: unknown): input is { value: unknown; reason?: string } {
  return (
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.hasOwn(input, "value") &&
    Object.keys(input).every((key) => key === "value" || key === "reason") &&
    (!("reason" in input) || (Object.hasOwn(input, "reason") && isChoiceReason(input.reason)))
  );
}

function toolCalls(message: AgentTurnContext["message"]) {
  return message.content.filter((block) => block.type === "toolCall");
}

/** One controller per child. Pi may reject arguments before invoking the tool, run siblings
 * in parallel and alter the result afterwards. Settle the entire assistant response once. */
export function createWorkflowReturnController(
  contract: WorkflowChoiceReturnContract,
  onReject?: (rejection: ChoiceRejection) => void,
): { tool: ReadOnlyAgentCustomTool; acceptance: AgentResponseAcceptance } {
  let phase: "research" | "repair" | "closed" = "research";
  let requests = 0;
  let attempts = 0;
  let pending = false;
  let decision: Inspection | undefined;
  let narrowTools: (() => void) | undefined;
  const correction =
    "Submit one exact declared string as value, without an object, list or explanatory text in value. " +
    "Omit reason or give a brief, nonblank public explanation in that separate field.";
  // Capture normalized choice inputs before inherited hooks can rewrite them in place.
  const executions = new Map<string, string>();
  let admission: string | undefined;
  function submittedBatch(calls: ReturnType<typeof toolCalls>) {
    return JSON.stringify(calls.map((c) => [c.id, c.name, c.name === "workflow_return" ? c.arguments : undefined]));
  }

  function fail(reason: string, failureCause: AgentFailureCause = "output-protocol-unknown") {
    phase = "closed";
    decision = { status: "failed", reason, failureCause };
    return end;
  }

  function reject(reason: ChoiceRejection["reason"], detail: string) {
    phase = "closed";
    try {
      onReject?.({ attempt: attempts, reason });
    } catch (err) {
      return fail(`Cannot record choice rejection: ${String(err)}`);
    }
    if (attempts >= contract.maxAttempts)
      return fail(`Output contract exhausted after ${attempts} attempts: ${detail}`, "output-contract-exhausted");
    narrowTools?.();
    decision = {
      status: "retry",
      prompt: `${detail}. Call workflow_return with the corrected choice only. Reuse your existing evidence; do not perform the task again. ${correction}`,
    };
    return end;
  }

  const tool: ReadOnlyAgentCustomTool = {
    name: "workflow_return",
    label: "Return workflow choice",
    description: workflowReturnInstructions(contract),
    parameters: {
      type: "object",
      properties: {
        value: {},
        reason: { type: "string", description: "Optional brief public explanation of the decision." },
      },
      required: ["value"],
      additionalProperties: false,
    },
    execute(id, input, signal) {
      if (signal.aborted || !pending || executions.has(id) || !isChoiceSubmission(input)) {
        fail("Unexpected workflow_return execution", signal.aborted ? "cancelled" : "output-protocol-unknown");
        return { content: [{ type: "text", text: "No choice accepted." }], isError: true, terminate: true };
      }
      const error = workflowReturnValueError(input.value, contract);
      executions.set(id, JSON.stringify(input));
      return error === undefined
        ? {
            content: [{ type: "text", text: "Choice submitted. Waiting for child completion." }],
            details: { accepted: true, attempts: attempts + 1 },
            terminate: true,
          }
        : {
            content: [{ type: "text", text: error + ". Correct workflow_return only. " + correction }],
            details: { accepted: false, attempts: attempts + 1 },
            isError: true,
            terminate: true,
          };
    },
  };

  function finish({ message, toolResults }: AgentTurnContext) {
    if (decision?.status === "failed") return end;
    if (!pending) return fail("Unexpected choice turn completion");
    pending = false;
    if (message.stopReason === "aborted") return fail("Choice cancelled", "cancelled");
    if (message.stopReason === "error") return fail(message.errorMessage ?? "Choice provider failed", "provider-error");
    if (message.stopReason === "length") return fail("Truncated choice response", "output-incomplete");
    if (message.stopReason !== "stop" && message.stopReason !== "toolUse") return fail("Unknown choice stop reason");
    const calls = toolCalls(message);
    if (admission !== undefined && admission !== submittedBatch(calls))
      return fail("Host changed the submitted batch", "output-refused");
    const returns = calls.filter((c) => c.name === tool.name);
    if (!returns.length && calls.length && phase === "research") {
      if (executions.size) return fail("Unexpected return outside the submitted batch");
      return;
    }
    attempts++;
    const results = new Map(toolResults.map((r) => [r.toolCallId, r]));
    if (
      results.size !== calls.length ||
      toolResults.length !== calls.length ||
      new Set(calls.map((c) => c.id)).size !== calls.length ||
      calls.some((c) => typeof c.id !== "string" || !c.id.trim() || results.get(c.id)?.toolName !== c.name)
    )
      return fail("Missing or ambiguous choice tool identity");
    if (!returns.length) {
      if (executions.size || toolResults.some((r) => r.isError !== true))
        return fail("Unexpected tool execution during choice correction");
      if (calls.length) return reject("work-during-repair", "Only workflow_return is available during correction");
      return reject("missing-return", "workflow_return was not called");
    }

    const first = returns[0]!.arguments;
    if (
      returns.length > 1 &&
      returns.some(
        (c) =>
          !isChoiceSubmission(c.arguments) ||
          !isChoiceSubmission(first) ||
          c.arguments.value !== first.value ||
          c.arguments.reason !== first.reason,
      )
    )
      return fail("Conflicting workflow_return proposals", "output-contract-conflict");
    if (returns.length !== calls.length) {
      if (executions.size || toolResults.some((r) => !r.isError)) return fail("Mixed choice batch was not blocked");
      return reject("mixed-tools", "Submit workflow_return without work tools");
    }
    if (!isChoiceSubmission(first)) {
      if (executions.size || toolResults.some((r) => r.isError !== true)) return fail("Malformed return was executed");
      return reject("invalid-arguments", "Provide only value and an optional nonblank string reason");
    }
    if (executions.size !== returns.length || returns.some((c) => !executions.has(c.id)))
      return fail("Return tool was refused or did not execute as requested", "output-refused");
    if (returns.some((c) => executions.get(c.id) !== JSON.stringify(c.arguments)))
      return fail("Host changed the submitted choice", "output-refused");
    const error = workflowReturnValueError(first.value, contract);
    // Pi turns a thrown result hook into an error too. Only our own intact rejection
    // can spend an attempt. Treat a missing or altered final disposition as a host failure.
    for (const result of toolResults) {
      const details = result.details;
      if (
        !details ||
        typeof details !== "object" ||
        !("accepted" in details) ||
        !("attempts" in details) ||
        details.accepted !== (error === undefined) ||
        details.attempts !== attempts ||
        result.isError !== (error !== undefined)
      )
        return fail("Return tool failed after submission", "output-refused");
    }
    if (error !== undefined) {
      return reject("nonmember", error);
    }

    // Keep value-only answers byte-compatible with existing v3 artifacts and replay entries.
    const answer = first.reason === undefined ? first.value : { value: first.value, reason: first.reason };
    decision = { status: "accepted", text: JSON.stringify(answer), attempts, toolName: tool.name };
    phase = "closed";
    return end;
  }

  const acceptance: AgentResponseAcceptance = {
    toolNames: [tool.name],
    bindToolRestriction(restrict) {
      narrowTools = restrict;
    },
    choiceTurn: {
      get repairing() {
        return phase === "repair";
      },
      denied() {
        fail("Tool execution denied by the host", "output-refused");
      },
      observationLost() {
        fail("Choice tool or admission hooks lost");
      },
      beforeRequest(_context, budget) {
        if (phase === "closed" || pending) {
          fail("Unexpected continuation after choice submission");
          throw new Error("Unexpected continuation after choice submission");
        }
        if (budget?.maxToolCalls !== undefined && budget.ledger.toolCalls >= budget.maxToolCalls) {
          fail("No tool calls remain to submit a choice", "tool-call-budget");
          throw new Error("No tool calls remain to submit a choice");
        }
        if (budget?.maxTurns !== undefined && requests >= budget.maxTurns) {
          fail("Choice exhausted the assistant turn budget", "assistant-turn-budget");
          throw new Error("Choice exhausted the assistant turn budget");
        }
        requests++;
        pending = true;
        admission = undefined;
        executions.clear();
      },
      beforeTool(context) {
        const { assistantMessage, toolCall } = context as BeforeToolCallContext;
        const batch = toolCalls(assistantMessage);
        admission ??= submittedBatch(batch);
        const submitting = batch.some((c) => c.name === tool.name);
        if (
          !pending ||
          phase === "closed" ||
          ((submitting || phase === "repair") && batch.some((c) => c.name !== tool.name))
        )
          return { block: true, reason: "Only workflow_return may run in a choice submission", terminate: true };
        if (toolCall.name === tool.name && !submitting) {
          fail("Return call missing from its batch");
          return { block: true, reason: "Invalid return batch", terminate: true };
        }
        // Pi may coerce optional fields (including null) before execution. Check the submitted arguments too.
        if (toolCall.name === tool.name && !isChoiceSubmission(toolCall.arguments))
          return { block: true, reason: correction, terminate: true };
        return undefined;
      },
      finishTurn(context) {
        return finish(context as AgentTurnContext);
      },
      openRepair() {
        if (decision?.status !== "retry") throw new Error("No choice repair requested");
        decision = undefined;
        phase = "repair";
      },
    },
    inspect() {
      return (
        decision ?? {
          status: "failed",
          reason: "Missing completed choice turn",
          failureCause: "output-protocol-unknown",
        }
      );
    },
  };
  return { tool, acceptance };
}
