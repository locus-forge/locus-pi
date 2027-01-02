import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityStore } from "../../../../extensions/_shared/agent-runtime/activity-store.js";
import { agentLiveStore } from "../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import { SessionsBrowser } from "../../../../extensions/agents/sessions/browser.js";
import {
  buildSessionBrowserContext,
  findGitRoot,
  getDefaultSessionDirPath,
  resolveAlternateGitRoot,
  resolveScopedBrowserContext,
  resolveSessionDirectory,
  SessionCatalog,
} from "../../../../extensions/agents/sessions/catalog.js";
import type { ResumeIntent, SessionBrowserContext } from "../../../../extensions/agents/sessions/types.js";
import { createHarness } from "../../../test-harness.js";

const tempDirs: string[] = [];
const plain = (lines: readonly string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSessionFile(
  dir: string,
  filename: string,
  opts: {
    id: string;
    cwd: string;
    name?: string;
    userText: string;
    replyText?: string;
    timestamp?: string;
  },
): string {
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  const ts = opts.timestamp ?? "2026-12-05T02:00:00.000Z";
  const rows: unknown[] = [{ type: "session", version: 3, id: opts.id, timestamp: ts, cwd: opts.cwd }];
  let parentId: string | null = null;
  if (opts.name !== undefined) {
    rows.push({ type: "session_info", id: "info", parentId, timestamp: ts, name: opts.name });
    parentId = "info";
  }
  rows.push({
    type: "message",
    id: "u1",
    parentId,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text: opts.userText }], timestamp: Date.parse(ts) },
  });
  if (opts.replyText !== undefined) {
    rows.push({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: ts,
      message: {
        role: "assistant",
        content: [{ type: "text", text: opts.replyText }],
        provider: "test",
        model: "m1",
        timestamp: Date.parse(ts) + 1000,
      },
    });
  }
  writeFileSync(filePath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
  return filePath;
}

