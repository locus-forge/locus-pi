import { afterEach, expect, it } from "vitest";
import {
  projectWorkflowRun,
  writeWorkflowRunSnapshotHtml,
} from "../../../../../extensions/workflows/visualizer/index.js";
import { projectWorkflowRunForServer } from "../../../../../extensions/workflows/visualizer/projection.js";
import { browser } from "../helpers/browser-harness.js";
import { embedded, hostile, roots, runFixture } from "../fixtures.js";

afterEach(roots.cleanup);

const source = `export default async function run({agent}) {
  for (let round = 1; round <= 2; round++) {
    const decision = await agent("Decide", { label: "judge", title: "Review gate", choice: ["accept", "revise"] });
    if (decision === "accept") return { ok: true, decision };
  }
  return agent("Summarize", { label: "write", title: "Write findings" });
}`;

function reviewedRun() {
  const run = runFixture(source);
  for (const round of [1, 2]) {
    const fields = { callId: "gate-" + round, label: "judge", slotKey: "gate" };
    run.log("agent_start", fields);
    run.log("agent_end", { ...fields, status: "completed", round });
    run.log("log", {
      source: "runtime",
      message: "[workflow:choice]",
      callId: fields.callId,
      choiceDecision: { source: "validated", value: "revise", returnVia: "tool", attempts: 1 },
    });
  }
  const answer = run.store.recordAgentEvidence({ callId: "last", name: "write", text: "Agent draft", replayed: false });
  run.log("agent_end", { label: "write", callId: "last", status: "completed", answerArtifact: answer.answer });
  return run;
}

it("shows a completed negative review, the matching visit, the last call and the independent report on a narrow screen", async () => {
  const run = reviewedRun();
  const text = "# Published findings\n\n" + hostile;
  const report = run.store.publishText("review.md", text, undefined, "primary");
  run.settle("completed", {
    result: {
      ok: true,
      decision: "revise",
      summary: "Workflow summary",
      reason: "Round limit reached",
      other: "private field",
    },
    artifactRefs: [report],
  });
  const state = embedded(writeWorkflowRunSnapshotHtml(run.input));
  const { get } = await browser(state, "offline", { innerWidth: 340, workspaceWidth: 340, innerHeight: 680 });
  const body = () =>
    get("body")
      .all()
      .map((e) => e.textContent)
      .join("\n");
  expect(get("status").textContent).toBe("Workflow completed");
  expect(get("decision").textContent).toBe("Decision: revise");
  expect(get("choice-match").textContent).toContain("Review gate");
  expect(get("choice-match").textContent).toContain("Round 2 of 2");
  expect(get("activityText").textContent).toContain("Round limit reached");
  expect(get("focus-decision").hidden).toBe(false);
  get("focus-decision").onclick!();
  expect(get("heading").textContent).toBe("Review gate");
  expect(body()).toContain("Agent choice via workflow_return");
  expect(
    get("body")
      .all()
      .find((e) => e.textContent === "Round 2")?.attrs["aria-pressed"],
  ).toBe("true");
  get("focus-active").onclick!();
  expect(body()).toContain("Agent draft");
  expect(body()).not.toContain("Workflow summary");
  get("view-result").onclick!();
  expect(get("heading").textContent).toBe("Workflow result");
  expect(get("call-navigation").hidden).toBe(true);
  expect(get("panel-resizer").hidden).toBe(true);
  expect(body()).toContain("Workflow summary");
  expect(body()).toContain("review.md");
  expect(body()).toContain("Published findings");
  expect(body()).not.toContain("Agent draft");
  expect(JSON.stringify(state)).not.toContain("private field");
  expect(
    get("body")
      .all()
      .some((e) => ["img", "script", "svg"].includes(e.tag)),
  ).toBe(false);
  get("view-workflow").onclick!();
  expect(get("panel").hidden).toBe(true);
  for (const id of ["status", "decision", "view-result", "choice-match", "focus-decision", "focus-active"])
    expect(get(id).hidden, id).toBe(true);
  get("view-run").onclick!();
  get("view-result").onclick!();
  expect(body()).toContain("Workflow summary");
  get("focus-decision").onclick!();
  expect(body()).toContain("Agent choice via workflow_return");
});

it.each([
  { result: { ok: false }, label: "Goal not met" },
  { result: { partial: true }, label: "Partial result" },
  { result: { ok: false, partial: true }, label: "Partial result" },
  { result: { status: "blocked" }, label: "Returned status: blocked" },
  { result: { status: "cancelled" }, label: "Returned status: cancelled" },
])("keeps $label separate from the decision and a readable report", async ({ result, label }) => {
  const run = reviewedRun();
  run.settle("failed", { result: { ...result, decision: "revise", summary: "Work remains" } });
  const { get } = await browser(projectWorkflowRun(run.input), "offline");
  expect(get("status").textContent).toBe("Workflow failed");
  expect(get("decision").textContent).toBe("Decision: revise");
  expect(get("activityText").textContent).toContain(label);
  expect(get("activityText").textContent).not.toContain("Execution error");
  expect(get("focus-decision").hidden).toBe(false);
  get("view-result").onclick!();
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "Work remains"),
  ).toBe(true);
});

