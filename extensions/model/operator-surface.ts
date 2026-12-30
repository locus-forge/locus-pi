/**
 * extensions/model/operator-surface.ts — ctx-bound reads and notifications for
 * `/model-roles`: loading the effective role state after an apply and sending
 * the best-effort notification a benignly replaced selector leaves behind.
 * Saved roles stay out of the shared `locus` status bar; pure block
 * construction stays in `operator-ui.ts`.
 */

import { getProjectRoot } from "../_shared/host/pi-api.js";
import { loadModelRolesState } from "../_shared/model/model-settings.js";
import type { ExtensionAPI, ExtensionContext } from "../_shared/host/pi-api.js";
import { modelSelector, roleSummaries, type AppliedModelRoleState } from "./model-role-selector.js";

export type CurrentModelRoleState = Omit<AppliedModelRoleState, "receipt">;

export async function currentModelRoleState(
  pi: ExtensionAPI | undefined,
  ctx: ExtensionContext,
  fallbackCurrentSelector: string | undefined,
): Promise<CurrentModelRoleState> {
  const state = await loadModelRolesState(getProjectRoot(ctx));
  return {
    configExists: state.exists,
    currentSelector: ctx.model ? modelSelector(ctx.model) : fallbackCurrentSelector,
    currentThinking: pi?.getThinkingLevel?.(),
    roleSummaries: roleSummaries(state),
  };
}

/** Notify best-effort: a replaced session has nobody left to tell. */
export function notifyBenignInteractionEnd(ctx: ExtensionContext, message: string): void {
  try {
    ctx.ui.notify(message, "info");
  } catch {
    // Nothing to recover: the surface this would describe is already gone.
  }
}
