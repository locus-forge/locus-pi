import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatMarkdownDiff } from "../../../scripts/run-diff/cli.mjs";
import { compareWorkflowRuns } from "../../../scripts/run-diff/compare.mjs";
import { readWorkflowRun } from "../../../scripts/run-diff/read-run.mjs";
import { SHA_A, SHA_B, callEvents, createTempRootTracker, sha256, textArtifact, writeRunFixture } from "./fixtures.js";

const tracker = createTempRootTracker();

afterEach(() => {
  tracker.cleanup();
});

describe("workflow run diff edge cases and integrity hardening", () => {
  it("refuses null-byte artifact paths without throwing", () => {
    const root = tracker.makeTempDir();
    const dir = writeRunFixture(root, "null-byte-run", {
      runId: "20270102-150000-nb01",
      workflowName: "audit",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-150000-nb01",
        callId: "c1",
        phase: "audit",
        label: "check",
        startTs: "2027-01-02T15:00:00.000Z",
        endTs: "2027-01-02T15:00:00.500Z",
        durationMs: 500,
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
      resultJson: { result: "ok" },
      artifacts: [textArtifact("bad-1", "report.md", "bad\u0000path.md", undefined, "primary")],
    });

    const run = readWorkflowRun(dir);
    expect(run.primaryArtifact?.verified).toBe(false);
    expect(run.primaryArtifact?.excerpt).toBeNull();
    expect(run.diagnostics.some((d) => d.code === "unsafe-path")).toBe(true);
  });

  it("rejects files exceeding maxBytes with file-too-large diagnostic before reading", () => {
    const root = tracker.makeTempDir();
    const dir = writeRunFixture(root, "oversized-run", {
      runId: "20270102-150500-big1",
      workflowName: "audit",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-150500-big1",
        callId: "c1",
        phase: "audit",
        label: "check",
        startTs: "2027-01-02T15:05:00.000Z",
        endTs: "2027-01-02T15:05:00.500Z",
        durationMs: 500,
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
      resultJson: { result: "x".repeat(200) },
    });

    const run = readWorkflowRun(dir, { maxBytes: 64 });
    expect(run.calls).toEqual([]);
    expect(run.result.present).toBe(false);
    const largeDiags = run.diagnostics.filter((d) => d.code === "file-too-large");
    expect(largeDiags.length).toBeGreaterThanOrEqual(2);
    expect(run.diagnostics.some((d) => d.code === "journal-missing")).toBe(false);
  });

  it("keeps scriptChanged and workflowChanged false when identity is missing on one run", () => {
    const root = tracker.makeTempDir();
    const dirA = writeRunFixture(root, "partial-id-a", {
      runId: "20270102-151000-pi01",
      journalLines: callEvents({
        runId: "20270102-151000-pi01",
        callId: "c1",
        phase: "p",
        label: "step",
        startTs: "2027-01-02T15:10:00.000Z",
        endTs: "2027-01-02T15:10:00.500Z",
        durationMs: 500,
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
    });
    const dirB = writeRunFixture(root, "complete-id-b", {
      runId: "20270102-151100-ci02",
      workflowName: "review",
      scriptSha256: SHA_B,
      journalLines: callEvents({
        runId: "20270102-151100-ci02",
        callId: "c1",
        phase: "p",
        label: "step",
        startTs: "2027-01-02T15:11:00.000Z",
        endTs: "2027-01-02T15:11:00.600Z",
        durationMs: 600,
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
      resultJson: { result: "done" },
    });

    const diff = compareWorkflowRuns(readWorkflowRun(dirA), readWorkflowRun(dirB));
    expect(diff.identity.scriptIdentityKnown).toBe(false);
    expect(diff.identity.scriptChanged).toBe(false);
    expect(diff.identity.workflowIdentityKnown).toBe(false);
    expect(diff.identity.workflowChanged).toBe(false);

    const codes = diff.diagnostics.map((d) => d.code);
    expect(codes).toContain("script-identity-missing");
    expect(codes).toContain("workflow-identity-missing");
    expect(codes).not.toContain("script-changed");
    expect(codes).not.toContain("workflow-changed");

    const md = formatMarkdownDiff(diff);
    expect(md).toContain("| Workflow | n/a | review | unknown |");
    expect(md).toContain(`| Script SHA-256 | n/a | ${SHA_B.slice(0, 12)} | unknown |`);
  });

  it("does not mark replayed stage as modelChanged and displays replayed clearly in Markdown", () => {
    const root = tracker.makeTempDir();
    const dirA = writeRunFixture(root, "fresh-a", {
      runId: "20270102-152000-fr01",
      workflowName: "review",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-152000-fr01",
        callId: "c1",
        phase: "plan",
        label: "architect",
        startTs: "2027-01-02T15:20:00.000Z",
        endTs: "2027-01-02T15:20:01.000Z",
        durationMs: 1000,
        modelRole: "reasoning",
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
      resultJson: { result: "ok" },
    });
    const dirB = writeRunFixture(root, "replayed-b", {
      runId: "20270102-152100-rp02",
      workflowName: "review",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-152100-rp02",
        callId: "c1",
        phase: "plan",
        label: "architect",
        startTs: "2027-01-02T15:21:00.000Z",
        endTs: "2027-01-02T15:21:00.005Z",
        durationMs: 5,
        replayed: true,
      }),
      resultJson: { result: "ok" },
    });

    const diff = compareWorkflowRuns(readWorkflowRun(dirA), readWorkflowRun(dirB));
    const stage = diff.stages[0]!;
    expect(stage.replayChanged).toBe(true);
    expect(stage.modelChanged).toBe(false);
    const md = formatMarkdownDiff(diff);
    expect(md).toContain("| plan / architect #1 | matched | openai/gpt-5 -> replayed |");
    expect(md).not.toContain("openai/gpt-5 -> replayed [changed]");
  });

  it("attaches post-agent_end [workflow:choice] lines in real runtime emission order", () => {
    const root = tracker.makeTempDir();
    const runId = "20270102-153000-ch01";
    const dir = writeRunFixture(root, "post-end-choice", {
      runId,
      workflowName: "gate",
      scriptSha256: SHA_A,
      journalLines: [
        {
          ts: "2027-01-02T15:30:00.000Z",
          runId,
          kind: "agent_start",
          callId: "c1",
          executionMode: "named",
          agent: "reviewer",
          phase: "gate",
          label: "verdict",
          replayed: false,
        },
        {
          ts: "2027-01-02T15:30:01.000Z",
          runId,
          kind: "agent_end",
          callId: "c1",
          executionMode: "named",
          agent: "reviewer",
          phase: "gate",
          label: "verdict",
          status: "completed",
          durationMs: 1000,
          executedModel: "openai/gpt-5",
          replayed: false,
        },
        {
          ts: "2027-01-02T15:30:01.005Z",
          runId,
          kind: "log",
          source: "runtime",
          message: "[workflow:choice]",
          callId: "c1",
          label: "verdict",
          choiceDecision: {
            value: "accept",
            source: "validated",
            returnVia: "tool",
            attempts: 1,
            agentReason: "Post-end choice attached",
          },
        },
      ],
      resultJson: { result: { decision: "accept" } },
    });

    const run = readWorkflowRun(dir);
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]?.choiceDecision).toEqual({
      value: "accept",
      source: "validated",
      returnVia: "tool",
      attempts: 1,
      reason: null,
      agentReason: "Post-end choice attached",
    });
  });

  it("refuses tampered child artifacts and ref sha256 mismatches when extracting metrics", () => {
    const root = tracker.makeTempDir();
    const runId = "20270102-154000-tm01";
    const envContent = JSON.stringify({
      version: "locus.agent.run-result.v2",
      outputAcceptance: { structuredReceipt: { spent: { assistantTurns: 4, toolCalls: 7, elapsedMs: 900 } } },
    });
    const trContent = [
      JSON.stringify({ type: "session", id: "sess-t" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
      }),
    ].join("\n");
    const primaryContent = "# Verified original";

    const dir = writeRunFixture(root, "tampered-run", {
      runId,
      workflowName: "audit",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId,
        callId: "c1",
        phase: "audit",
        label: "check",
        startTs: "2027-01-02T15:40:00.000Z",
        endTs: "2027-01-02T15:40:01.000Z",
        durationMs: 1000,
        executedModel: "openai/gpt-5",
        replayed: false,
        resultEnvelopeArtifact: {
          runId,
          artifactId: "c1-result",
          name: "check.result",
          sha256: "f".repeat(64),
        },
        transcriptArtifact: {
          runId,
          artifactId: "c1-tr",
          name: "check.transcript",
          sha256: sha256(trContent),
        },
      }),
      resultJson: { result: "ok" },
      artifacts: [
        textArtifact("c1-result", "check.result", "results/c1.json", envContent, "result", "c1"),
        textArtifact("c1-tr", "check.transcript", "transcripts/c1.jsonl", trContent, "transcript", "c1"),
        textArtifact("primary-1", "report.md", "published/report.md", primaryContent, "primary"),
      ],
    });

    // Tamper both transcript and primary bytes on disk after index creation.
    writeFileSync(
      path.join(dir, "runtime", "artifacts", "transcripts", "c1.jsonl"),
      `${trContent}\ntampered\n`,
      "utf8",
    );
    writeFileSync(path.join(dir, "runtime", "artifacts", "published", "report.md"), "# Tampered content", "utf8");

    const run = readWorkflowRun(dir);
    expect(run.calls[0]?.turns).toBeNull();
    expect(run.calls[0]?.toolCalls).toBeNull();
    expect(run.primaryArtifact?.verified).toBe(false);
    expect(run.primaryArtifact?.excerpt).toBeNull();
    expect(run.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(["artifact-ref-sha-mismatch", "artifact-digest-mismatch"]),
    );
  });

  it("escapes pipes and newlines in Markdown tables, SHAs, and diagnostic lines", () => {
    const root = tracker.makeTempDir();
    const dirA = writeRunFixture(root, "escape-a", {
      runId: "run|a\n1",
      workflowName: "wf|alpha\r\nline2",
      scriptSha256: "abc|def\r\n999999",
      journalLines: callEvents({
        runId: "run|a\n1",
        callId: "c1",
        phase: "ph|1\n",
        label: "lbl|1\r\nx",
        startTs: "2027-01-02T16:00:00.000Z",
        endTs: "2027-01-02T16:00:01.000Z",
        durationMs: 1000,
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
      resultJson: { result: { summary: "line1|col\r\nline2" } },
    });
    const dirB = writeRunFixture(root, "escape-b", {
      runId: "run-b",
      workflowName: "wf-beta",
      scriptSha256: SHA_B,
      journalLines: callEvents({
        runId: "run-b",
        callId: "c1",
        phase: "ph|1\n",
        label: "lbl|1\r\nx",
        startTs: "2027-01-02T16:01:00.000Z",
        endTs: "2027-01-02T16:01:01.000Z",
        durationMs: 1000,
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
      resultJson: { result: { summary: "ok" } },
    });

    const diff = compareWorkflowRuns(readWorkflowRun(dirA), readWorkflowRun(dirB));
    diff.diagnostics.push({ scope: "compare", code: "test-nl", message: "first line\r\nsecond line\rthird" });

    const md = formatMarkdownDiff(diff);
    expect(md).toContain("wf&#124;alpha line2");
    expect(md).toContain("abc&#124;def 999");
    expect(md).toContain("line1&#124;col line2");
    expect(md).toContain("- [compare][test-nl]: first line second line third");

    const tableRows = md.split("\n").filter((line) => line.startsWith("| "));
    for (const row of tableRows) {
      expect(row).not.toContain("\r");
      expect(row.endsWith(" |")).toBe(true);
    }
  });
});
