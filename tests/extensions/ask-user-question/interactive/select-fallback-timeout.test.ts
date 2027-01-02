import { afterEach, describe, expect, it, vi } from "vitest";
import {
  askMultiQuestion,
  askSingleSelectQuestion,
} from "../../../../extensions/ask-user-question/interactive/select-fallback.js";
import type { OmpQuestion } from "../../../../extensions/ask-user-question/question/question-prompt.js";
import { createHarness } from "../../../test-harness.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("select-fallback timeout and abort hardening (M-6)", () => {
  it("enforces one absolute deadline across askMultiQuestion checkbox toggles instead of resetting timeoutMs", async () => {
    vi.useFakeTimers();
    const h = createHarness(undefined, { mode: "rpc" });
    h.ctx.hasUI = true;

    const observedSignals: Array<AbortSignal | undefined> = [];
    let callCount = 0;
    h.ctx.ui.select = vi.fn((_title, _options, opts) => {
      callCount += 1;
      observedSignals.push(opts?.signal);
      if (callCount === 1) {
        return new Promise<string>((resolve) => {
          setTimeout(() => resolve("[ ] alpha"), 600);
        });
      }
      if (callCount === 2) {
        return new Promise<string>((resolve) => {
          setTimeout(() => resolve("[ ] beta"), 300);
        });
      }
      // Third iteration has only 100ms remaining of the original 1000ms budget.
      return new Promise<string>(() => {});
    });

    const question: OmpQuestion = {
      id: "pick",
      question: "Pick options",
      options: [{ label: "alpha" }, { label: "beta" }, { label: "gamma" }],
      multi: true,
    };

    let settled = false;
    const pending = askMultiQuestion(
      h.ctx,
      question,
      ["alpha", "beta", "gamma"],
      1000,
      new AbortController().signal,
    ).then((res) => {
      settled = true;
      return res;
    });

    // At 600ms: first toggle completes; 400ms remaining.
    await vi.advanceTimersByTimeAsync(600);
    expect(settled).toBe(false);
    expect(callCount).toBe(2);

    // At 900ms: second toggle completes; only 100ms remaining.
    await vi.advanceTimersByTimeAsync(300);
    expect(settled).toBe(false);
    expect(callCount).toBe(3);

    // At 1000ms total elapsed: must time out (not wait another 1000ms!).
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result).toEqual({
      selectedOptions: ["alpha", "beta"],
      cancelled: false,
      timedOut: true,
    });
    expect(observedSignals[2]?.aborted).toBe(true);
  });

  it("times out immediately without opening another dialog when remaining budget hits zero after a toggle", async () => {
    vi.useFakeTimers();
    const h = createHarness(undefined, { mode: "rpc" });
    h.ctx.hasUI = true;

    const selectMock = vi.fn((_title, _options, _opts) => {
      return new Promise<string>((resolve) => {
        // Completes right at the deadline boundary.
        setTimeout(() => resolve("[ ] alpha"), 500);
      });
    });
    h.ctx.ui.select = selectMock;

    const pending = askMultiQuestion(
      h.ctx,
      { id: "exact", question: "Pick?", options: [{ label: "alpha" }, { label: "beta" }], multi: true },
      ["alpha", "beta"],
      500,
      new AbortController().signal,
    );

    await vi.advanceTimersByTimeAsync(500);
    const result = await pending;
    expect(result).toEqual({ selectedOptions: ["alpha"], cancelled: false, timedOut: true });
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it("aborts the per-attempt select signal on timeout and prevents unhandledRejection from late select rejection", async () => {
    vi.useFakeTimers();
    const h = createHarness(undefined, { mode: "rpc" });
    h.ctx.hasUI = true;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    let attemptSignal: AbortSignal | undefined;
    let rejectLate: ((err: Error) => void) | undefined;
    h.ctx.ui.select = vi.fn((_title, _options, opts) => {
      attemptSignal = opts?.signal;
      return new Promise<string>((_resolve, reject) => {
        rejectLate = reject;
        opts?.signal?.addEventListener(
          "abort",
          () => {
            // Simulate a host dialog rejecting asynchronously after abort.
            queueMicrotask(() => reject(new Error("dialog aborted after timeout")));
          },
          { once: true },
        );
      });
    });

    try {
      const pending = askSingleSelectQuestion(
        h.ctx,
        { id: "single", question: "Continue?", options: [{ label: "yes" }, { label: "no" }], recommended: 1 },
        ["yes", "no"],
        250,
        new AbortController().signal,
      );

      await vi.advanceTimersByTimeAsync(250);
      const result = await pending;

      expect(result).toEqual({ selectedOptions: ["no"], cancelled: false, timedOut: true });
      expect(attemptSignal).toBeDefined();
      expect(attemptSignal?.aborted).toBe(true);

      // Flush microtasks and a macrotask to verify no unhandledRejection escapes.
      rejectLate?.(new Error("extra late rejection"));
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("forwards parent signal abort to the per-attempt select signal without unhandledRejection", async () => {
    const h = createHarness(undefined, { mode: "rpc" });
    h.ctx.hasUI = true;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    let attemptSignal: AbortSignal | undefined;
    h.ctx.ui.select = vi.fn((_title, _options, opts) => {
      attemptSignal = opts?.signal;
      return new Promise<string>((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("parent aborted")), { once: true });
      });
    });

    try {
      const parent = new AbortController();
      const pending = askSingleSelectQuestion(
        h.ctx,
        { id: "abort", question: "Pick?", options: [{ label: "a" }] },
        ["a"],
        undefined,
        parent.signal,
      );
      parent.abort(new Error("cancelled by caller"));
      const result = await pending;

      expect(result).toEqual({ selectedOptions: [], cancelled: true, timedOut: false });
      expect(attemptSignal?.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
