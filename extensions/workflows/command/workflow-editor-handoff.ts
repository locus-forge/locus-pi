import { requestInlineOperatorInteraction } from "../../_shared/operator/operator-interaction.js";
import { WorkflowRunViewer } from "../run/run-viewer.js";
import { buildRunDetailBlock, buildRunsListBlock, RUNS_IN_STATUS_LIST } from "../run/run-evidence.js";
import type { WorkflowFailureNotices } from "../operator/operator-surface.js";
import { describeError } from "../../_shared/host/error-text.js";
import { randomUUID } from "node:crypto";
import type { ExtensionCommandContext } from "../../_shared/host/pi-api.js";
import { setOperatorWidget } from "../../_shared/operator/widget-render.js";
import {
  buildWorkflowActionPrompt,
  readWorkflowCatalogSource,
  type WorkflowBrowserIntent,
  type WorkflowCatalogCurrentRow,
} from "../catalog/workflow-catalog.js";
import { workflowCatalogLaunchSelection } from "../catalog/workflow-action-prompt.js";
import { workflowWarningBlock } from "../operator/operator-ui.js";

const WORKFLOW_EDITOR_PREFILL_RENDER_STATUS_KEY = "workflows:editor-prefill-render";

/** Restore the main editor after a workflow-owned selector has closed. */
export function fillWorkflowEditor(ctx: ExtensionCommandContext, command: string): boolean {
  if (ctx.ui.setEditorText === undefined) {
    setOperatorWidget(
      ctx,
      "workflows",
      workflowWarningBlock(
        "Workflow action could not fill the editor because this Pi host does not expose setEditorText().",
        "Nothing was started or stopped; use the matching /workflows subcommand directly.",
      ),
    );
    return false;
  }
  try {
    ctx.ui.setEditorText(command);
    ctx.ui.setStatus(WORKFLOW_EDITOR_PREFILL_RENDER_STATUS_KEY, undefined);
    return true;
  } catch (error) {
    setOperatorWidget(
      ctx,
      "workflows",
      workflowWarningBlock(
        `Workflow action could not fill the editor: ${describeError(error)}.`,
        "Nothing was started or stopped.",
      ),
    );
    return false;
  }
}

export function workflowEditorHandoff(
  ctx: ExtensionCommandContext,
  intent: Exclude<WorkflowBrowserIntent, { action: "copy-project" | "copy-personal" }>,
  catalogSelectionId?: string,
): string | undefined {
  try {
    return buildWorkflowActionPrompt(intent, catalogSelectionId);
  } catch (error) {
    return reportWorkflowEditorHandoffFailure(ctx, error);
  }
}

export function prepareWorkflowEditorHandoff(
  ctx: ExtensionCommandContext,
  intent: Exclude<WorkflowBrowserIntent, { action: "copy-project" | "copy-personal" }>,
): { prompt: string; catalogSelectionId?: string } | undefined {
  const catalogSelectionId = workflowCatalogLaunchSelection(intent) === undefined ? undefined : randomUUID();
  const prompt = workflowEditorHandoff(ctx, intent, catalogSelectionId);
  return prompt === undefined
    ? undefined
    : { prompt, ...(catalogSelectionId === undefined ? {} : { catalogSelectionId }) };
}

export function workflowStartEditorHandoff(
  ctx: ExtensionCommandContext,
  row: WorkflowCatalogCurrentRow,
  projectRoot: string,
  workingDirectory: string,
): string | undefined {
  try {
    return prepareWorkflowEditorHandoff(ctx, {
      action: "start",
      row,
      sourceState: readWorkflowCatalogSource(row, projectRoot, workingDirectory),
    })?.prompt;
  } catch (error) {
    return reportWorkflowEditorHandoffFailure(ctx, error);
  }
}

function reportWorkflowEditorHandoffFailure(ctx: ExtensionCommandContext, error: unknown): undefined {
  setOperatorWidget(
    ctx,
    "workflows",
    workflowWarningBlock(
      `Workflow action could not be prepared: ${describeError(error)}.`,
      "No editor text was changed and no workflow was started.",
    ),
  );
}

export async function openWorkflowRunViewer(
  ctx: ExtensionCommandContext,
  projectRoot: string,
  runId?: string,
  notices?: Pick<WorkflowFailureNotices, "reason" | "acknowledge">,
): Promise<boolean> {
  if (ctx.mode !== "tui" || ctx.hasUI === false || ctx.ui.custom === undefined) return false;
  try {
    const explainRun = await requestInlineOperatorInteraction<string | undefined>(
      ctx,
      (tui, theme, keybindings, done) =>
        new WorkflowRunViewer(
          tui,
          theme,
          keybindings,
          projectRoot,
          () => done(undefined),
          runId,
          notices,
          ctx.ui.setEditorText && ctx.ui.getEditorText?.() === "" ? done : undefined,
        ),
    );
    if (explainRun && ctx.ui.getEditorText?.() === "") {
      fillWorkflowEditor(ctx, `Explain why workflow run ${explainRun} failed and suggest my next step.`);
    }
  } catch (error) {
    const fallback =
      runId === undefined
        ? buildRunsListBlock(projectRoot, RUNS_IN_STATUS_LIST)
        : buildRunDetailBlock(projectRoot, runId);
    setOperatorWidget(ctx, "workflows", {
      ...fallback,
      metadata: [
        `Interactive evidence viewer failed: ${describeError(error)}. Bounded static evidence is shown instead.`,
        ...(fallback.metadata ?? []),
      ],
    });
  }
  return true;
}
