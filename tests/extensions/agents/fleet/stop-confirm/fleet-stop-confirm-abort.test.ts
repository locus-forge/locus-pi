import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import agents from "../../../../../extensions/agents/index.js";
import { agentLiveStore } from "../../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import {
  FLEET_FOCUS_FALLBACK_SHORTCUT,
  fleetMenuState,
} from "../../../../../extensions/_shared/agent-runtime/ui/fleet-menu.js";
import { createHarness, emit } from "../../../../test-harness.js";

describe("fleet menu stop confirmation abort lifecycle", () => {
  function resetFleet(): void {
    fleetMenuState.setFocused(false);
    fleetMenuState.setVisibleRows([]);
    fleetMenuState.setEmptyEditorFocusAvailable(false);
    fleetMenuState.setFallbackFocusAvailable(false);
    agentLiveStore.reset();
  }

  beforeEach(resetFleet);
  afterEach(resetFleet);

  function workingRow(id: string, title: string) {
    const created = agentLiveStore.begin({ id, agentName: "reviewer", label: title, title });
    return agentLiveStore.patch(created.id, { status: "working" })!;
  }

  it("aborts the stop confirmation signal immediately when the target row finishes mid-dialog", async () => {
    const active = workingRow("abort-on-finish", "finishing worker");
    const cancel = vi.fn();
    agentLiveStore.registerCancel(active.id, cancel);
    const h = createHarness();
    h.ctx.hasUI = true;
    agents(h.pi);

    const listenersBefore = agentLiveStore.emitter.listenerCount("change");
    let capturedSignal: AbortSignal | undefined;
    h.ctx.ui.confirm = vi.fn(
      (_title, _message, opts) =>
        new Promise<boolean>((resolve) => {
          capturedSignal = opts?.signal;
          if (capturedSignal?.aborted) {
            resolve(false);
            return;
          }
          capturedSignal?.addEventListener("abort", () => resolve(false), { once: true });
        }),
    );
    h.customInputQueue.push("x");

    const stopping = h.shortcuts.get(FLEET_FOCUS_FALLBACK_SHORTCUT)!.handler(h.ctx);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    agentLiveStore.patch(active.id, { status: "done" });
    await stopping;

    expect(capturedSignal?.aborted).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(h.notifications).toContain(`Agent ${active.id} is no longer stoppable.`);
    expect(h.notifications).not.toContain("Agent continues running.");
    expect(agentLiveStore.emitter.listenerCount("change")).toBe(listenersBefore);
  });

  it("aborts cleanly when cancellation authority is replaced and the host rejects on abort", async () => {
    const original = workingRow("abort-on-replace", "original worker");
    const originalCancel = vi.fn();
    agentLiveStore.registerCancel(original.id, originalCancel);
    const h = createHarness();
    h.ctx.hasUI = true;
    agents(h.pi);

    const listenersBefore = agentLiveStore.emitter.listenerCount("change");
    let capturedSignal: AbortSignal | undefined;
    h.ctx.ui.confirm = vi.fn(
      (_title, _message, opts) =>
        new Promise<boolean>((_resolve, reject) => {
          capturedSignal = opts?.signal;
          capturedSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        }),
    );
    h.customInputQueue.push("x");

    const stopping = h.shortcuts.get(FLEET_FOCUS_FALLBACK_SHORTCUT)!.handler(h.ctx);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    const replacement = workingRow(original.id, "replacement worker");
    const replacementCancel = vi.fn();
    agentLiveStore.registerCancel(replacement.id, replacementCancel);
    await stopping;

    expect(capturedSignal?.aborted).toBe(true);
    expect(originalCancel).not.toHaveBeenCalled();
    expect(replacementCancel).not.toHaveBeenCalled();
    expect(h.notifications).toContain(`Agent ${original.id} is no longer stoppable.`);
    expect(agentLiveStore.emitter.listenerCount("change")).toBe(listenersBefore);
  });

  it("aborts the stop confirmation immediately when session ownership is invalidated", async () => {
    const active = workingRow("abort-on-shutdown", "shutdown worker");
    const cancel = vi.fn();
    agentLiveStore.registerCancel(active.id, cancel);
    const h = createHarness();
    h.ctx.hasUI = true;
    agents(h.pi);

    const listenersBefore = agentLiveStore.emitter.listenerCount("change");
    let capturedSignal: AbortSignal | undefined;
    h.ctx.ui.confirm = vi.fn(
      (_title, _message, opts) =>
        new Promise<boolean>((resolve) => {
          capturedSignal = opts?.signal;
          capturedSignal?.addEventListener("abort", () => resolve(false), { once: true });
        }),
    );
    h.customInputQueue.push("x");

    const stopping = h.shortcuts.get(FLEET_FOCUS_FALLBACK_SHORTCUT)!.handler(h.ctx);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    await emit(h, "session_shutdown");
    await stopping;

    expect(capturedSignal?.aborted).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(h.notifications).not.toContain(`Agent ${active.id} is no longer stoppable.`);
    expect(h.notifications).not.toContain("Agent continues running.");
    expect(agentLiveStore.emitter.listenerCount("change")).toBe(listenersBefore);
  });
});
