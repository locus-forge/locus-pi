import type { AgentLiveStatus } from "../agent-live-store.js";
import { formatDuration, formatDurationCoarse } from "./live-panel.js";

const SPINNER_FRAMES = ["⠿", "⠻", "⠽", "⠾"] as const;
/**
 * The card's only time-varying content is the spinner glyph and a
 * second-granular elapsed counter, so anything faster than 1 Hz repaints
 * without a visible difference. This also matches the fleet panel's tick, which
 * stops the two live surfaces beating against each other.
 */
export const CARD_TICK_MS = 1000;

export const TECHNICAL_TONE = "syntaxKeyword";
/** Left bar marking agent-answer lines so they read as the agent's own words. */
export const AGENT_ANSWER_BAR = "▌";

export function agentStatusPresentation(
  status: AgentLiveStatus,
  spinner: number,
): {
  marker: string;
  label: string;
  tone: "dim" | "warning" | "success" | "error";
} {
  switch (status) {
    case "queued":
      return { marker: "○", label: "queued", tone: "dim" };
    case "working":
      return { marker: SPINNER_FRAMES[spinner] ?? "⠿", label: "working", tone: "warning" };
    case "done":
      return { marker: "✓", label: "completed", tone: "success" };
    case "cancelled":
      return { marker: "⊘", label: "cancelled", tone: "dim" };
    case "error":
      return { marker: "✗", label: "failed", tone: "error" };
  }
}

export function formatAgentElapsed(agent: { startedAt?: number; elapsedMs?: number }, calm = false): string {
  // A recorded duration is fixed and stays exact; only the live wall-clock
  // reading is coarsened in calm mode, since its text changes every second.
  if (agent.elapsedMs !== undefined) return formatDuration(agent.elapsedMs);
  if (agent.startedAt === undefined) return "";
  const live = Math.max(0, Date.now() - agent.startedAt);
  return calm ? formatDurationCoarse(live) : formatDuration(live);
}

export function spinnerIndex(now = Date.now()): number {
  return Math.floor(now / CARD_TICK_MS) % SPINNER_FRAMES.length;
}

export function singleLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
