import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AbandonedInlineOperatorInteractionError,
  requestInlineOperatorInteraction,
  SupersededInlineOperatorInteractionError,
} from "../../../extensions/_shared/operator/operator-interaction.js";
import { requestOperatorQuestion } from "../../../extensions/_shared/operator/input/operator-question.js";
import {
  confirmWorkflowLaunch,
  WORKFLOW_LAUNCH_CONFIRM_TIMEOUT_MS,
} from "../../../extensions/workflows/tool/workflow-launch-confirmation.js";
import { probeSettlement } from "../../helpers/single-slot-host.js";
import { createHarness } from "../../test-harness.js";

describe("operator surfaces under faithful single-slot Pi host", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fences a displaced operator-question abort so it cannot clobber the newer inline surface", async () => {
    const harness = createHarness(undefined, { singleSlotHost: true });
    const host = harness.singleSlotHost!;
    const questionAbort = new AbortController();

    const displacedQuestion = requestOperatorQuestion(
      harness.ctx,
      {
        subject: "Workflow",
        question: "Approve deployment?",
        options: [{ label: "Ship" }, { label: "Hold" }],
      },
      { signal: questionAbort.signal },
    ).catch((error: unknown) => error);

    const firstMount = await host.waitForMount();
    expect(host.renderActive().join("\n")).toContain("Approve deployment?");

    // A competing inline surface (such as /ps or a newer clarification) takes
    // the single editor slot without disposing the displaced question.
    const newcomer = requestOperatorQuestion(harness.ctx, {
      subject: "Follow-up",
      question: "Select target environment",
      options: [{ label: "Staging" }, { label: "Production" }],
      allowCustom: false,
    });
    const secondMount = await host.waitForMount((mount) => mount.id !== firstMount.id);

    const displacedResult = await displacedQuestion;
    expect(displacedResult).toBeInstanceOf(SupersededInlineOperatorInteractionError);
    expect(host.activeComponent()).toBe(secondMount.component);

    // Triggering the displaced question's abort controller now fires its retained
    // done({ status: "cancelled" }) callback; the slot fence must swallow it so
    // the active newcomer stays mounted and zero clobbers occur.
    questionAbort.abort();
    expect(host.staleCloseClobbers).toEqual([]);
    expect(host.activeComponent()).toBe(secondMount.component);

    // Operator still answers the active newcomer cleanly via keystrokes.
    await host.sendInput(["\x1b[B", "\r"]);
    await expect(newcomer).resolves.toEqual({
      status: "answered",
      kind: "option",
      answer: "Production",
      label: "Production",
    });
    expect(host.mounted).toEqual([]);
    expect(host.staleCloseClobbers).toEqual([]);
  });

  it("cancels an active TUI operator-question cleanly when its AbortSignal fires", async () => {
    const harness = createHarness(undefined, { singleSlotHost: true });
    const host = harness.singleSlotHost!;
    const abort = new AbortController();

    const pending = requestOperatorQuestion(
      harness.ctx,
      {
        subject: "Gate",
        question: "Pick a branch",
        options: [{ label: "dev" }],
      },
      { signal: abort.signal },
    );
    await host.waitForMount();

    abort.abort();
    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(host.mounted).toEqual([]);
    expect(host.staleCloseClobbers).toEqual([]);
  });

  it("fails an inline operator interaction when its mounted component is disposed silently", async () => {
    const harness = createHarness(undefined, { singleSlotHost: true });
    const host = harness.singleSlotHost!;

    const opening = requestInlineOperatorInteraction<string>(harness.ctx, () => ({
      render: () => ["orphan"],
      invalidate: () => {},
    }));
    await host.waitForMount();

    // Disposing the mounted component without calling done() must not wedge the slot.
    host.activeComponent()?.dispose?.();
    await expect(opening).rejects.toBeInstanceOf(AbandonedInlineOperatorInteractionError);

    const next = requestInlineOperatorInteraction<string>(harness.ctx, (_tui, _theme, _keys, done) => ({
      render: () => ["recovered"],
      invalidate: () => {},
      handleInput: (key) => {
        if (key === "\r") done("recovered");
      },
    }));
    await host.waitForMount((mount) => mount.renderFrames[0]?.[0] === "recovered");
    await host.sendInput("\r");
    await expect(next).resolves.toBe("recovered");
  });

  it("closes RPC operator-question select() and input() dialogs cleanly on AbortSignal without leaking", async () => {
    const harness = createHarness(undefined, { mode: "rpc", singleSlotHost: true });
    harness.ctx.hasUI = true;
    const host = harness.singleSlotHost!;

    // 1. Text-only RPC question opens ctx.ui.input() and aborts cleanly.
    const textAbort = new AbortController();
    const textQuestion = requestOperatorQuestion(
      harness.ctx,
      {
        subject: "Workflow",
        question: "Describe release notes",
        options: [],
        allowCustom: true,
      },
      { signal: textAbort.signal },
    );
    const inputDialog = await host.waitForDialog((dialog) => dialog.kind === "input" && dialog.open);
    expect(inputDialog.signal).toBe(textAbort.signal);
    textAbort.abort();
    await expect(textQuestion).resolves.toEqual({ status: "cancelled" });
    expect(inputDialog.outcome).toBe("aborted");
    expect(host.openDialogs()).toEqual([]);

    // 2. Option RPC question opens ctx.ui.select() and aborts cleanly.
    const selectAbort = new AbortController();
    const selectQuestion = requestOperatorQuestion(
      harness.ctx,
      {
        subject: "Workflow",
        question: "Choose strategy",
        options: [{ label: "Fast" }, { label: "Thorough" }],
        allowCustom: true,
      },
      { signal: selectAbort.signal },
    );
    const selectDialog = await host.waitForDialog((dialog) => dialog.kind === "select" && dialog.open);
    expect(selectDialog.signal).toBe(selectAbort.signal);
    selectAbort.abort();
    await expect(selectQuestion).resolves.toEqual({ status: "cancelled" });
    expect(selectDialog.outcome).toBe("aborted");
    expect(host.openDialogs()).toEqual([]);

    // 3. Selecting custom option chains into ctx.ui.input() with the same signal;
    //    aborting mid-input closes the second dialog with zero leaks.
    const chainAbort = new AbortController();
    const chainQuestion = requestOperatorQuestion(
      harness.ctx,
      {
        subject: "Workflow",
        question: "Choose strategy",
        options: [{ label: "Fast" }],
        allowCustom: true,
        customLabel: "Custom reply",
      },
      { signal: chainAbort.signal },
    );
    const firstStep = await host.waitForDialog((dialog) => dialog.kind === "select" && dialog.open);
    firstStep.resolve("Custom reply");

    const secondStep = await host.waitForDialog((dialog) => dialog.kind === "input" && dialog.open);
    expect(secondStep.signal).toBe(chainAbort.signal);
    expect(await probeSettlement(chainQuestion)).toEqual({ settled: false });
    chainAbort.abort();

    await expect(chainQuestion).resolves.toEqual({ status: "cancelled" });
    expect(secondStep.outcome).toBe("aborted");
    expect(host.openDialogs()).toEqual([]);
  });

  it("closes workflow launch confirmation dialogs cleanly on parent abort and timeout", async () => {
    vi.useFakeTimers();
    const harness = createHarness(undefined, { singleSlotHost: true });
    const host = harness.singleSlotHost!;

    // 1. Parent tool-call abort closes the open confirm dialog immediately.
    const parentAbort = new AbortController();
    const abortedLaunch = confirmWorkflowLaunch(harness.ctx, parentAbort.signal, "deploy", ["Workflow: deploy"]);
    const confirmDialog = await host.waitForDialog((dialog) => dialog.kind === "confirm" && dialog.open);
    expect(confirmDialog.timeout).toBe(WORKFLOW_LAUNCH_CONFIRM_TIMEOUT_MS);
    expect(confirmDialog.signal).toBeDefined();

    parentAbort.abort();
    const abortedResult = await abortedLaunch;
    expect(abortedResult?.isError).toBe(true);
    expect(abortedResult?.details?.cancellationReason).toBe("aborted");
    expect(confirmDialog.outcome).toBe("aborted");
    expect(host.openDialogs()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // 2. Timeout closes the open confirm dialog cleanly without leaking timers or dialogs.
    const liveAbort = new AbortController();
    const timedOutLaunch = confirmWorkflowLaunch(harness.ctx, liveAbort.signal, "deploy", ["Workflow: deploy"]);
    const timedDialog = await host.waitForDialog((dialog) => dialog.kind === "confirm" && dialog.open);

    await vi.advanceTimersByTimeAsync(WORKFLOW_LAUNCH_CONFIRM_TIMEOUT_MS);
    const timedOutResult = await timedOutLaunch;
    expect(timedOutResult?.isError).toBe(true);
    expect(timedOutResult?.details?.cancellationReason).toBe("timed-out");
    expect(timedDialog.open).toBe(false);
    expect(["aborted", "timed-out"]).toContain(timedDialog.outcome);
    expect(host.openDialogs()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
