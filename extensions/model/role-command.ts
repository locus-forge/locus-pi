import {
  getProjectRoot,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelLike,
  type ThinkingLevel,
} from "../_shared/host/pi-api.js";
import { formatAssignment, loadModelRolesState } from "../_shared/model/model-settings.js";
import type { OperatorBlock } from "../_shared/operator/operator-ui.js";
import {
  isStaleInlineOperatorInteractionError,
  isSupersededInlineOperatorInteractionError,
  requestInlineOperatorInteraction,
} from "../_shared/operator/operator-interaction.js";
import { setOperatorWidget } from "../_shared/operator/widget-render.js";
import {
  buildModelRows,
  createModelRoleSelectorTheme,
  modelSelector,
  ModelRoleSelectorComponent,
  roleSummaries,
  type RoleSummary,
} from "./model-role-selector.js";
import { notifyBenignInteractionEnd } from "./operator-surface.js";
import { applyModelRole } from "./role-apply.js";

async function availableModels(ctx: ExtensionContext): Promise<ModelLike[]> {
  const registry = ctx.modelRegistry;
  if (!registry) return [];
  const models = await (registry.getAvailable?.() ?? registry.getAll?.() ?? []);
  return models.filter((model) => modelSelector(model) !== "");
}

export async function runModelUi(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const models = await availableModels(ctx);
  const state = await loadModelRolesState(getProjectRoot(ctx));
  const summaries = roleSummaries(state);
  const currentSelector = ctx.model ? modelSelector(ctx.model) : undefined;
  if (models.length === 0 || ctx.mode !== "tui" || ctx.hasUI === false || !ctx.ui.custom) {
    const reason =
      models.length === 0
        ? "No configured models are available; the selector was not opened."
        : "Interactive model-role selection requires Pi custom UI; no route was changed.";
    setOperatorWidget(
      ctx,
      "model-roles",
      modelRoleFallbackBlock(summaries, reason, {
        selector: currentSelector,
        thinking: pi.getThinkingLevel?.(),
        configPath: state.path,
        configExists: state.exists,
      }),
    );
    return;
  }
  const rows = buildModelRows(models, state, currentSelector);
  if (rows.length === 0) return;
  try {
    await requestInlineOperatorInteraction<void>(
      ctx,
      (tui, theme, _keybindings, done) =>
        new ModelRoleSelectorComponent(tui, createModelRoleSelectorTheme(theme), {
          rows,
          configPath: state.path,
          configExists: state.exists,
          roleSummaries: summaries,
          currentSelector,
          currentThinking: pi.getThinkingLevel?.(),
          applySelection: (selection) => applyModelRole(pi, ctx, selection, state.path),
          done,
        }),
    );
  } catch (error) {
    // Pi shows one inline surface at a time, so a newer prompt taking the screen
    // is a normal outcome here, not a failed command: any role already applied
    // stays applied, and nothing further is claimed.
    if (!isStaleInlineOperatorInteractionError(error)) throw error;
    // A session Pi has already replaced may not accept a notification at all.
    notifyBenignInteractionEnd(
      ctx,
      isSupersededInlineOperatorInteractionError(error)
        ? "Model roles closed: another prompt took the screen. Reopen /model-roles when it is answered."
        : "Model roles did not open: this session's UI surface is no longer the one that asked. Reopen /model-roles.",
    );
  }
}

interface ModelRoleSessionFacts {
  configPath?: string;
  configExists?: boolean;
  selector: string | undefined;
  thinking: ThinkingLevel | undefined;
}

function modelRoleFallbackBlock(
  summaries: readonly RoleSummary[],
  primary: string,
  session: ModelRoleSessionFacts,
): OperatorBlock {
  const defaultRoute = summaries.find((summary) => summary.role === "default");
  const assigned = summaries.filter((summary) => summary.role !== "default" && summary.assignment !== undefined);
  return {
    type: "WARN",
    subject: "Model roles",
    primary,
    metadata: [
      `Current session model: ${session.selector ?? "unset"}`,
      `Current session effort: ${session.thinking ?? "unknown"}`,
      `default route: ${defaultRoute?.assignment === undefined ? "unset" : formatAssignment(defaultRoute.assignment)}`,
      `Other routes: ${assigned.length === 0 ? "none" : assigned.map((summary) => `${summary.tag}=${formatAssignment(summary.assignment!)}`).join(" · ")}`,
      `File: ${session.configPath ?? "unavailable"}${session.configExists === false ? " (not created)" : ""}`,
    ],
    hint: ["This fallback is read-only; routing state remains unchanged."],
    controls: ["Open /model-roles in an interactive Pi TUI to assign roles."],
  };
}
