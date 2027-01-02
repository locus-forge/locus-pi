import { afterEach, expect, it } from "vitest";
import { projectWorkflowRunWithExcerpts } from "../../../../../extensions/workflows/visualizer/projection.js";
import { projectWorkflowRun } from "../../../../../extensions/workflows/visualizer/index.js";
import { browser } from "../helpers/browser-harness.js";
import { assistant, conversation, hostile, jsonl, roots, runFixture } from "../fixtures.js";

afterEach(roots.cleanup);

const source = `export default async function run({agent, publishPrimaryArtifact}) {
  const report = await agent("Read changes", { label: "scope", title: "Scope diff" });
  for (let i = 0; i < 2; i++) {
    const choice = await agent(report, {label: "judge", title: "Merge verdict", choice:["accept","revise"], choiceFallback:"revise"});
    // All reviews accepted?
    if (choice === "accept") return agent("Summarize", { label: "accept", title: "Acceptance summary" });
    if (i === 1) {
      const plan = await agent(report, { label: "plan", title: "Revision plan" });
      publishPrimaryArtifact("result.md", plan);
      return { ok: false, decision: choice, summary: plan };
    }
    await agent(report, { label: "retry", title: "Prepare checklist" });
  }
}`;
const report = "Check the width of the inspector when returning to desktop.";
const capsule = (text: string) =>
  "Run the requested sub-agent task in this child session.\n\nPrompt capsule:\n" +
  JSON.stringify(
    {
      version: "locus.agent.prompt.v2",
      task: "## Workflow execution context\n\nPrivate instructions\n\n---\n\n" + text,
    },
    null,
    2,
  ) +
  "\n\nDo the work.";

function example() {
  const run = runFixture(source);
  function record(callId: string, label: string, prompt: string, answer: string) {
    const evidence = run.store.recordAgentEvidence({ callId, name: label, text: answer, replayed: false });
    run.log("agent_start", { callId, label });
    run.end(callId, conversation(capsule(prompt)) + jsonl(assistant("a", "u")), {
      label,
      answerArtifact: evidence.answer,
      durationMs: callId === "c2" ? 1250 : 2050,
      usage: { input: callId === "c2" ? 2000 : 4000, output: 100, totalTokens: callId === "c2" ? 2100 : 4100 },
    });
  }
  function judge(callId: string, fallback: boolean) {
    record(callId, "judge", "Decide based on this report.\n" + report, '"revise"');
    run.log("log", {
      source: "runtime",
      message: "[workflow:choice]",
      callId,
      label: "judge",
      choiceDecision: {
        value: "revise",
        source: fallback ? "fallback" : "validated",
        returnVia: "tool",
        attempts: 1,
        ...(fallback ? { reason: "output-contract-exhausted" } : {}),
      },
    });
  }
  record("c1", "scope", "Inspect changed files", report);
  judge("c2", false);
  record("c3", "retry", "Prioritize.\n" + report, "Important checklist that never enters the next prompt.");
  judge("c4", true);
  record("c5", "plan", "Make a plan.\n" + report + "\n" + hostile, "1. Review changes.\n\n2. Recheck the result.");
  run.settle("failed", {
    result: { ok: false, decision: "revise", summary: "Workflow findings", private: "unrelated result data" },
  });
  return projectWorkflowRunWithExcerpts(run.input).state;
}

