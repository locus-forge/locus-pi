import { agentLiveStore } from "../../../_shared/agent-runtime/agent-live-store.js";
import {
  bindWarningEscapeToGuard,
  hasDismissibleCommandView,
  observeWarningEscape,
} from "../../../_shared/operator/command-ui.js";
import { isEscapePress } from "../../../_shared/operator/input/operator-keys.js";
import { fleetMenuState } from "../../../_shared/agent-runtime/ui/fleet-menu.js";
import { getProjectRoot, getSessionId, type ExtensionContext } from "../../../_shared/host/pi-api.js";
import { workflowBackgroundRunRegistry } from "../../../_shared/runtime/background-run-registry.js";
import { hasActiveAgentSessionViewer } from "../session-viewer.js";

const guardByUi = new WeakMap<object, () => void>();

/** Intercept Pi's global app.interrupt Escape only while a visible agent run is active. */
export function installAgentInterruptGuard(
  ctx: ExtensionContext,
  options?: { captureParentTurn?: () => unknown },
): void {
  guardByUi.get(ctx.ui)?.();
  guardByUi.delete(ctx.ui);
  if (
    ctx.mode !== "tui" ||
    ctx.hasUI !== true ||
    typeof ctx.abort !== "function" ||
    typeof ctx.ui.onTerminalInput !== "function"
  )
    return;

  let confirmationOpen = false;
  const unsubscribe = ctx.ui.onTerminalInput((data) => {
    if (!isEscapePress(data)) return undefined;
    observeWarningEscape(ctx);
    if (confirmationOpen) return undefined;
    const activeRows = activeAgentRows();
    const hasActiveWorkflow = workflowBackgroundRunRegistry().hasActiveSession(getProjectRoot(ctx), getSessionId(ctx));
    if (ctx.isIdle() || (activeRows.length === 0 && !hasActiveWorkflow)) return undefined;
    // These surfaces own Escape as "close/back". Let their component or the
    // shared transient-view listener consume it; closing a view never aborts.
    if (fleetMenuState.focused || hasActiveAgentSessionViewer() || hasDismissibleCommandView(ctx)) return undefined;
    // Workflow cancellation is command-only. Consume the host interrupt key so
    // inspecting or returning from a workflow surface cannot abort its turn.
    if (hasActiveWorkflow || activeRows.some((row) => row.workflowRunId !== undefined)) return { consume: true };

    confirmationOpen = true;
    const activeCount = activeRows.length;
    const capturedSessionId = getSessionId(ctx);
    const capturedSignal = ctx.signal;
    const capturedParentTurn = options?.captureParentTurn?.();
    const capturedRows = activeRows.map((row) => ({
      id: row.id,
      execution: agentLiveStore.captureExecutionAuthority(row.id),
      authority: agentLiveStore.captureCancellationAuthority(row.id),
      startedAt: row.startedAt,
    }));
    void ctx.ui
      .confirm(
        "Interrupt agent operation?",
        `This will request cancellation for ${activeCount} active agent${activeCount === 1 ? "" : "s"}. Continue?`,
      )
      .then((confirmed) => {
        confirmationOpen = false;
        if (!confirmed) {
          ctx.ui.notify("Agent operation continues.", "info");
          return;
        }
        let cancelledChildren = 0;
        let stillActiveCapturedRows = 0;
        for (const captured of capturedRows) {
          const liveRow =
            captured.execution !== undefined
              ? agentLiveStore.rowForExecution(captured.execution)
              : agentLiveStore.rows.get(captured.id);
          const isActive =
            liveRow !== undefined &&
            (liveRow.status === "working" || liveRow.status === "queued") &&
            (captured.execution !== undefined || liveRow.startedAt === captured.startedAt);
          if (!isActive) continue;
          stillActiveCapturedRows += 1;
          if (captured.authority !== undefined && agentLiveStore.cancelWithAuthority(captured.authority)) {
            cancelledChildren += 1;
          }
        }
        const sameSession = getSessionId(ctx) === capturedSessionId;
        const sameParentTurn =
          options?.captureParentTurn === undefined || options.captureParentTurn() === capturedParentTurn;
        const sameSignal = capturedSignal === undefined || (ctx.signal === capturedSignal && !capturedSignal.aborted);
        const canAbortParent =
          !ctx.isIdle() && sameSession && sameParentTurn && sameSignal && stillActiveCapturedRows > 0;
        if (canAbortParent) ctx.abort?.();
        if (cancelledChildren > 0 || canAbortParent) {
          ctx.ui.notify("Agent cancellation requested.", "warning");
        } else {
          ctx.ui.notify("Agent operation already finished; nothing was cancelled.", "info");
        }
      })
      .catch(() => {
        confirmationOpen = false;
        ctx.ui.notify("Agent operation continues; confirmation could not be opened.", "warning");
      });
    return { consume: true };
  });
  const unbindWarning = bindWarningEscapeToGuard(ctx);
  guardByUi.set(ctx.ui, () => {
    unsubscribe();
    unbindWarning();
  });
}

function activeAgentRows() {
  return [...agentLiveStore.rows.values()].filter((row) => row.status === "working" || row.status === "queued");
}
