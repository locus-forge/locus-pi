import { afterEach, expect, it } from "vitest";
import { projectWorkflowRun } from "../../../../../extensions/workflows/visualizer/projection.js";
import { layoutRunScene } from "../../../../../extensions/workflows/visualizer/render/run-scene.js";
import { hostile, roots, runFixture } from "../fixtures.js";

afterEach(roots.cleanup);

const reviewSource = `
export const meta = {
  name: "visualizer-review",
  profile: "standard",
  phases: [
    { title: "scope", detail: "Inspect changed files." },
    { title: "review", detail: "Run three review lenses concurrently." },
    { title: "verdict", detail: "Combine findings into accept/revise." },
    { title: "summary", detail: "Publish final summary or revision plan." },
  ],
};
export default async function runWorkflow(dsl) {
  const { agent, parallel, phase, publishPrimaryArtifact } = dsl;
  phase("scope");
  await agent("Scope", { label: "scope", title: "Scope diff" });
  for (let round = 0; round < 2; round += 1) {
    phase("review");
    await parallel(
      [
        () => agent("Layout", { label: "layout-resize", title: "Layout & resize review" }),
        () => agent("Edges", { label: "edges-inspector", title: "Edges & inspector review" }),
        () => agent("Tests", { label: "tests-topology", title: "Tests & topology review" }),
      ],
      { keys: ["layout-resize", "edges-inspector", "tests-topology"], concurrency: 3 },
    );
    phase("verdict");
    const decision = await agent("Verdict", {
      label: "verdict",
      title: "Merge verdict",
      choice: ["accept", "revise"],
      choiceFallback: "revise",
    });
    if (decision === "accept") {
      phase("summary");
      const summary = await agent("Accept", { label: "final-summary", title: "Acceptance summary" });
      publishPrimaryArtifact("visualizer-review.md", summary);
      return { ok: true, decision, summary };
    }
    if (round === 1) {
      phase("summary");
      const plan = await agent("Plan", { label: "action-items", title: "Revision action plan" });
      publishPrimaryArtifact("visualizer-review.md", plan);
      return { ok: false, decision, summary: plan };
    }
    await agent("Revise", { label: "revise-notes", title: "Prepare round 2 checklist" });
  }
}
`;

function example() {
  const run = runFixture(reviewSource);
  const finish = (label: string, callId = label) => {
    run.log("agent_start", { callId, label });
    run.log("agent_end", { callId, label, status: "completed" });
  };
  finish("scope");
  for (const round of [1, 2]) {
    const group = { groupId: "parallel-" + round, groupKind: "parallel", groupTotal: 3 };
    const branches = ["layout-resize", "edges-inspector", "tests-topology"].map((label) => ({
      callId: label + "-" + round,
      label,
      itemPath: [label],
      groupId: group.groupId,
      groupKind: group.groupKind,
    }));
    run.log("group_start", group);
    for (const item of branches) run.log("agent_start", item);
    for (const item of branches.reverse()) run.log("agent_end", { ...item, status: "completed" });
    run.log("group_end", { ...group, groupCompleted: 3, groupFailed: 0, status: "completed" });
    const callId = "verdict-" + round;
    finish("verdict", callId);
    run.log("log", {
      source: "runtime",
      message: "[workflow:choice]",
      label: "verdict",
      callId,
      choiceDecision: { value: "revise", source: "validated", returnVia: "tool", attempts: 1 },
    });
    finish(round === 1 ? "revise-notes" : "action-items");
  }
  run.settle("failed");
  return projectWorkflowRun(run.input);
}

it("shows both review rounds in journal order with distinct incoming arrows and the actual next calls", () => {
  const { scene, calls, runScene } = example();
  const original = structuredClone({ scene, calls });
  expect(layoutRunScene(scene, calls)).toEqual(runScene);
  expect({ scene, calls }).toEqual(original);
  const { cards, edges, bars, frames } = runScene!;
  expect([bars, frames]).toEqual([[], []]);
  expect(cards[0]!.kind).toBe("start");
  expect(cards.slice(1).map((c) => [c.nodeId, c.logicalId])).toEqual(calls.map((c) => [c.nodeId, c.id]));
  expect(new Set(cards.map((c) => c.id)).size).toBe(12);
  expect(edges).toHaveLength(15);
  expect(
    edges
      .filter((e) => e.transition === "decision")
      .map((e) => [e.label?.text, cards.find((c) => c.id === e.toId)?.lines.join(" ")]),
  ).toEqual([
    ["revise", "Prepare round 2 checklist"],
    ["revise", "Revision action plan"],
  ]);
  for (const index of [2, 7]) {
    const row = cards.slice(index, index + 3);
    expect(new Set(row.map((c) => c.y)).size).toBe(1);
    expect(row[0]!.x + row[0]!.width).toBeLessThan(row[1]!.x);
    const fork = edges.filter((e) => e.fromId === cards[index - 1]!.id);
    expect(fork.map((e) => e.toId)).toEqual(row.map((c) => c.id));
    const join = edges.filter((e) => e.toId === cards[index + 3]!.id);
    expect(join.map((e) => e.fromId)).toEqual(row.map((c) => c.id));
    expect(new Set(join.map((e) => e.path.split("V").at(-2))).size).toBe(3);
    expect(join.every((e) => e.status === "completed")).toBe(true);
  }
});

