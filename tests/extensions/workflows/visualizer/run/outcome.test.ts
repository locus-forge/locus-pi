import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { formatWorkflowBudgetStop } from "../../../../../extensions/workflows/runtime/dsl/budget.js";
import {
  projectWorkflowRun,
  writeWorkflowRunSnapshotHtml,
} from "../../../../../extensions/workflows/visualizer/index.js";
import { workflowResultTextFile } from "../../../../../extensions/workflows/runtime/records/result.js";
import { runWorkflowScript } from "../../../../../extensions/workflows/runtime/workflow-runner.js";
import { createHarness } from "../../../../test-harness.js";
import { projectWorkflowRunForServer } from "../../../../../extensions/workflows/visualizer/projection.js";
import { embedded, roots, runFixture, writeProjectWorkflow } from "../fixtures.js";

afterEach(roots.cleanup);

it("withholds conflicting primary identities while preserving the script's own return", () => {
  const run = runFixture();
  const ref = run.store.publishText("review.md", "Indexed document", undefined, "primary");
  const conflicting = { ...ref, name: "other.md" };
  for (const artifactRefs of [[conflicting], [ref, conflicting], [conflicting, ref]]) {
    run.settle("completed", { result: "Independent text", artifactRefs });
    expect(projectWorkflowRun(run.input).outcome).toEqual({ text: "Independent text", primary: "unavailable" });
  }
});

it("keeps the full primary report when it predates the display window of supporting references", () => {
  const run = runFixture();
  run.store.publishText("notes.md", "Declared primary document", undefined, "primary");
  const refs = Array.from({ length: 20 }, () => run.store.publishText("notes.md", "Supporting notes"));
  run.settle("completed", { result: { ok: true }, artifactRefs: refs, artifactRefsOmitted: 1 });
  const state = projectWorkflowRun(run.input);
  expect(state.outcome?.primary).toEqual({ name: "notes.md", text: "Declared primary document" });
  expect(JSON.stringify(state)).not.toContain("Supporting notes");
});

it("does not substitute a changed document or an unrelated publication for a verified report", () => {
  const run = runFixture();
  const supporting = run.store.publishText("report.md", "Do not display");
  const report = run.store.publishText("report.md", "Original", undefined, "primary");
  run.settle("completed", { result: { summary: "The summary remains available" }, artifactRefs: [supporting, report] });
  const primary = run.store.list().find((record) => record.kind === "primary")!;
  writeFileSync(path.join(run.store.artifactsDir, primary.relativePath), "Tampered report");
  const state = projectWorkflowRun(run.input);
  expect(state.outcome).toEqual({ structured: true, text: "The summary remains available", primary: "unavailable" });
  expect(JSON.stringify(state)).not.toMatch(/Do not display|Tampered report|Original/u);
});

it.each([
  { runId: "foreign" },
  { ok: "false" },
  { disposition: { status: "cancelled" } },
  { error: 42 },
  { failureDiagnostic: { origin: "script" } },
])("does not reveal a result from an unbound or malformed envelope %j", (fields) => {
  const run = runFixture();
  const ref = run.store.publishText("review.md", "private document", undefined, "primary");
  run.settle("completed", {
    ...fields,
    artifactRefs: [ref],
    result: { decision: "revise", summary: "private result" },
  });
  const state = projectWorkflowRun(run.input);
  expect(state.outcome).toBeUndefined();
  expect(JSON.stringify(state)).not.toMatch(/private document|private result/u);
});

it("does not grant a stale success when the finalizer reports a failure", () => {
  const run = runFixture();
  run.settle("completed", { result: { decision: "revise", summary: "Hidden" } });
  const state = projectWorkflowRun({ ...run.input, settledStatus: "failed" });
  expect(state.status).toBe("failed");
  expect(state.outcome).toBeUndefined();
});

it("does not turn a group failure into a return when the runtime also reports an error", () => {
  const run = runFixture();
  const error = "Group failed";
  run.settle("failed", {
    error,
    failureDiagnostic: {
      origin: "runtime",
      message: error,
      journalPath: "runtime/journal.ndjson",
      repairRequest: "Inspect the group",
    },
    result: { ok: false, kind: "workflow_group_failure", code: "WORKFLOW_GROUP_FAILURE", failures: [] },
  });
  expect(projectWorkflowRun(run.input).outcome).toEqual({ executionError: true });
});

it("reports only a runtime budget stop matching the terminal error", () => {
  const run = runFixture();
  const error = "Exceeded the runtime limit";
  run.log("log", { source: "script", message: formatWorkflowBudgetStop("runtimeMs", error) });
  run.log("log", { source: "runtime", message: formatWorkflowBudgetStop("totalAgents", "Previous issue") });
  run.settle("failed", { error });
  expect(projectWorkflowRun(run.input).outcome).toEqual({ executionError: true });
  run.log("log", { source: "runtime", message: formatWorkflowBudgetStop("runtimeMs", error) });
  expect(projectWorkflowRun(run.input).outcome).toEqual({ budgetStop: "runtimeMs" });
});

