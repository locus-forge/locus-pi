import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createWorkflowRuntime } from "../../../../../extensions/workflows/runtime/workflow-runtime.js";
import { readWorkflowArtifactRecord } from "../../../../../extensions/workflows/runtime/records/artifacts.js";
import { readWorkflowRunJournalState } from "../../../../../extensions/workflows/runtime/records/journal.js";
import { workflowJournalLineProblem } from "../../../../../extensions/workflows/runtime/records/journal-format.js";
import {
  createWorkflowReplayController,
  readWorkflowReplayLog,
} from "../../../../../extensions/workflows/runtime/lifecycle/replay.js";
import { plainTurn, rawTurn } from "../../../../fixtures/agent-runtime/structured-sdk.js";
import { withStructuredSourceSdk } from "../../../../fixtures/agent-runtime/structured-source-sdk.js";
import { completed, temporary, tempRun } from "../../../../fixtures/scripted-agent-runtime.js";

const guide = readFileSync("docs/workflows/dsl.md", "utf8");
const example = /<!-- dsl-example: choice-decision -->\s*```js\n([\s\S]*?)\n```/u.exec(guide)![1]!;
const input = "A draft to review.";
const edited = "A clearer draft.";

it.each([
  { value: "accept", reason: "The scope is clear." },
  { value: "accept" },
  { value: "revise", reason: "Name the audience." },
  { value: "revise" },
])("runs the documented choice, persists only the accepted explanation and replays %j", async (proposal) => {
  const { value, reason } = proposal;
  const revise = value === "revise";
  const calls = revise ? 2 : 1;
  const answer = JSON.stringify(reason === undefined ? value : proposal);
  const turns = [
    rawTurn(['{"value":"bad","reason":"Discard this explanation."}']),
    rawTurn([JSON.stringify(proposal)]),
    ...(revise ? [plainTurn(edited)] : []),
  ];
  await withStructuredSourceSdk(example, turns, async (fixture) => {
    const first = await fixture.run({ input });
    expect(first.ok, first.error).toBe(true);
    const replay = await fixture.run({ input, resumeFromRunId: first.runId });
    expect(replay.ok, replay.error).toBe(true);
    expect(replay.replay).toMatchObject({ replayedCalls: calls, freshCalls: 0 });
    expect(fixture.counters).toMatchObject({ physical: calls, sessions: calls, generations: calls + 1 });
    if (revise) {
      const prompt = JSON.stringify(fixture.payloads.at(-1));
      expect(prompt).toContain("Feedback: " + (reason ?? "Improve clarity."));
      expect(prompt).not.toContain("Discard this explanation.");
    }
    for (const run of [first, replay]) {
      const review = reason === undefined ? { decision: value } : { decision: value, reason };
      expect(run.result).toStrictEqual({ review, draft: revise ? edited : input });
      const journal = readWorkflowRunJournalState(fixture.root, run.runId).lines;
      const end = journal.find((l) => l.kind === "agent_end" && l.label === "review")!;
      expect(end.replayed).toBe(run === replay);
      const decision = journal.find((l) => l.choiceDecision)!;
      expect(decision.callId).toBe(end.callId);
      expect(decision.choiceDecision).toStrictEqual({
        value,
        source: "validated",
        returnVia: "tool",
        ...(run === first ? { attempts: 2 } : {}),
        ...(reason === undefined ? {} : { agentReason: reason }),
      });
      expect(run.records[0]).toMatchObject({ ok: true, rcv: 3, text: answer });
      const artifact = readWorkflowArtifactRecord(fixture.root, run.runId, end.answerArtifact!.artifactId);
      expect(artifact).toMatchObject({
        status: "ready",
        record: { callId: end.callId, kind: "answer", provenance: run === first ? "fresh" : "replay" },
      });
      if (artifact.status === "ready") expect(artifact.bytes.toString("utf8")).toBe(answer);
    }
  });
});

