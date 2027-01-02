import type { AgentFailureCause } from "../outcomes/agent-failure-cause.js";

export function supportsObservedOutputVersion(version: string | undefined): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:([-+]).*)?$/u.exec(version ?? "");
  if (!parts) return false;
  const major = Number(parts[1]);
  const minor = Number(parts[2]);
  if (major !== 1) return major > 1;
  if (minor !== 8) return minor > 8;
  return Number(parts[3]) > 0 || parts[4] !== "-";
}

/** Caller-owned output acceptance; the SDK host owns session lifecycle and cumulative budgets. */
export interface AgentResponseAcceptance {
  /** Strict raw-protocol acceptance requires actual host hooks before any dispatch. */
  observedReturn?: AgentObservedReturn;
  /** Provider-independent choice control. Only the SDK host can open a repair request. */
  choiceTurn?: AgentTurnControl & { readonly repairing: boolean; denied(): void; openRepair(): void };
  executionLedger?: AgentExecutionLedger;
  toolNames: readonly string[];
  bindToolRestriction(restrict: () => void): void;
  inspect():
    | {
        status: "accepted";
        text: string;
        attempts: number;
        toolName?: string;
        structuredReceipt?: AgentStructuredReceipt;
      }
    | { status: "retry"; prompt: string }
    | { status: "failed"; reason: string; failureCause?: AgentFailureCause };
}

export interface AgentExecutionLedger {
  toolCalls: number;
  admittedToolCalls: number;
  assistantTurns: number;
  toolNames: Set<string>;
  deadline?: number;
}
export interface AgentTurnBudget {
  maxTurns: number | undefined;
  maxToolCalls: number | undefined;
  ledger: AgentExecutionLedger;
}

/** Hooks common to normalized Pi turns and structured raw output. */
export interface AgentTurnControl {
  observationLost(): void;
  beforeRequest(context: unknown, budget?: AgentTurnBudget): void;
  beforeTool(context: unknown): { block?: boolean; reason?: string; terminate?: boolean } | undefined;
  finishTurn(context: unknown): { action: "end" } | undefined;
}
export interface AgentObservedReturn extends AgentTurnControl {
  initialize(): Promise<void>;
  providerEvent(event: unknown, model: unknown): void;
}
interface AgentStructuredReceiptBase {
  contract: unknown;
  schemaSha256: string;
  sourceIdentity: string | "unavailable";
  prefixIdentity?: string;
  inputIdentity: string | "unavailable";
  observerRevision: string;
  value: unknown;
  allowances: {
    outputAttempts: number;
    assistantTurns: number | "unbounded";
    toolCalls: number | "unbounded";
    timeoutMs: number | "unbounded";
  };
  spent: { outputAttempts: number; assistantTurns: number; toolCalls: number; elapsedMs: number };
  validation: "accepted";
  customValidation: "accepted" | "absent";
}

/** Historical v5 evidence only; current output uses the validated tool protocol. */
export interface AgentNativeRoute {
  provider: "openai";
  api: "openai-responses";
  baseUrl: string;
  model: string;
}
export interface AgentNativeMessage {
  messageId: string;
  text: string;
  phase?: string | null;
}
export interface AgentNativeTurn {
  responseId: string;
  terminal: "completed";
  workTools: boolean;
  payload: { wireRevision: string; wireSchemaSha256: string; route: AgentNativeRoute };
  output?: AgentNativeMessage;
  validation: "research" | "accepted" | "rejected";
}
export type AgentStructuredReceipt = AgentStructuredReceiptBase &
  (
    | {
        version: 4;
        rawTurns: readonly {
          responseId: string;
          terminal: "completed";
          workTools: boolean;
          calls: readonly { callId: string; arguments: string; validation: "accepted" | "rejected" | "duplicate" }[];
        }[];
      }
    | { version: 5; rawTurns: readonly AgentNativeTurn[] }
  );
export type AgentOutputAcceptance =
  | {
      source: "tool";
      contractVersion?: 4;
      attempts: number;
      toolName: string;
      structuredReceipt?: AgentStructuredReceipt;
    }
  | { source: "native"; contractVersion: 5; attempts: number; structuredReceipt?: AgentStructuredReceipt };

/** Only current tool acceptance can be newly projected at the SDK boundary. */
export function agentOutputAcceptance(
  accepted: Extract<ReturnType<AgentResponseAcceptance["inspect"]>, { status: "accepted" }>,
): AgentOutputAcceptance {
  if (accepted.structuredReceipt?.version === 5)
    throw new Error("Historical native v5 evidence is not current output acceptance");
  if (accepted.toolName === undefined) throw new Error("Accepted tool output has no tool identity");
  return {
    source: "tool",
    attempts: accepted.attempts,
    toolName: accepted.toolName,
    ...(accepted.structuredReceipt === undefined ? {} : { structuredReceipt: accepted.structuredReceipt }),
  };
}

/** Custom tool completion is a host turn port, independent of command/permission policy. */
export interface ReadOnlyAgentToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
  /** Stop the current Pi tool turn; supported structured hosts also fence generation. */
  terminate?: boolean;
}
