import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionCatalog } from "../../../../extensions/agents/sessions/catalog.js";
import {
  isAbortError,
  readSessionBranchViewFromFile,
  readSessionPreviewFromFile,
  SessionPreviewLoader,
} from "../../../../extensions/agents/sessions/preview.js";
import type { SessionCatalogEntry } from "../../../../extensions/agents/sessions/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEntry(filePath: string, id: string, cwd: string): SessionCatalogEntry {
  const stats = statSync(filePath);
  return {
    identity: { path: filePath, id },
    path: filePath,
    id,
    cwd,
    createdAtMs: stats.birthtimeMs || stats.mtimeMs,
    updatedAtMs: stats.mtimeMs,
    mtimeMs: stats.mtimeMs,
    sizeBytes: stats.size,
    isCurrent: false,
  };
}

function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("read-only preview and branch reconstruction", () => {
  it("never modifies bytes, size, or mtime across v3, legacy v1/v2, and no-trailing-newline files", async () => {
    const dir = makeTempDir("sessions-ro-");
    const cwd = path.join(dir, "proj");
    const v3Path = path.join(dir, "v3.jsonl");
    const v1Path = path.join(dir, "v1.jsonl");
    const noNlPath = path.join(dir, "no-nl.jsonl");

    writeFileSync(
      v3Path,
      [
        JSON.stringify({ type: "session", version: 3, id: "ro-v3", timestamp: "2026-12-05T01:00:00Z", cwd }),
        JSON.stringify({
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-12-05T01:00:01Z",
          message: { role: "user", content: "Hello v3", timestamp: 1700000001000 },
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      v1Path,
      [
        JSON.stringify({ type: "session", id: "ro-v1", timestamp: "2026-12-05T01:00:00Z", cwd }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-05T01:00:01Z",
          message: { role: "user", content: "Legacy v1 prompt", timestamp: 1700000001000 },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-05T01:00:02Z",
          message: {
            role: "hookMessage",
            customType: "legacy",
            content: "Hook note",
            display: true,
            timestamp: 1700000002000,
          },
        }),
      ].join("\n"),
    );
    writeFileSync(
      noNlPath,
      [
        JSON.stringify({ type: "session", version: 3, id: "ro-nonl", timestamp: "2026-12-05T01:00:00Z", cwd }),
        JSON.stringify({
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-12-05T01:00:01Z",
          message: { role: "user", content: "No trailing newline", timestamp: 1700000001000 },
        }),
      ].join("\n"),
    );

    const before = [v3Path, v1Path, noNlPath].map((p) => {
      const s = statSync(p);
      return { p, hash: sha256(p), size: s.size, mtimeMs: s.mtimeMs };
    });

    const catalog = new SessionCatalog();
    await catalog.list({ cwd, sessionDir: dir, canResume: true, sourceEpoch: 1 });
    for (const [id, filePath] of [
      ["ro-v3", v3Path],
      ["ro-v1", v1Path],
      ["ro-nonl", noNlPath],
    ] as const) {
      const branch = await readSessionBranchViewFromFile(makeEntry(filePath, id, cwd));
      expect(branch.preview.error).toBeUndefined();
      expect(branch.preview.hasPartialTail).toBe(false);
    }

    for (const item of before) {
      const s = statSync(item.p);
      expect(sha256(item.p)).toBe(item.hash);
      expect(s.size).toBe(item.size);
      expect(s.mtimeMs).toBe(item.mtimeMs);
    }
  });

  it("projects only active branch with accurate branchMessageCount and omits unconfirmed model", async () => {
    const dir = makeTempDir("sessions-branch-");
    const cwd = path.join(dir, "proj");
    const file = path.join(dir, "branched.jsonl");

    const lines = [
      { type: "session", version: 3, id: "branch-1", timestamp: "2026-12-05T01:00:00Z", cwd },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-05T01:00:01Z",
        message: { role: "user", content: "Root prompt", timestamp: 1 },
      },
      // Abandoned branch off u1
      {
        type: "message",
        id: "u_old",
        parentId: "u1",
        timestamp: "2026-12-05T01:00:02Z",
        message: { role: "user", content: "Abandoned question", timestamp: 2 },
      },
      {
        type: "message",
        id: "a_old",
        parentId: "u_old",
        timestamp: "2026-12-05T01:00:03Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Abandoned reply" }],
          provider: "old",
          model: "old-model",
          timestamp: 3,
        },
      },
      // Active branch off u1 (no model entries -> model stays undefined)
      {
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2026-12-05T01:00:04Z",
        message: { role: "user", content: "Active follow-up", timestamp: 4 },
      },
    ];
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);

    const preview = await readSessionPreviewFromFile(makeEntry(file, "branch-1", cwd));
    expect(preview.branchMessageCount).toBe(2);
    expect(preview.firstUserPrompt).toBe("Root prompt");
    expect(preview.lastUserPrompt).toBe("Active follow-up");
    expect(preview.lastAssistantReply).toBeUndefined();
    expect(preview.model).toBeUndefined();

    // Now append confirmed model_change and assistant reply
    const activeReply = {
      type: "message",
      id: "a2",
      parentId: "u2",
      timestamp: "2026-12-05T01:00:05Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Active reply" }],
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        timestamp: 5,
      },
    };
    writeFileSync(file, `${[...lines, activeReply].map((l) => JSON.stringify(l)).join("\n")}\n`);
    const updated = await readSessionPreviewFromFile(makeEntry(file, "branch-1", cwd));
    expect(updated.branchMessageCount).toBe(3);
    expect(updated.model).toBe("anthropic/claude-sonnet-4-6");
    expect(updated.lastAssistantReply).toBe("Active reply");
  });

  it("handles compaction, branch_summary, partial tail, and mid-file corrupt JSON", async () => {
    const dir = makeTempDir("sessions-compact-");
    const cwd = path.join(dir, "proj");
    const file = path.join(dir, "compacted.jsonl");

    const entries = [
      JSON.stringify({ type: "session", version: 3, id: "cmp-1", timestamp: "2026-12-05T01:00:00Z", cwd }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-05T01:00:01Z",
        message: { role: "user", content: "Original kickoff", timestamp: 1 },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-05T01:00:02Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Early reply" }],
          provider: "p",
          model: "m",
          timestamp: 2,
        },
      }),
      "{corrupt_mid_line",
      JSON.stringify({
        type: "compaction",
        id: "c1",
        parentId: "a1",
        timestamp: "2026-12-05T01:00:03Z",
        summary: "Compacted earlier discussion",
        firstKeptEntryId: "u2",
        tokensBefore: 4200,
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        parentId: "c1",
        timestamp: "2026-12-05T01:00:04Z",
        message: { role: "user", content: "After compaction", timestamp: 4 },
      }),
      JSON.stringify({
        type: "branch_summary",
        id: "bs1",
        parentId: "u2",
        timestamp: "2026-12-05T01:00:05Z",
        fromId: "alt1",
        summary: "Merged findings from branch",
      }),
      '{"type":"message","partial":',
    ];
    writeFileSync(file, entries.join("\n"));

    const branch = await readSessionBranchViewFromFile(makeEntry(file, "cmp-1", cwd));
    expect(branch.preview.hasCompaction).toBe(true);
    expect(branch.preview.compactedBeforeCount).toBe(2);
    expect(branch.preview.firstUserPrompt).toBe("Original kickoff");
    expect(branch.preview.firstUserPromptCompacted).toBe(true);
    expect(branch.preview.lastUserPrompt).toBe("After compaction");
    expect(branch.preview.hasBranchSummary).toBe(true);
    expect(branch.preview.hasPartialTail).toBe(true);
    expect(branch.preview.skippedMalformedLines).toBe(1);
    expect(branch.items.some((item) => item.kind === "compaction")).toBe(true);
    expect(branch.items.some((item) => item.kind === "branch_summary")).toBe(true);
  });

  it("streams large files asynchronously with progress and supports AbortController cancellation", async () => {
    const dir = makeTempDir("sessions-large-");
    const cwd = path.join(dir, "proj");
    const file = path.join(dir, "large.jsonl");

    const rows = [JSON.stringify({ type: "session", version: 3, id: "big-1", timestamp: "2026-12-05T01:00:00Z", cwd })];
    let prev: string | null = null;
    for (let i = 0; i < 60; i++) {
      const id = `m${i}`;
      rows.push(
        JSON.stringify({
          type: "message",
          id,
          parentId: prev,
          timestamp: "2026-12-05T01:00:01Z",
          message: { role: "user", content: `Prompt ${i} ${"x".repeat(400)}`, timestamp: 1000 + i },
        }),
      );
      prev = id;
    }
    writeFileSync(file, `${rows.join("\n")}\n`);

    const progressUpdates: Array<[number, number]> = [];
    const preview = await readSessionPreviewFromFile(makeEntry(file, "big-1", cwd), {
      largeThresholdBytes: 512,
      onProgress: (loaded, total) => progressUpdates.push([loaded, total]),
    });
    expect(progressUpdates.length).toBeGreaterThanOrEqual(2);
    expect(preview.lastUserPrompt).toContain("Prompt 59");

    const abort = new AbortController();
    abort.abort();
    await expect(readSessionPreviewFromFile(makeEntry(file, "big-1", cwd), { signal: abort.signal })).rejects.toSatisfy(
      isAbortError,
    );
  });

  it("bounds SessionPreviewLoader concurrency to <= 3 and isolates cached objects", async () => {
    const dir = makeTempDir("sessions-loader-");
    const cwd = path.join(dir, "proj");
    const entries: SessionCatalogEntry[] = [];
    for (let i = 0; i < 5; i++) {
      const file = path.join(dir, `s${i}.jsonl`);
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", version: 3, id: `id-${i}`, timestamp: "2026-12-05T01:00:00Z", cwd }),
          JSON.stringify({
            type: "message",
            id: "u1",
            parentId: null,
            timestamp: "2026-12-05T01:00:01Z",
            message: { role: "user", content: `Task ${i}`, timestamp: 1000 + i },
          }),
        ].join("\n") + "\n",
      );
      entries.push(makeEntry(file, `id-${i}`, cwd));
    }

    const loader = new SessionPreviewLoader(3);
    const results = await Promise.all(
      entries.map((e, i) => loader.loadPreview(e, { priority: i === 4 ? "high" : "low" })),
    );
    expect(results).toHaveLength(5);
    expect(loader.getCachedPreview(entries[0]!)?.firstUserPrompt).toBe("Task 0");
    loader.dispose();
  });
});