it("opens the correct visit and recipient from each choice without adding gates, artifacts or unvisited calls", async () => {
  const state = example();
  expect(state.outcome).toMatchObject({ failure: "ok-false", decision: "revise", text: "Workflow findings" });
  expect(JSON.stringify(state)).not.toContain("unrelated result data");
  const { get } = await browser(state, "offline");
  const map = () => get("map").children;
  const body = () => get("body").all();
  const text = () =>
    body()
      .map((c) => c.textContent)
      .join("\n");
  const find = (value: string) => body().find((c) => c.textContent === value)!;
  const judges = () => map().filter((c) => c.attrs["aria-label"] === "Merge verdict");
  expect(get("activityText").textContent).toContain("Goal not met (workflow returned ok: false)");
  expect(get("activityText").textContent).toContain("5/5 agent calls completed");
  expect(get("view-run").attrs["aria-pressed"]).toBe("true");
  expect(map().filter((el) => el.dataset.kind === "agent")).toHaveLength(5);
  expect(map().filter((c) => c.attrs.role === "button")).toHaveLength(7);
  expect(map().some((c) => c.dataset.kind === "if")).toBe(false);
  expect(map().some((c) => c.attrs["aria-label"] === "Acceptance summary")).toBe(false);
  judges()[0]!.onclick!();
  expect(find("Round 1").attrs["aria-pressed"]).toBe("true");
  expect(text()).toContain("Agent choice via workflow_return");
  expect(text()).not.toContain("Next →");
  expect(text()).not.toContain("Results in this prompt");
  expect(text()).not.toContain("Task received");
  expect(text()).not.toContain("Source & technical telemetry");
  expect(text()).toContain("2,100 tokens");
  expect(text()).toContain("1.3s");
  expect(find("Agent · Result")).toBeDefined();
  find("Round 2").onclick!();
  expect(judges().map((c) => c.attrs["aria-pressed"])).toEqual(["false", "true"]);
  expect(text()).toContain("Workflow fallback");
  expect(
    judges()[1]!
      .all()
      .some((el) => el.attrs.class === "choice-pill fallback"),
  ).toBe(true);
  expect(text()).not.toContain("Prepare checklist");
  expect(text()).toContain("4,100 tokens");
  expect(find("Workflow · Result")).toBeDefined();
  const arrows = map().filter((c) => c.attrs.class === "edge-group");
  arrows[1]!.onclick!();
  expect(get("heading").textContent).toBe("Revision plan");
  const pinned = body().find((el) => el.className === "result-box md-body")!;
  expect(
    pinned
      .all()
      .filter((el) => el.tag === "ol")
      .map((el) => el.attrs.start),
  ).toEqual(["1", "2"]);
  expect(text()).not.toContain("Results in this prompt");
  expect(text()).not.toContain("Scope diff ↗");
  const user = body().find((el) => el.className === "msg-user")!;
  const content = user.all().find((el) => el.className === "tool-body")!;
  expect(content.hidden).toBe(true);
  user.all().find((el) => el.tag === "button")!.onclick!();
  expect(content.hidden).toBe(false);
  expect(content.all().some((el) => el.textContent === "Make a plan.\n" + report + "\n" + hostile)).toBe(true);
  expect(text()).not.toContain("Private instructions");
  expect(body().some((el) => ["img", "script", "svg"].includes(el.tag))).toBe(false);
  arrows[0]!.onclick!();
  expect(get("heading").textContent).toBe("Prepare checklist");
  expect(text()).not.toContain("After Merge verdict");
  get("view-workflow").onclick!();
  expect(map().some((c) => c.attrs["aria-label"] === "Acceptance summary")).toBe(true);
  expect(map().some((c) => c.attrs["aria-label"] === "result.md")).toBe(false);
  expect(get("panel").hidden).toBe(true);
  expect(get("status").hidden).toBe(true);
  expect(get("focus-decision").hidden).toBe(true);
  expect(get("call-navigation").hidden).toBe(true);
  expect(get("activityText").textContent).toBe("");
  expect(get("notice").textContent).toBe("");
  expect(map().some((c) => c.dataset.kind === "if")).toBe(false);
  expect(
    map()
      .filter((c) => c.attrs.role === "button")
      .every((c) => c.dataset.kind === "agent"),
  ).toBe(true);
  expect(judges()).toHaveLength(1);
  judges()[0]!.onclick!();
  expect(text()).toContain("Prompt template");
  expect(text()).not.toMatch(/Round 1|Final result|Dialogue|tokens|completed/u);
  get("view-run").onclick!();
  expect(get("panel").hidden).toBe(true);
  expect(get("focus-decision").hidden).toBe(false);
  expect(get("status").textContent).toBe("Workflow failed");
  expect(get("decision").textContent).toBe("Decision: revise");
  expect(get("choice-match").textContent).toContain("Last matching fallback");
  expect(get("choice-match").textContent).toContain("Round 2 of 2");
  get("view-result").onclick!();
  expect(text()).toContain("Workflow findings");
  get("focus-decision").onclick!();
  expect(get("heading").textContent).toBe("Merge verdict");
  expect(find("Round 2").attrs["aria-pressed"]).toBe("true");
  expect(get("call-navigation").hidden).toBe(false);
  expect(get("focus-active").textContent).toBe("View last call");
  get("focus-active").onclick!();
  expect(get("heading").textContent).toBe("Revision plan");
});

it("restores a clipped kickoff from the same attempt and keeps a single expandable result on deep links", async () => {
  const state = example();
  const excerpt = state.excerpts!.find((e) => e.callId === "c4")!;
  excerpt.items[0]!.text = excerpt.items[0]!.text.slice(0, 40) + "…";
  state.truncated = true;
  const { get } = await browser(state, "offline", { search: "?call=root%2Fc4" });
  const body = () => get("body").all();
  expect(get("heading").textContent).toBe("Merge verdict");
  expect(body().find((c) => c.textContent === "Round 2")!.attrs["aria-pressed"]).toBe("true");
  const user = body().find((el) => el.className === "msg-user")!;
  user.all().find((el) => el.tag === "button")!.onclick!();
  expect(user.all().find((el) => el.className === "prompt-text")!.textContent).toBe(
    "Decide based on this report.\n" + report,
  );
  body().find((el) => el.tag === "button" && el.textContent === "Result")!.onclick!();
  const results = body().filter((el) => el.tag === "article");
  expect(results).toHaveLength(1);
  expect(results[0]!.dataset.final).toBe("true");
  results[0]!.all().find((el) => el.tag === "button")!.onclick!();
  expect(results[0]!.all().some((el) => el.textContent === "revise")).toBe(true);
  expect(body().some((el) => el.className === "call-link")).toBe(false);
});

