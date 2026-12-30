import { describe, expect, it } from "vitest";
import {
  buildPreviewLines,
  directoryBaseName,
  filterSessions,
  formatExactSessionTime,
  formatRelativeSessionTime,
  formatSessionStatusLabel,
  resolveSelectedSession,
  sessionIdentityKey,
  sortSessions,
} from "../../../../extensions/agents/sessions/model.js";
import type { SessionCatalogEntry, SessionPreview } from "../../../../extensions/agents/sessions/types.js";

function entry(overrides: Partial<SessionCatalogEntry> & { id: string; path: string }): SessionCatalogEntry {
  return {
    identity: { path: overrides.path, id: overrides.id },
    cwd: "/project",
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    mtimeMs: 2_000,
    sizeBytes: 128,
    isCurrent: false,
    ...overrides,
  };
}

describe("sessions pure model", () => {
  it("filters across title, ID, prompts, model, and errors and preserves selection by SessionIdentity", () => {
    const a = entry({
      id: "aaaa1111",
      path: "/s/a.jsonl",
      name: "Auth audit",
      firstUserPrompt: "Inspect login",
      updatedAtMs: 200,
    });
    const b = entry({ id: "bbbb2222", path: "/s/b.jsonl", firstUserPrompt: "Refactor queue", updatedAtMs: 300 });
    const c = entry({ id: "cccc3333", path: "/s/c.jsonl", unreadableReason: "Permission denied", updatedAtMs: 100 });

    const previews = new Map<string, SessionPreview>([
      [
        sessionIdentityKey(b.identity),
        {
          identity: b.identity,
          mtimeMs: b.mtimeMs,
          sizeBytes: b.sizeBytes,
          cwd: b.cwd,
          lastUserPrompt: "Check error-journal tests",
          model: "anthropic/claude-sonnet-4-6",
          branchMessageCount: 4,
          hasCompaction: false,
          compactionCount: 0,
          hasBranchSummary: false,
          branchSummaryCount: 0,
          hasPartialTail: false,
          skippedMalformedLines: 0,
          truncated: false,
        },
      ],
    ]);

    const sorted = sortSessions([a, c, b]);
    expect(sorted.map((item) => item.id)).toEqual(["bbbb2222", "aaaa1111", "cccc3333"]);
    expect(filterSessions(sorted, "error-journal sonnet", previews).map((e) => e.id)).toEqual(["bbbb2222"]);
    expect(filterSessions(sorted, "aaaa1111", previews).map((e) => e.id)).toEqual(["aaaa1111"]);
    expect(filterSessions(sorted, "permission", previews).map((e) => e.id)).toEqual(["cccc3333"]);

    // Selection remains bound to `a` even after `b` is inserted above it.
    expect(resolveSelectedSession(sorted, a.identity)).toEqual(a.identity);
    // Falls back cleanly when selected entry disappears.
    expect(resolveSelectedSession([b, c], a.identity)).toEqual(b.identity);
  });

  it("formats honest relative timestamps and statuses without claiming running/closed for saved files", () => {
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    expect(formatRelativeSessionTime(now - 10_000, now)).toBe("just now");
    expect(formatRelativeSessionTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatRelativeSessionTime(now - 3 * 3_600_000, now)).toBe("3h ago");

    const saved = entry({ id: "saved", path: "/s/saved.jsonl", updatedAtMs: now - 5 * 60_000, isCurrent: false });
    const current = entry({ id: "curr", path: "/s/curr.jsonl", updatedAtMs: now - 5_000, isCurrent: true });
    const savedStatus = formatSessionStatusLabel(saved, now);
    expect(savedStatus).toContain("Saved history");
    expect(savedStatus).not.toMatch(/\b(running|closed|live)\b/i);
    expect(formatSessionStatusLabel(current, now)).toContain("[current]");
  });

  it("redacts secrets in preview lines, omits unconfirmed model, and exposes full paths only on toggle", () => {
    const token = `ghp_${"A".repeat(36)}`;
    const e = entry({
      id: "sec-12345678",
      path: "/very/long/session/dir/file.jsonl",
      cwd: "/very/long/project/workspace/folder",
    });
    const preview: SessionPreview = {
      identity: e.identity,
      mtimeMs: e.mtimeMs,
      sizeBytes: e.sizeBytes,
      cwd: e.cwd,
      firstUserPrompt: `Using token ${token}`,
      lastUserPrompt: "Continue debugging",
      lastAssistantReply: "Done",
      branchMessageCount: 3,
      hasCompaction: true,
      compactionCount: 1,
      compactedBeforeCount: 8,
      hasBranchSummary: false,
      branchSummaryCount: 0,
      hasPartialTail: true,
      skippedMalformedLines: 0,
      truncated: false,
    };

    const compactText = buildPreviewLines(e, preview, {
      nowMs: 5_000,
      fullPaths: false,
      sessionDir: "/very/long/session/dir",
    })
      .map((l) => l.text)
      .join("\n");
    expect(compactText).not.toContain(token);
    expect(compactText).toContain("[REDACTED:github-token]");
    expect(compactText).not.toContain("Model:");
    expect(compactText).toContain("Project: folder");
    expect(compactText).toContain("Updated: just now (");
    expect(compactText).toContain("Branch: 3 msgs (8 earlier compacted)");
    expect(compactText).toContain("[compacted]");
    expect(compactText).toContain("[partial tail]");
    expect(compactText).not.toContain("/very/long/session/dir/file.jsonl");
    expect(directoryBaseName("/workspace/projects/locus-pi/")).toBe("locus-pi");
    expect(formatExactSessionTime(Date.UTC(2026, 11, 5, 12, 0, 0))).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    const fullText = buildPreviewLines(e, preview, {
      nowMs: 5_000,
      fullPaths: true,
      sessionDir: "/very/long/session/dir",
    })
      .map((l) => l.text)
      .join("\n");
    expect(fullText).toContain("File: /very/long/session/dir/file.jsonl");
  });
});