it("keeps an unmatched author decision, and never derives one from the last choice", async () => {
  const run = reviewedRun();
  run.settle("completed", { result: { decision: "hold", privateField: "other data" } });
  const { get, events } = await browser(projectWorkflowRun(run.input), "live");
  expect(get("decision").textContent).toBe("Decision: hold");
  expect(get("choice-match").textContent).toBe("No matching choice recorded");
  expect(get("focus-decision").hidden).toBe(true);
  get("view-result").onclick!();
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "/workflows status root"),
  ).toBe(true);
  run.settle("completed", { result: "Only the returned prose" });
  events.get("state")!({ data: JSON.stringify(projectWorkflowRun(run.input)) });
  expect(get("decision").hidden).toBe(true);
  expect(get("choice-match").hidden).toBe(true);
  expect(get("focus-decision").hidden).toBe(true);
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "Only the returned prose"),
  ).toBe(true);
  run.settle("failed", { error: "Execution failed" });
  events.get("terminal")!({ data: JSON.stringify(embedded(writeWorkflowRunSnapshotHtml(run.input))) });
  expect(get("panel").hidden).toBe(true);
  expect(get("view-result").hidden).toBe(true);
  expect(get("activityText").textContent).toContain("No workflow result recorded");
});

it("retains a script decision without borrowing a child or a superseded attempt", async () => {
  const run = reviewedRun();
  run.settle("completed", { result: { decision: "revise" } });
  const state = projectWorkflowRun(run.input);
  state.calls[0]!.evidenceRunId = "child";
  const attempts = state.calls[1]!.attempts;
  attempts.push({ ...attempts[0]!, callId: "retry", choiceDecision: undefined });
  const { get } = await browser(state, "offline");
  expect(get("decision").hidden).toBe(false);
  expect(get("focus-decision").hidden).toBe(true);
});

it("shows execution failure without a fabricated report or a decision from an error envelope", async () => {
  const run = reviewedRun();
  run.log("error", { callId: "last-failed", label: "write", message: "Provider failed" });
  run.settle("failed", {
    error: "Provider failed",
    result: { ok: false, decision: "revise", summary: "group diagnostic" },
  });
  const state = projectWorkflowRun(run.input);
  expect(state.outcome).toEqual({ executionError: true });
  const { get } = await browser(state, "offline");
  expect(get("activityText").textContent).toContain("Execution error");
  expect(get("activityText").textContent).toContain("No workflow result recorded");
  expect(get("decision").hidden).toBe(true);
  expect(get("view-result").hidden).toBe(true);
  expect(get("focus-issue").hidden).toBe(false);
  get("focus-issue").onclick!();
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "Provider failed"),
  ).toBe(true);
});

it.each(["cancelled", "awaiting_operator"])("retains the %s disposition", async (status) => {
  const run = reviewedRun();
  run.settle(status, { result: { decision: "revise", summary: "Draft" } });
  const { get } = await browser(projectWorkflowRun(run.input), "offline");
  expect(get("status").textContent).toBe("Workflow " + status.replaceAll("_", " "));
  expect(get("activityText").textContent).not.toContain("Execution error");
  expect(get("decision").hidden).toBe(status === "cancelled");
  get("view-result").onclick!();
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "Draft"),
  ).toBe(true);
});

it("keeps a completed review on the Run details view when the path cannot be reconstructed", async () => {
  const run = runFixture(
    'export default async function run({agent, awaitOperator}) { if(false) awaitOperator({reason:"wait"}); return agent("Assess", {label:"judge"}); }',
  );
  run.log("agent_end", { callId: "judge", label: "judge", status: "completed" });
  run.log("log", {
    callId: "judge",
    source: "runtime",
    message: "[workflow:choice]",
    choiceDecision: { source: "validated", value: "accept", returnVia: "tool" },
  });
  run.settle("completed", { result: { decision: "accept", summary: "Accepted" } });
  const { get } = await browser(projectWorkflowRun(run.input), "offline");
  expect(get("view-run").textContent).toBe("Run details");
  expect(get("focus-active").hidden).toBe(true);
  expect(get("decision").textContent).toBe("Decision: accept");
  get("view-result").onclick!();
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "Accepted"),
  ).toBe(true);
  get("focus-decision").onclick!();
  expect(get("heading").textContent).toBe("judge");
});

