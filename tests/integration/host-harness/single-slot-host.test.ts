import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomUiComponent } from "../../../extensions/_shared/host/pi-api.js";
import { createSingleSlotHost, probeSettlement } from "../../helpers/single-slot-host.js";
import { createHarness } from "../../test-harness.js";

function labeledComponent(label: string, onDispose?: () => void, onInput?: (data: string) => void): CustomUiComponent {
  return {
    render: () => [label],
    invalidate: () => {},
    ...(onDispose === undefined ? {} : { dispose: onDispose }),
    ...(onInput === undefined ? {} : { handleInput: onInput }),
  };
}

describe("single-slot Pi host fixture", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("detaches a displaced non-overlay component without calling dispose() or settling its promise", async () => {
    const host = createSingleSlotHost();
    let firstDisposed = 0;
    let firstDone: ((value: string) => void) | undefined;

    const first = host.ui.custom<string>((_tui, _theme, _keys, done) => {
      firstDone = done;
      return labeledComponent("first", () => {
        firstDisposed += 1;
      });
    });
    const firstMount = await host.waitForMount((mount) => mount.renderFrames[0]?.[0] === "first");
    expect(host.activeComponent()).toBe(firstMount.component);

    let secondDone: ((value: string) => void) | undefined;
    const second = host.ui.custom<string>((_tui, _theme, _keys, done) => {
      secondDone = done;
      return labeledComponent("second");
    });
    const secondMount = await host.waitForMount((mount) => mount.renderFrames[0]?.[0] === "second");

    // Single editor slot: second replaces first silently without disposing first
    // and without settling first's custom() promise.
    expect(host.mounted).toEqual([secondMount.component]);
    expect(host.activeComponent()).toBe(secondMount.component);
    expect(firstMount.displaced).toBe(true);
    expect(firstMount.settled).toBe(false);
    expect(firstDisposed).toBe(0);
    expect(host.unsettledMounts()).toEqual([firstMount, secondMount]);
    expect(await probeSettlement(first)).toEqual({ settled: false });

    // Closing the active component settles it and restores the editor slot.
    secondDone?.("second-ok");
    await expect(second).resolves.toBe("second-ok");
    expect(host.mounted).toEqual([]);
    expect(host.staleCloseClobbers).toEqual([]);
    expect(firstDone).toBeDefined();
    expect(host.unsettledMounts()).toEqual([firstMount]);
  });

  it("reproduces and records stale-close clobbering when an unfenced displaced component closes late", async () => {
    const host = createSingleSlotHost();
    let firstDone: ((value: string) => void) | undefined;

    const first = host.ui.custom<string>((_tui, _theme, _keys, done) => {
      firstDone = done;
      return labeledComponent("first");
    });
    const firstMount = await host.waitForMount();

    const second = host.ui.custom<string>(() => labeledComponent("second"));
    const secondMount = await host.waitForMount((mount) => mount.id !== firstMount.id);

    // Without requestInlineOperatorInteraction's fence, Pi's raw close clears
    // editorContainer unconditionally and wipes the newer surface off screen.
    firstDone?.("late-first");
    await expect(first).resolves.toBe("late-first");
    expect(host.mounted).toEqual([]);
    expect(host.staleCloseClobbers).toEqual([
      {
        mountId: firstMount.id,
        displacedComponent: firstMount.component,
        clobberedComponent: secondMount.component,
        value: "late-first",
      },
    ]);
    expect(await probeSettlement(second)).toEqual({ settled: false });
  });

  it("restores the editor slot when a factory rejects and leaves overlays independent of the editor slot", async () => {
    const host = createSingleSlotHost();
    const incumbent = host.ui.custom<string>(() => labeledComponent("incumbent"));
    const incumbentMount = await host.waitForMount();

    // Overlay mounts alongside the editor slot without displacing it.
    let overlayDone: ((value: string) => void) | undefined;
    const overlay = host.ui.custom<string>(
      (_tui, _theme, _keys, done) => {
        overlayDone = done;
        return labeledComponent("overlay");
      },
      { overlay: true },
    );
    const overlayMount = await host.waitForMount((mount) => mount.overlay);
    expect(host.mounted).toEqual([incumbentMount.component]);
    expect(host.overlays).toEqual([overlayMount.component]);

    overlayDone?.("overlay-done");
    await expect(overlay).resolves.toBe("overlay-done");
    expect(host.overlays).toEqual([]);
    expect(host.mounted).toEqual([incumbentMount.component]);

    // A failing non-overlay factory runs Pi's restoreEditor() and clears the slot.
    await expect(
      host.ui.custom<string>(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(host.mounted).toEqual([]);
    expect(incumbentMount.displaced).toBe(true);
    expect(await probeSettlement(incumbent)).toEqual({ settled: false });
  });

  it("delivers input frames deterministically to the mounted component and fails when the slot is empty", async () => {
    const host = createSingleSlotHost();
    await expect(host.sendInput("\r")).rejects.toThrow("no active component is mounted");

    let buffer = "";
    const opening = host.ui.custom<string>((tui, _theme, _keys, done) => ({
      render: () => [`value:${buffer}`],
      invalidate: () => {},
      handleInput(data: string) {
        if (data === "\r") {
          done(buffer);
          return;
        }
        buffer += data;
        tui.requestRender();
      },
    }));
    await host.waitForMount();
    expect(host.renderActive()).toEqual(["value:"]);

    const afterTyping = await host.sendInput(["o", "k"]);
    expect(afterTyping).toEqual(["value:ok"]);

    await host.sendInput("\r");
    await expect(opening).resolves.toBe("ok");
    expect(host.activeComponent()).toBeUndefined();
  });

  it("honors opts.signal abort semantics for select(), input(), and confirm() without leaking dialogs", async () => {
    const host = createSingleSlotHost();

    // Pre-aborted signals settle immediately without opening a dialog or consuming queued replies.
    host.selectQueue.push("A");
    host.inputQueue.push("typed");
    host.confirmQueue.push(true);
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();

    await expect(host.ui.select("Pick", ["A", "B"], { signal: alreadyAborted.signal })).resolves.toBeUndefined();
    await expect(host.ui.input("Enter", "placeholder", { signal: alreadyAborted.signal })).resolves.toBeUndefined();
    await expect(host.ui.confirm("Sure?", "Proceed", { signal: alreadyAborted.signal })).resolves.toBe(false);
    expect(host.selectQueue).toEqual(["A"]);
    expect(host.inputQueue).toEqual(["typed"]);
    expect(host.confirmQueue).toEqual([true]);
    expect(host.openDialogs()).toEqual([]);

    // Active dialogs close cleanly when their AbortSignal fires mid-flight.
    host.selectQueue.length = 0;
    host.inputQueue.length = 0;
    host.confirmQueue.length = 0;

    const selectAbort = new AbortController();
    const selectPromise = host.ui.select("Pick live", ["A", "B"], { signal: selectAbort.signal });
    const selectDialog = await host.waitForDialog((dialog) => dialog.kind === "select" && dialog.open);
    expect(host.openDialogs()).toEqual([selectDialog]);
    selectAbort.abort();
    await expect(selectPromise).resolves.toBeUndefined();
    expect(selectDialog.outcome).toBe("aborted");
    expect(host.openDialogs()).toEqual([]);

    const inputAbort = new AbortController();
    const inputPromise = host.ui.input("Type live", "hint", { signal: inputAbort.signal });
    const inputDialog = await host.waitForDialog((dialog) => dialog.kind === "input" && dialog.open);
    inputAbort.abort();
    await expect(inputPromise).resolves.toBeUndefined();
    expect(inputDialog.outcome).toBe("aborted");

    const confirmAbort = new AbortController();
    const confirmPromise = host.ui.confirm("Confirm live", "Details", { signal: confirmAbort.signal });
    const confirmDialog = await host.waitForDialog((dialog) => dialog.kind === "confirm" && dialog.open);
    confirmAbort.abort();
    await expect(confirmPromise).resolves.toBe(false);
    expect(confirmDialog.outcome).toBe("aborted");
    expect(host.openDialogs()).toEqual([]);
  });

  it("honors opts.timeout with fake timers and real timers, and detects leaked dialogs without signal or timeout", async () => {
    vi.useFakeTimers();
    const host = createSingleSlotHost();

    const selectPromise = host.ui.select("Timed select", ["One"], { timeout: 2_000 });
    const inputPromise = host.ui.input("Timed input", "hint", { timeout: 3_000 });
    const confirmPromise = host.ui.confirm("Timed confirm", "Proceed?", { timeout: 4_000 });
    expect(host.openDialogs()).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(selectPromise).resolves.toBeUndefined();
    expect(host.openDialogs()).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(inputPromise).resolves.toBeUndefined();
    expect(host.openDialogs()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(confirmPromise).resolves.toBe(false);
    expect(host.openDialogs()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // Real-timer timeout check
    vi.useRealTimers();
    const realConfirm = host.ui.confirm("Short real timeout", "Body", { timeout: 15 });
    await expect(realConfirm).resolves.toBe(false);
    expect(host.dialogs.at(-1)?.outcome).toBe("timed-out");

    // Leak detection: dialog opened without signal/timeout stays in leakedDialogs() until answered or cancelled.
    const leaked = host.ui.select("Unbounded dialog", ["A", "B"]);
    expect(host.leakedDialogs()).toHaveLength(1);
    expect(host.leakedDialogs()[0]?.title).toBe("Unbounded dialog");
    expect(host.resolveOpenDialog("B", "select")).toBe(true);
    await expect(leaked).resolves.toBe("B");
    expect(host.leakedDialogs()).toEqual([]);
    host.dispose();
  });

  it("wires cleanly into createHarness({ singleSlotHost: true }) in both TUI and RPC modes", async () => {
    const tuiHarness = createHarness(undefined, { singleSlotHost: true });
    expect(tuiHarness.singleSlotHost).toBeDefined();

    const mounted = tuiHarness.ctx.ui.custom!<string>((_tui, _theme, _keys, done) => ({
      render: () => ["wired-custom"],
      invalidate: () => {},
      handleInput: (key) => {
        if (key === "\r") done("wired-ok");
      },
    }));
    await tuiHarness.singleSlotHost!.waitForMount();
    expect(tuiHarness.customComponents).toHaveLength(1);
    expect(tuiHarness.customRenderFrames[0]).toEqual(["wired-custom"]);
    await tuiHarness.singleSlotHost!.sendInput("\r");
    await expect(mounted).resolves.toBe("wired-ok");

    // RPC mode keeps ctx.ui.custom undefined while upgrading select/input/confirm.
    const rpcHarness = createHarness(undefined, { mode: "rpc", singleSlotHost: true });
    expect(rpcHarness.ctx.ui.custom).toBeUndefined();
    const abort = new AbortController();
    const rpcSelect = rpcHarness.ctx.ui.select("RPC pick", ["One", "Two"], { signal: abort.signal });
    expect(rpcHarness.selectCalls).toHaveLength(1);
    expect(rpcHarness.singleSlotHost!.openDialogs()).toHaveLength(1);
    abort.abort();
    await expect(rpcSelect).resolves.toBeUndefined();
    expect(rpcHarness.singleSlotHost!.openDialogs()).toEqual([]);
  });
});