function makeFakeTui(): TUI {
  return { requestRender: vi.fn(), terminal: { rows: 24, columns: 120 } } as unknown as TUI;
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

describe("Git-root session scope discovery", () => {
  it("detects standard .git directories and worktree .git files without silently widening default cwd", async () => {
    const tmp = makeTempDir("sessions-git-root-");
    const agentDir = path.join(tmp, "agent");

    // Standard .git directory
    const repo = path.join(tmp, "monorepo");
    const subDir = path.join(repo, "packages", "app");
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });

    const rootSessionDir = getDefaultSessionDirPath(repo, agentDir);
    const subSessionDir = getDefaultSessionDirPath(subDir, agentDir);
    writeSessionFile(rootSessionDir, "root-1.jsonl", {
      id: "sess-root-1",
      cwd: repo,
      name: "Root architecture session",
      userText: "Plan monorepo release",
    });

    expect(findGitRoot(subDir)).toBe(path.resolve(repo));
    expect(findGitRoot(repo)).toBe(path.resolve(repo));

    const h = createHarness(subDir);
    const resolved = resolveSessionDirectory(h.ctx, agentDir);
    expect(resolved).toEqual({
      cwd: path.resolve(subDir),
      sessionDir: subSessionDir,
      isCustomSessionDir: false,
      gitRoot: path.resolve(repo),
      gitRootSessionDir: rootSessionDir,
    });

    // Default context & catalog strictly stay on exact cwd (never silently widens).
    const context = buildSessionBrowserContext(h.ctx, { canResume: true, sourceEpoch: 1, agentDir });
    expect(context.gitRoot).toBe(path.resolve(repo));
    expect(context.gitRootSessionDir).toBe(rootSessionDir);

    const catalog = new SessionCatalog();
    const defaultListed = await catalog.list(context, { agentDir });
    expect(defaultListed.entries).toEqual([]);
    expect(defaultListed.sessionDir).toBe(subSessionDir);
    expect(existsSync(subSessionDir)).toBe(false);

    // Explicit opt-in projection discovers the Git-root sessions.
    const rootListed = await catalog.list(resolveScopedBrowserContext(context, "git-root", agentDir), { agentDir });
    expect(rootListed.sessionDir).toBe(rootSessionDir);
    expect(rootListed.entries.map((entry) => entry.id)).toEqual(["sess-root-1"]);

    // Git worktree with `.git` file
    const worktree = path.join(tmp, "worktree-branch");
    const wtSubDir = path.join(worktree, "apps", "web");
    mkdirSync(wtSubDir, { recursive: true });
    writeFileSync(path.join(worktree, ".git"), "gitdir: /path/to/main/.git/worktrees/worktree-branch\n", "utf8");

    expect(findGitRoot(wtSubDir)).toBe(path.resolve(worktree));
    const wtHarness = createHarness(wtSubDir);
    const wtContext = buildSessionBrowserContext(wtHarness.ctx, { canResume: true, sourceEpoch: 2, agentDir });
    expect(wtContext.gitRoot).toBe(path.resolve(worktree));
    expect(wtContext.gitRootSessionDir).toBe(getDefaultSessionDirPath(worktree, agentDir));

    // Already at Git root (or nested Git root): no alternate gitRoot exposed.
    const atRootHarness = createHarness(repo);
    const atRootContext = buildSessionBrowserContext(atRootHarness.ctx, { canResume: true, sourceEpoch: 3, agentDir });
    expect(atRootContext.gitRoot).toBeUndefined();
    expect(atRootContext.gitRootSessionDir).toBeUndefined();
    expect(resolveAlternateGitRoot(atRootContext, agentDir)).toBeUndefined();

    const nestedRepo = path.join(repo, "vendor", "nested");
    mkdirSync(path.join(nestedRepo, ".git"), { recursive: true });
    const nestedHarness = createHarness(nestedRepo);
    const nestedContext = buildSessionBrowserContext(nestedHarness.ctx, { canResume: true, sourceEpoch: 4, agentDir });
    expect(nestedContext.gitRoot).toBeUndefined();
    expect(nestedContext.gitRootSessionDir).toBeUndefined();
  });

  it("disables git-root discovery and toggle cleanly when custom --session-dir is active", async () => {
    const tmp = makeTempDir("sessions-custom-dir-");
    const agentDir = path.join(tmp, "agent");
    const repo = path.join(tmp, "repo");
    const subDir = path.join(repo, "packages", "pkg");
    const customDir = path.join(tmp, "custom-sessions");
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });
    mkdirSync(customDir, { recursive: true });

    writeSessionFile(getDefaultSessionDirPath(repo, agentDir), "root.jsonl", {
      id: "sess-root-hidden",
      cwd: repo,
      name: "Hidden root session",
      userText: "Should remain disabled under custom dir",
    });
    writeSessionFile(customDir, "sub.jsonl", {
      id: "sess-custom-sub",
      cwd: subDir,
      name: "Custom dir session",
      userText: "Saved in custom session dir",
    });

    const h = createHarness(subDir, { sessionId: "sess-custom-sub" });
    h.ctx.sessionManager = { ...h.ctx.sessionManager!, getSessionDir: () => customDir };

    const resolved = resolveSessionDirectory(h.ctx, agentDir);
    expect(resolved.isCustomSessionDir).toBe(true);
    expect(resolved.gitRoot).toBeUndefined();
    expect(resolved.gitRootSessionDir).toBeUndefined();

    const context = buildSessionBrowserContext(h.ctx, { canResume: true, sourceEpoch: 1, agentDir });
    const browser = new SessionsBrowser({
      context,
      getHeight: () => 23,
      tui: makeFakeTui(),
      repaint: vi.fn(),
      dismiss: vi.fn(),
      onResumeIntent: vi.fn(),
    });
    browser.activate();
    await vi.waitFor(() => expect(plain(browser.render(120))).toContain("Custom dir session"));

    const before = plain(browser.render(120));
    expect(before).toContain("Scope: Current folder");
    expect(before).not.toContain("G Git root");
    expect(before).not.toContain("G scope");

    browser.handleInput("g");
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = plain(browser.render(120));
    expect(after).toContain("Custom dir session");
    expect(after).not.toContain("Hidden root session");
    expect(after).toContain("Scope: Current folder");
    browser.dispose();
  });
});

