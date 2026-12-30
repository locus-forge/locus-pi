import type { PrepareRequestContext } from "@earendil-works/pi-agent-core";
import { isRecord } from "../agent-live-store.js";
import {
  supportsObservedOutputVersion,
  type AgentExecutionLedger,
  type AgentTurnBudget,
  type AgentResponseAcceptance,
} from "./agent-output-contract.js";
import type { SdkAgentSessionLike } from "../agent-sdk-host.js";

const CHILD_BUDGET_PREVIOUS = Symbol("child-budget-previous-before-tool");

export class AgentObservedOutputError extends Error {
  readonly failureCause = "output-protocol-unknown" as const;
}

/** Bind actual tool-set readback/restriction and the selected output admission. */
export async function installAgentOutputAdmission(
  session: SdkAgentSessionLike,
  acceptance: AgentResponseAcceptance,
  hostVersion: string | undefined,
  budget: AgentTurnBudget,
): Promise<() => void> {
  const active = session.getActiveToolNames?.();
  if (
    session.setActiveToolsByName === undefined ||
    active === undefined ||
    acceptance.toolNames.some((name) => !active.includes(name))
  )
    throw new Error(
      acceptance.observedReturn !== undefined
        ? "output-contract-unavailable: structured v4 needs a registered return tool and host tool-set readback/restriction"
        : "Transport cannot carry a choice result: same-session output acceptance requires the return tool to be " +
            "registered on the child session plus host tool-set readback (getActiveToolNames) and restriction " +
            "(setActiveToolsByName). This host provides neither, and there is no text fallback. " +
            "Use a plain text call on this transport, or run the choice call on a host that supports it.",
    );
  acceptance.bindToolRestriction(() => restrictAgentOutputTools(session, acceptance));
  return installTurnHooks(session, acceptance, hostVersion, budget);
}

export function restrictAgentOutputTools(session: SdkAgentSessionLike, acceptance: AgentResponseAcceptance): void {
  session.setActiveToolsByName!([...acceptance.toolNames]);
  const names = session.getActiveToolNames!();
  if (names.length !== acceptance.toolNames.length || acceptance.toolNames.some((name) => !names.includes(name)))
    throw new Error("Child host did not enforce output-only tool restriction");
}

