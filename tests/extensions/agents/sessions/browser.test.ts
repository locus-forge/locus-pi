import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  KeybindingsManager,
  setKeybindings,
  TUI_KEYBINDINGS,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityStore } from "../../../../extensions/_shared/agent-runtime/activity-store.js";
import { agentLiveStore } from "../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import { registerAgentCommands } from "../../../../extensions/agents/command/command-router.js";
import { AgentsCommandCenter } from "../../../../extensions/agents/fleet/command-center/center.js";
import { CommandCenterShell } from "../../../../extensions/agents/fleet/command-center/shell.js";
import { SessionsBrowser } from "../../../../extensions/agents/sessions/browser.js";
import { createHarness } from "../../../test-harness.js";

const tempDirs: string[] = [];
const originalKeybindings = getKeybindings();
const plain = (lines: readonly string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeConversationFile(
  dir: string,
  filename: string,
  opts: {
    id: string;
    cwd: string;
    name?: string;
    turns: Array<{ user: string; assistant: string }>;
    timestamp?: string;
  },
): string {
  const filePath = path.join(dir, filename);
  const ts = opts.timestamp ?? "2026-12-05T02:00:00.000Z";
  const rows: unknown[] = [{ type: "session", version: 3, id: opts.id, timestamp: ts, cwd: opts.cwd }];
  let parentId: string | null = null;
  if (opts.name) {
    rows.push({ type: "session_info", id: "info", parentId, timestamp: ts, name: opts.name });
    parentId = "info";
  }
  opts.turns.forEach((turn, i) => {
    const uid = `u${i}`;
    const aid = `a${i}`;
    rows.push({
      type: "message",
      id: uid,
      parentId,
      timestamp: ts,
      message: { role: "user", content: turn.user, timestamp: Date.parse(ts) + i * 2000 },
    });
    rows.push({
      type: "message",
      id: aid,
      parentId: uid,
      timestamp: ts,
      message: {
        role: "assistant",
        content: [{ type: "text", text: turn.assistant }],
        provider: "test",
        model: "fast",
        timestamp: Date.parse(ts) + i * 2000 + 1000,
      },
    });
    parentId = aid;
  });
  writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return filePath;
}

beforeAll(() => initTheme(undefined, false));

beforeEach(() => {
  agentLiveStore.reset();
  activityStore.agents.clear();
  activityStore.workflows.clear();
  setKeybindings(
    new KeybindingsManager({
      ...TUI_KEYBINDINGS,
      "app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
    }),
  );
});

afterEach(() => {
  setKeybindings(originalKeybindings);
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("CommandCenterShell and SessionsBrowser", () => {
  it("renders purple active tab pill with theme and [Tab] bracket fallback without theme", () => {
    const dir = makeTempDir("shell-theme-");
    const fakeTui = { requestRender: vi.fn(), terminal: { rows: 24, columns: 120 } } as unknown as TUI;
    const makeShell = (theme?: {
      fg: (c: string, t: string) => string;
      bg: (c: string, t: string) => string;
      bold: (t: string) => string;
    }) => {
      const agents = new AgentsCommandCenter(() => 23, vi.fn(), vi.fn(), vi.fn(), activityStore, undefined, theme);
      const sessions = new SessionsBrowser({
        context: { cwd: dir, sessionDir: dir, canResume: true, sourceEpoch: 1 },
        getHeight: () => 23,
        tui: fakeTui,
        repaint: vi.fn(),
        dismiss: vi.fn(),
        onResumeIntent: vi.fn(),
        ...(theme ? { theme } : {}),
      });
      return new CommandCenterShell({
        initialTab: "sessions",
        agents,
        sessions,
        repaint: vi.fn(),
        ...(theme ? { theme } : {}),
      });
    };

    const withTheme = makeShell({ fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t });
    expect(withTheme.render(120)[0]).toContain("\u001b[48;2;88;61;121m");
    expect(withTheme.render(120)[0]).toContain("[Sessions]");
    withTheme.dispose();

    const plainShell = makeShell(undefined);
    expect(plainShell.render(120)[0]).not.toContain("\u001b[48;2;88;61;121m");
    expect(plainShell.render(120)[0]).toContain("[Sessions]");
    plainShell.dispose();
  });

  it("switches tabs with Shift+Tab, [, ], 1, 2 while keeping Tab for pane focus and isolating / search", async () => {
    const root = makeTempDir("browser-keys-");
    const cwd = path.join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    writeConversationFile(root, "one.jsonl", {
      id: "sess-one-1111",
      cwd,
      name: "Alpha[1]",
      turns: [{ user: "Kickoff alpha", assistant: "Alpha reply" }],
    });
    writeConversationFile(root, "two.jsonl", {
      id: "sess-two-2222",
      cwd,
      name: "Beta",
      turns: [{ user: "Kickoff beta", assistant: "Beta reply" }],
    });

    const fakeTui = { requestRender: vi.fn(), terminal: { rows: 24, columns: 100 } } as unknown as TUI;
    const agents = new AgentsCommandCenter(() => 23, vi.fn(), vi.fn(), vi.fn());
    const onResume = vi.fn();
    const sessions = new SessionsBrowser({
      context: { cwd, sessionDir: root, canResume: true, sourceEpoch: 1 },
      getHeight: () => 23,
      tui: fakeTui,
      repaint: vi.fn(),
      dismiss: vi.fn(),
      onResumeIntent: onResume,
    });
    const shell = new CommandCenterShell({ initialTab: "agents", agents, sessions, repaint: vi.fn() });

    await vi.waitFor(() => {
      shell.handleInput("\x1b[Z"); // Shift+Tab -> sessions
      expect(shell.activeTab).toBe("sessions");
    });
    await vi.waitFor(() => expect(plain(shell.render(100))).toContain("Alpha[1]"));

    // Tab switches pane focus, NOT tab!
    shell.handleInput("\t");
    expect(shell.activeTab).toBe("sessions");
    expect(plain(shell.render(100))).toContain("Focus: preview");
    shell.handleInput("\t");
    expect(plain(shell.render(100))).toContain("Focus: list");

    // Tab switching via [, ], 1, 2
    shell.handleInput("[");
    expect(shell.activeTab).toBe("agents");
    shell.handleInput("]");
    expect(shell.activeTab).toBe("sessions");
    shell.handleInput("1");
    expect(shell.activeTab).toBe("agents");
    shell.handleInput("2");
    expect(shell.activeTab).toBe("sessions");

    // Search input isolates 1, 2, [, ], r, p
    shell.handleInput("/");
    for (const ch of ["[", "1", "]", "r"]) shell.handleInput(ch);
    expect(shell.activeTab).toBe("sessions");
    expect(onResume).not.toHaveBeenCalled();
    expect(plain(shell.render(100))).toContain("Search (/): [1]r");

    shell.handleInput("\x15"); // Ctrl+U clears query
    for (const ch of "alpha") shell.handleInput(ch);
    shell.handleInput("\r"); // Finish typing
    // Entries can be visible before the catalog has finished indexing them.
    await vi.waitFor(() => expect(plain(shell.render(120))).toContain("matches 1/2"));

    // Width compliance across narrow, compact, and wide screens
    for (const w of [50, 80, 114, 115, 140]) {
      for (const line of shell.render(w)) expect(visibleWidth(line)).toBeLessThanOrEqual(w);
    }
    shell.dispose();
  });

  it("opens full read-only conversation without initialTask and preserves scroll on Ctrl+R refresh", async () => {
    const root = makeTempDir("browser-reader-");
    const cwd = path.join(root, "proj");
    mkdirSync(cwd, { recursive: true });
    const turns = Array.from({ length: 16 }, (_, i) => ({
      user: `Question ${i}: ${"detail ".repeat(8)}`,
      assistant: `Answer ${i}: ${"response ".repeat(8)}`,
    }));
    writeConversationFile(root, "long.jsonl", { id: "long-1", cwd, name: "Long thread", turns });

    const fakeTui = { requestRender: vi.fn(), terminal: { rows: 16, columns: 100 } } as unknown as TUI;
    const browser = new SessionsBrowser({
      context: { cwd, sessionDir: root, canResume: true, sourceEpoch: 1 },
      getHeight: () => 16,
      tui: fakeTui,
      repaint: vi.fn(),
      dismiss: vi.fn(),
      onResumeIntent: vi.fn(),
    });
    browser.activate();
    await vi.waitFor(() => expect(plain(browser.render(100))).toContain("Long thread"));

    browser.handleInput("\r");
    await vi.waitFor(() => expect(plain(browser.render(100))).toContain("Question 0:"));
    // Verifies no child-agent initialTask override altered Question 0
    expect(plain(browser.render(100))).toContain("Question 0:");

    // Scroll down several lines, then scroll back up slightly so we are in the middle (not at bottom)
    browser.handleInput("\x1b[6~"); // PageDown
    const midFrame = plain(browser.render(100));
    expect(midFrame).not.toContain("Question 0:");

    // Append new entry on disk and press Ctrl+R refresh
    const extraLines = [
      JSON.stringify({
        type: "message",
        id: "u_new",
        parentId: "a15",
        timestamp: "2026-12-05T03:00:00.000Z",
        message: { role: "user", content: "BRAND_NEW_PROMPT", timestamp: 9999999 },
      }),
    ];
    const existing = await import("node:fs").then((fs) => fs.readFileSync(path.join(root, "long.jsonl"), "utf8"));
    writeFileSync(path.join(root, "long.jsonl"), `${existing}${extraLines.join("\n")}\n`);

    browser.handleInput("\x12"); // Ctrl+R
    await vi.waitFor(() => expect(plain(browser.render(100))).toContain("New entries saved on disk"));
    // Scroll position must NOT jump to bottom (BRAND_NEW_PROMPT should not be shown until End)
    expect(plain(browser.render(100))).not.toContain("BRAND_NEW_PROMPT");

    browser.handleInput("\x1b[F"); // End -> jump to bottom
    expect(plain(browser.render(100))).toContain("BRAND_NEW_PROMPT");
    browser.dispose();
  });

  it("keeps /ps and /ps sessions agent targeting unchanged", async () => {
    const h = createHarness();
    agentLiveStore.retainSessions = true;
    const openAgentScreen = vi.fn(async () => ({ kind: "closed" as const }));
    registerAgentCommands(h.pi, {
      openFleetMenu: vi.fn(async () => {}),
      agentSessionAuthority: { capture: () => 1, isCurrent: () => true },
      openAgentScreen,
    });

    await h.commands.get("ps")!.handler("sessions", h.ctx);
    expect(openAgentScreen).toHaveBeenCalledWith(
      h.ctx,
      expect.objectContaining({ target: "sessions", initialTab: "agents" }),
    );
    await h.commands.get("ps")!.handler("", h.ctx);
    expect(openAgentScreen).toHaveBeenLastCalledWith(
      h.ctx,
      expect.objectContaining({ target: "", initialTab: "agents" }),
    );
  });
});
