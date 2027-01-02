import { beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { AgentScreenController } from "../../../../extensions/agents/fleet/screens/agent-screen-controller.js";
import { AgentTerminalLease } from "../../../../extensions/agents/fleet/screens/terminal-lease.js";
import { createHarness } from "../../../test-harness.js";
import type { TUI } from "@earendil-works/pi-tui";

beforeAll(() => initTheme(undefined, false));

describe("exclusive terminal handoff", () => {
  it("stops host before starting child and restores once; can re-enter", () => {
    const events: string[] = [];
    const host = {
      terminal: {},
      getShowHardwareCursor: () => false,
      stop: () => events.push("host stop"),
      start: () => events.push("host start"),
      requestRender: vi.fn(),
    } as unknown as TUI;
    const lease = new AgentTerminalLease(host);
    vi.spyOn(lease.screen, "start").mockImplementation(() => {
      events.push("child start");
    });
    vi.spyOn(lease.screen, "stop").mockImplementation(() => {
      events.push("child stop");
    });
    lease.start();
    lease.start();
    lease.close();
    lease.close();
    expect(events).toEqual(["host stop", "child start", "child stop", "host start"]);
    lease.start();
    lease.close(true);
    expect(events.slice(4)).toEqual(["host stop", "child start", "child stop", "host start"]);
  });
  it("does not resurrect main on app shutdown", () => {
    const host = {
      terminal: {},
      getShowHardwareCursor: () => false,
      stop: vi.fn(),
      start: vi.fn(),
      requestRender: vi.fn(),
    } as unknown as TUI;
    const lease = new AgentTerminalLease(host);
    vi.spyOn(lease.screen, "start").mockImplementation(() => {});
    vi.spyOn(lease.screen, "stop").mockImplementation(() => {});
    lease.start();
    lease.close(false);
    lease.close();
    expect(host.start).not.toHaveBeenCalled();
  });
});

it("routes native page keys to mounted center details, then restores ordinary viewport scrolling", async () => {
  const { AgentTerminalScreen } = await import("../../../../extensions/agents/fleet/screens/terminal-lease.js");
  const { TuiAltScreen } = await import("@earendil-works/pi-tui");
  let input: ((data: string) => void) | undefined;
  const terminal = new Proxy(
    {
      columns: 80,
      rows: 24,
      kittyProtocolActive: false,
      start(onInput: (data: string) => void) {
        input = onInput;
      },
    },
    {
      get(target, key) {
        return Reflect.get(target, key) ?? (() => {});
      },
    },
  );
  const screen = new AgentTerminalScreen(terminal as unknown as TUI["terminal"]);
  const scrollDetailsBy = vi.fn();
  const root = { render: () => ["center"], invalidate() {}, scrollDetailsBy };
  const nativeScroll = vi.spyOn(TuiAltScreen.prototype, "scrollBy");
  screen.setLayoutRoot(root);
  screen.setFocus(root);
  screen.start();
  try {
    input!("\u001b[6~");
    expect(scrollDetailsBy).toHaveBeenLastCalledWith(expect.any(Number));
    expect(scrollDetailsBy.mock.calls.at(-1)![0]).toBeGreaterThan(0);
    input!("\u001b[5~");
    expect(scrollDetailsBy.mock.calls.at(-1)![0]).toBeLessThan(0);
    expect(nativeScroll).not.toHaveBeenCalled();
    screen.setLayoutRoot({ render: () => ["conversation"], invalidate() {} });
    input!("\u001b[6~");
    expect(nativeScroll).toHaveBeenCalledOnce();
    screen.setLayoutRoot(undefined);
    input!("\u001b[6~");
    expect(nativeScroll).toHaveBeenCalledTimes(2);
    expect(scrollDetailsBy).toHaveBeenCalledTimes(2);
  } finally {
    screen.stop();
    nativeScroll.mockRestore();
  }
});

describe("AgentScreenController.close lease release (M-7a)", () => {
  function makeLeaseHost(events: string[]) {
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
      { get: (t, k) => Reflect.get(t, k) ?? (() => {}) },
    );
    return {
      terminal,
      getShowHardwareCursor: () => false,
      stop: () => events.push("host:stop"),
      start: () => events.push("host:start"),
      requestRender: vi.fn(),
    };
  }

  it.each([
    { shutdown: false, expectedEvents: ["host:stop", "alt:start", "alt:stop", "host:start"] },
    { shutdown: true, expectedEvents: ["host:stop", "alt:start", "alt:stop"] },
  ])(
    "always closes the terminal lease when done throws synchronously (shutdown=$shutdown)",
    async ({ shutdown, expectedEvents }) => {
      const events: string[] = [];
      const host = makeLeaseHost(events);
      const h = createHarness();
      h.ctx.hasUI = true;
      let finishCustom!: () => void;
      h.ctx.ui.custom = (factory) =>
        new Promise((resolve) => {
          finishCustom = () => resolve({ kind: "closed" } as never);
          factory(host as never, {}, {}, () => {
            throw new Error("done callback failed synchronously");
          });
        });

      const controller = new AgentScreenController();
      const pending = controller.open(h.ctx);
      await vi.waitFor(() => expect(events).toEqual(["host:stop", "alt:start"]));

      expect(() => controller.close(shutdown)).toThrow("done callback failed synchronously");
      expect(events).toEqual(expectedEvents);

      finishCustom();
      await pending;
      if (!shutdown) controller.close(true);
    },
  );
});
