import { describeError } from "../_shared/host/error-text.js";
import { snapshotWorkflowInput } from "./runtime/dsl/input.js";
/**
 * extensions/workflows/index.ts — Extension entrypoint.
 *
 * Registers the `workflow` tool (./workflow-tool.js) and the `/workflows`
 * command plus the emergency `/workflow-stop` alias (./command-router.js). Owns only
 * the per-session wiring those two need: the live progress panels, the
 * completed-run bookkeeping, the command launcher, and the operator handoff
 * controller. Every surface it renders lives in a submodule.
 */

import type { ExtensionAPI, ExtensionContext } from "../_shared/host/pi-api.js";
import { getProjectRoot, getWorkingDirectory } from "../_shared/host/pi-api.js";
import {
  pinTransientUiKey,
  clearCommandWidgetPresentation,
  installWarningEscapeDismissal,
  type CommandWidgetPresentation,
  registerTransientUiCleanup,
  setCommandWidget,
  unpinTransientUiKey,
} from "../_shared/operator/command-ui.js";
import {
  applyWorkflowJournalLineToAgentLiveStore,
  pruneCompletedWorkflowRunLiveRows,
  resetWorkflowLiveExecutions,
} from "./runtime/workflow-live.js";
import { setOperatorWidget } from "../_shared/operator/widget-render.js";
import { registerWorkflowCommands } from "./command/command-router.js";
import {
  WorkflowOperatorHandoffController,
  type WorkflowHandoffPumpResult,
} from "./operator/operator-handoff-controller.js";
import { createWorkflowOperatorHandoffService } from "./operator/operator-handoff-service.js";
import {
  clearWorkflowHandoffNotice,
  prepareWorkflowRunStatusClear,
  WorkflowFailureNotices,
  presentWorkflowHandoffPumpResult,
  setWorkflowEventStatus,
  setWorkflowLaunchStatus,
} from "./operator/operator-surface.js";
import { buildWorkflowResultBlock, workflowBackgroundFailureBlock } from "./operator/operator-ui.js";
import {
  WORKFLOW_LIVE_WIDGET_KEY,
  installWorkflowProgress,
  renderAgentLiveRowsText,
  type WorkflowProgressComponent,
} from "./operator/progress-widget.js";
import { createWorkflowCommandLauncher } from "./launch/workflow-command-launcher.js";
import { registerWorkflowTool } from "./tool/workflow-tool.js";
import { workflowCatalogLaunchSelection } from "./catalog/workflow-action-prompt.js";
import { registerWorkflowSourceCheckTool } from "./tool/workflow-source-check-tool.js";
import { registerFusionSurface } from "./fusion/surface.js";
import {
  announceCommandWorkflowStart,
  persistCommandWorkflowRejection,
  persistCommandWorkflowTranscript,
} from "./command/receipts.js";
import { createWorkflowTranscript, registerWorkflowTranscriptRenderers } from "./transcript/workflow-transcript.js";
import { createWorkflowViewerController, registerWorkflowViewTool } from "./visualizer/index.js";

interface WorkflowCommandSurface {
  widget?: CommandWidgetPresentation;
  clearStatus: () => void;
}

