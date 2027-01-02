import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityStore } from "../../../extensions/_shared/agent-runtime/activity-store.js";
import { agentLiveStore } from "../../../extensions/_shared/agent-runtime/agent-live-store.js";
import { fleetMenuState } from "../../../extensions/_shared/agent-runtime/ui/fleet-menu.js";
import { requestOperatorQuestion } from "../../../extensions/_shared/operator/input/operator-question.js";
import { executeAgentDrillCommand } from "../../../extensions/agents/fleet/drill-command.js";
import { createAgentFleetMenuController } from "../../../extensions/agents/fleet/fleet-menu-controller.js";
import { AgentScreenController } from "../../../extensions/agents/fleet/screens/agent-screen-controller.js";
import {
  disposeAgentSessionViewers,
  hasActiveAgentSessionViewer,
} from "../../../extensions/agents/fleet/session-viewer.js";
import { flushMicrotasks, probeSettlement } from "../../helpers/single-slot-host.js";
import { createHarness } from "../../test-harness.js";

function makeAgentTerminalHost(events: string[]) {
  const terminal = new Proxy(
    {
      columns: 120,
      rows: 24,
      kittyProtocolActive: false,
      write() {},
      start() {
        events.push("alt:start");
      },
      stop() {
        events.push("alt:stop");
      },
    },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
  );
  return {
    terminal,
    getShowHardwareCursor: () => false,
    stop: () => events.push("host:stop"),
    start: () => events.push("host:start"),
    requestRender: vi.fn(),
  };
}

beforeAll(() => initTheme(undefined, false));

beforeEach(() => {
  disposeAgentSessionViewers();
  agentLiveStore.reset();
  activityStore.agents.clear();
  activityStore.workflows.clear();
  fleetMenuState.setFocused(false);
  fleetMenuState.setVisibleRows([]);
});

afterEach(() => {
  disposeAgentSessionViewers();
  agentLiveStore.reset();
  activityStore.agents.clear();
  activityStore.workflows.clear();
  fleetMenuState.setFocused(false);
  fleetMenuState.setVisibleRows([]);
});