it("reads historical decisions but only accepts an explanation tied to a validated tool call", () => {
  const log = {
    ts: new Date().toISOString(),
    runId: "run",
    kind: "log",
    source: "runtime",
    message: "[workflow:choice]",
  };
  const validated = { value: "revise", source: "validated", returnVia: "tool" };
  const fallback = { ...validated, source: "fallback", reason: "output-contract-exhausted" };
  const check = (choiceDecision: unknown, callId?: string) =>
    workflowJournalLineProblem({ ...log, choiceDecision, ...(callId ? { callId } : {}) }, "run");
  expect(check({ ...validated, returnVia: "text" })).toBeUndefined();
  expect(check(validated)).toBeUndefined();
  expect(check(fallback)).toBeUndefined();
  expect(check({ ...validated, agentReason: "Mismatch." })).toBeDefined();
  expect(check({ ...validated, agentReason: "Mismatch." }, "c1")).toBeUndefined();
  for (const invalid of [
    { ...validated, reason: "Mismatch." },
    { ...validated, agentReason: "  " },
    { ...validated, agentReason: 123 },
    { ...validated, returnVia: "text", agentReason: "Not a tool return." },
    { ...fallback, agentReason: "Not the agent." },
  ])
    expect(check(invalid, "c1")).toBeDefined();
});

it("keeps old v3 string replay valid and revalidates malformed explanations without dispatch", async () =>
  temporary(async (root) => {
    const gate = { label: "review", choice: ["accept", "revise"] };
    const replay = createWorkflowReplayController({ runDir: tempRun(root, "prior") });
    const begin = replay.beginAgentAttempt.bind(replay);
    replay.beginAgentAttempt = (call) => {
      // A pre-explanation record used this prompt as part of its resolved request.
      const original = JSON.parse(call.canonicalRequest);
      original.prompt =
        "Review\n\nReturn your choice using workflow_return({ value: ... }), not by formatting a final message. " +
        'value must be exactly one of these declared strings: "accept", "revise". ' +
        'Valid tool arguments are {"value":"accept"} or {"value":"revise"}; ' +
        "these argument shapes do not recommend a branch, so select the member supported by your evidence. " +
        "Do not wrap the choice in an object, list, explanation, prefix or Markdown. " +
        "After the first submission you get 1 same-session correction turn(s) to fix the form of the choice. " +
        "Finish all work first. Submit workflow_return alone. It ends the turn. If asked to correct the choice, " +
        "use only workflow_return and do not repeat work.";
      return begin({ ...call, canonicalRequest: JSON.stringify(original) });
    };
    const previous = createWorkflowRuntime({
      runId: "prior",
      replay,
      agentRunner: async (req) => ({
        ...completed(req, '"revise"'),
        outputAcceptance: { source: "tool", toolName: "workflow_return", attempts: 1 },
      }),
    });
    expect(await previous.dsl.agent("Review", gate)).toBe("revise");
    const [entry] = readWorkflowReplayLog(root, "prior");
    if (entry?.kind !== "agent" || !entry.ok) throw Error("missing choice");
    for (const [i, text] of [
      entry.text,
      '{"value":"accept"}',
      '{"value":"accept","reason":null}',
      '{"value":"accept","reason":" "}',
      '{"value":"revise","reason":"x","extra":true}',
      '{"value":"other","reason":"x"}',
      '{"value":{"value":"accept"},"reason":"x"}',
    ].entries()) {
      const runId = "resumed-" + i;
      const resumed = createWorkflowRuntime({
        runId,
        agentRunner: async () => {
          throw Error("unexpected child");
        },
        replay: createWorkflowReplayController({ runDir: tempRun(root, runId), recorded: [{ ...entry, text }] }),
      });
      const result = resumed.dsl.agent("Review", { ...gate, result: "decision" });
      if (i === 0) expect(await result).toStrictEqual({ decision: "revise" });
      else {
        await expect(result).rejects.toMatchObject({ name: "SchemaValidationError" });
        expect(resumed.getJournal().some((l) => l.choiceDecision)).toBe(false);
        expect(readWorkflowReplayLog(root, runId)).toMatchObject([{ ok: false }]);
      }
    }
  }));
