import { getProjectRoot } from "../_shared/host/pi-api.js";
/**
 * extensions/model/role-apply.ts — what happens when the selector applies one
 * route: validate the model/effort pair, mutate the Pi session only when the
 * chosen role owns the current model, persist the route, record both evidence
 * trails (`role-evidence.ts`), and turn all of that into the single receipt the
 * selector shows.
 */

import {
  formatAssignment,
  loadModelRolesState,
  setModelRoleSetting,
  type ModelRoleAssignment,
} from "../_shared/model/model-settings.js";
import type { ExtensionAPI, ExtensionContext, ModelLike, ThinkingLevel } from "../_shared/host/pi-api.js";
import { errorMessage } from "../_shared/host/error-text.js";
import {
  effortLevelsForModel,
  modelSelector,
  type AppliedModelRoleState,
  type ModelRoleSelection,
} from "./model-role-selector.js";
import { currentModelRoleState } from "./operator-surface.js";
import { appendModelRoleEntry, recordModelRoleRuntimeEvent } from "./role-evidence.js";

export async function applyModelRole(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  selection: ModelRoleSelection,
  configPath?: string,
): Promise<AppliedModelRoleState> {
  const selectedFile = await loadModelRolesState(getProjectRoot(ctx));
  if (configPath !== undefined && configPath !== selectedFile.path)
    return {
      ...(await currentModelRoleState(pi, ctx, undefined)),
      receipt: {
        kind: "error",
        text: "The model-role configuration source changed. Reopen /model-roles before saving.",
      },
    };
  const path = selectedFile.path;
  const assignment = assignmentFromModel(selection.model, selection.thinking);
  if (!assignment) {
    return {
      ...(await currentModelRoleState(pi, ctx, undefined)),
      receipt: { kind: "error", text: "Selected model has no canonical provider/model selector." },
    };
  }

  const supportedEfforts = effortLevelsForModel(selection.model);
  if (!supportedEfforts.includes(selection.thinking)) {
    const message = `${selection.thinking} is not supported by ${assignment.model}; route was not saved.`;
    return {
      ...(await currentModelRoleState(pi, ctx, undefined)),
      receipt: { kind: "error", text: message },
    };
  }

  const targetSelector = formatAssignment(assignment);
  const beforeModel = ctx.model;
  const beforeSelector = beforeModel ? modelSelector(beforeModel) : undefined;
  const beforeThinking = pi.getThinkingLevel?.();
  const shouldApplyModel = selection.action.appliesCurrentModel;
  let currentSelector = beforeSelector;
  let currentThinking = beforeThinking;
  let modelApplied = false;
  let thinkingApplied = false;
  let rolePersisted = false;
  let rolePersistenceError: string | undefined;
  let lockReleaseError: string | undefined;
  let applyError: string | undefined;
  let rollbackError: string | undefined;
  let rolledBack = false;
  if (!shouldApplyModel) {
    modelApplied = false;
    thinkingApplied = false;
  } else if (!pi.setModel) {
    applyError = "Pi host did not expose current model switching for /model-roles.";
  } else if (!pi.setThinkingLevel || !pi.getThinkingLevel) {
    applyError = "Pi host did not expose verified thinking-level control for /model-roles.";
  } else {
    try {
      const selected = await pi.setModel(selection.model);
      if (selected === false) {
        applyError = "Pi host refused the selected model for /model-roles.";
      } else {
        currentSelector = ctx.model ? modelSelector(ctx.model) : undefined;
        modelApplied = currentSelector === assignment.model;
        if (!modelApplied) {
          applyError = `Pi accepted the model switch, but Current session stayed ${currentSelector ?? "unset"}.`;
        } else {
          pi.setThinkingLevel(selection.thinking);
          currentThinking = pi.getThinkingLevel();
          thinkingApplied = currentThinking === selection.thinking;
          if (!thinkingApplied) {
            applyError = `Pi clamped effort ${selection.thinking} to ${currentThinking}; default route was not saved.`;
          }
        }
      }
    } catch (error) {
      currentSelector = ctx.model ? modelSelector(ctx.model) : undefined;
      currentThinking = pi.getThinkingLevel?.();
      applyError = errorMessage(error);
    }
  }

  const hostApplySucceeded = !shouldApplyModel || (modelApplied && thinkingApplied);
  if (hostApplySucceeded) {
    try {
      const persistence = await setModelRoleSetting(selection.action.role, assignment, path);
      rolePersisted = persistence.rolePersisted;
      lockReleaseError = persistence.lockReleaseError;
    } catch (error) {
      rolePersistenceError = errorMessage(error);
      rolePersisted = false;
    }
  }

  const liveSessionMutated =
    shouldApplyModel && (modelApplied || currentSelector !== beforeSelector || currentThinking !== beforeThinking);
  const needsRollback = liveSessionMutated && (!hostApplySucceeded || !rolePersisted);
  if (needsRollback && beforeModel !== undefined && pi.setModel) {
    const rollback = await rollbackSessionModel(pi, ctx, beforeModel, beforeSelector, beforeThinking);
    currentSelector = rollback.currentSelector;
    currentThinking = rollback.currentThinking;
    rollbackError = rollback.error;
    rolledBack = rollback.restored;
    if (rolledBack) {
      modelApplied = false;
      thinkingApplied = false;
    } else {
      modelApplied = currentSelector === assignment.model && currentSelector !== beforeSelector;
      thinkingApplied = currentThinking === selection.thinking && currentThinking !== beforeThinking;
    }
  }

  const customEntryAppended = await appendModelRoleEntry(
    pi,
    selection.action.role,
    assignment,
    beforeSelector,
    currentSelector,
    modelApplied,
    rolePersisted,
  );

  const runtimeEventRecorded = recordModelRoleRuntimeEvent(ctx, {
    role: selection.action.role,
    assignment: targetSelector,
    requestedThinking: selection.thinking,
    beforeModel: beforeSelector,
    currentModel: currentSelector,
    currentThinking,
    modelApplied,
    thinkingApplied,
    rolePersisted,
    ...(rolePersistenceError === undefined ? {} : { rolePersistenceError }),
    ...(lockReleaseError === undefined ? {} : { lockReleaseError }),
    customEntryAppended,
    configPath: path,
  });

  const succeeded = rolePersisted && hostApplySucceeded;
  const appliedState = await currentModelRoleState(pi, ctx, currentSelector);
  const evidenceWarnings = [
    ...(lockReleaseError === undefined ? [] : [lockReleaseError]),
    ...(!customEntryAppended ? ["session evidence unavailable"] : []),
    ...(!runtimeEventRecorded ? ["runtime event unavailable"] : []),
  ];
  let receiptKind: "success" | "warning" | "error";
  let receiptText: string;
  if (succeeded) {
    receiptKind = evidenceWarnings.length > 0 ? "warning" : "success";
    receiptText = [
      `${selection.action.tag} → ${targetSelector} saved${shouldApplyModel ? "; Current session updated" : ""}.`,
      ...(evidenceWarnings.length === 0 ? [] : [`Evidence warning: ${evidenceWarnings.join(", ")}.`]),
    ].join(" ");
  } else if (needsRollback && rolledBack) {
    receiptKind = "error";
    const primary =
      applyError ??
      `${selection.action.tag} route was not saved${rolePersistenceError ? `: ${rolePersistenceError}` : "."}`;
    receiptText = `${ensureSentence(primary)} Current session restored to ${formatLiveSession(currentSelector, currentThinking)}.`;
  } else if (needsRollback && rollbackError !== undefined) {
    if (!hostApplySucceeded) {
      receiptKind = "error";
      const primary = applyError ?? `${selection.action.tag} route was not saved.`;
      receiptText = `${ensureSentence(primary)} Rollback failed: ${rollbackError}. Current session is ${formatLiveSession(currentSelector, currentThinking)}.`;
    } else {
      receiptKind = "warning";
      receiptText = `Current session changed to ${formatLiveSession(currentSelector, currentThinking)}, but ${selection.action.tag} route was not saved${rolePersistenceError ? `: ${rolePersistenceError}` : "."} Rollback failed: ${rollbackError}.`;
    }
  } else if (needsRollback && hostApplySucceeded && !rolePersisted) {
    receiptKind = "warning";
    receiptText = `Current session changed to ${formatLiveSession(currentSelector ?? assignment.model, currentThinking ?? selection.thinking)}, but ${selection.action.tag} route was not saved${rolePersistenceError ? `: ${rolePersistenceError}` : "."}`;
  } else if (needsRollback) {
    receiptKind = "error";
    const primary = applyError ?? `${selection.action.tag} route was not saved.`;
    receiptText = `${ensureSentence(primary)} Current session remains ${formatLiveSession(currentSelector, currentThinking)}.`;
  } else {
    receiptKind = "error";
    receiptText = applyError ?? rolePersistenceError ?? `${selection.action.tag} route was not saved.`;
  }
  return {
    ...appliedState,
    receipt: { kind: receiptKind, text: receiptText },
  };
}

