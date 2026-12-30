import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, expect, it, vi } from "vitest";
import {
  AgentsCommandCenter,
  commandCenterCounts,
  commandCenterNavigationRows,
  commandCenterRows,
} from "../../../../../extensions/agents/fleet/command-center/center.js";
import { activityStore } from "../../../../../extensions/_shared/agent-runtime/activity-store.js";
import { agentLiveStore } from "../../../../../extensions/_shared/agent-runtime/agent-live-store.js";

beforeEach(() => {
  agentLiveStore.reset();
  activityStore.agents.clear();
  activityStore.workflows.clear();
});

const plain = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");

function begin(id: string, options: { agentName?: string; displayName?: string; projectRoot?: string } = {}) {
  const execution = agentLiveStore.beginExecution({
    id,
    projectRoot: options.projectRoot ?? "/project",
    label: "Check task",
    request: "Inspect workspace",
    ...(options.agentName ? { agentName: options.agentName } : {}),
  });
  if (options.displayName) agentLiveStore.patchExecution(execution, { displayName: options.displayName });
  return execution;
}

it("places Side chat as kind:'side' key:'side' directly under Main conversation and before separator/projects", () => {
  begin("worker");
  const withoutSide = commandCenterNavigationRows(activityStore);
  expect(withoutSide.some((row) => row.kind === "side")).toBe(false);

  const withSide = commandCenterNavigationRows(activityStore, new Map(), "running");
  expect(withSide.slice(0, 4).map((row) => ({ key: row.key, kind: row.kind }))).toEqual([
    { key: "main", kind: "main" },
    { key: "side", kind: "side" },
    { key: "gap:main", kind: "gap" },
    { key: "project:/project", kind: "project" },
  ]);
  expect(withSide[1]?.sideStatus).toBe("running");
  expect(commandCenterRows(activityStore).some((row) => row.kind === "side")).toBe(false);
});

it("hides Side chat when side is omitted or status() returns undefined", () => {
  begin("worker");
  const open = vi.fn();
  const omitted = new AgentsCommandCenter(() => 24, vi.fn(), vi.fn(), vi.fn());
  const inactive = new AgentsCommandCenter(() => 24, vi.fn(), vi.fn(), vi.fn(), activityStore, undefined, undefined, {
    status: () => undefined,
    open,
  });
  expect(plain(omitted.render(120))).not.toContain("Side chat");
  expect(plain(inactive.render(120))).not.toContain("Side chat");
});

it.each(["running", "ready", "failed", "idle"] as const)(
  "renders status %s, clear hint, and F2 chat-switching guidance in Side Chat details",
  (status) => {
    const open = vi.fn();
    const choose = vi.fn();
    const dismiss = vi.fn();
    const center = new AgentsCommandCenter(() => 24, choose, dismiss, vi.fn(), activityStore, "side", undefined, {
      status: () => status,
      open,
    });
    const frame = plain(center.render(120));
    expect(center.selectedKey).toBe("side");
    expect(frame).toContain("▸ Side chat");
    expect(frame).toContain("Side Chat");
    expect(frame).toContain(`Status: ${status}`);
    expect(frame).toContain("Enter: open the side chat");
    expect(frame).toContain("F2");
    expect(frame).toContain("Enter side chat");
    expect(frame).toContain("No agent sessions or workflows yet.");
    expect(frame).toContain("Known sessions 0 · Open 0 · Closed 0");
    expect(frame).toContain("Executions 0 · Running 0");

    center.handleInput("\r");
    expect(open).toHaveBeenCalledOnce();
    expect(choose).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  },
);

