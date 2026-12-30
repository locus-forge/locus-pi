import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WorkflowAgentExecutionError } from "../../../../../extensions/workflows/runtime/workflow-agent-contract.js";
import {
  createWorkflowRuntime,
  type WorkflowAgentRunner,
  type WorkflowJournalLine,
} from "../../../../../extensions/workflows/runtime/workflow-runtime.js";
import {
  createWorkflowJournalSink,
  workflowJournalFile,
} from "../../../../../extensions/workflows/runtime/workflow-journal.js";
import { workflowJournalLineProblem } from "../../../../../extensions/workflows/runtime/workflow-journal-format.js";
import {
  createWorkflowReplayController,
  readWorkflowReplayLog,
} from "../../../../../extensions/workflows/runtime/workflow-replay.js";
import { rawTurn } from "../../../../fixtures/agent-runtime/structured-sdk.js";
import { withStructuredSourceSdk } from "../../../../fixtures/agent-runtime/structured-source-sdk.js";
import { completed, temporary, tempRun } from "../../../../fixtures/scripted-agent-runtime.js";

const gate = { label: "gate", choice: ["accept", "revise", "blocked"], choiceFallback: "blocked" };
const source = `export const meta={name:"structured-source",profile:"standard"};
export default async function run(dsl) {
 const route=await dsl.agent("Check", {label:"gate",choice:["accept","revise","blocked"],choiceFallback:"blocked"});
 if(route==="blocked") return {ok:false,status:"blocked",summary:"gate_blocked"};
 return route;
}`;
const submit = (value: string) => rawTurn([JSON.stringify({ value })]);
const records = (file: string) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

it.each(["repaired", "fallback", "validated", "conflict"] as const)(
  "persists the cause and source for %s",
  async (mode) => {
    const events = {
      repaired: [submit("private bad answer"), submit("accept")],
      fallback: [rawTurn([]), rawTurn([])],
      validated: [submit("blocked")],
      conflict: [rawTurn(['{"value":"revise"}', '{"value":"accept"}'])],
    };
    await withStructuredSourceSdk(source, events[mode], async (f) => {
      const r = await f.run();
      expect(r.ok).toBe(mode === "repaired");
      const journal: WorkflowJournalLine[] = records(workflowJournalFile(r.runDir));
      for (const l of journal) expect(workflowJournalLineProblem(l, r.runId)).toBeUndefined();
      const end = journal.find((l) => l.kind === "agent_end")!;
      const decision = journal.find((l) => l.choiceDecision);
      const rejections = journal.filter((l) => l.choiceRejection);
      expect(end.callId).toBeTruthy();
      expect(rejections.map((l) => l.choiceRejection?.attempt)).toEqual(
        mode === "fallback" ? [1, 2] : mode === "repaired" ? [1] : [],
      );
      for (const l of rejections) expect(l).toMatchObject({ callId: end.callId, runId: r.runId, label: "gate" });
      expect(JSON.stringify(rejections)).not.toContain("private bad answer");
      if (mode === "conflict") expect(decision).toBeUndefined();
      else
        expect(decision).toMatchObject({
          callId: end.callId,
          choiceDecision: {
            source: mode === "fallback" ? "fallback" : "validated",
            value: mode === "repaired" ? "accept" : "blocked",
          },
        });
      if (mode === "fallback" || mode === "conflict") {
        expect(end.status).toBe("failed");
        expect(records(join(f.root, ".locus-pi", "logs", "errors.jsonl"))).toContainEqual(
          expect.objectContaining({
            event: "agent_end",
            runId: r.runId,
            callId: end.callId,
            cause: mode === "fallback" ? "output-contract-exhausted" : "output-contract-conflict",
          }),
        );
        expect(r.records).toMatchObject([{ ok: false }]);
      }
    });
  },
);

const accepts: WorkflowAgentRunner = async (req) => ({
  ...completed(req, '"accept"'),
  outputAcceptance: { source: "tool", attempts: 1, toolName: "workflow_return" },
});
const exhausts: WorkflowAgentRunner = async (req) => {
  for (const attempt of [1, 2]) req.onChoiceRejection?.({ attempt, reason: "missing-return" });
  return {
    status: "failed",
    ok: false,
    summary: "no value",
    failureCause: "output-contract-exhausted",
    diagnostics: [],
  };
};