export default function workflows(pi: ExtensionAPI): void {
  registerWorkflowTranscriptRenderers(pi);
  const failureNotices = new WorkflowFailureNotices();
  const viewer = createWorkflowViewerController();
  const completedRunIds = new Set<string>();
  let pendingWidget: CommandWidgetPresentation | undefined;
  let pendingStatusClear: (() => void) | undefined;
  const scheduleCompletedSurface = ({ widget, clearStatus }: WorkflowCommandSurface): void => {
    // A pre-start rejection can finish without taking over the previous panel.
    pendingWidget = widget ?? pendingWidget;
    pendingStatusClear = clearStatus;
  };
  /**
   * Runs THIS Pi session launched — command, tool, and continuations alike.
   *
   * The automatic pump answers only for these. A question published by an
   * earlier session is durable evidence the operator can open on request; it is
   * not an interruption a fresh session gets to raise on its own, whether at
   * session start or at the first `agent_settled` after it.
   */
  const sessionRunIds = new Set<string>();
  const sessionPanels = new Set<WorkflowProgressComponent>();
  const catalogLaunches = new Map<string, NonNullable<ReturnType<typeof workflowCatalogLaunchSelection>>>();
  const submittedCatalogLaunches = new Set<string>();
  let completionProjectRoot = process.cwd();
  let completionWorkingDirectory = completionProjectRoot;
  const rememberCompletionContext = (ctx: ExtensionContext): void => {
    completionProjectRoot = getProjectRoot(ctx);
    completionWorkingDirectory = getWorkingDirectory(ctx);
  };
  const disposePanel = (panel: WorkflowProgressComponent): void => {
    panel.dispose();
    sessionPanels.delete(panel);
  };
  const disposeSessionPanels = (): void => {
    for (const panel of sessionPanels) panel.dispose();
    sessionPanels.clear();
  };
  let handoffController: WorkflowOperatorHandoffController;
  const observeHandoffPump = (
    ctx: ExtensionContext,
    isCurrent: () => boolean,
    start: () => Promise<WorkflowHandoffPumpResult>,
  ): void => {
    const ui = ctx.ui;
    const canPublish = (): boolean => isCurrent() && ctx.ui === ui;
    void Promise.resolve()
      .then(() => (canPublish() ? start() : undefined))
      .then((result) => {
        if (
          (result?.status === "invalid" ||
            result?.status === "failed" ||
            result?.status === "deferred" ||
            result?.status === "postponed" ||
            result?.status === "started") &&
          canPublish()
        ) {
          presentWorkflowHandoffPumpResult(ctx, result);
        }
      })
      .catch((error) => {
        if (!canPublish()) return;
        presentWorkflowHandoffPumpResult(ctx, {
          status: "invalid",
          message: `Workflow handoff pump failed: ${describeError(error)}`,
        });
      });
  };
  const commandLauncher = createWorkflowCommandLauncher({
    pi,
    runScript: (options) => viewer.runScript(options),
    createObserver(request, preparation) {
      const surface: WorkflowCommandSurface = {
        clearStatus: setWorkflowLaunchStatus(
          request.ctx,
          request.target?.kind ?? "script",
          request.target?.ref ?? request.scriptRef,
        ),
      };
      if (preparation.hasUI) pinTransientUiKey(pi, WORKFLOW_LIVE_WIDGET_KEY);
      let panel: WorkflowProgressComponent | undefined;
      const cleanupPanel = (): void => {
        if (panel !== undefined) disposePanel(panel);
      };
      const transcript = createWorkflowTranscript(request.ctx, request.scriptRef, "command", {
        ...snapshotWorkflowInput(request),
        ...(request.operatorAnswer === undefined ? {} : { operatorAnswer: request.operatorAnswer }),
      });
      let startedRun: { runId: string; runDir: string } | undefined;
      return {
        onRunStart({ runId, runDir }) {
          startedRun = { runId, runDir };
          sessionRunIds.add(runId);
          const viewerUrl = viewer.liveUrl(runId);
          const announcement = transcript.start(runId, runDir, viewerUrl);
          // The run boundary is published while the session is still idle from
          // the launch check; a busy session gets no banner rather than a
          // steered parent agent.
          if (announcement !== undefined) announceCommandWorkflowStart(pi, request.ctx, announcement);
          if (preparation.hasUI && !panel) {
            panel = installWorkflowProgress(request.ctx, WORKFLOW_LIVE_WIDGET_KEY, request.scriptRef, runId, {
              onPublished: (widget) => {
                surface.widget = widget;
              },
              scope: "workflow",
              separateFailureNotice: request.ctx.mode === "tui",
              declaredStages: preparation.declaredStages,
              ...(viewerUrl === undefined ? {} : { viewerUrl }),
              ...(request.continuation === undefined
                ? {}
                : { continuationSourceRunId: request.continuation.originRunId }),
            });
            sessionPanels.add(panel);
          }
        },
        onEvent(line) {
          applyWorkflowJournalLineToAgentLiveStore(line, getProjectRoot(request.ctx));
          if (preparation.hasUI) panel?.push(line);
          else setCommandWidget(request.ctx, "workflows", renderAgentLiveRowsText().split(/\r?\n/));
          transcript.event(line);
          surface.clearStatus = setWorkflowEventStatus(request.ctx, line) ?? surface.clearStatus;
        },
        async onResult(result, isCurrent) {
          completedRunIds.add(result.runId);
          const viewerHtmlPath = viewer.consumeSettledHtmlPath(result.runId);
          const transcriptCompletion = transcript.finish(result, viewerHtmlPath);
          if (transcriptCompletion.workflowStatus === "failed" && request.ctx.mode === "tui" && preparation.hasUI) {
            surface.clearStatus();
            failureNotices.publish(
              request.ctx,
              result.runId,
              transcriptCompletion.unpersistedFailure ??
                result.error ??
                result.failureDiagnostic?.message ??
                "See the expanded failure receipt in the conversation.",
            );
          }
          if (preparation.hasUI && panel) {
            panel.finish(result);
            cleanupPanel();
          } else {
            setOperatorWidget(request.ctx, "workflows", buildWorkflowResultBlock(result, request.ctx.mode !== "tui"));
          }
          scheduleCompletedSurface(surface);
          const published = await persistCommandWorkflowTranscript(pi, request.ctx, transcriptCompletion, isCurrent);
          if (!published && isCurrent()) throw new Error("Workflow terminal receipt was not published.");
        },
        async onError(error, isCurrent) {
          scheduleCompletedSurface(surface);
          cleanupPanel();
          if (startedRun === undefined || request.ctx.mode !== "tui" || !preparation.hasUI) {
            setOperatorWidget(request.ctx, "workflows", workflowBackgroundFailureBlock(error));
          }
          if (startedRun === undefined) {
            const published = await persistCommandWorkflowRejection(
              pi,
              request.ctx,
              {
                code: "runner_prestart_failed",
                target: request.scriptRef,
                text: `Workflow not started: ${describeError(error)}`,
              },
              isCurrent,
            );
            if (!published && isCurrent()) throw new Error("Workflow rejection receipt was not published.");
            return;
          }
          if (preparation.hasUI && request.ctx.mode === "tui") {
            surface.clearStatus();
            panel?.finish({ ok: false, error: describeError(error) });
            failureNotices.publish(request.ctx, startedRun.runId, describeError(error));
          }
          completedRunIds.add(startedRun.runId);
          const viewerHtmlPath = viewer.consumeSettledHtmlPath(startedRun.runId);
          const published = await persistCommandWorkflowTranscript(
            pi,
            request.ctx,
            transcript.fail(error, startedRun.runId, startedRun.runDir, viewerHtmlPath),
            isCurrent,
          );
          if (!published && isCurrent()) throw new Error("Workflow terminal receipt was not published.");
        },
        onFinally() {
          cleanupPanel();
          if (preparation.hasUI) unpinTransientUiKey(pi, WORKFLOW_LIVE_WIDGET_KEY);
        },
        onRejected() {
          if (preparation.hasUI) unpinTransientUiKey(pi, WORKFLOW_LIVE_WIDGET_KEY);
        },
      };
    },
    onTerminal(request, isCurrent) {
      observeHandoffPump(request.ctx, isCurrent, async () => {
        try {
          await request.waitForIdle?.();
        } catch {
          return { status: "busy" };
        }
        return handoffController.pumpAfterActive(request.ctx, { isCurrent, originRunIds: sessionRunIds });
      });
    },
  });
  const handoffService = createWorkflowOperatorHandoffService(commandLauncher);
  handoffController = new WorkflowOperatorHandoffController({
    scan: handoffService.scan,
    read: handoffService.read,
    launch: handoffService.launch,
  });
  const cleanupCompletedRuns = (selected: readonly string[]): void => {
    for (const runId of selected) {
      if (completedRunIds.delete(runId)) pruneCompletedWorkflowRunLiveRows(runId);
    }
  };
  const cleanupCompletedSurface = (ctx: ExtensionContext): void => {
    if (commandLauncher.hasActiveRun()) return;
    const widget = pendingWidget;
    const clearStatus = pendingStatusClear;
    cleanupCompletedRuns([...completedRunIds]);
    if (commandLauncher.hasActiveRun()) return;
    if (widget !== undefined && pendingWidget === widget) {
      pendingWidget = undefined;
      clearCommandWidgetPresentation(ctx, widget);
    }
    if (clearStatus !== undefined && pendingStatusClear === clearStatus && !commandLauncher.hasActiveRun()) {
      pendingStatusClear = undefined;
      clearStatus();
    }
  };
  const prepareTransientSurface = (ctx: ExtensionContext): (() => void) | undefined => {
    if (commandLauncher.hasActiveRun()) return undefined;
    const completed = [...completedRunIds];
    const clearStatus = prepareWorkflowRunStatusClear(ctx);
    return () => {
      if (commandLauncher.hasActiveRun()) return;
      cleanupCompletedRuns(completed);
      clearStatus?.();
    };
  };
  /** Explicit operator surfaces: project-wide, exactly as before. */
  const pumpCurrentHandoffs = (
    ctx: ExtensionContext,
    options: { runId?: string; answer?: string; decline?: boolean } = {},
  ): Promise<WorkflowHandoffPumpResult> => {
    const lease = commandLauncher.currentLease(ctx);
    if (lease === undefined) return Promise.resolve({ status: "stale" });
    return handoffController.pump(ctx, {
      ...options,
      isCurrent: () => commandLauncher.isCurrent(lease),
    });
  };
  registerTransientUiCleanup(pi, "workflows", prepareTransientSurface);
  registerTransientUiCleanup(pi, WORKFLOW_LIVE_WIDGET_KEY, prepareTransientSurface);
  pi.on("turn_end", (_event, ctx) => cleanupCompletedSurface(ctx));
  pi.on("input", (event) => {
    if (event.source === "extension" || typeof event.text !== "string") return;
    if (event.streamingBehavior !== undefined) {
      for (const catalogSelectionId of catalogLaunches.keys()) {
        if (event.text.includes(catalogSelectionId)) submittedCatalogLaunches.add(catalogSelectionId);
      }
      return;
    }
    for (const catalogSelectionId of catalogLaunches.keys()) {
      if (event.text.includes(catalogSelectionId)) submittedCatalogLaunches.add(catalogSelectionId);
      else {
        catalogLaunches.delete(catalogSelectionId);
        submittedCatalogLaunches.delete(catalogSelectionId);
      }
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    const lease = commandLauncher.currentLease(ctx);
    if (lease === undefined) return;
    const isCurrent = (): boolean => commandLauncher.isCurrent(lease);
    observeHandoffPump(ctx, isCurrent, () => handoffController.pump(ctx, { isCurrent, originRunIds: sessionRunIds }));
  });
  // No handoff pump here on purpose, and the run scope resets to empty: a session
  // opens on the operator's terms. An unanswered question from an earlier session
  // stays readable in its run's evidence and is reopened only when the operator
  // asks (bare `/workflows`, then `continue`, or `/workflows continue <runId>`) —
  // never as a modal the new session starts with, and never on its first settled
  // turn either.
  pi.on("session_start", (_event, ctx) => {
    installWarningEscapeDismissal(ctx, "workflows");
    failureNotices.reset();
    resetWorkflowLiveExecutions();
    disposeSessionPanels();
    void viewer.disposeAll();
    for (const runId of handoffController.resetSession()) clearWorkflowHandoffNotice(ctx, runId);
    sessionRunIds.clear();
    completedRunIds.clear();
    pendingWidget = undefined;
    pendingStatusClear = undefined;
    catalogLaunches.clear();
    submittedCatalogLaunches.clear();
    rememberCompletionContext(ctx);
    commandLauncher.startSession(ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    for (const runId of handoffController.resetSession()) clearWorkflowHandoffNotice(ctx, runId);
    failureNotices.reset();
    resetWorkflowLiveExecutions();
    disposeSessionPanels();
    catalogLaunches.clear();
    submittedCatalogLaunches.clear();
    await commandLauncher.shutdown();
    await viewer.disposeAll();
    unpinTransientUiKey(pi, WORKFLOW_LIVE_WIDGET_KEY);
  });

  registerWorkflowTool(pi, {
    commandLauncher,
    viewer,
    resolveCatalogLaunchSelection: ({ catalogSelectionId, name }) => {
      if (catalogSelectionId !== undefined) {
        const selected = catalogLaunches.get(catalogSelectionId);
        if (selected === undefined) return { status: "invalid", message: "catalog selection id is unknown or used" };
        if (name !== selected.target.ref) {
          return { status: "invalid", message: "catalog selection id does not match the requested workflow name" };
        }
        catalogLaunches.delete(catalogSelectionId);
        submittedCatalogLaunches.delete(catalogSelectionId);
        return { status: "selected", ...selected };
      }
      if (name !== undefined && [...catalogLaunches.values()].some((selected) => selected.target.ref === name)) {
        return { status: "required", message: "catalogSelectionId is required for this catalog-selected workflow" };
      }
      return { status: "none" };
    },
    onRunStarted: (runId) => sessionRunIds.add(runId),
    onRunCompleted: (runId) => completedRunIds.add(runId),
  });
  registerWorkflowSourceCheckTool(pi);
  registerWorkflowViewTool(pi, viewer);
  registerFusionSurface(pi);

  registerWorkflowCommands(pi, {
    failureNotices,
    commandLauncher,
    viewer,
    pumpCurrentHandoffs,
    rememberCompletionContext,
    completionContext: () => ({
      projectRoot: completionProjectRoot,
      workingDirectory: completionWorkingDirectory,
    }),
    actionableRunIds: (projectRoot) => handoffController.eligibleRunIds(projectRoot),
    rememberCatalogLaunchSelection: (intent, catalogSelectionId) => {
      const selected = workflowCatalogLaunchSelection(intent);
      if (selected === undefined || catalogSelectionId === undefined) return;
      for (const retainedId of catalogLaunches.keys()) {
        if (!submittedCatalogLaunches.has(retainedId)) catalogLaunches.delete(retainedId);
      }
      catalogLaunches.set(catalogSelectionId, selected);
    },
  });
}