describe("agent interactive surfaces under faithful single-slot Pi host", () => {
  it("supersedes the fleet menu cleanly without letting late invalidate() clobber a competing question", async () => {
    const harness = createHarness(undefined, { singleSlotHost: true });
    harness.ctx.hasUI = true;
    const host = harness.singleSlotHost!;

    const exec = agentLiveStore.beginExecution({ id: "worker-1", label: "Implement feature" });
    agentLiveStore.patchExecution(exec, { status: "working" });

    const fleetMenu = createAgentFleetMenuController({ capture: () => 1, isCurrent: () => true });
    const fleetPromise = fleetMenu.open(harness.ctx);
    const fleetMount = await host.waitForMount();
    expect(fleetMenuState.focused).toBe(true);

    // Competing workflow question takes the single editor slot.
    const questionPromise = requestOperatorQuestion(harness.ctx, {
      subject: "Workflow",
      question: "Continue after review?",
      options: [{ label: "Yes" }, { label: "No" }],
      allowCustom: false,
    });
    const questionMount = await host.waitForMount((mount) => mount.id !== fleetMount.id);

    // Fleet menu catches SupersededInlineOperatorInteractionError and settles cleanly.
    await fleetPromise;
    expect(fleetMenuState.focused).toBe(false);
    expect(host.activeComponent()).toBe(questionMount.component);

    // A later session invalidation calling component.close() must remain fenced
    // and never blank the active question.
    fleetMenu.invalidate();
    expect(host.staleCloseClobbers).toEqual([]);
    expect(host.activeComponent()).toBe(questionMount.component);

    await host.sendInput("\r");
    await expect(questionPromise).resolves.toEqual({
      status: "answered",
      kind: "option",
      answer: "Yes",
      label: "Yes",
    });
    expect(host.mounted).toEqual([]);
  });

  it("tracks fleet-menu stop confirmation dialog lifecycle on the single-slot host", async () => {
    const harness = createHarness(undefined, { singleSlotHost: true });
    harness.ctx.hasUI = true;
    const host = harness.singleSlotHost!;

    const exec = agentLiveStore.beginExecution({ id: "worker-stop", label: "Stoppable worker" });
    const cancelSpy = vi.fn();
    agentLiveStore.registerCancelForExecution(exec, cancelSpy);
    agentLiveStore.patchExecution(exec, { status: "working" });

    const fleetMenu = createAgentFleetMenuController({ capture: () => 1, isCurrent: () => true });
    const fleetPromise = fleetMenu.open(harness.ctx);
    await host.waitForMount();

    // Press "x" to request stopping the selected live agent row.
    await host.sendInput("x");
    const confirmDialog = await host.waitForDialog((dialog) => dialog.kind === "confirm" && dialog.open);
    expect(confirmDialog.title).toBe("Stop agent?");
    // PR #150 hardened fleet-menu-controller to pass an AbortSignal into ctx.ui.confirm()
    // so stop confirmations unwind cleanly if the fleet menu is invalidated or aborted.
    expect(confirmDialog.signal).toBeInstanceOf(AbortSignal);
    expect(confirmDialog.signal?.aborted).toBe(false);
    expect(confirmDialog.timeout).toBeUndefined();
    expect(host.openDialogs()).toEqual([confirmDialog]);

    confirmDialog.resolve(true);
    await fleetPromise;
    expect(cancelSpy).toHaveBeenCalledOnce();
    expect(host.openDialogs()).toEqual([]);
    fleetMenu.invalidate();
  });

  it("closes AgentSessionViewer cleanly on Escape and disposes cleanly when displaced by a competing interaction", async () => {
    const harness = createHarness(undefined, { singleSlotHost: true });
    harness.ctx.hasUI = true;
    const host = harness.singleSlotHost!;

    const exec = agentLiveStore.beginExecution({ id: "drill-worker", label: "Drill target" });
    agentLiveStore.patchExecution(exec, { status: "working" });
    const authority = { capture: () => 1, isCurrent: () => true };

    // 1. Normal Escape close: AgentSessionViewer disposes itself before calling done().
    const firstDrill = executeAgentDrillCommand(harness.ctx, { target: "drill-worker" }, authority);
    await host.waitForMount();
    expect(hasActiveAgentSessionViewer()).toBe(true);

    await host.sendInput("\x1b");
    await expect(firstDrill).resolves.toBe("back");
    expect(hasActiveAgentSessionViewer()).toBe(false);
    expect(host.mounted).toEqual([]);
    expect(host.staleCloseClobbers).toEqual([]);

    // 2. Single-slot displacement by a competing operator question settles the
    //    drill command cleanly, disposes the viewer, and never clobbers the question.
    const secondDrill = executeAgentDrillCommand(harness.ctx, { target: "drill-worker" }, authority);
    const drillMount = await host.waitForMount((mount) => !mount.settled);
    expect(hasActiveAgentSessionViewer()).toBe(true);

    const questionPromise = requestOperatorQuestion(harness.ctx, {
      subject: "Gate",
      question: "Approve next step?",
      options: [{ label: "Proceed" }],
      allowCustom: false,
    });
    const questionMount = await host.waitForMount((mount) => mount.id > drillMount.id);

    await expect(secondDrill).resolves.toBeUndefined();
    expect(hasActiveAgentSessionViewer()).toBe(false);
    expect(host.staleCloseClobbers).toEqual([]);
    expect(host.activeComponent()).toBe(questionMount.component);

    await host.sendInput("\r");
    await expect(questionPromise).resolves.toEqual({
      status: "answered",
      kind: "option",
      answer: "Proceed",
      label: "Proceed",
    });
    expect(host.mounted).toEqual([]);
  });

  it("exposes AgentScreenController normal lease lifecycle and its pre-existing unfenced displacement gap", async () => {
    const events: string[] = [];
    const tui = makeAgentTerminalHost(events);
    const harness = createHarness(undefined, { singleSlotHost: { tui } });
    harness.ctx.hasUI = true;
    const host = harness.singleSlotHost!;

    // 1. Normal lifecycle: open mounts inert slot component, starts alt-screen lease,
    //    and close() restores the host cleanly with zero clobbers.
    const normalController = new AgentScreenController();
    const normalOpen = normalController.open(harness.ctx);
    await host.waitForMount();
    await flushMicrotasks(() => events.includes("alt:start"));
    expect(events).toEqual(["host:stop", "alt:start"]);

    normalController.close();
    await expect(normalOpen).resolves.toEqual({ kind: "closed" });
    expect(events).toEqual(["host:stop", "alt:start", "alt:stop", "host:start"]);
    expect(host.mounted).toEqual([]);
    expect(host.staleCloseClobbers).toEqual([]);
    normalController.close(true);

    // 2. Single-slot displacement: AgentScreenController currently calls raw
    //    ctx.ui.custom(..., { overlay: false }) instead of requestInlineOperatorInteraction.
    //    When a competing inline surface mounts in the single editor slot:
    //    - AgentScreenController's component is detached without dispose()
    //    - controller.open() stays pending and its terminal lease stays active
    //    - Calling controller.close() later invokes the unfenced raw done(),
    //      clobbering the active surface out of the editor slot.
    events.length = 0;
    const displacedController = new AgentScreenController();
    const displacedOpen = displacedController.open(harness.ctx);
    const screenMount = await host.waitForMount();
    await flushMicrotasks(() => events.includes("alt:start"));
    expect(events).toEqual(["host:stop", "alt:start"]);

    const competingQuestion = requestOperatorQuestion(harness.ctx, {
      subject: "Workflow",
      question: "Competing question",
      options: [{ label: "Answer" }],
      allowCustom: false,
    });
    const questionMount = await host.waitForMount((mount) => mount.id > screenMount.id);

    expect(screenMount.displaced).toBe(true);
    expect(await probeSettlement(displacedOpen)).toEqual({ settled: false });
    expect(events).toEqual(["host:stop", "alt:start"]);

    // Late close() on the displaced controller runs its unfenced raw done() callback,
    // which clears the single editor container holding the active question.
    displacedController.close(true);
    await expect(displacedOpen).resolves.toEqual({ kind: "closed" });
    expect(host.staleCloseClobbers).toHaveLength(1);
    expect(host.staleCloseClobbers[0]?.clobberedComponent).toBe(questionMount.component);
    expect(host.mounted).toEqual([]);

    // Resolve the clobbered question cleanly via its own component handle so no promise leaks.
    questionMount.component.handleInput?.("\x1b");
    await expect(competingQuestion).resolves.toEqual({ status: "cancelled" });
  });
});