it("keeps source rules neutral and does not turn an agent error into a returned decision", async () => {
  const run = runFixture(source);
  run.log("agent_start", { callId: "c1", label: "scope" });
  run.log("error", { callId: "c1", label: "scope", message: "Read failed" });
  run.settle("failed");
  const state = projectWorkflowRun(run.input);
  expect(state.outcome?.failure).toBeUndefined();
  const { get } = await browser(state, "offline");
  expect(get("focus-decision").hidden).toBe(true);
  expect(get("status").textContent).toBe("Workflow failed");
  expect(get("activityText").textContent).toContain("Agent issue: Scope diff");
  expect(get("activityText").textContent).not.toContain("Workflow returned");
  get("view-workflow").onclick!();
  expect(
    get("map")
      .children.filter((el) => el.attrs.class === "edge-group")
      .every((edge) => !edge.dataset.status),
  ).toBe(true);
});

it("opens the failing or active parallel branch by default in inspector while keeping sequential loops on the latest round", async () => {
  // Include an awaitOperator branch so projection uses runOverview (one card owning multiple parallel visits).
  const mappedParallel = `export default async function run(dsl, gate) {
    if (gate) await dsl.awaitOperator("pause");
    await dsl.parallel(["a", "b"].map((item) => () => dsl.agent(item, { label: "worker", title: "Worker" })));
  }`;
  const run = runFixture(mappedParallel, "browser-par-fail");
  run.log("group_start", { groupId: "g1", groupKind: "parallel", groupTotal: 2 });
  run.log("agent_start", { callId: "c1", label: "worker", groupId: "g1", groupKind: "parallel", slotKey: "w1" });
  run.log("agent_start", { callId: "c2", label: "worker", groupId: "g1", groupKind: "parallel", slotKey: "w2" });
  run.log("error", {
    callId: "c1",
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    message: "branch 1 crashed",
  });
  // Mid-run: iter 1 failed, iter 2 still running -> clicking card defaults to active iter 2.
  const midDom = await browser(projectWorkflowRun(run.input), "offline");
  const midCard = midDom.get("map").children.find((el) => el.dataset.kind === "agent")!;
  expect(midCard.dataset.status).toBe("running");
  midCard.onclick!();
  expect(
    midDom
      .get("body")
      .all()
      .find((el) => el.textContent === "iter 2")?.attrs["aria-pressed"],
  ).toBe("true");

  // Settled: iter 1 failed, iter 2 completed -> card is failed and clicking defaults to failing iter 1!
  run.end("c2", conversation("ok branch") + jsonl(assistant("a", "u")), {
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    slotKey: "w2",
  });
  run.log("group_end", {
    groupId: "g1",
    groupKind: "parallel",
    groupTotal: 2,
    groupCompleted: 1,
    groupFailed: 1,
    status: "failed",
  });
  run.settle("failed");
  const state = projectWorkflowRunWithExcerpts(run.input).state;
  expect(state.runOverview).toBeDefined();
  const { get } = await browser(state, "offline");
  const card = get("map").children.find((el) => el.dataset.kind === "agent")!;
  expect(card.dataset.status).toBe("failed");
  card.onclick!();
  const body = () => get("body").all();
  expect(body().find((el) => el.textContent === "iter 1")?.attrs["aria-pressed"]).toBe("true");
  expect(body().find((el) => el.textContent === "iter 2")?.attrs["aria-pressed"]).toBe("false");
  expect(body().some((el) => el.textContent.includes("branch 1 crashed"))).toBe(true);
  // Explicit tab switch to iter 2 stays on iter 2.
  body().find((el) => el.textContent === "iter 2")!.onclick!();
  expect(body().find((el) => el.textContent === "iter 2")?.attrs["aria-pressed"]).toBe("true");
  expect(body().some((el) => el.textContent.includes("branch 1 crashed"))).toBe(false);

  // Ordinary sequential loop retry (round 1 failed, round 2 completed): defaults to Round 2 (latest)!
  const seqLoop = `export default async function run(dsl, gate) {
    if (gate) await dsl.awaitOperator("pause");
    for (let r = 0; r < 2; r++) {
      await dsl.agent("retry", { label: "worker", title: "Worker" });
    }
  }`;
  const seqRun = runFixture(seqLoop, "browser-seq-retry");
  seqRun.log("agent_start", { callId: "s1", label: "worker", slotKey: "worker" });
  seqRun.log("error", { callId: "s1", label: "worker", message: "round 1 failed" });
  seqRun.log("agent_start", { callId: "s2", label: "worker", slotKey: "worker" });
  seqRun.end("s2", conversation("round 2 ok") + jsonl(assistant("a", "u")), {
    label: "worker",
    slotKey: "worker",
    round: 2,
  });
  seqRun.settle("completed");
  const seqDom = await browser(projectWorkflowRunWithExcerpts(seqRun.input).state, "offline");
  const seqCard = seqDom.get("map").children.find((el) => el.dataset.kind === "agent")!;
  expect(seqCard.dataset.status).toBe("completed");
  seqCard.onclick!();
  const seqBody = seqDom.get("body").all();
  expect(seqBody.find((el) => el.textContent === "Round 2")?.attrs["aria-pressed"]).toBe("true");
  expect(seqBody.find((el) => el.textContent === "Round 1")?.attrs["aria-pressed"]).toBe("false");
});