describe("SessionsBrowser opt-in Git-root scope toggle", () => {
  it("toggles between cwd and git-root via g/G/Cyrillic п, carries real resume sessionPath, and leaves single-root rendering untouched", async () => {
    const tmp = makeTempDir("sessions-toggle-ui-");
    const agentDir = path.join(tmp, "agent");
    const repo = path.join(tmp, "monorepo");
    const subDir = path.join(repo, "packages", "app");
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });

    const rootFile = writeSessionFile(getDefaultSessionDirPath(repo, agentDir), "root-1.jsonl", {
      id: "sess-root-1",
      cwd: repo,
      name: "Root architecture session",
      userText: "Design workspace packages",
      replyText: "Workspace plan ready",
    });

    const h = createHarness(subDir);
    const subContext = buildSessionBrowserContext(h.ctx, { canResume: true, sourceEpoch: 7, agentDir });
    const resumed: ResumeIntent[] = [];
    const browser = new SessionsBrowser({
      context: subContext,
      getHeight: () => 23,
      tui: makeFakeTui(),
      repaint: vi.fn(),
      dismiss: vi.fn(),
      onResumeIntent: (intent) => resumed.push(intent),
    });
    browser.activate();

    // Default cwd view: 0 sessions + clear opt-in scope indicator & hints
    await vi.waitFor(() => expect(plain(browser.render(120))).toContain("No saved Pi sessions in current folder."));
    const initialFrame = plain(browser.render(120));
    expect(initialFrame).toContain("0 sessions");
    expect(initialFrame).toContain("Scope: Current folder (G Git root)");
    expect(initialFrame).toContain("Press G to view Git root sessions (monorepo).");
    expect(initialFrame).toContain("G scope");
    expect(initialFrame).not.toContain("Root architecture session");

    // Toggle to Git root with 'g'
    browser.handleInput("g");
    await vi.waitFor(() => expect(plain(browser.render(120))).toContain("Root architecture session"));
    const gitRootFrame = plain(browser.render(120));
    expect(gitRootFrame).toContain("Project: monorepo");
    expect(gitRootFrame).toContain("Scope: Git root (G folder)");
    expect(gitRootFrame).toContain("Scope: Git root");
    expect(gitRootFrame).toContain("1 session");
    expect(gitRootFrame).not.toContain("Scope: Current folder");

    // Width compliance in Git-root scope across narrow, compact, and wide terminals
    for (const width of [50, 80, 114, 115, 140]) {
      for (const line of browser.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }

    // Resume intent carries the real selected Git-root session file & identity
    browser.handleInput("r");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({
      sessionId: "sess-root-1",
      sessionPath: rootFile,
      sessionLabel: "Root architecture session",
      sourceEpoch: 7,
      isCurrent: false,
    });

    // Toggle back to cwd using Cyrillic layout 'п'
    browser.handleInput("п");
    await vi.waitFor(() => expect(plain(browser.render(120))).toContain("No saved Pi sessions in current folder."));
    const backToCwdFrame = plain(browser.render(120));
    expect(backToCwdFrame).toContain("Project: app");
    expect(backToCwdFrame).toContain("Scope: Current folder (G Git root)");
    expect(backToCwdFrame).not.toContain("Root architecture session");

    // Toggle to Git root using uppercase Cyrillic 'П'
    browser.handleInput("П");
    await vi.waitFor(() => expect(plain(browser.render(120))).toContain("Root architecture session"));
    browser.dispose();

    // Already at Git root: single-root rendering stays completely untouched (no G hints)
    const rootHarness = createHarness(repo);
    const rootContext = buildSessionBrowserContext(rootHarness.ctx, { canResume: true, sourceEpoch: 8, agentDir });
    const rootBrowser = new SessionsBrowser({
      context: rootContext,
      getHeight: () => 23,
      tui: makeFakeTui(),
      repaint: vi.fn(),
      dismiss: vi.fn(),
      onResumeIntent: vi.fn(),
    });
    rootBrowser.activate();
    await vi.waitFor(() => expect(plain(rootBrowser.render(120))).toContain("Root architecture session"));
    const singleRootFrame = plain(rootBrowser.render(120));
    expect(singleRootFrame).toContain("Scope: Current folder");
    expect(singleRootFrame).not.toContain("G Git root");
    expect(singleRootFrame).not.toContain("G folder");
    expect(singleRootFrame).not.toContain("G scope");
    rootBrowser.dispose();
  });

  it("guards against flipping scope while search input is focused and cancels stale loads on rapid toggle", async () => {
    const tmp = makeTempDir("sessions-search-guard-");
    const agentDir = path.join(tmp, "agent");
    const repo = path.join(tmp, "monorepo");
    const subDir = path.join(repo, "packages", "app");
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    mkdirSync(subDir, { recursive: true });

    writeSessionFile(getDefaultSessionDirPath(subDir, agentDir), "sub-1.jsonl", {
      id: "sess-sub-1",
      cwd: subDir,
      name: "Subdir graphite task",
      userText: "Check subdir graph",
    });
    writeSessionFile(getDefaultSessionDirPath(repo, agentDir), "root-1.jsonl", {
      id: "sess-root-1",
      cwd: repo,
      name: "Root-only migration",
      userText: "Migrate workspace",
    });

    const h = createHarness(subDir);
    const context = buildSessionBrowserContext(h.ctx, { canResume: true, sourceEpoch: 1, agentDir });

    // 1. Search focus guard: typing g / G / п / П must filter search, NOT flip scope.
    const browser = new SessionsBrowser({
      context,
      getHeight: () => 23,
      tui: makeFakeTui(),
      repaint: vi.fn(),
      dismiss: vi.fn(),
      onResumeIntent: vi.fn(),
    });
    browser.activate();
    await vi.waitFor(() => expect(plain(browser.render(120))).toContain("Subdir graphite task"));

    browser.handleInput("/");
    for (const ch of ["g", "G", "п", "П"]) browser.handleInput(ch);
    const duringSearch = plain(browser.render(120));
    expect(duringSearch).toContain("Search (/): gGпП");
    expect(duringSearch).toContain("Scope: Current folder (G Git root)");
    expect(duringSearch).not.toContain("Scope: Git root");
    expect(duringSearch).not.toContain("Root-only migration");

    // Clear search and finish typing, verify cwd session still active.
    browser.handleInput("\x15");
    browser.handleInput("\r");
    await vi.waitFor(() => expect(plain(browser.render(120))).toContain("Subdir graphite task"));
    browser.dispose();

    // 2. Abort-safe rapid toggle: in-flight git-root load is aborted when switching back to cwd.
    const abortedSignals: AbortSignal[] = [];
    const seenContexts: SessionBrowserContext[] = [];
    const realCatalog = new SessionCatalog();
    let releaseSlowRoot: (() => void) | undefined;
    const controlledCatalog = {
      list: async (ctx: SessionBrowserContext, opts: Parameters<SessionCatalog["list"]>[1] = {}) => {
        seenContexts.push(ctx);
        if (ctx.cwd === path.resolve(repo) && releaseSlowRoot === undefined) {
          if (opts.signal !== undefined) abortedSignals.push(opts.signal);
          await new Promise<void>((resolve) => {
            releaseSlowRoot = resolve;
            opts.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          opts.signal?.throwIfAborted();
        }
        return realCatalog.list(ctx, opts);
      },
      clear: () => realCatalog.clear(),
    } as unknown as SessionCatalog;

    const rapidBrowser = new SessionsBrowser({
      context,
      getHeight: () => 23,
      tui: makeFakeTui(),
      repaint: vi.fn(),
      dismiss: vi.fn(),
      onResumeIntent: vi.fn(),
      catalog: controlledCatalog,
    });
    rapidBrowser.activate();
    await vi.waitFor(() => expect(plain(rapidBrowser.render(120))).toContain("Subdir graphite task"));

    // Flip to git-root (blocks on slow load), then immediately flip back to cwd.
    rapidBrowser.handleInput("g");
    await vi.waitFor(() => expect(abortedSignals).toHaveLength(1));
    expect(abortedSignals[0]!.aborted).toBe(false);

    rapidBrowser.handleInput("g");
    expect(abortedSignals[0]!.aborted).toBe(true);
    await vi.waitFor(() => expect(plain(rapidBrowser.render(120))).toContain("Subdir graphite task"));
    expect(plain(rapidBrowser.render(120))).toContain("Scope: Current folder (G Git root)");
    expect(seenContexts.map((c) => c.cwd)).toEqual([path.resolve(subDir), path.resolve(repo), path.resolve(subDir)]);
    rapidBrowser.dispose();
  });
});