it.each(["rejection", "agent_end", "decision", "fallback"] as const)(
  "a failed %s append prevents delivery and replay",
  async (target) =>
    temporary(async (root) => {
      const runId = "original";
      const dir = tempRun(root, runId);
      const sink = createWorkflowJournalSink(root, runId);
      const runtime = createWorkflowRuntime({
        runId,
        replay: createWorkflowReplayController({ runDir: dir }),
        agentRunner:
          target === "fallback"
            ? exhausts
            : async (req) => {
                if (target === "rejection") req.onChoiceRejection?.({ attempt: 1, reason: "nonmember" });
                return accepts(req);
              },
        journal: {
          write(line, required) {
            if (
              (target === "rejection" && line.choiceRejection) ||
              (target === "agent_end" && line.kind === "agent_end") ||
              ((target === "decision" || target === "fallback") && line.choiceDecision)
            ) {
              const file = workflowJournalFile(dir);
              unlinkSync(file);
              mkdirSync(file);
            }
            sink.write(line, required);
          },
        },
      });
      await expect(runtime.dsl.agent("Check", gate)).rejects.toThrow(/Source journal write failed/);
      const recorded = readWorkflowReplayLog(root, runId);
      expect(recorded).toMatchObject([{ ok: false }]);
      let ran = false;
      const resumed = createWorkflowRuntime({
        runId: "resumed",
        replay: createWorkflowReplayController({ runDir: tempRun(root, "resumed"), recorded }),
        agentRunner: async (req) => {
          ran = true;
          return accepts(req);
        },
      });
      expect(await resumed.dsl.agent("Check", gate)).toBe("accept");
      expect(ran).toBe(true);
    }),
);

it("keeps the failed child and gives an index warning when the optional project index cannot be written", async () =>
  temporary(async (root) => {
    const runId = "failed-index";
    const dir = tempRun(root, runId);
    writeFileSync(join(root, ".locus-pi", "logs"), "occupied");
    const runtime = createWorkflowRuntime({
      runId,
      journal: createWorkflowJournalSink(root, runId),
      agentRunner: exhausts,
    });
    expect(await runtime.dsl.agent("Check", gate)).toBe("blocked");
    expect(runtime.getJournal().find((l) => l.kind === "agent_end")).toMatchObject({
      errorLogWarning: expect.any(String),
      failureCause: "output-contract-exhausted",
    });
    expect(records(workflowJournalFile(dir)).at(-1)).toMatchObject({ choiceDecision: { source: "fallback" } });
  }));

it("correlates parallel corrections and fallback by physical call, even for the same label", async () => {
  const r = createWorkflowRuntime({ runId: "parallel-gates", agentRunner: exhausts });
  expect(
    await r.dsl.parallel([() => r.dsl.agent("Check", gate), () => r.dsl.agent("Check", gate)], { keys: ["A", "B"] }),
  ).toEqual(["blocked", "blocked"]);
  const journal = r.getJournal();
  for (const item of ["A", "B"]) {
    const events = journal.filter((l) => l.itemPath?.[0] === item);
    const id = events.find((l) => l.kind === "agent_end")!.callId;
    expect(events.filter((l) => l.choiceRejection || l.choiceDecision).map((l) => l.callId)).toEqual([id, id, id]);
  }
});

it("rejects a run cancelled by the time the terminal evidence is recorded", async () =>
  temporary(async (root) => {
    const abort = new AbortController();
    const runtime = createWorkflowRuntime({
      runId: "cancel",
      signal: abort.signal,
      agentRunner: accepts,
      replay: createWorkflowReplayController({ runDir: tempRun(root, "cancel") }),
      onEvent(line) {
        if (line.kind === "agent_end") abort.abort();
      },
    });
    await expect(runtime.dsl.agent("Check", gate)).rejects.toThrow();
    expect(runtime.getJournal().some((l) => l.choiceDecision)).toBe(false);
    expect(readWorkflowReplayLog(root, "cancel")).toMatchObject([{ ok: false }]);
  }));

