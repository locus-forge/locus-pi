import { appendFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { projectWorkflowRun, readWorkflowTranscript } from "../../../../extensions/workflows/visualizer/index.js";
import { assistant, conversation, jsonl, roots, runFixture } from "./fixtures.js";

afterEach(roots.cleanup);
const callId = "call-0001";

it("reads complete lines, counts active-branch compactions, rejects invalid post-compaction usage and cuts over to verified bytes", () => {
  const { input, log, live, end } = runFixture();
  log("agent_start", { callId });
  const page = (cursor = 0, limit = 40) =>
    readWorkflowTranscript({ ...input, evidenceRunId: input.runId, callId, cursor, limit });
  expect(page().status).toBe("starting");
  const first = conversation("hello") + jsonl(assistant("a", "u", "stop", 451));
  const compaction = jsonl({
    id: "c",
    type: "compaction",
    parentId: "a",
    firstKeptEntryId: "u",
    tokensBefore: 451,
    summary: "summary",
  });
  const file = live(callId, first + compaction.slice(0, -1));
  expect(page().telemetry?.contextTokens).toBe(451);
  appendFileSync(file, "\n");
  expect(page().telemetry).toMatchObject({ contextTokens: null, tokensBefore: [451] });
  appendFileSync(file, jsonl(assistant("b", "c", "aborted", 500), assistant("d", "b", "error", 601)));
  expect(page().telemetry?.contextTokens).toBeNull();
  appendFileSync(file, jsonl(assistant("e", "d", "stop", 25)));
  expect(page().telemetry?.contextTokens).toBe(25);
  appendFileSync(
    file,
    jsonl(
      { id: "off", parentId: "e", type: "compaction", firstKeptEntryId: "e", tokensBefore: 300, summary: "inactive" },
      { id: "second", parentId: "e", type: "compaction", firstKeptEntryId: "e", tokensBefore: 25, summary: "second" },
      assistant("f", "second", "stop", 16),
    ),
  );
  expect(page().telemetry).toMatchObject({ contextTokens: 16, compactionCount: 2, tokensBefore: [451, 25] });
  const lookup = vi.fn(() => ({ contextTokens: 12, contextWindow: 100, contextPercent: 12 }));
  expect(projectWorkflowRun({ ...input, lookup }).calls[0]?.attempts[0]?.telemetry.contextPercent).toBe(12);
  expect(lookup).toHaveBeenCalledWith(input.runId, callId);
  expect(page(0, 1)).toMatchObject({ items: [{ kind: "user", text: "hello" }], nextCursor: 1 });
  expect(page(2, 1).items[0]?.kind).toBe("compaction");
  expect(() => page(-1)).toThrow();
  const settled = end(callId, conversation("verified"));
  expect(page().items[0]?.text).toBe("verified");
  appendFileSync(settled, "changed");
  expect(page().status).toBe("unavailable");
  unlinkSync(settled);
  expect(page().status).toBe("unavailable");
});

it("refuses live session symlinks", () => {
  const { input, live, log } = runFixture();
  log("agent_start", { callId });
  const file = live(callId, conversation("safe"));
  const outside = path.join(roots.temporaryRoot(), "outside");
  writeFileSync(outside, conversation("private"));
  unlinkSync(file);
  symlinkSync(outside, file);
  expect(readWorkflowTranscript({ ...input, evidenceRunId: input.runId, callId }).status).toBe("unavailable");
});

it("extracts verified answerArtifact resultText, rejects tampered answers, exposes partial output on failure, and extracts bounded requestText", () => {
  const { input, log, end, store, runDir } = runFixture();

  // 1) Fresh completed call with verified answerArtifact + multi-block user requestText.
  const largeAnswer = "A".repeat(14 * 1024);
  const largePrompt = "P".repeat(10 * 1024);
  const freshEvidence = store.recordAgentEvidence({
    callId: "call-fresh",
    name: "review",
    text: largeAnswer,
    replayed: false,
  });
  log("agent_start", { callId: "call-fresh", slotKey: "s1" });
  const multiBlockUser = jsonl(
    { type: "session", id: "s", timestamp: new Date().toISOString(), version: 3, cwd: "." },
    {
      type: "message",
      id: "u",
      parentId: null,
      message: {
        role: "user",
        content: [
          { type: "text", text: "Header line" },
          { type: "text", text: largePrompt },
        ],
        timestamp: 1,
      },
    },
    assistant("a1", "u"),
  );
  end("call-fresh", multiBlockUser, { slotKey: "s1", answerArtifact: freshEvidence.answer });

  // 2) Failed attempt without answerArtifact surfaces trailing assistant text as partial output.
  log("agent_start", { callId: "call-fail", slotKey: "s2" });
  end("call-fail", conversation("check this") + jsonl(assistant("a2", "u")), {
    slotKey: "s2",
    status: "failed",
    message: "model error",
  });

  // 3) Tampered answerArtifact is rejected and omitted from resultText.
  const tamperedEvidence = store.recordAgentEvidence({
    callId: "call-tamper",
    name: "review",
    text: "original verified text",
    replayed: false,
  });
  log("agent_start", { callId: "call-tamper", slotKey: "s3" });
  end("call-tamper", conversation("prompt"), { slotKey: "s3", answerArtifact: tamperedEvidence.answer });
  const answerRecord = store.list().find((entry) => entry.artifactId === tamperedEvidence.answer!.artifactId)!;
  const answerFile = path.join(runDir, "runtime", "artifacts", answerRecord.relativePath);
  appendFileSync(answerFile, "TAMPERED");

  const state = projectWorkflowRun(input);
  const fresh = state.calls.find((c) => c.slotKey === "s1")!.attempts[0]!;
  expect(fresh.resultTruncated).toBe(true);
  expect(Buffer.byteLength(fresh.resultText!, "utf8")).toBeLessThanOrEqual(12 * 1024);
  expect(fresh.resultText!.endsWith("…")).toBe(true);
  expect(fresh.requestTruncated).toBe(true);
  expect(fresh.requestText!.startsWith("Header line\n")).toBe(true);
  expect(Buffer.byteLength(fresh.requestText!, "utf8")).toBeLessThanOrEqual(8 * 1024);

  const failed = state.calls.find((c) => c.slotKey === "s2")!.attempts[0]!;
  expect(failed.status).toBe("failed");
  expect(failed.resultText).toBe("answer");
  expect(failed.resultPartial).toBe(true);
  expect(failed.requestText).toBe("check this");

  const tampered = state.calls.find((c) => c.slotKey === "s3")!.attempts[0]!;
  expect(tampered.resultText).toBeUndefined();
  expect(tampered.resultUnavailable).toBe(true);
});

it("projects visible thinking summaries in order before tool calls while skipping empty, hidden, redacted, and signatures", () => {
  const { input, log, end } = runFixture();
  log("agent_start", { callId });
  const ts = "2026-12-26T10:00:00.000Z";
  const trace =
    conversation("inspect config") +
    jsonl({
      type: "message",
      id: "a1",
      parentId: "u",
      timestamp: ts,
      message: {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "  Inspect config before reading  ",
            thinkingSignature: JSON.stringify({
              id: "rs_1",
              encrypted_content: "enc-payload-1",
              summary: [{ text: "sig-only-summary" }],
            }),
          },
          {
            type: "thinking",
            thinking: "   \n  ",
            thinkingSignature: JSON.stringify({ encrypted_content: "enc-empty" }),
          },
          { type: "thinking", thinking: "internal hidden note", hidden: true },
          {
            type: "thinking",
            thinking: "[Reasoning redacted]",
            redacted: true,
            thinkingSignature: "opaque-redacted-sig",
          },
          { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "package.json" } },
          { type: "text", text: "Done checking." },
        ],
        stopReason: "toolUse",
      },
    });
  end(callId, trace);

  const transcript = readWorkflowTranscript({ ...input, evidenceRunId: input.runId, callId });
  expect(transcript.status).toBe("ready");
  expect(transcript.items.map((item) => item.kind)).toEqual([
    "user",
    "thinking summary",
    "tool call · read",
    "assistant",
  ]);
  expect(transcript.items[1]).toEqual({
    timestamp: ts,
    kind: "thinking summary",
    text: "Inspect config before reading",
  });

  const serialized = JSON.stringify(transcript.items);
  for (const forbidden of [
    "thinkingSignature",
    "enc-payload-1",
    "sig-only-summary",
    "enc-empty",
    "internal hidden note",
    "Reasoning redacted",
    "opaque-redacted-sig",
  ]) {
    expect(serialized).not.toContain(forbidden);
  }
});