it("keeps each visit's choice and status, including a retry with no valid decision", () => {
  const { scene, calls } = example();
  const visit = calls[9]!;
  const attempt = visit.attempts[0]!;
  const retry = {
    ...attempt,
    callId: "retry",
    startOrder: attempt.endOrder! + 1,
    endOrder: attempt.endOrder! + 1,
    status: "failed",
    choiceDecision: undefined,
  };
  visit.attempts.push(retry);
  const path = layoutRunScene(scene, calls)!;
  const verdicts = path.cards.filter((c) => c.nodeId === visit.nodeId);
  expect(verdicts.map((c) => c.status)).toEqual(["completed", "failed"]);
  expect(verdicts.map((c) => c.choices?.filter((item) => item.chosen).map((item) => item.label))).toEqual([
    ["revise"],
    [],
  ]);
  expect(verdicts[0]!.eyebrow).toContain("1/2");
  expect(verdicts[1]!.eyebrow).toContain("2/2");
  expect(path.edges.at(-1)!.label).toBeUndefined();
  expect(path.cards).toHaveLength(12);
});

it("uses only the recorded choice for a bounded label, independent of result text", () => {
  const { scene, calls } = example();
  const first = calls[4]!.attempts[0]!;
  first.choiceDecision!.value = hostile;
  const second = calls[9]!.attempts[0]!;
  second.choiceDecision = undefined;
  second.resultText = '"accept"';
  const path = layoutRunScene(scene, calls)!;
  const labels = path.edges.filter((e) => e.label).map((e) => e.label!.text);
  expect(labels).toHaveLength(1);
  expect(labels[0]!.length).toBeLessThanOrEqual(28);
  expect(labels[0]!.endsWith("…")).toBe(true);
  expect(path.cards.every((c) => !c.id.includes("<"))).toBe(true);
});

it("supports an unfinished group without an edge between simultaneous agents", () => {
  const { scene, calls } = example();
  const partial = calls.slice(0, 4);
  for (const [i, status] of ["running", "queued"].entries()) {
    const a = partial[i + 2]!.attempts[0]!;
    a.status = status;
    a.endOrder = undefined;
    a.terminal = false;
  }
  const path = layoutRunScene(scene, partial)!;
  expect(path.edges.slice(1).map((e) => [e.transition, e.status])).toEqual([
    ["parallel-fork", "completed"],
    ["parallel-fork", "running"],
    ["parallel-fork", "queued"],
  ]);
  expect(layoutRunScene(scene, calls)).toBeUndefined();
});

it("falls back to source for overlapping, nested, repeated or ambiguous groups and unrelated calls", () => {
  const { scene, calls } = example();
  const original = calls[2]!.attempts[0]!;
  for (const patch of [
    { itemPath: ["layout-resize"] },
    { itemPath: ["outer", "inner"] },
    { itemPath: [] },
    { groupId: "other" },
    { groupKind: "pipeline" as const },
    { evidenceRunId: "foreign" },
    { startOrder: undefined },
  ]) {
    calls[2]!.attempts[0] = { ...original, ...patch };
    expect(layoutRunScene(scene, calls)).toBeUndefined();
  }
  calls[2]!.attempts[0] = original;
  for (const call of calls.slice(6, 9)) call.attempts[0]!.groupId = "parallel-1";
  expect(layoutRunScene(scene, calls)).toBeUndefined();
  expect(layoutRunScene(scene, [])).toBeUndefined();
  expect(layoutRunScene(scene, [{ ...calls[0]!, nodeId: "unknown" }])).toBeUndefined();
  expect(layoutRunScene(scene, [calls[0]!, calls[0]!])).toBeUndefined();
});

it("draws one edge per verdict and splits only the revision path at the round limit", () => {
  const { scene, runScene } = example();
  expect(scene.cards.find((c) => c.lines[0] === "Revision action plan")?.exitNote).toBe("Return failed result");
  expect(runScene!.cards.every((c) => !c.exitNote)).toBe(true);
  expect(scene.cards.filter((c) => c.kind === "agent")).toHaveLength(8);
  expect(scene.cards.every((c) => ["start", "agent"].includes(c.kind))).toBe(true);
  expect(scene.frames.filter((f) => f.kind === "loop")).toHaveLength(1);
  expect(scene.bars).toHaveLength(0);
  const gate = scene.cards.find((c) => c.lines[0] === "Merge verdict")!;
  expect(gate.choices?.map((c) => c.label)).toEqual(["accept", "revise"]);
  expect(gate.choices?.some((c) => c.chosen)).toBe(false);
  const choices = scene.edges.filter((e) => e.fromId === gate.id);
  expect(choices.map((e) => e.label?.text)).toEqual(["accept", "revise"]);
  const title = (id?: string) => scene.cards.find((c) => c.id === id)?.lines.join(" ");
  expect(title(choices[0]!.toId)).toBe("Acceptance summary");
  const split = choices[1]!.toId;
  expect(split).toBeDefined();
  expect(title(split)).toBeUndefined();
  const routes = scene.edges.filter((e) => e.fromId === split);
  expect(routes.map((e) => [e.label?.text, title(e.toId)])).toEqual([
    ["limit reached", "Revision action plan"],
    ["another round", "Prepare round 2 checklist"],
  ]);
  expect(scene.edges.some((e) => e.transition === "branch-join")).toBe(false);
  const retry = scene.cards.find((c) => c.lines[0] === "Prepare round 2 checklist")!;
  expect(scene.edges.filter((e) => e.kind === "feedback").map((e) => e.fromId)).toEqual([retry.id]);
});
