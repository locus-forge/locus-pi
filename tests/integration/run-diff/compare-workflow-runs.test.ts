import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareWorkflowRuns } from "../../../scripts/run-diff/compare.mjs";
import { readWorkflowRun } from "../../../scripts/run-diff/read-run.mjs";
import { SHA_A, SHA_B, callEvents, createTempRootTracker, sha256, textArtifact, writeRunFixture } from "./fixtures.js";

const CLI_PATH = path.resolve(process.cwd(), "scripts/run-diff/cli.mjs");
const tracker = createTempRootTracker();

afterEach(() => {
  tracker.cleanup();
});

describe("workflow run diff engine and CLI", () => {
  it("compares model-role swaps, token/latency deltas, artifact metrics, and primary report changes", () => {
    const root = tracker.makeTempDir();
    const envA = JSON.stringify({
      version: "locus.agent.run-result.v2",
      outputAcceptance: { structuredReceipt: { spent: { assistantTurns: 2, toolCalls: 3, elapsedMs: 1200 } } },
    });
    const trB = [
      JSON.stringify({ type: "session", id: "sess-b" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
      }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", name: "grep" }] },
      }),
    ].join("\n");
    const primaryA = "# Review A\nAll checks passed on fast model.";
    const primaryB = "# Review B\nDeeper audit complete on reasoning model.";

    const dirA = writeRunFixture(root, "run-a", {
      runId: "20270102-100000-aaa1",
      workflowName: "code-review",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-100000-aaa1",
        callId: "c1",
        phase: "review",
        label: "critic",
        startTs: "2027-01-02T10:00:00.000Z",
        endTs: "2027-01-02T10:00:01.200Z",
        durationMs: 1200,
        modelRole: "fast",
        executedModel: "openai/gpt-5-mini",
        replayed: false,
        usage: { input: 1000, output: 200, totalTokens: 1200 },
        choice: { value: "accept", source: "validated", agentReason: "Clean diff" },
        resultEnvelopeArtifact: {
          runId: "20270102-100000-aaa1",
          artifactId: "c1-result",
          name: "critic.result",
          sha256: sha256(envA),
        },
      }),
      resultJson: { result: { decision: "accept", summary: "Accepted cleanly" } },
      artifacts: [
        textArtifact("c1-result", "critic.result", "results/c1.json", envA, "result", "c1"),
        textArtifact("published-0001", "review.md", "published/review.md", primaryA, "primary"),
      ],
    });

    const dirB = writeRunFixture(root, "run-b", {
      runId: "20270102-100500-bbb2",
      workflowName: "code-review",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-100500-bbb2",
        callId: "c1",
        phase: "review",
        label: "critic",
        startTs: "2027-01-02T10:05:00.000Z",
        endTs: "2027-01-02T10:05:02.750Z",
        durationMs: 2750,
        modelRole: "reasoning",
        executedModel: "anthropic/claude-sonnet-4",
        modelRoleFallback: "role reasoning unassigned; inherited session model",
        replayed: false,
        usage: { input: 1450, output: 450, totalTokens: 1900 },
        choice: { value: "accept", source: "validated", agentReason: "No defects found" },
        transcriptArtifact: {
          runId: "20270102-100500-bbb2",
          artifactId: "c1-tr",
          name: "critic.transcript",
          sha256: sha256(trB),
        },
      }),
      resultJson: { result: { decision: "accept", summary: "Accepted with deeper rationale" } },
      artifacts: [
        textArtifact("c1-tr", "critic.transcript", "transcripts/c1.jsonl", trB, "transcript", "c1"),
        textArtifact("published-0001", "review.md", "published/review.md", primaryB, "primary"),
      ],
    });

    const diff = compareWorkflowRuns(readWorkflowRun(dirA), readWorkflowRun(dirB));
    expect(diff.identity.workflowChanged).toBe(false);
    expect(diff.identity.scriptChanged).toBe(false);
    expect(diff.totals.elapsedMs).toEqual({ a: 1200, b: 2750, delta: 1550 });
    expect(diff.totals.tokens.total).toEqual({ a: 1200, b: 1900, delta: 700 });
    const stage = diff.stages[0]!;
    expect(stage.key).toEqual(["review", "critic", 1]);
    expect(stage.matchStatus).toBe("matched");
    expect(stage.modelChanged).toBe(true);
    expect(stage.model.a).toBe("openai/gpt-5-mini");
    expect(stage.model.b).toBe("anthropic/claude-sonnet-4");
    expect(stage.model.fallbackChanged).toBe(true);
    expect(stage.choiceChanged).toBe(false);
    expect(stage.elapsedDeltaMs).toBe(1550);
    expect(stage.tokenDelta).toEqual({ input: 450, output: 250, total: 700 });
    expect(stage.turnsDelta).toBe(1);
    expect(stage.toolCallsDelta).toBe(-1);
    expect(diff.resultDiff.primaryArtifact.changed).toBe(true);
    expect(diff.resultDiff.primaryArtifact.verifiedA).toBe(true);
    expect(diff.resultDiff.primaryArtifact.verifiedB).toBe(true);
    expect(diff.diagnostics.some((d) => d.code === "model-role-fallback")).toBe(true);
  });

  it("detects choice verdict divergence and choiceFallback diagnostics", () => {
    const root = tracker.makeTempDir();
    const dirA = writeRunFixture(root, "accept-run", {
      runId: "20270102-110000-acc1",
      workflowName: "gate",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-110000-acc1",
        callId: "c1",
        phase: "gate",
        label: "verdict",
        startTs: "2027-01-02T11:00:00.000Z",
        endTs: "2027-01-02T11:00:01.000Z",
        durationMs: 1000,
        executedModel: "openai/gpt-5",
        replayed: false,
        choice: { value: "accept", source: "validated", agentReason: "All tests green" },
      }),
      resultJson: { result: { decision: "accept", summary: "Ship it" } },
    });

    const dirB = writeRunFixture(root, "revise-run", {
      runId: "20270102-110100-rev2",
      workflowName: "gate",
      scriptSha256: SHA_A,
      journalLines: callEvents({
        runId: "20270102-110100-rev2",
        callId: "c1",
        phase: "gate",
        label: "verdict",
        startTs: "2027-01-02T11:01:00.000Z",
        endTs: "2027-01-02T11:01:01.400Z",
        durationMs: 1400,
        executedModel: "openai/gpt-5",
        replayed: false,
        choice: { value: "revise", source: "fallback", reason: "output-contract-exhausted" },
      }),
      resultJson: { result: { decision: "revise", summary: "Needs revision" } },
    });

    const diff = compareWorkflowRuns(readWorkflowRun(dirA), readWorkflowRun(dirB));
    const stage = diff.stages[0]!;
    expect(stage.choiceChanged).toBe(true);
    expect(stage.choiceFallback).toBe(true);
    expect(stage.choice.valueA).toBe("accept");
    expect(stage.choice.valueB).toBe("revise");
    expect(stage.choice.sourceA).toBe("validated");
    expect(stage.choice.sourceB).toBe("fallback");
    expect(stage.choice.fallbackA).toBe(false);
    expect(stage.choice.fallbackB).toBe(true);
    expect(diff.resultDiff.decisionChanged).toBe(true);
    expect(diff.diagnostics.some((d) => d.code === "choice-fallback")).toBe(true);
  });

  it("tracks fresh vs --resume replayed runs and per-stage replayChanged", () => {
    const root = tracker.makeTempDir();
    const dirA = writeRunFixture(root, "fresh-run", {
      runId: "20270102-120000-fr01",
      workflowName: "plan-and-verify",
      scriptSha256: SHA_A,
      journalLines: [
        ...callEvents({
          runId: "20270102-120000-fr01",
          callId: "c1",
          phase: "plan",
          label: "planner",
          startTs: "2027-01-02T12:00:00.000Z",
          endTs: "2027-01-02T12:00:02.000Z",
          durationMs: 2000,
          executedModel: "openai/gpt-5",
          replayed: false,
          usage: { input: 600, output: 300, totalTokens: 900 },
        }),
        ...callEvents({
          runId: "20270102-120000-fr01",
          callId: "c2",
          phase: "verify",
          label: "verifier",
          startTs: "2027-01-02T12:00:02.000Z",
          endTs: "2027-01-02T12:00:03.500Z",
          durationMs: 1500,
          executedModel: "openai/gpt-5",
          replayed: false,
          usage: { input: 500, output: 150, totalTokens: 650 },
        }),
      ],
      resultJson: { replay: { replayed: false, recorded: true, replayedCalls: 0, freshCalls: 2 }, result: "done-a" },
      replayLines: [
        { v: 4, seq: 0, kind: "agent", node: "planner", ok: true, key: SHA_A, text: "plan" },
        { v: 4, seq: 1, kind: "agent", node: "verifier", ok: true, key: SHA_B, text: "verified" },
      ],
    });

    const dirB = writeRunFixture(root, "resumed-run", {
      runId: "20270102-120500-rs02",
      workflowName: "plan-and-verify",
      scriptSha256: SHA_A,
      journalLines: [
        ...callEvents({
          runId: "20270102-120500-rs02",
          callId: "c1",
          phase: "plan",
          label: "planner",
          startTs: "2027-01-02T12:05:00.000Z",
          endTs: "2027-01-02T12:05:00.010Z",
          durationMs: 10,
          replayed: true,
        }),
        ...callEvents({
          runId: "20270102-120500-rs02",
          callId: "c2",
          phase: "verify",
          label: "verifier",
          startTs: "2027-01-02T12:05:00.010Z",
          endTs: "2027-01-02T12:05:01.210Z",
          durationMs: 1200,
          executedModel: "openai/gpt-5",
          replayed: false,
          usage: { input: 520, output: 130, totalTokens: 650 },
        }),
      ],
      resultJson: {
        replay: {
          replayed: true,
          recorded: true,
          sourceRunId: "20270102-120000-fr01",
          replayedCalls: 1,
          freshCalls: 1,
        },
        result: "done-b",
      },
    });

    const runA = readWorkflowRun(dirA);
    const runB = readWorkflowRun(dirB);
    expect(runA.replayLog.agentEntries).toBe(2);
    const diff = compareWorkflowRuns(runA, runB);
    expect(diff.totals.replayedCalls).toEqual({ a: 0, b: 1, delta: 1 });
    expect(diff.totals.freshCalls).toEqual({ a: 2, b: 1, delta: -1 });
    expect(diff.stages[0]!.replayChanged).toBe(true);
    expect(diff.stages[0]!.replay).toEqual({ a: false, b: true });
    expect(diff.stages[0]!.modelChanged).toBe(false);
    expect(diff.stages[1]!.replayChanged).toBe(false);
    expect(diff.stages[1]!.replay).toEqual({ a: false, b: false });
  });

  it("handles structural script changes with honest only-in-a / only-in-b rows and diagnostics", () => {
    const root = tracker.makeTempDir();
    const mk = (runId: string, callId: string, phase: string, label: string, t0: string, t1: string, ms: number) =>
      callEvents({
        runId,
        callId,
        phase,
        label,
        startTs: t0,
        endTs: t1,
        durationMs: ms,
        executedModel: "openai/gpt-5",
        replayed: false,
      });

    const dirA = writeRunFixture(root, "struct-a", {
      runId: "20270102-130000-st01",
      workflowName: "pipeline",
      scriptSha256: SHA_A,
      journalLines: [
        ...mk(
          "20270102-130000-st01",
          "c1",
          "build",
          "draft",
          "2027-01-02T13:00:00.000Z",
          "2027-01-02T13:00:01.000Z",
          1000,
        ),
        ...mk(
          "20270102-130000-st01",
          "c2",
          "build",
          "legacy-lint",
          "2027-01-02T13:00:01.000Z",
          "2027-01-02T13:00:01.500Z",
          500,
        ),
        ...mk(
          "20270102-130000-st01",
          "c3",
          "review",
          "critic",
          "2027-01-02T13:00:01.500Z",
          "2027-01-02T13:00:02.500Z",
          1000,
        ),
      ],
      resultJson: { result: "v1" },
    });

    const dirB = writeRunFixture(root, "struct-b", {
      runId: "20270102-130500-st02",
      workflowName: "pipeline",
      scriptSha256: SHA_B,
      journalLines: [
        ...mk(
          "20270102-130500-st02",
          "c1",
          "build",
          "draft",
          "2027-01-02T13:05:00.000Z",
          "2027-01-02T13:05:01.000Z",
          1000,
        ),
        ...mk(
          "20270102-130500-st02",
          "c2",
          "build",
          "security-scan",
          "2027-01-02T13:05:01.000Z",
          "2027-01-02T13:05:01.800Z",
          800,
        ),
        ...mk(
          "20270102-130500-st02",
          "c3",
          "review",
          "critic",
          "2027-01-02T13:05:01.800Z",
          "2027-01-02T13:05:02.800Z",
          1000,
        ),
        ...mk(
          "20270102-130500-st02",
          "c4",
          "review",
          "critic",
          "2027-01-02T13:05:02.800Z",
          "2027-01-02T13:05:03.600Z",
          800,
        ),
      ],
      resultJson: { result: "v2" },
    });

    const diff = compareWorkflowRuns(readWorkflowRun(dirA), readWorkflowRun(dirB));
    expect(diff.identity.scriptChanged).toBe(true);
    expect(diff.stages.map((s) => [s.key, s.matchStatus])).toEqual([
      [["build", "draft", 1], "matched"],
      [["build", "legacy-lint", 1], "only-in-a"],
      [["build", "security-scan", 1], "only-in-b"],
      [["review", "critic", 1], "matched"],
      [["review", "critic", 2], "only-in-b"],
    ]);
    expect(diff.diagnostics.some((d) => d.code === "script-changed")).toBe(true);
    expect(diff.diagnostics.some((d) => d.code === "unmatched-stages")).toBe(true);
  });

  it("handles partial/malformed journals, symlinks, unsafe artifact paths, and CLI modes/errors", () => {
    const root = tracker.makeTempDir();
    const secretFile = path.join(root, "outside-secret.json");
    writeFileSync(secretFile, JSON.stringify({ runId: "leaked", ok: true }), "utf8");

    const dirA = writeRunFixture(root, "partial-a", {
      runId: "20270102-140000-pa01",
      flatJournal: true,
      journalLines: [
        "{not valid json",
        JSON.stringify({ ts: "2027-01-02T14:00:00.000Z", runId: "20270102-140000-pa01" }),
        ...callEvents({
          runId: "20270102-140000-pa01",
          callId: "c1",
          label: "step",
          startTs: "2027-01-02T14:00:00.000Z",
          endTs: "2027-01-02T14:00:00.900Z",
          durationMs: 900,
          executedModel: "openai/gpt-5",
          replayed: false,
        }),
      ],
      replayLines: ["{corrupt-replay"],
      artifacts: [textArtifact("escape-1", "escape.md", "../result.json", undefined, "primary")],
    });
    symlinkSync(secretFile, path.join(dirA, "runtime", "result.json"));

    const dirB = writeRunFixture(root, "clean-b", {
      runId: "20270102-140100-cb02",
      workflowName: "partial-wf",
      scriptSha256: SHA_B,
      journalLines: callEvents({
        runId: "20270102-140100-cb02",
        callId: "c1",
        label: "step",
        startTs: "2027-01-02T14:01:00.000Z",
        endTs: "2027-01-02T14:01:01.100Z",
        durationMs: 1100,
        executedModel: "openai/gpt-5",
        replayed: false,
      }),
      resultJson: { result: "clean-b-ok" },
    });

    const runA = readWorkflowRun(dirA);
    expect(runA.status).toBe("running");
    expect(runA.result.present).toBe(false);
    expect(runA.primaryArtifact?.verified).toBe(false);
    expect(runA.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining([
        "journal-malformed-json",
        "journal-invalid-line",
        "unsafe-symlink",
        "replay-malformed-json",
        "unsafe-artifact-path",
      ]),
    );

    const mdRun = spawnSync(process.execPath, [CLI_PATH, dirA, dirB], { encoding: "utf8" });
    expect(mdRun.status).toBe(0);
    expect(mdRun.stdout).toContain("# Workflow Run Diff");
    expect(mdRun.stdout).toContain("| step #1 | matched |");
    expect(mdRun.stdout).toContain("[run-a][unsafe-symlink]");

    const jsonRun = spawnSync(process.execPath, [CLI_PATH, dirA, dirB, "--json"], { encoding: "utf8" });
    expect(jsonRun.status).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout);
    expect(parsed.identity.runIdA).toBe("20270102-140000-pa01");
    expect(parsed.identity.runIdB).toBe("20270102-140100-cb02");
    expect(parsed.stages[0].elapsedDeltaMs).toBe(200);

    const badFlag = spawnSync(process.execPath, [CLI_PATH, dirA, dirB, "--yaml"], { encoding: "utf8" });
    expect(badFlag.status).toBe(2);
    expect(badFlag.stderr).toContain("Unknown option");

    const bothFlags = spawnSync(process.execPath, [CLI_PATH, dirA, dirB, "--json", "--markdown"], { encoding: "utf8" });
    expect(bothFlags.status).toBe(2);
    expect(bothFlags.stderr).toContain("Cannot pass both");

    const missingDir = spawnSync(process.execPath, [CLI_PATH, path.join(root, "nope"), dirB], { encoding: "utf8" });
    expect(missingDir.status).toBe(1);
    expect(missingDir.stderr).toContain("does not exist");

    const linkDir = path.join(root, "symlink-root");
    symlinkSync(dirB, linkDir);
    const symlinkRoot = spawnSync(process.execPath, [CLI_PATH, linkDir, dirB], { encoding: "utf8" });
    expect(symlinkRoot.status).toBe(1);
    expect(symlinkRoot.stderr).toContain("must not be a symlink");
  });
});