it("rejects an injected rejection record with raw arguments, invalid reason, attempt or correlation", () => {
  const line = {
    ts: new Date().toISOString(),
    runId: "audit",
    kind: "log",
    source: "runtime",
    message: "[workflow:choice-rejected]",
    callId: "call-0001",
    choiceRejection: { reason: "nonmember", attempt: 1 },
  };
  expect(workflowJournalLineProblem(line, "audit")).toBeUndefined();
  for (const change of [
    { callId: undefined },
    { source: "script" },
    { message: "unrelated" },
    { choiceRejection: undefined },
    { choiceRejection: { attempt: 3, reason: "nonmember" } },
    { choiceRejection: { attempt: 1, reason: "bad" } },
    { choiceRejection: { ...line.choiceRejection, arguments: "sensitive" } },
  ])
    expect(workflowJournalLineProblem({ ...line, ...change }, "audit")).toBeDefined();
});

it("old v3 choices without the current policy cannot approve an ordinary or interrupted resume", async () =>
  temporary(async (root) => {
    const replay = createWorkflowReplayController({ runDir: tempRun(root, "previous") });
    const begin = replay.beginAgentAttempt.bind(replay);
    // Recreate a pre-policy record with the same prompt. The contract alone must distinguish it.
    replay.beginAgentAttempt = (call) => {
      const request = JSON.parse(call.canonicalRequest);
      expect(request.returnContract.policyRevision).toBe(2);
      delete request.returnContract.policyRevision;
      return begin({ ...call, canonicalRequest: JSON.stringify(request) });
    };
    const initial = createWorkflowRuntime({ runId: "previous", agentRunner: accepts, replay });
    await initial.dsl.agent("Check", gate);
    const recorded = readWorkflowReplayLog(root, "previous");
    expect(recorded).toMatchObject([{ ok: true, text: '"accept"', rcv: 3 }]);
    let executed = 0;
    for (const strict of [false, true]) {
      const runId = strict ? "strict" : "ordinary";
      const runtime = createWorkflowRuntime({
        runId,
        agentRunner: async (req) => {
          executed++;
          return exhausts(req);
        },
        replay: createWorkflowReplayController({
          runDir: tempRun(root, runId),
          recorded,
          requireRecordedPrefix: strict,
        }),
      });
      const result = runtime.dsl.agent("Check", gate);
      if (strict) await expect(result).rejects.toThrow();
      else expect(await result).toBe("blocked");
      expect(executed).toBe(1);
    }
  }));

it("keeps the explicit phase on the fallback and both rejections", async () => {
  const r = createWorkflowRuntime({ runId: "scope", agentRunner: exhausts });
  await r.dsl.agent("Check", { ...gate, phase: "override" });
  const events = r.getJournal().filter((l) => l.choiceDecision || l.choiceRejection || l.kind === "agent_end");
  expect(events).toHaveLength(4);
  for (const event of events) expect(event.phase).toBe("override");
});

it("an observer cannot erase cancellation or turn an interrupted decision into a reusable success", async () =>
  temporary(async (root) => {
    const controller = new AbortController();
    const r = createWorkflowRuntime({
      runId: "abort",
      signal: controller.signal,
      agentRunner: accepts,
      replay: createWorkflowReplayController({ runDir: tempRun(root, "abort") }),
      onEvent(line) {
        if (line.choiceDecision) {
          controller.abort();
          delete line.choiceDecision;
        }
      },
    });
    await expect(r.dsl.agent("Check", gate)).rejects.toThrow();
    expect(readWorkflowReplayLog(root, "abort")).toMatchObject([{ ok: false }]);
  }));

