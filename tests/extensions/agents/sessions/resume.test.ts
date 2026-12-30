import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityStore } from "../../../../extensions/_shared/agent-runtime/activity-store.js";
import { agentLiveStore } from "../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import { registerAgentCommands } from "../../../../extensions/agents/command/command-router.js";
import { AgentScreenController } from "../../../../extensions/agents/fleet/screens/agent-screen-controller.js";
import { executeResumeIntent } from "../../../../extensions/agents/sessions/resume.js";
import { workflowBackgroundRunRegistry } from "../../../../extensions/workflows/run/background-run-registry.js";
import { createHarness } from "../../../test-harness.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSession(
  dir: string,
  name: string,
  id: string,
  cwd: string,
  prompt: string,
  timestamp = "2026-12-05T02:00:00.000Z",
): string {
  const file = path.join(dir, name);
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp,
        message: { role: "user", content: prompt, timestamp: Date.parse(timestamp) },
      }),
    ].join("\n") + "\n",
  );
  return file;
}

function makeLeaseHost(events: string[]) {
  let inputHandler: ((data: string) => void) | undefined;
  let output = "";
  const terminal = new Proxy(
    {
      columns: 120,
      rows: 24,
      kittyProtocolActive: false,
      write(chunk: string) {
        output += chunk;
      },
      start(cb: (data: string) => void) {
        inputHandler = cb;
        events.push("alt:start");
      },
      stop() {
        events.push("alt:stop");
      },
    },
    { get: (t, k) => Reflect.get(t, k) ?? (() => {}) },
  );
  return {
    host: {
      terminal,
      getShowHardwareCursor: () => false,
      stop: () => events.push("host:stop"),
      start: () => events.push("host:start"),
      requestRender: vi.fn(),
    },
    sendKey: (data: string) => inputHandler?.(data),
    hasRendered: (text: string) => output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "").includes(text),
  };
}

beforeAll(() => initTheme(undefined, false));