it("preserves default agent/workflow selection and keeps a real agent named side distinct from Side chat", () => {
  const execution = begin("side", { agentName: "side", displayName: "side" });
  agentLiveStore.patchExecution(execution, { childSessionId: "sdk-side", status: "working" });
  const choose = vi.fn();
  const open = vi.fn();
  const center = new AgentsCommandCenter(() => 24, choose, vi.fn(), vi.fn(), activityStore, undefined, undefined, {
    status: () => "ready",
    open,
  });

  const frame = plain(center.render(120));
  const realAgent = [...activityStore.agents.values()][0]!;
  expect(center.selectedKey).toBe(realAgent.key);
  expect(center.selectedKey).not.toBe("side");
  expect(frame).toContain("Known sessions 1 · Open 1 · Closed 0");
  expect(frame).toContain("Executions 1 · Running 1");
  expect(commandCenterCounts([...activityStore.agents.values()])).toEqual({
    sessions: 1,
    active: 1,
    inactive: 0,
    executions: 1,
    running: 1,
  });

  center.handleInput("\r");
  expect(choose).toHaveBeenCalledOnce();
  expect(choose).toHaveBeenCalledWith(realAgent);
  expect(open).not.toHaveBeenCalled();

  choose.mockClear();
  center.handleInput("\x1b[A"); // project:/project
  center.handleInput("\x1b[A"); // side
  expect(center.selectedKey).toBe("side");
  expect(plain(center.render(120))).toContain("Side Chat");

  center.handleInput("\r");
  expect(open).toHaveBeenCalledOnce();
  expect(choose).not.toHaveBeenCalled();
});

it("defaults to Main conversation when empty even if Side chat is present", () => {
  const choose = vi.fn();
  const open = vi.fn();
  const center = new AgentsCommandCenter(() => 24, choose, vi.fn(), vi.fn(), activityStore, undefined, undefined, {
    status: () => "idle",
    open,
  });
  const frame = plain(center.render(120));
  expect(center.selectedKey).toBe("main");
  expect(frame).toContain("▸ Main conversation");
  expect(frame).toContain("Side chat");
  expect(frame).toContain("No agent sessions or workflows yet.");

  center.handleInput("\r");
  expect(choose).toHaveBeenCalledWith("main");
  expect(open).not.toHaveBeenCalled();
});

it("tracks live side-chat status changes and refuses Enter if side chat disappears", () => {
  let current: string | undefined = "running";
  const open = vi.fn();
  const choose = vi.fn();
  const center = new AgentsCommandCenter(() => 24, choose, vi.fn(), vi.fn(), activityStore, "side", undefined, {
    status: () => current,
    open,
  });

  expect(plain(center.render(120))).toContain("Status: running");
  current = "failed";
  expect(plain(center.render(120))).toContain("Status: failed");

  current = undefined;
  const goneFrame = plain(center.render(120));
  expect(goneFrame).not.toContain("Side chat");
  expect(goneFrame).toContain("No selection");

  center.handleInput("\r");
  expect(open).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
  expect(plain(center.render(120))).toContain("Selection no longer available.");
});

it("still dismisses on Esc and Left when Side chat is selected", () => {
  const dismiss = vi.fn();
  const open = vi.fn();
  const choose = vi.fn();
  const center = new AgentsCommandCenter(() => 24, choose, dismiss, vi.fn(), activityStore, "side", undefined, {
    status: () => "ready",
    open,
  });
  center.render(120);

  center.handleInput("\x1b");
  expect(dismiss).toHaveBeenCalledTimes(1);

  center.handleInput("\t");
  center.handleInput("\x1b[D");
  expect(dismiss).toHaveBeenCalledTimes(1);
  center.handleInput("\x1b[D");
  expect(dismiss).toHaveBeenCalledTimes(2);
  expect(open).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
});

it.each([28, 40, 50, 70, 114, 115, 120])(
  "fits cleanly within width %i and exposes Side Chat details via Tab",
  (width) => {
    begin("worker");
    const center = new AgentsCommandCenter(() => 24, vi.fn(), vi.fn(), vi.fn(), activityStore, "side", undefined, {
      status: () => "running",
      open: vi.fn(),
    });

    const treeLines = center.render(width);
    expect(treeLines).toHaveLength(24);
    expect(treeLines.every((line) => visibleWidth(line) <= width)).toBe(true);
    const treePlain = plain(treeLines);
    expect(treePlain).toContain("Side chat");
    expect(treePlain).toContain("running");
    if (width >= 40) expect(plain([treeLines.at(-2)!])).toContain("Enter side chat");

    center.handleInput("\t");
    const detailLines = center.render(width);
    expect(detailLines).toHaveLength(24);
    expect(detailLines.every((line) => visibleWidth(line) <= width)).toBe(true);
    const detailPlain = plain(detailLines);
    expect(detailPlain).toContain("Side Chat");
    expect(detailPlain).toContain("Status: running");
    expect(detailPlain).toContain("F2");
  },
);
