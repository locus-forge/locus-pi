import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activityStore } from "../../../../extensions/_shared/agent-runtime/activity-store.js";
import { agentLiveStore } from "../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import {
  buildSessionBrowserContext,
  getDefaultSessionDirPath,
  resolveSessionDirectory,
  SessionCatalog,
} from "../../../../extensions/agents/sessions/catalog.js";
import { createHarness } from "../../../test-harness.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonlSession(
  dir: string,
  filename: string,
  opts: { id: string; cwd: string; timestamp?: string; name?: string; userText?: string; replyText?: string },
): string {
  const filePath = path.join(dir, filename);
  const ts = opts.timestamp ?? "2026-12-05T01:00:00.000Z";
  const entries: unknown[] = [{ type: "session", version: 3, id: opts.id, timestamp: ts, cwd: opts.cwd }];
  let parentId: string | null = null;
  if (opts.name !== undefined) {
    entries.push({ type: "session_info", id: "info1", parentId, timestamp: ts, name: opts.name });
    parentId = "info1";
  }
  if (opts.userText !== undefined) {
    entries.push({
      type: "message",
      id: "u1",
      parentId,
      timestamp: ts,
      message: { role: "user", content: [{ type: "text", text: opts.userText }], timestamp: Date.parse(ts) },
    });
    parentId = "u1";
  }
  if (opts.replyText !== undefined) {
    entries.push({
      type: "message",
      id: "a1",
      parentId,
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
  writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  return filePath;
}

beforeEach(() => {
  agentLiveStore.reset();
  activityStore.agents.clear();
  activityStore.workflows.clear();
});

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("SessionCatalog discovery", () => {
  it("discovers multiple terminals in the same cwd with empty live stores and marks current", async () => {
    const root = makeTempDir("sessions-multi-");
    const sessionDir = path.join(root, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const cwd = path.join(root, "project");
    mkdirSync(cwd, { recursive: true });

    const currentFile = writeJsonlSession(sessionDir, "term1.jsonl", {
      id: "sess-term-1",
      cwd,
      timestamp: "2026-12-05T02:00:00.000Z",
      name: "Terminal One",
      userText: "First terminal task",
    });
    const otherFile = writeJsonlSession(sessionDir, "term2.jsonl", {
      id: "sess-term-2",
      cwd,
      timestamp: "2026-12-05T03:00:00.000Z",
      userText: "Second terminal task",
      replyText: "Handled in terminal 2",
    });

    const h = createHarness(cwd, { sessionId: "sess-term-1" });
    h.ctx.sessionManager = {
      ...h.ctx.sessionManager!,
      getSessionDir: () => sessionDir,
      getSessionFile: () => currentFile,
    };

    const catalog = new SessionCatalog();
    const result = await catalog.list(buildSessionBrowserContext(h.ctx, { canResume: true, sourceEpoch: 1 }));
    expect(result.loading).toBe(false);
    expect(result.entries).toHaveLength(2);
    expect(result.entries.map((e) => e.id)).toEqual(["sess-term-2", "sess-term-1"]);
    expect(result.entries.find((e) => e.path === currentFile)?.isCurrent).toBe(true);
    expect(result.entries.find((e) => e.path === otherFile)?.isCurrent).toBe(false);
    expect(result.entries.find((e) => e.path === otherFile)?.firstUserPrompt).toBe("Second terminal task");
  });

  it("uses exact cwd and custom getSessionDir without widening to parent Git root", async () => {
    const repo = makeTempDir("sessions-git-");
    mkdirSync(path.join(repo, ".git"));
    const sub = path.join(repo, "packages", "sub");
    mkdirSync(sub, { recursive: true });
    const customDir = path.join(repo, "custom-sessions");
    mkdirSync(customDir, { recursive: true });

    writeJsonlSession(customDir, "repo-root.jsonl", { id: "s-root", cwd: repo, userText: "Root prompt" });
    writeJsonlSession(customDir, "sub-dir.jsonl", { id: "s-sub", cwd: sub, userText: "Sub prompt" });

    const h = createHarness(sub, { sessionId: "s-sub" });
    h.ctx.sessionManager = { ...h.ctx.sessionManager!, getSessionDir: () => customDir };

    const resolved = resolveSessionDirectory(h.ctx);
    expect(resolved.cwd).toBe(path.resolve(sub));
    expect(resolved.sessionDir).toBe(path.resolve(customDir));
    expect(resolved.isCustomSessionDir).toBe(true);

    const catalog = new SessionCatalog();
    const res = await catalog.list(buildSessionBrowserContext(h.ctx, { canResume: true, sourceEpoch: 1 }));
    expect(res.entries.map((e) => e.id)).toEqual(["s-sub"]);
  });

  it("returns empty for missing default sessionDir without creating directories on disk", async () => {
    const root = makeTempDir("sessions-missing-");
    const agentDir = path.join(root, "agent-dir");
    const cwd = path.join(root, "proj");
    mkdirSync(cwd, { recursive: true });

    const h = createHarness(cwd);
    const defaultDir = getDefaultSessionDirPath(cwd, agentDir);
    const catalog = new SessionCatalog();
    const ctx = buildSessionBrowserContext(h.ctx, { canResume: true, sourceEpoch: 1, agentDir });
    const res = await catalog.list(ctx, { agentDir });
    expect(res.entries).toEqual([]);
    expect(res.error).toBeUndefined();
    expect(res.sessionDir).toBe(defaultDir);
  });

  it("isolates corrupt or empty session files without breaking valid neighbors", async () => {
    const root = makeTempDir("sessions-corrupt-");
    const sessionDir = path.join(root, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const cwd = path.join(root, "proj");
    mkdirSync(cwd, { recursive: true });

    writeJsonlSession(sessionDir, "valid.jsonl", { id: "valid-1", cwd, userText: "Healthy session" });
    writeFileSync(path.join(sessionDir, "broken.jsonl"), "{not valid json\n", "utf8");
    writeFileSync(path.join(sessionDir, "empty.jsonl"), "", "utf8");

    const catalog = new SessionCatalog();
    const res = await catalog.list({ cwd, sessionDir, canResume: true, sourceEpoch: 1 });
    expect(res.entries.find((e) => e.id === "valid-1")?.unreadableReason).toBeUndefined();
    const broken = res.entries.find((e) => e.path.endsWith("broken.jsonl"));
    const empty = res.entries.find((e) => e.path.endsWith("empty.jsonl"));
    expect(broken?.unreadableReason).toBeDefined();
    expect(empty?.unreadableReason).toBeDefined();
  });

  it("reuses cache on identical (path, mtimeMs, size) and refreshes when file changes", async () => {
    const root = makeTempDir("sessions-cache-");
    const sessionDir = path.join(root, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const cwd = path.join(root, "proj");
    mkdirSync(cwd, { recursive: true });

    const file = writeJsonlSession(sessionDir, "one.jsonl", { id: "cache-1", cwd, userText: "Initial" });
    const catalog = new SessionCatalog();
    const ctx = { cwd, sessionDir, canResume: true, sourceEpoch: 1 };
    const first = await catalog.list(ctx);
    const second = await catalog.list(ctx);
    expect(second.entries[0]).toBe(first.entries[0]);

    writeJsonlSession(sessionDir, "one.jsonl", { id: "cache-1", cwd, name: "Renamed", userText: "Updated" });
    const now = new Date(Date.now() + 5000);
    utimesSync(file, now, now);
    const third = await catalog.list(ctx);
    expect(third.entries[0]).not.toBe(first.entries[0]);
    expect(third.entries[0]?.name).toBe("Renamed");
  });
});
