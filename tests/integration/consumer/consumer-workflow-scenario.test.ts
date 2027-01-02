import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONSUMER_SMOKE_INPUT,
  CONSUMER_SMOKE_MODEL,
  CONSUMER_SMOKE_PROVIDER,
  CONSUMER_SMOKE_WORKFLOW_NAME,
  defaultConsumerWorkflowReply,
  parseWorkflowRunReceipts,
  startLocalWorkflowStubServer,
  verifyConsumerWorkflowScenario,
  verifyWorkflowRunArtifacts,
} from "../../../scripts/lib/release-consumer-workflow.mjs";

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("local loopback OpenAI workflow stub server", () => {
  it("handles streaming SSE and non-streaming JSON completions deterministically and rejects bad requests", async () => {
    const stub = await startLocalWorkflowStubServer();
    try {
      const draftPrompt = `CONSUMER_SMOKE_STEP=draft [[topic:alpha-topic]]\nProduce one concise summary line.`;
      const streamRes = await fetch(`${stub.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: CONSUMER_SMOKE_MODEL,
          stream: true,
          messages: [{ role: "user", content: draftPrompt }],
        }),
      });
      expect(streamRes.status).toBe(200);
      const sseText = await streamRes.text();
      expect(sseText).toContain("Draft summary for alpha-topic: deterministic consumer plan ready.");
      expect(sseText).toContain("data: [DONE]");

      const reviewPrompt = `CONSUMER_SMOKE_STEP=review [[draft:Draft summary for alpha-topic: deterministic consumer plan ready.]]`;
      const jsonRes = await fetch(`${stub.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: CONSUMER_SMOKE_MODEL,
          stream: false,
          messages: [{ role: "user", content: [{ type: "text", text: reviewPrompt }] }],
        }),
      });
      expect(jsonRes.status).toBe(200);
      const jsonPayload = (await jsonRes.json()) as { choices: [{ message: { content: string } }] };
      expect(jsonPayload.choices[0].message.content).toBe(
        "Review verdict: approved (Draft summary for alpha-topic: deterministic consumer plan ready.)",
      );
      expect(stub.requests).toHaveLength(2);

      const unknownPrompt = await fetch(`${stub.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: CONSUMER_SMOKE_MODEL,
          messages: [{ role: "user", content: "unrecognized-prompt" }],
        }),
      });
      expect(unknownPrompt.status).toBe(400);

      const badRoute = await fetch(`${stub.baseUrl}/models`);
      expect(badRoute.status).toBe(404);
      expect(stub.requests).toHaveLength(2);
    } finally {
      await stub.close();
    }
  });
});

describe("parseWorkflowRunReceipts", () => {
  it("extracts terminal message_end custom locus-workflow-run receipts and ignores non-terminal noise", () => {
    const stdout = [
      "non-json diagnostic line",
      JSON.stringify({
        type: "message_start",
        message: {
          role: "custom",
          customType: "locus-workflow-run",
          details: { eventKind: "workflow_start", runId: "ignored" },
        },
      }),
      JSON.stringify({
        type: "message_end",
        message: { role: "custom", customType: "other", details: { eventKind: "workflow_end" } },
      }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "custom",
          customType: "locus-workflow-run",
          details: { eventKind: "workflow_start", runId: "r-1" },
        },
      }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "custom",
          customType: "locus-workflow-run",
          details: { eventKind: "workflow_end", runId: "r-1", workflowStatus: "completed", resultPersisted: true },
        },
      }),
    ].join("\n");

    const parsed = parseWorkflowRunReceipts(stdout);
    expect(parsed.start?.runId).toBe("r-1");
    expect(parsed.end?.workflowStatus).toBe("completed");
    expect(parsed.rejected).toBeNull();
    expect(parsed.receipts).toHaveLength(2);
  });
});

describe("verifyWorkflowRunArtifacts", () => {
  function writeRunFixture(runId: string, replayed: boolean, sourceRunId?: string) {
    const runDir = createTempDir("locus-consumer-artifacts-");
    const runtimeDir = path.join(runDir, "runtime");
    const artifactsDir = path.join(runtimeDir, "artifacts");
    mkdirSync(artifactsDir, { recursive: true });
    const journalPath = path.join(runtimeDir, "journal.ndjson");
    const resultPath = path.join(runtimeDir, "result.json");
    const replayPath = path.join(runtimeDir, "replay.ndjson");
    const viewerHtmlPath = path.join(runtimeDir, "index.html");
    const expectedResult = { topic: CONSUMER_SMOKE_INPUT, ok: true, draft: "d", review: "r" };
    const model = `${CONSUMER_SMOKE_PROVIDER}/${CONSUMER_SMOKE_MODEL}`;

    writeFileSync(
      journalPath,
      [
        { kind: "phase", phase: "draft" },
        {
          kind: "agent_end",
          label: "draft",
          status: "completed",
          callId: "c1",
          replayed,
          childSessionId: "s1",
          executedModel: model,
        },
        { kind: "phase", phase: "review" },
        {
          kind: "agent_end",
          label: "review",
          status: "completed",
          callId: "c2",
          replayed,
          childSessionId: "s2",
          executedModel: model,
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    writeFileSync(
      resultPath,
      JSON.stringify({
        ok: true,
        runId,
        result: expectedResult,
        replay: {
          recorded: true,
          replayed,
          replayedCalls: replayed ? 2 : 0,
          freshCalls: replayed ? 0 : 2,
          ...(sourceRunId ? { sourceRunId } : {}),
        },
      }),
    );
    writeFileSync(
      replayPath,
      [
        { v: 4, seq: 0, kind: "agent", ok: true, key: "k1", text: "d" },
        { v: 4, seq: 1, kind: "agent", ok: true, key: "k2", text: "r" },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );

    const artifacts: Record<string, unknown>[] = [
      { kind: "answer", artifactId: "a1" },
      { kind: "answer", artifactId: "a2" },
    ];
    if (!replayed) {
      for (const [idx, sid] of ["s1", "s2"].entries()) {
        const rel = `trace-${idx}.jsonl`;
        const content = Buffer.from(JSON.stringify({ type: "session", id: sid }) + "\n", "utf8");
        writeFileSync(path.join(artifactsDir, rel), content);
        artifacts.push({
          kind: "transcript",
          artifactId: `t${idx}`,
          relativePath: rel,
          size: content.byteLength,
          sha256: createHash("sha256").update(content).digest("hex"),
          childSessionId: sid,
        });
      }
    }
    writeFileSync(path.join(artifactsDir, "index.json"), JSON.stringify({ runId, artifacts }));
    writeFileSync(
      viewerHtmlPath,
      `<!doctype html><html><body>${CONSUMER_SMOKE_WORKFLOW_NAME} ${runId} draft review ${replayed ? "replayed" : "completed"}</body></html>`,
    );

    return {
      runId,
      runDir,
      journalPath,
      resultPath,
      viewerHtmlPath,
      expectedResult,
      expectedLabels: ["draft", "review"],
      expectedReplayed: replayed,
      ...(sourceRunId ? { expectedSourceRunId: sourceRunId } : { expectedExecutedModel: model }),
    };
  }

  it("validates complete fresh and replayed run artifacts and reports tampered or missing evidence", () => {
    const fresh = writeRunFixture("run-fresh-1", false);
    const freshSummary = verifyWorkflowRunArtifacts(fresh);
    expect(freshSummary.transcriptArtifacts).toBe(2);
    expect(freshSummary.answerArtifacts).toBe(2);

    const replayed = writeRunFixture("run-resume-1", true, "run-fresh-1");
    const replaySummary = verifyWorkflowRunArtifacts(replayed);
    expect(replaySummary.agentEnds).toBe(2);

    // Tamper child session transcript bytes -> fails SHA-256 or byte size check
    const traceFile = path.join(fresh.runDir, "runtime", "artifacts", "trace-0.jsonl");
    writeFileSync(traceFile, JSON.stringify({ type: "session", id: "s1", tampered: true }) + "\n");
    expect(() => verifyWorkflowRunArtifacts(fresh)).toThrow(/size mismatch|SHA-256 mismatch/);

    // Missing DOCTYPE in snapshot HTML -> fails clearly
    const badHtml = writeRunFixture("run-bad-html", false);
    writeFileSync(badHtml.viewerHtmlPath, "<html><body>missing doctype</body></html>");
    expect(() => verifyWorkflowRunArtifacts(badHtml)).toThrow(/DOCTYPE/);

    // Replay count mismatch -> fails clearly
    const badReplay = writeRunFixture("run-bad-replay", true, "run-fresh-1");
    writeFileSync(
      badReplay.resultPath,
      JSON.stringify({
        ok: true,
        runId: badReplay.runId,
        result: badReplay.expectedResult,
        replay: { recorded: true, replayed: true, replayedCalls: 1, freshCalls: 1, sourceRunId: "run-fresh-1" },
      }),
    );
    expect(() => verifyWorkflowRunArtifacts(badReplay)).toThrow(/replayedCalls/);
  });
});

describe("end-to-end installed consumer workflow scenario (offline loopback stub)", () => {
  it("runs save -> workflow_check_source -> workflow_view -> Pi run -> artifacts + HTML -> --resume replay with 0 new model calls", async () => {
    const root = process.cwd();
    const temp = createTempDir("locus-consumer-e2e-");
    const consumerRoot = path.join(temp, "consumer");
    const evidenceDir = path.join(temp, "evidence");
    const home = path.join(temp, "home");
    const scopeDir = path.join(consumerRoot, "node_modules", "@locus-forge");
    mkdirSync(scopeDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    symlinkSync(root, path.join(scopeDir, "locus-pi"), "dir");
    symlinkSync(
      path.join(root, "node_modules", "@earendil-works"),
      path.join(consumerRoot, "node_modules", "@earendil-works"),
      "dir",
    );

    const safeEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/(?:TOKEN|AUTH|PASSWORD|SECRET|API_KEY|^PI_|^npm_config_|^NODE_PATH$|^NODE_OPTIONS$)/iu.test(key),
      ),
    );
    Object.assign(safeEnv, { HOME: home, XDG_CONFIG_HOME: path.join(home, "config") });

    const evidence = await verifyConsumerWorkflowScenario(
      consumerRoot,
      safeEnv,
      "local-fixture",
      evidenceDir,
      "@locus-forge/locus-pi",
    );
    expect(evidence.workflowName).toBe(CONSUMER_SMOKE_WORKFLOW_NAME);
    expect(evidence.sourceCheck.mode).toBe("orchestration-only");
    expect(evidence.freshRun.stubRequests).toBe(2);
    expect(evidence.freshRun.transcriptArtifacts).toBe(2);
    expect(evidence.resumeRun.newStubRequests).toBe(0);
    expect(evidence.resumeRun.replay.replayed).toBe(true);
    expect(evidence.resumeRun.replay.replayedCalls).toBe(2);
    expect(evidence.resumeRun.replay.freshCalls).toBe(0);
    expect(defaultConsumerWorkflowReply(`CONSUMER_SMOKE_STEP=draft [[topic:${CONSUMER_SMOKE_INPUT}]]`)).toContain(
      CONSUMER_SMOKE_INPUT,
    );
  }, 90_000);
});