it("does not reuse a different contract even with the same replay key", async () =>
  temporary(async (root) => {
    const r = createWorkflowRuntime({
      runId: "first",
      agentRunner: accepts,
      replay: createWorkflowReplayController({ runDir: tempRun(root, "first") }),
    });
    await r.dsl.agent("Check", gate);
    const [entry] = readWorkflowReplayLog(root, "first");
    if (entry?.kind !== "agent" || !entry.ok) throw Error("expected a saved choice");
    for (const rcv of [2, 4]) {
      const runId = "mismatch-" + rcv;
      const resumed = createWorkflowRuntime({
        runId,
        agentRunner: exhausts,
        replay: createWorkflowReplayController({ runDir: tempRun(root, runId), recorded: [{ ...entry, rcv }] }),
      });
      expect(await resumed.dsl.agent("Check", gate)).toBe("blocked");
    }
  }));

it.each([
  { text: '"accept"', change: { toolName: "other" } },
  { text: '"accept"', change: { attempts: 99 } },
  { text: '"accept"', change: { contractVersion: 4 as const } },
  { text: " ", change: {} },
])("does not persist a receipt for a failed response: %j", async ({ text, change }) => {
  const r = createWorkflowRuntime({
    runId: "wrong-receipt",
    agentRunner: async (req) => ({
      ...completed(req, text),
      outputAcceptance: { source: "tool", toolName: "workflow_return", attempts: 1, ...change },
    }),
  });
  await expect(r.dsl.agent("Check", gate)).rejects.toThrow();
  const end = r.getJournal().find((l) => l.kind === "agent_end")!;
  expect(end.status).toBe("failed");
  expect(end.outputAcceptance).toBeUndefined();
  expect(workflowJournalLineProblem(end, "wrong-receipt")).toBeUndefined();
});

it.each([undefined, "other-call"])("propagates executor throws even with another call identity %s", async (id) => {
  const error = new WorkflowAgentExecutionError(
    {
      status: "failed",
      ok: false,
      summary: "unexpected throw",
      diagnostics: [],
      failureCause: "output-contract-exhausted",
    },
    id,
  );
  const r = createWorkflowRuntime({
    runId: "injected",
    agentRunner: async () => {
      throw error;
    },
  });
  await expect(r.dsl.agent("Check", gate)).rejects.toBe(error);
  expect(r.getJournal().some((l) => l.choiceDecision)).toBe(false);
});

it("an exhaustion label alone is not evidence of two rejected responses", async () => {
  const runtime = createWorkflowRuntime({
    runId: "unproven",
    agentRunner: async () => ({
      ok: false,
      status: "failed",
      failureCause: "output-contract-exhausted",
      summary: "unproven",
      diagnostics: [],
    }),
  });
  await expect(runtime.dsl.agent("Check", gate)).rejects.toMatchObject({
    result: { failureCause: "output-protocol-unknown" },
  });
  expect(runtime.getJournal().some((l) => l.choiceDecision)).toBe(false);
});

it.each([{ reason: "other" }, { reason: "missing-return", value: "private" }])(
  "rejects invalid rejection evidence: %j",
  async (invalid) => {
    const r = createWorkflowRuntime({
      runId: "invalid",
      agentRunner: async (req) => {
        req.onChoiceRejection?.({ attempt: 1, ...invalid } as never);
        return accepts(req);
      },
    });
    await expect(r.dsl.agent("Check", gate)).rejects.toThrow("Invalid choice rejection");
    expect(r.getJournal().some((l) => l.choiceDecision || l.choiceRejection)).toBe(false);
  },
);

it("refuses a fresh receipt when the attempt count contradicts rejection evidence", async () => {
  const r = createWorkflowRuntime({
    runId: "contradiction",
    agentRunner: async (req) => {
      req.onChoiceRejection?.({ attempt: 1, reason: "nonmember" });
      return accepts(req);
    },
  });
  await expect(r.dsl.agent("Check", gate)).rejects.toThrow();
  expect(r.getJournal().some((l) => l.choiceDecision)).toBe(false);
});

it("keeps the original invocation identity when the caller moves on", async () => {
  const r = createWorkflowRuntime({ runId: "before", agentRunner: accepts });
  const opts = { ...gate };
  r.dsl.phase("review");
  const task = r.dsl.agent("Check", opts);
  r.dsl.phase("publish");
  opts.label = "another";
  await task;
  expect(r.getJournal().find((l) => l.choiceDecision)).toMatchObject({ label: "gate", phase: "review" });
});
