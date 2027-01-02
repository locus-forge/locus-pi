import { activityStore } from "../../_shared/agent-runtime/activity-store.js";
import { agentLiveStore } from "../../_shared/agent-runtime/agent-live-store.js";
import { getProjectRoot, getSessionId, type ExtensionCommandContext } from "../../_shared/host/pi-api.js";
import { workflowBackgroundRunRegistry } from "../../_shared/runtime/background-run-registry.js";
import type { AgentSessionAuthority } from "../fleet/drill-command.js";
import { readSessionHeaderFromFile } from "./preview.js";
import type { ResumeIntent } from "./types.js";

export type ResumeOutcomeStatus =
  | "already_current"
  | "stale_epoch"
  | "unavailable"
  | "file_invalid"
  | "identity_mismatch"
  | "blocked_busy"
  | "cancelled_by_user"
  | "cancelled_by_host"
  | "switched"
  | "failed";

export interface ResumeOutcome {
  readonly status: ResumeOutcomeStatus;
  readonly reason?: string;
  readonly shouldRestore?: boolean;
}

/**
 * Execute an explicit session switch strictly AFTER custom UI closes and `AgentTerminalLease` is released.
 * Never auto-stops active work, never casts `ExtensionContext`, and never uses stale `ctx` after `switchSession`.
 */
export async function executeResumeIntent(
  commandCtx: ExtensionCommandContext,
  intent: ResumeIntent,
  deps: { readonly agentSessionAuthority: AgentSessionAuthority },
): Promise<ResumeOutcome> {
  if (intent.isCurrent) return { status: "already_current" };
  if (!deps.agentSessionAuthority.isCurrent(intent.sourceEpoch)) return { status: "stale_epoch" };

  if (typeof commandCtx.switchSession !== "function") {
    commandCtx.ui.notify("Session switching is unavailable in this Pi host.", "error");
    return { status: "unavailable" };
  }

  const probe = await readSessionHeaderFromFile(intent.sessionPath);
  if (!deps.agentSessionAuthority.isCurrent(intent.sourceEpoch)) return { status: "stale_epoch" };
  if (!probe.ok) {
    commandCtx.ui.notify(`Cannot resume session: ${probe.reason}`, "error");
    return { status: "file_invalid", reason: probe.reason };
  }
  if (probe.header.id !== intent.sessionId) {
    const reason = "Target session file changed on disk (session ID mismatch).";
    commandCtx.ui.notify(reason, "error");
    return { status: "identity_mismatch", reason };
  }

  const busyReason = detectBusyWork(commandCtx);
  if (busyReason !== undefined) {
    commandCtx.ui.notify(`Cannot switch session: ${busyReason} Wait for or stop active tasks first.`, "warning");
    return { status: "blocked_busy", reason: busyReason };
  }

  const retainedIdleCount = countIdleRetainedAgents();
  if (retainedIdleCount > 0) {
    const confirmed = await commandCtx.ui.confirm(
      "Switch Pi session?",
      `Switching to "${intent.sessionLabel}" will close ${retainedIdleCount} idle retained child agent${retainedIdleCount === 1 ? "" : "s"}. Continue?`,
    );
    if (!deps.agentSessionAuthority.isCurrent(intent.sourceEpoch)) return { status: "stale_epoch" };
    if (!confirmed) {
      commandCtx.ui.notify("Session switch cancelled; retained agents kept.", "info");
      return { status: "cancelled_by_user" };
    }
    const postConfirmBusy = detectBusyWork(commandCtx);
    if (postConfirmBusy !== undefined) {
      commandCtx.ui.notify(`Cannot switch session: ${postConfirmBusy} Wait for or stop active tasks first.`, "warning");
      return { status: "blocked_busy", reason: postConfirmBusy };
    }
  }

  try {
    const result = await commandCtx.switchSession(intent.sessionPath, {
      withSession: async (nextCtx) => {
        nextCtx.ui.setEditorText?.("");
      },
    });
    if (result !== undefined && result.cancelled === true) {
      const stillCurrent = deps.agentSessionAuthority.isCurrent(intent.sourceEpoch);
      if (stillCurrent) commandCtx.ui.notify("Session switch cancelled.", "info");
      return { status: "cancelled_by_host", shouldRestore: stillCurrent };
    }
    return { status: "switched" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (deps.agentSessionAuthority.isCurrent(intent.sourceEpoch)) {
      commandCtx.ui.notify(`Failed to switch session: ${reason}`, "error");
    }
    return { status: "failed", reason };
  }
}

function detectBusyWork(ctx: ExtensionCommandContext): string | undefined {
  if (!ctx.isIdle()) return "Main conversation turn is still active.";
  const activeAgents = [...agentLiveStore.rows.values()].filter(
    (row) =>
      row.groupKind === undefined &&
      !row.id.startsWith("workflow:") &&
      (row.status === "working" || row.status === "queued"),
  );
  if (activeAgents.length > 0) {
    return `${activeAgents.length} child agent${activeAgents.length === 1 ? " is" : "s are"} currently running or queued.`;
  }
  const hasWorkflowRun =
    workflowBackgroundRunRegistry().hasActiveSession(getProjectRoot(ctx), getSessionId(ctx)) ||
    [...activityStore.workflows.values()].some((run) => run.status === "running");
  if (hasWorkflowRun) return "A workflow run is currently active.";
  return undefined;
}

function countIdleRetainedAgents(): number {
  let count = 0;
  for (const row of agentLiveStore.rows.values()) {
    if (row.groupKind !== undefined || row.id.startsWith("workflow:")) continue;
    if (row.status === "working" || row.status === "queued") continue;
    const execution = agentLiveStore.captureExecutionAuthority(row.id);
    if (execution !== undefined && agentLiveStore.canSendInputForExecution(execution)) count += 1;
  }
  return count;
}