async function installTurnHooks(
  session: SdkAgentSessionLike,
  acceptance: AgentResponseAcceptance,
  hostVersion: string | undefined,
  budget: AgentTurnBudget,
): Promise<() => void> {
  const observer = acceptance.observedReturn;
  const port = observer ?? acceptance.choiceTurn;
  if (port === undefined) return () => {};
  const agent = session.agent;
  const model = session.model as { provider?: unknown; api?: unknown } | undefined;
  const hooks = ["finishTurn", "prepareRequest", "beforeToolCall"] as const;
  if (
    agent === undefined ||
    !hooks.every((key) => key in agent && (agent[key] === undefined || typeof agent[key] === "function")) ||
    typeof session.abort !== "function" ||
    typeof session.getActiveToolNames !== "function" ||
    typeof session.setActiveToolsByName !== "function"
  )
    throw new Error("output-contract-unavailable: Pi turn admission, tool control and cancellation are required");
  if (
    observer &&
    (!supportsObservedOutputVersion(hostVersion) ||
      !("onProviderStreamEvent" in agent) ||
      (agent.onProviderStreamEvent !== undefined && typeof agent.onProviderStreamEvent !== "function") ||
      model?.provider !== "openai-codex" ||
      model.api !== "openai-codex-responses")
  )
    throw new Error(
      "output-contract-unavailable: v4 requires Pi >=1.0.0, the openai-codex Responses route and actual raw/admission/cancellation capabilities",
    );
  // Pi keeps the executable tool list and the model-facing system declarations separately.
  // Request hooks can change either without changing the session's active-tool readback.
  const currentTools = acceptance.choiceTurn ? (await import("@earendil-works/pi-ai")).getCurrentTools : undefined;
  const active = session.getActiveToolNames();
  if (!Array.isArray(active) || !active.every((name) => typeof name === "string"))
    throw new Error("Host active-tool readback unavailable");
  const sameTools = (names: string[]): boolean => {
    const readback = session.getActiveToolNames!();
    return (
      Array.isArray(readback) && readback.length === names.length && names.every((name) => readback.includes(name))
    );
  };
  try {
    session.setActiveToolsByName([...acceptance.toolNames]);
    if (!sameTools([...acceptance.toolNames])) throw new Error("Host cannot restrict return tools");
  } finally {
    session.setActiveToolsByName(active);
  }
  if (!sameTools(active)) throw new Error("Host cannot restore original active tools");
  const previous = {
    raw: agent.onProviderStreamEvent,
    prepare: agent.prepareRequest,
    finish: agent.finishTurn,
    before: agent.beforeToolCall,
  };
  const restore = (): void => {
    if (observer) agent.onProviderStreamEvent = previous.raw;
    agent.prepareRequest = previous.prepare;
    agent.finishTurn = previous.finish;
    agent.beforeToolCall = previous.before;
  };
  const lost = (): never => {
    port.observationLost();
    throw new AgentObservedOutputError("Output hooks replaced or lost after dispatch");
  };
  const raw: NonNullable<typeof agent.onProviderStreamEvent> = async (event, model) => {
    // Caller sees original protocol before a previous callback can mutate the event.
    assertHooks();
    observer?.providerEvent(event, model);
    await previous.raw?.call(agent, event, model);
    assertHooks();
  };
  const prepare: NonNullable<typeof agent.prepareRequest> = async (context, signal) => {
    assertHooks();
    const inherited = await previous.prepare?.call(agent, context, signal);
    const effective = inherited === undefined ? context : { ...(context as object), ...(inherited as object) };
    if (acceptance.choiceTurn && currentTools) {
      assertHooks();
      const { context: request } = effective as PrepareRequestContext;
      const available = (names: string[]) =>
        acceptance.toolNames.every((name) => names.includes(name)) &&
        (!acceptance.choiceTurn?.repairing || names.length === acceptance.toolNames.length);
      if (
        !available(session.getActiveToolNames!()) ||
        !available(
          (request.tools ?? []).filter((tool) => typeof tool.execute === "function").map((tool) => tool.name),
        ) ||
        !available(currentTools(request.messages).map((tool) => tool.name))
      )
        lost();
    }
    port.beforeRequest(effective, budget);
    return inherited;
  };
  const before: NonNullable<typeof agent.beforeToolCall> = async (context, signal) => {
    assertHooks();
    const decision = port.beforeTool(context);
    if (decision?.block === true) return decision;
    try {
      const inherited = await previous.before?.call(agent, context, signal);
      assertHooks();
      if (inherited?.block) acceptance.choiceTurn?.denied();
      return inherited;
    } catch (error) {
      acceptance.choiceTurn?.denied();
      throw error;
    }
  };
  const finish: NonNullable<typeof agent.finishTurn> = async (context, signal) => {
    const inherited = await previous.finish?.call(agent, context, signal);
    assertHooks();
    return port.finishTurn(context) ?? inherited;
  };
  const assertHooks = (): void => {
    const actualBefore = agent.beforeToolCall as typeof agent.beforeToolCall & { [CHILD_BUDGET_PREVIOUS]?: unknown };
    if (
      (observer && agent.onProviderStreamEvent !== raw) ||
      agent.prepareRequest !== prepare ||
      agent.finishTurn !== finish ||
      (actualBefore !== before && actualBefore?.[CHILD_BUDGET_PREVIOUS] !== before)
    )
      lost();
  };
  try {
    if (observer) agent.onProviderStreamEvent = raw;
    agent.prepareRequest = prepare;
    agent.beforeToolCall = before;
    agent.finishTurn = finish;
    if (
      (observer && agent.onProviderStreamEvent !== raw) ||
      agent.prepareRequest !== prepare ||
      agent.beforeToolCall !== before ||
      agent.finishTurn !== finish
    )
      throw new Error("Host lifecycle hooks cannot be installed");
    await observer?.initialize();
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

export function installChildBudgetAdmission(
  session: SdkAgentSessionLike,
  ledger: AgentExecutionLedger,
  budget: {
    maxToolCalls?: number;
    maxAssistantTurns?: number;
    trackToolCalls?: boolean;
    onToolBudgetReached: () => void;
    onTurnBudgetReached: () => void;
  },
): () => void {
  const agent = session.agent;
  if (agent === undefined || typeof agent !== "object") return () => {};
  if (budget.maxToolCalls === undefined && budget.maxAssistantTurns === undefined && budget.trackToolCalls !== true)
    return () => {};
  const previousBeforeToolCall = agent.beforeToolCall;
  const previousShouldStop = agent.shouldStopAfterTurn;
  const maxToolCalls = budget.maxToolCalls;
  const maxAssistantTurns = budget.maxAssistantTurns;
  if (maxToolCalls !== undefined || budget.trackToolCalls === true) {
    agent.beforeToolCall = async (context, abortSignal) => {
      const inherited =
        typeof previousBeforeToolCall === "function"
          ? await previousBeforeToolCall.call(agent, context, abortSignal)
          : undefined;
      if (inherited?.block === true) return inherited;
      if (maxToolCalls !== undefined && ledger.admittedToolCalls >= maxToolCalls) {
        budget.onToolBudgetReached();
        return {
          block: true,
          reason:
            `Child agent reached its ${String(maxToolCalls)} tool-call budget; ` +
            "this call was refused before it ran. Everything already produced is kept.",
          terminate: true,
        };
      }
      ledger.admittedToolCalls += 1;
      return inherited;
    };
  }
  if (maxToolCalls !== undefined || budget.trackToolCalls === true)
    Object.defineProperty(agent.beforeToolCall, CHILD_BUDGET_PREVIOUS, { value: previousBeforeToolCall });
  if (maxAssistantTurns !== undefined) {
    agent.shouldStopAfterTurn = async (context, abortSignal) => {
      const inherited =
        typeof previousShouldStop === "function" ? await previousShouldStop.call(agent, context, abortSignal) : false;
      if (inherited === true) return true;
      if (ledger.assistantTurns < maxAssistantTurns) return false;
      // Only when the loop WOULD continue. A final turn with no tool results ends on its
      // own, and calling this a turn-budget stop there would turn an ordinary completion
      // into a failure.
      const results = isRecord(context) ? context.toolResults : undefined;
      if (!Array.isArray(results) || results.length === 0) return false;
      budget.onTurnBudgetReached();
      return true;
    };
  }
  return () => {
    if (maxToolCalls !== undefined || budget.trackToolCalls === true) agent.beforeToolCall = previousBeforeToolCall;
    if (maxAssistantTurns !== undefined) agent.shouldStopAfterTurn = previousShouldStop;
  };
}