beforeEach(() => {
  agentLiveStore.reset();
  activityStore.agents.clear();
  activityStore.workflows.clear();
});

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("session resume lifecycle and safety guards", () => {
  it("releases AgentTerminalLease strictly BEFORE calling switchSession via /sessions and clears editor draft", async () => {
    const dir = makeTempDir("resume-lease-");
    const cwd = path.join(dir, "proj");
    mkdirSync(cwd, { recursive: true });
    const currFile = writeSession(
      dir,
      "curr.jsonl",
      "sess-curr",
      cwd,
      "Current session prompt",
      "2026-12-05T01:00:00.000Z",
    );
    const targetFile = writeSession(
      dir,
      "target.jsonl",
      "sess-target",
      cwd,
      "Target saved session",
      "2026-12-05T03:00:00.000Z",
    );
    utimesSync(currFile, new Date("2026-12-05T01:00:00.000Z"), new Date("2026-12-05T01:00:00.000Z"));
    utimesSync(targetFile, new Date("2026-12-05T03:00:00.000Z"), new Date("2026-12-05T03:00:00.000Z"));

    const h = createHarness(cwd, { sessionId: "sess-curr" });
    h.ctx.hasUI = true;
    const events: string[] = [];
    const { host, sendKey, hasRendered } = makeLeaseHost(events);

    const setEditorCalls: string[] = [];
    const switchSession = vi.fn(
      async (_sessionPath: string, opts?: { withSession?: (ctx: typeof h.ctx) => Promise<void> }) => {
        events.push("switchSession");
        await opts?.withSession?.({
          ...h.ctx,
          ui: { ...h.ctx.ui, setEditorText: (t: string) => setEditorCalls.push(t) },
        });
        return { cancelled: false };
      },
    );
    h.ctx.switchSession = switchSession;
    h.ctx.sessionManager = {
      ...h.ctx.sessionManager!,
      getSessionDir: () => dir,
      getSessionFile: () => currFile,
    };

    const controller = new AgentScreenController();
    registerAgentCommands(h.pi, {
      openFleetMenu: async () => {},
      agentSessionAuthority: { capture: () => 1, isCurrent: () => true },
      openAgentScreen: (ctx, opts) => controller.open(ctx, opts),
    });

    h.ctx.ui.custom = async (factory) =>
      new Promise((resolve) => {
        let interval: ReturnType<typeof setInterval> | undefined;
        factory(host as never, {}, {}, (result) => {
          if (interval !== undefined) clearInterval(interval);
          resolve(result);
        });
        let sent = false;
        interval = setInterval(() => {
          if (sent) return;
          if (events.includes("alt:start") && hasRendered("2 sessions") && hasRendered("Target saved session")) {
            sent = true;
            clearInterval(interval);
            sendKey("r");
          }
        }, 10);
      });

    await h.commands.get("sessions")!.handler("", h.ctx);

    expect(switchSession).toHaveBeenCalledOnce();
    expect(switchSession.mock.calls[0]![0]).toBe(targetFile);
    expect(setEditorCalls).toEqual([""]);
    expect(events.indexOf("alt:stop")).toBeGreaterThan(-1);
    expect(events.indexOf("host:start")).toBeGreaterThan(events.indexOf("alt:stop"));
    expect(events.indexOf("switchSession")).toBeGreaterThan(events.indexOf("host:start"));
    controller.close(true);
  });

  it("closes without calling switchSession when resuming the current session and enforces shortcut read-only mode", async () => {
    const dir = makeTempDir("resume-current-");
    const cwd = path.join(dir, "proj");
    mkdirSync(cwd, { recursive: true });
    const currFile = writeSession(dir, "curr.jsonl", "sess-curr", cwd, "Current session", "2026-12-05T03:00:00.000Z");
    const otherFile = writeSession(dir, "other.jsonl", "sess-other", cwd, "Other session", "2026-12-05T01:00:00.000Z");

    const h = createHarness(cwd, { sessionId: "sess-curr" });
    const switchSession = vi.fn(async () => ({ cancelled: false }));
    h.ctx.switchSession = switchSession;

    // Direct current-session intent never calls switchSession
    const res = await executeResumeIntent(
      h.ctx,
      { sessionId: "sess-curr", sessionPath: currFile, sessionLabel: "Current", sourceEpoch: 1, isCurrent: true },
      { agentSessionAuthority: { capture: () => 1, isCurrent: () => true } },
    );
    expect(res.status).toBe("already_current");
    expect(switchSession).not.toHaveBeenCalled();

    // Shortcut mode (canResume: false): R on non-current stays open with notice
    utimesSync(otherFile, new Date("2026-12-05T01:00:00.000Z"), new Date("2026-12-05T01:00:00.000Z"));
    utimesSync(currFile, new Date("2026-12-05T03:00:00.000Z"), new Date("2026-12-05T03:00:00.000Z"));
    const events: string[] = [];
    const { host, sendKey, hasRendered } = makeLeaseHost(events);
    const shortcutHarness = createHarness(cwd, { sessionId: "sess-other" });
    shortcutHarness.ctx.hasUI = true;
    shortcutHarness.ctx.switchSession = switchSession;
    shortcutHarness.ctx.sessionManager = {
      ...shortcutHarness.ctx.sessionManager!,
      getSessionDir: () => dir,
      getSessionFile: () => otherFile,
    };
    const controller = new AgentScreenController();
    let sawReadOnlyNotice = false;
    let leaseStoppedBeforeEsc = false;
    shortcutHarness.ctx.ui.custom = async (factory) =>
      new Promise((resolve) => {
        let interval: ReturnType<typeof setInterval> | undefined;
        factory(host as never, {}, {}, (result) => {
          if (interval !== undefined) clearInterval(interval);
          resolve(result);
        });
        let phase: "wait_list" | "wait_notice" | "done" = "wait_list";
        interval = setInterval(() => {
          if (
            phase === "wait_list" &&
            events.includes("alt:start") &&
            hasRendered("2 sessions") &&
            hasRendered("Current session")
          ) {
            phase = "wait_notice";
            sendKey("r");
            return;
          }
          if (phase === "wait_notice" && hasRendered("Read-only shortcut view")) {
            sawReadOnlyNotice = true;
            leaseStoppedBeforeEsc = events.includes("alt:stop");
            phase = "done";
            clearInterval(interval);
            sendKey("\u001b");
          }
        }, 10);
      });
    const exit = await controller.open(shortcutHarness.ctx, {
      initialTab: "sessions",
      canResume: false,
      sourceEpoch: 1,
    });
    expect(sawReadOnlyNotice).toBe(true);
    expect(leaseStoppedBeforeEsc).toBe(false);
    expect(exit).toEqual({ kind: "closed" });
    expect(switchSession).not.toHaveBeenCalled();
    controller.close(true);
  });

  it("refuses resume when main, child agent, or workflow is busy without stopping tasks", async () => {
    const dir = makeTempDir("resume-busy-");
    const cwd = path.join(dir, "proj");
    mkdirSync(cwd, { recursive: true });
    const targetFile = writeSession(dir, "target.jsonl", "sess-target", cwd, "Target");
    const h = createHarness(cwd, { sessionId: "sess-curr" });
    const switchSession = vi.fn(async () => ({ cancelled: false }));
    h.ctx.switchSession = switchSession;
    const auth = { capture: () => 1, isCurrent: () => true };
    const intent = {
      sessionId: "sess-target",
      sessionPath: targetFile,
      sessionLabel: "Target",
      sourceEpoch: 1,
      isCurrent: false,
    };

    // 1. Main streaming
    h.setStreaming(true);
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe("blocked_busy");
    expect(h.abortCalls).toBe(0);
    h.setStreaming(false);

    // 2. Active child agent
    const exec = agentLiveStore.beginExecution({ id: "a1", label: "Worker" });
    const cancelSpy = vi.fn();
    agentLiveStore.registerCancelForExecution(exec, cancelSpy);
    agentLiveStore.patchExecution(exec, { status: "working" });
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe("blocked_busy");
    expect(cancelSpy).not.toHaveBeenCalled();
    agentLiveStore.reset();

    // 3. Active workflow
    const reg = workflowBackgroundRunRegistry();
    const lease = reg.startSession(cwd, "sess-curr");
    const launched = reg.launch(lease, async () => new Promise(() => {}));
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe("blocked_busy");
    expect(switchSession).not.toHaveBeenCalled();
    if (launched.ok) reg.shutdown(lease);
  });

  it("confirms idle retained child agents, validates missing/changed files, stale epochs, and host cancel", async () => {
    const dir = makeTempDir("resume-guards-");
    const cwd = path.join(dir, "proj");
    mkdirSync(cwd, { recursive: true });
    const targetFile = writeSession(dir, "target.jsonl", "sess-target", cwd, "Target");
    const h = createHarness(cwd, { sessionId: "sess-curr" });
    const switchSession = vi.fn(async () => ({ cancelled: false }));
    h.ctx.switchSession = switchSession;
    let currentEpoch = 1;
    const auth = { capture: () => currentEpoch, isCurrent: (e: number) => e === currentEpoch };
    const intent = {
      sessionId: "sess-target",
      sessionPath: targetFile,
      sessionLabel: "Target",
      sourceEpoch: 1,
      isCurrent: false,
    };

    // Idle retained child: decline confirm -> stays
    const exec = agentLiveStore.beginExecution({ id: "idle1", label: "Idle" });
    agentLiveStore.patchExecution(exec, { status: "done" });
    agentLiveStore.registerInputForExecution(exec, async () => {});
    h.confirmQueue.push(false);
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe(
      "cancelled_by_user",
    );
    expect(h.confirmCalls).toHaveLength(1);
    expect(switchSession).not.toHaveBeenCalled();

    // Accept confirm -> switches
    h.confirmQueue.push(true);
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe("switched");
    expect(switchSession).toHaveBeenCalledOnce();
    agentLiveStore.reset();

    // Host veto ({ cancelled: true })
    switchSession.mockResolvedValueOnce({ cancelled: true });
    const hostCancel = await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth });
    expect(hostCancel).toEqual({ status: "cancelled_by_host", shouldRestore: true });

    // Stale epoch
    currentEpoch = 2;
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe("stale_epoch");

    // Header ID mismatch
    currentEpoch = 1;
    writeSession(dir, "target.jsonl", "different-id", cwd, "Replaced");
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe(
      "identity_mismatch",
    );

    // Deleted file
    rmSync(targetFile);
    expect((await executeResumeIntent(h.ctx, intent, { agentSessionAuthority: auth })).status).toBe("file_invalid");

    // Non-TUI /sessions fails closed with WARN widget
    const headless = createHarness(cwd, { mode: "print" });
    registerAgentCommands(headless.pi, {
      openFleetMenu: async () => {},
      agentSessionAuthority: auth,
    });
    await headless.commands.get("sessions")!.handler("", headless.ctx);
    expect(headless.widgets.get("agents")).toContain("interactive Pi terminal UI");
  });
});