it("keeps the full workflow reason out of the header and loads the report after live settlement", async () => {
  const run = reviewedRun();
  const reason = "Review evidence\n".repeat(1200) + "Final line";
  run.settle("completed", { result: { decision: "revise", reason, summary: "Exact Markdown\n\n*Report*\n" } });
  const terminal = embedded(writeWorkflowRunSnapshotHtml(run.input));
  const { state } = projectWorkflowRunForServer(run.input);
  const { get, events, fetch } = await browser(state, "live", { failAfterTerminal: true });
  expect(get("activityText").textContent).toContain("Loading workflow result");
  events.get("terminal")!({ data: JSON.stringify(terminal) });
  expect(get("activityText").textContent.length).toBeLessThan(180);
  expect(get("decision").textContent).toBe("Decision: revise");
  expect(get("activityText").textContent).not.toContain("Final line");
  const reads = fetch.mock.calls.length;
  get("view-result").onclick!();
  const items = () => get("body").all();
  expect(items().some((e) => e.textContent === reason)).toBe(true);
  items().find((e) => e.textContent === "Plain text")!.onclick!();
  expect(items().some((e) => e.textContent === "Exact Markdown\n\n*Report*\n")).toBe(true);
  get("focus-decision").onclick!();
  expect(fetch.mock.calls).toHaveLength(reads);
});

it("keeps identical parallel choices visible without claiming a final call, even for legacy labels", async () => {
  for (const legacy of [true, false]) {
    const run = runFixture(
      'export default async function run({agent,parallel}){await parallel([()=>agent("A",{label:"judge",title:"A"}),()=>agent("B",{label:"judge",title:"B"})]);}',
    );
    const group = { groupId: "both", groupKind: "parallel", groupTotal: 2 };
    run.log("group_start", group);
    const branches = ["A", "B"].map((title) => ({
      callId: title,
      label: "judge",
      title,
      groupId: group.groupId,
      groupKind: group.groupKind,
      itemPath: [title],
    }));
    for (const branch of branches) run.log("agent_start", branch);
    for (const branch of branches.reverse()) {
      run.log("agent_end", { ...branch, status: "completed" });
      run.log("log", {
        source: "runtime",
        message: "[workflow:choice]",
        label: "judge",
        ...(legacy ? {} : { callId: branch.callId }),
        choiceDecision: { source: "validated", returnVia: "tool", value: "revise" },
      });
    }
    run.log("group_end", { ...group, groupCompleted: 2, groupFailed: 0, status: "completed" });
    run.settle("completed", { result: { decision: "revise", summary: "Root result" } });
    const state = projectWorkflowRun(run.input);
    expect(state.runScene).toBeDefined();
    expect(state.calls.filter((c) => c.attempts.at(-1)?.choiceDecision)).toHaveLength(legacy ? 0 : 2);
    const { get } = await browser(state, "offline");
    expect(get("decision").textContent).toBe("Decision: revise");
    expect(get("focus-decision").hidden).toBe(true);
    expect(get("focus-active").hidden).toBe(true);
    expect(get("view-result").hidden).toBe(false);
  }
});

it("keeps plain text and focus in the open result through a repeated terminal state", async () => {
  const run = reviewedRun();
  run.settle("completed", { result: "## Exact text\n" });
  const state = projectWorkflowRun(run.input);
  const { get, document, events } = await browser(state, "live");
  get("view-result").onclick!();
  const toggle = get("body")
    .all()
    .find((e) => e.textContent === "Plain text")!;
  toggle.onclick!();
  toggle.focus();
  get("panel").scrollTop = 31;
  events.get("terminal")!({ data: JSON.stringify(state) });
  expect(get("panel").scrollTop).toBe(31);
  expect(document.activeElement).toBe(toggle);
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "## Exact text\n"),
  ).toBe(true);
});

it("shows a late runtime failure alongside the returned decision and report", async () => {
  const run = reviewedRun();
  const error = "Workspace release failed";
  run.settle("failed", {
    error,
    failureDiagnostic: {
      origin: "runtime",
      message: error,
      journalPath: "runtime/journal.ndjson",
      repairRequest: "Check the lease",
    },
    result: {
      ok: true,
      decision: "revise",
      reason: "Review complete",
      summary: "Recorded before release",
      privateInput: "hidden value",
    },
  });
  const state = projectWorkflowRun(run.input);
  expect(JSON.stringify(state)).not.toContain("hidden value");
  const { get } = await browser(state, "offline");
  expect(get("status").textContent).toBe("Workflow failed");
  expect(get("status").dataset.status).toBe("failed");
  expect(get("decision").textContent).toBe("Decision: revise");
  expect(get("activityText").textContent).toContain("Execution error");
  expect(get("activityText").textContent).toContain("Review complete");
  expect(get("activityText").textContent).not.toContain("No workflow result");
  get("view-result").onclick!();
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === "Recorded before release"),
  ).toBe(true);
});