it("defers long fields in ordinary server updates and keeps them intact in the saved result", () => {
  const run = runFixture();
  const reason = "Detailed assessment. ".repeat(20_000);
  const summary = "Full review\n".repeat(4_000);
  const ref = run.store.publishText("review.md", summary, undefined, "primary");
  run.settle("completed", { result: { decision: "revise", reason, summary }, artifactRefs: [ref] });
  const { state } = projectWorkflowRunForServer(run.input);
  expect(state.outcomeDeferred).toBe(true);
  expect(JSON.stringify(state)).not.toMatch(/Detailed assessment|Full review/u);
  const saved = embedded(writeWorkflowRunSnapshotHtml(run.input));
  expect(saved.outcome).toEqual({
    structured: true,
    reason,
    decision: "revise",
    text: summary,
    primary: { name: "review.md", sameAsReturn: true },
  });
});

const call = 'const choice = await agent("Judge", {label:"judge",choice:["accept","revise"]});';
const loop = (body: string) => "for (let n=0;n<3;n++){" + body + "}";
function visits(body: string, rounds: number[]) {
  const run = runFixture("export default async function run({agent}, input){" + body + "}");
  for (const [index, round] of rounds.entries()) {
    const callId = "c" + index;
    run.log("agent_start", { callId, label: "judge", slotKey: "judge" });
    run.log("agent_end", { callId, label: "judge", slotKey: "judge", round, status: "completed" });
  }
  run.settle("completed");
  return projectWorkflowRun(run.input);
}
it("uses the bound in the saved loop even when the run ended early", () => {
  const state = visits(loop(call + 'if(choice==="accept")return "done";'), [1, 2]);
  expect(state.calls.map((c) => c.loop)).toEqual([
    { round: 1, limit: 3 },
    { round: 2, limit: 3 },
  ]);
  expect(state.runScene!.cards.at(-1)?.eyebrow).toContain("Round 2/3");
});

it.each([
  "while (input.more) {" + call + "}",
  "for (let i=0;i<input.limit;i++) {" + call + "}",
  loop("if(input.skip) continue;" + call),
  loop("if(input.check){" + call + "}"),
  loop(loop(call)),
  loop("n+=1;" + call),
  loop("await input.use(async()=>{" + call + "});"),
])("labels visits without inventing a round limit for %s", (body) => {
  const state = visits(body, [1, 2]);
  expect(state.calls.map((c) => c.loop)).toEqual([undefined, undefined]);
  expect(state.runScene?.cards.at(-1)?.eyebrow).toContain("Visit 2/2");
});

it("withdraws inferred rounds if the slot counter conflicts or visits exceed the source bound", () => {
  for (const rounds of [
    [1, 3],
    [1, 2, 3, 4],
  ])
    expect(visits(loop(call), rounds).calls.every((c) => !c.loop)).toBe(true);
});

it("preserves a returned string even if writing the separate Markdown copy fails", async () => {
  const projectRoot = roots.temporaryRoot();
  const name = "save-failure";
  const text = "Saved return despite failed publication.";
  writeProjectWorkflow(
    projectRoot,
    name,
    `export const meta = { name: "save-failure", profile: "standard" };
    export default async function run() { return "${text}"; }`,
  );
  const { pi, ctx } = createHarness(projectRoot);
  const run = await runWorkflowScript({
    pi,
    ctx,
    name,
    signal: new AbortController().signal,
    onRunStart: ({ runDir }) => mkdirSync(workflowResultTextFile(runDir), { recursive: true }),
  });
  expect(run.ok).toBe(false);
  expect(run.resultPersistence.ok).toBe(true);
  expect(run.finalizationErrors?.some((problem) => problem.stage === "terminal-output")).toBe(true);
  const state = projectWorkflowRun({ projectRoot, runId: run.runId });
  expect(state.status).toBe("failed");
  expect(state.outcome).toEqual({ executionError: true, text });
});

it.each(["timeoutMs", "turns", "toolCalls", "totalAgents", "runtimeMs"] as const)(
  "identifies the %s budget stop without treating the previous call as a result",
  (axis) => {
    const run = runFixture();
    const error = "The next operation exceeds its limit";
    run.log("log", { source: "runtime", message: formatWorkflowBudgetStop(axis, error) });
    run.settle("failed", { error });
    expect(projectWorkflowRun(run.input).outcome).toEqual({ budgetStop: axis });
  },
);
