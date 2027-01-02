/**
 * extensions/workflows/operator/operator-surface.ts — The workflows extension's
 * context-bound operator surface.
 *
 * Every write to the `workflows` widget key and the `workflow.run` status lane
 * that is not a plain block render goes through here: the launch/activity
 * status line, the best-effort widget clear, and the one wording each handoff
 * pump outcome gets. Pure block construction stays in `operator-ui.ts`.
 */

import { setViewerExternalRows } from "../../_shared/operator/viewer-geometry.js";
import { coerceTheme } from "../../_shared/host/render/profile.js";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { setCommandWidget } from "../../_shared/operator/command-ui.js";
import { shortWorkflowRunId } from "../command/completion-presentation.js";
import type { ExtensionContext } from "../../_shared/host/pi-api.js";
import { prepareOperatorStatusClear, setOperatorStatus } from "../../_shared/operator/operator-status.js";
import type { WorkflowJournalLine } from "../runtime/workflow-runtime.js";
import { setOperatorWidget } from "../../_shared/operator/widget-render.js";
import type { WorkflowHandoffPumpResult } from "./operator-handoff-controller.js";
import { assertNever, workflowWarningBlock } from "./operator-ui.js";
import { renderMainWorkflowStatus } from "../transcript/workflow-transcript.js";

const WORKFLOW_STATUS_ID = "workflow.run";

/** Failures survive transient command cleanup until their own result is inspected. */
export class WorkflowFailureNotices {
  readonly #runs = new Map<string, string>();
  #ctx: ExtensionContext | undefined;

  publish(ctx: ExtensionContext, runId: string, reason: string): void {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    this.#ctx = ctx;
    this.#runs.set(runId, reason);
    this.#refresh();
  }

  reason(runId: string): string | undefined {
    return this.#runs.get(runId);
  }

  acknowledge(runId: string): void {
    if (this.#runs.delete(runId)) this.#refresh();
  }

  reset(): void {
    this.#runs.clear();
    this.#refresh();
    this.#ctx = undefined;
  }

  #refresh(): void {
    if (!this.#ctx) return;
    const runId = this.#runs.keys().next().value;
    const pending = this.#runs.size > 1 ? ` (+${this.#runs.size - 1})` : "";
    try {
      setCommandWidget(
        this.#ctx,
        "workflows-failure-notice",
        runId === undefined
          ? undefined
          : (_tui, theme) => ({
              invalidate() {},
              render(width: number) {
                const label = `✗ FAILED · #${shortWorkflowRunId(runId)}${pending}`;
                return [
                  truncateToWidth(
                    `${coerceTheme(theme).fg?.("error", label) ?? label} · /workflows status ${runId}`,
                    Math.max(1, width),
                  ),
                ];
              },
            }),
        { placement: "belowEditor" },
      );
      setViewerExternalRows("workflows-failure-notice", runId === undefined ? 0 : 1);
    } catch {
      setViewerExternalRows("workflows-failure-notice", 0);
      // A host that rejects the optional widget must still receive the durable receipt.
    }
  }
}

export function prepareWorkflowRunStatusClear(ctx: ExtensionContext): (() => void) | undefined {
  return prepareOperatorStatusClear(ctx, WORKFLOW_STATUS_ID);
}

export function setWorkflowLaunchStatus(ctx: ExtensionContext, kind: string, ref: string): () => void {
  return setOperatorStatus(ctx, {
    id: WORKFLOW_STATUS_ID,
    lane: "activity",
    priority: 70,
    wide: `WF launch · operator command · ${kind}:${ref}`,
    compact: `WF launch · operator cmd · ${ref}`,
    narrow: "WF launch",
  });
}

export function setWorkflowEventStatus(ctx: ExtensionContext, line: WorkflowJournalLine): (() => void) | undefined {
  const status = renderMainWorkflowStatus(line);
  if (status === undefined) return;
  return setOperatorStatus(ctx, {
    id: WORKFLOW_STATUS_ID,
    lane: "activity",
    priority: 70,
    wide: `WF ${status}`,
    compact: `WF ${status}`,
    narrow: line.kind === "error" ? "WF error" : line.kind === "phase" ? "WF phase" : "WF active",
  });
}

export function clearWorkflowHandoffNotice(ctx: ExtensionContext, runId: string): void {
  const key = `workflow.handoff.${runId}`;
  const clear = prepareOperatorStatusClear(ctx, key);
  if (!clear) return;
  clear();
  setCommandWidget(ctx, key, undefined);
}

export function presentWorkflowHandoffPumpResult(ctx: ExtensionContext, result: WorkflowHandoffPumpResult): void {
  switch (result.status) {
    case "none":
      return;
    case "started":
      clearWorkflowHandoffNotice(ctx, result.sourceRunId);
      return;
    case "postponed": {
      const key = `workflow.handoff.${result.runId}`;
      const label = `◐ awaiting operator · #${shortWorkflowRunId(result.runId)}`;
      setOperatorStatus(ctx, { id: key, lane: "blocking", priority: 75, wide: label, compact: label, narrow: label });
      setOperatorWidget(ctx, key, {
        type: "VIEW",
        subject: "Workflow handoff",
        primary: label,
        body: [
          `Answer: /workflows continue ${result.runId}`,
          `Decline / Stop waiting: /workflows continue ${result.runId} --decline`,
        ],
      });
      return;
    }
    case "busy":
      setOperatorWidget(
        ctx,
        "workflows",
        workflowWarningBlock(
          "Workflow question is already opening or Pi is not idle.",
          "Recovery: wait for the current interaction to finish, then retry /workflows.",
        ),
      );
      return;
    case "unavailable":
      setOperatorWidget(
        ctx,
        "workflows",
        workflowWarningBlock(
          `Workflow ${result.runId} needs an answer, but this Pi mode cannot open an interactive question.`,
          `Use: /workflows continue ${result.runId} --answer <text> or --decline`,
        ),
      );
      return;
    case "stale":
      setOperatorWidget(
        ctx,
        "workflows",
        workflowWarningBlock(
          "Workflow question was dropped because the Pi session changed.",
          "Recovery: retry /workflows in the current session.",
        ),
      );
      return;
    case "deferred":
      // Not a warning: the pump deliberately opened nothing. The previous
      // continuation consumed an answer and failed, so re-asking is the
      // operator's call, and this line says where that call lives.
      setOperatorWidget(ctx, "workflows", {
        type: "VIEW",
        subject: "Workflow handoff",
        primary: `Run ${result.runId} still awaits an operator answer; its previous continuation failed.`,
        metadata: ["The question is not reopened automatically after a failed continuation."],
        controls: [`Reopen: /workflows continue ${result.runId} --answer <text> or --decline`],
      });
      return;
    case "invalid":
    case "failed":
      setOperatorWidget(
        ctx,
        "workflows",
        workflowWarningBlock(result.message, "Inspect durable evidence: /workflows status <runId>"),
      );
      return;
    default:
      assertNever(result);
  }
}
