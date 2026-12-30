import { expect, it } from "vitest";
import { extractWorkflowGraph, flattenGraph } from "../../../../../extensions/workflows/visualizer/graph.js";
import { layoutWorkflowGraph } from "../../../../../extensions/workflows/visualizer/layout.js";

function graphFor(body: string) {
  return extractWorkflowGraph("export default async function run({agent},input){" + body + "}", "routing");
}
const verdict = 'await agent("Judge", {label:"gate", choice:["accept","revise"]})';
const work = 'await agent("Accept", {label:"a"});';
const change = 'await agent("Revise", {label:"b"});';

it.each([
  ['v === "accept"', "accept", "revise"],
  ['"accept" !== v', "revise", "accept"],
  ['(v) === "revise"', "revise", "accept"],
])("binds %s to the agent and keeps a common successor out of both arms", (comparison, left, right) => {
  const graph = graphFor(
    "const v=" +
      verdict +
      ";if (" +
      comparison +
      "){" +
      work +
      "}else{" +
      change +
      '}await agent("Finish",{label:"done"});',
  );
  const scene = layoutWorkflowGraph(graph.nodes);
  const gate = scene.cards.find((c) => c.lines[0] === "gate")!;
  expect(scene.edges.filter((e) => e.kind === "branch").map((e) => [e.fromId, e.label?.text])).toEqual([
    [gate.id, left],
    [gate.id, right],
  ]);
  expect(scene.cards.filter((c) => c.lines[0] === "done")).toHaveLength(1);
  expect(scene.edges.filter((e) => e.transition === "branch-join")).toHaveLength(2);
  expect(scene.edges.some((e) => e.transition === "round-limit" || e.kind === "feedback")).toBe(false);
});

it("routes a reversed choice and an inverted round test back from the retry agent only", () => {
  const graph = graphFor(`
    for (let i = 1; i <= 3; i++) {
      const v = ${verdict};
      if (v !== "accept") {
        if (3 !== i) {
          await agent("Retry", {label:"retry"});
        } else {
          await agent("Plan", {label:"plan"});
          return false;
        }
      } else {
        ${work}
        return true;
      }
    }
  `);
  const { cards, edges } = layoutWorkflowGraph(graph.nodes);
  const id = (label: string) => cards.find((c) => c.lines[0] === label)!.id;
  const choices = edges.filter((e) => e.fromId === id("gate"));
  expect(choices).toHaveLength(2);
  expect(choices.find((e) => e.label?.text === "accept")?.toId).toBe(id("a"));
  const split = choices.find((e) => e.label?.text === "revise")!.toId;
  const routes = edges.filter((e) => e.fromId === split);
  expect(routes.map((e) => [e.label?.text, e.toId])).toEqual([
    ["limit reached", id("plan")],
    ["another round", id("retry")],
  ]);
  expect(edges.filter((e) => e.kind === "feedback").map((e) => e.fromId)).toEqual([id("retry")]);
});

it("keeps a second agent's own choice separate from a round limit", () => {
  const graph = graphFor(`
    const v = ${verdict};
    if (v === "accept") { ${work} return true; }
    const next = await agent("Review", {label:"review",choice:["retry","quit"]});
    if (next === "retry") { ${change} } else { return false; }
  `);
  const { cards, edges } = layoutWorkflowGraph(graph.nodes);
  const choices = edges.filter((e) => e.transition === "choice");
  expect(choices.map((e) => [cards.find((c) => c.id === e.fromId)?.lines[0], e.label?.text])).toEqual([
    ["gate", "accept"],
    ["gate", "revise"],
    ["review", "retry"],
    ["review", "quit"],
  ]);
  expect(edges.some((e) => e.transition === "round-limit")).toBe(false);
});

it.each([
  "let v=" + verdict + '; v=input; if(v==="accept"){' + work + "}",
  "const v=" + verdict + '; if(input==="accept"){' + work + "}",
  "const v=" + verdict + '; {const v=input;if(v==="accept"){' + work + "}}",
  "const v=" + verdict + ';if(v==="unknown"){' + work + "}",
  "const v=" + verdict + ";" + change + 'if(v==="accept"){' + work + "}",
])("retains a neutral condition when a direct choice link cannot be established (%#)", (body) => {
  const scene = layoutWorkflowGraph(graphFor(body).nodes);
  expect(scene.cards.some((c) => c.kind === "if")).toBe(true);
  expect(scene.edges.filter((e) => e.kind === "branch").map((e) => e.label?.text)).toEqual(["Yes", "No"]);
});

it.each([
  ["let i=0;i<2;i+=1", "", 1, true],
  ["let i=1;i<=3;i++", "", 3, true],
  ["let i=0;i<=2;i++", "", 2, true],
  ["let i=0;i<4;i++", "", 1, false],
  ["let i=0;i<2;i++", "i=0;", 1, false],
  ["let i=0;i<2;i++", "i++;", 1, false],
  ["let i=0;i<2;i+=2", "", 1, false],
  ["let i=0;i<input;i+=1", "", 1, false],
] as const)("checks counted loop bounds and counter writes (%#)", (header, before, last, valid) => {
  const graph = graphFor("for(" + header + "){" + before + "if(i===" + last + "){" + work + "}}");
  const rule = flattenGraph(graph.nodes).find((n) => n.kind === "if");
  expect(rule?.decision && "round" in rule.decision ? rule.decision.labels : undefined).toEqual(
    valid ? ["limit reached", "another round"] : undefined,
  );
});

it("uses the number of possible visits for the caption and avoids a false limit for a changing counter", () => {
  const bounded = graphFor("for(let i=0;i<=2;i++){" + work + "}");
  const changing = graphFor("for(let i=0;i<2;i++){ i=input; " + work + "}");
  expect(bounded.nodes[0]?.options?.bound).toBe(3);
  expect(changing.nodes[0]?.options?.bound).toBeUndefined();
});

it("keeps a supplementary test under its decision only", () => {
  const scene = layoutWorkflowGraph(graphFor("const v=" + verdict + ';if(v==="accept" && input){' + work + "}").nodes);
  const test = scene.cards.find((c) => c.kind === "if")!;
  expect(scene.edges.find((e) => e.label?.text === "accept")?.toId).toBe(test.id);
  expect(scene.edges.filter((e) => e.fromId === test.id && e.kind === "branch").map((e) => e.label?.text)).toEqual([
    "Yes",
    "No",
  ]);
});
it("labels all remaining answers on a common path", () => {
  const scene = layoutWorkflowGraph(
    graphFor("const v=" + verdict.replace('"revise"', '"revise","unknown"') + ';if(v==="accept"){' + work + "}").nodes,
  );
  const arms = scene.edges.filter((e) => e.transition === "choice");
  expect(arms.map((e) => e.label?.text)).toEqual(["accept", "revise"]);
  expect(arms[1]!.label?.more?.map((l) => l.text)).toEqual(["unknown"]);
});