async function rollbackSessionModel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  beforeModel: ModelLike,
  beforeSelector: string | undefined,
  beforeThinking: ThinkingLevel | undefined,
): Promise<{
  currentSelector: string | undefined;
  currentThinking: ThinkingLevel | undefined;
  restored: boolean;
  error?: string;
}> {
  const errors: string[] = [];
  try {
    const restored = await pi.setModel!(beforeModel);
    if (restored === false) {
      errors.push(`Pi host refused to restore ${beforeSelector ?? "previous model"}`);
    }
  } catch (error) {
    errors.push(`model restore failed: ${errorMessage(error)}`);
  }
  const currentSelector = ctx.model ? modelSelector(ctx.model) : undefined;
  if (errors.length === 0 && beforeSelector !== undefined && currentSelector !== beforeSelector) {
    errors.push(`Current session stayed ${currentSelector ?? "unset"} instead of ${beforeSelector}`);
  }

  if (beforeThinking !== undefined && pi.setThinkingLevel && pi.getThinkingLevel) {
    try {
      pi.setThinkingLevel(beforeThinking);
    } catch (error) {
      errors.push(`effort restore failed: ${errorMessage(error)}`);
    }
  }
  let currentThinking: ThinkingLevel | undefined;
  try {
    currentThinking = pi.getThinkingLevel?.();
  } catch (error) {
    errors.push(`effort readback failed: ${errorMessage(error)}`);
  }
  if (
    beforeThinking !== undefined &&
    currentThinking !== undefined &&
    currentThinking !== beforeThinking &&
    !errors.some((item) => item.startsWith("effort "))
  ) {
    errors.push(`effort stayed ${currentThinking} instead of ${beforeThinking}`);
  }

  const modelMatches = beforeSelector === undefined || currentSelector === beforeSelector;
  const thinkingMatches = beforeThinking === undefined || currentThinking === beforeThinking;
  const restored = errors.length === 0 && modelMatches && thinkingMatches;
  return {
    currentSelector,
    currentThinking,
    restored,
    ...(errors.length === 0 ? {} : { error: errors.join("; ") }),
  };
}

function formatLiveSession(selector: string | undefined, thinking: ThinkingLevel | undefined): string {
  const modelText = selector ?? "unset";
  return thinking === undefined ? modelText : `${modelText} · effort ${thinking}`;
}

function ensureSentence(text: string): string {
  return text.endsWith(".") ? text : `${text}.`;
}

function assignmentFromModel(model: ModelLike, thinking: ThinkingLevel): ModelRoleAssignment | undefined {
  const selector = modelSelector(model);
  return selector ? { model: selector, thinking } : undefined;
}
