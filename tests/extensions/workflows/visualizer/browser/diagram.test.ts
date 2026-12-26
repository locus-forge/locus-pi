import { afterEach, expect, it } from "vitest";
import { extractWorkflowGraph } from "../../../../../extensions/workflows/visualizer/graph.js";
import { layoutWorkflowGraph } from "../../../../../extensions/workflows/visualizer/layout.js";
import { projectWorkflowRun } from "../../../../../extensions/workflows/visualizer/projection.js";
import { renderSnapshotSvg } from "../../../../../extensions/workflows/visualizer/document.js";
import { browser } from "../helpers/browser-harness.js";
import { roots, runFixture } from "../fixtures.js";

afterEach(roots.cleanup);

const source = `export default async function run({agent}) {
  const verdict = await agent("Check the work", {label:"judge",title:"Judge",choice:["yes","no"]});
  if (verdict === "yes") return agent("Publish", {label:"publish",title:"Publish"});
  return agent("Revise", {label:"fix",title:"Fix"});
}`;

function recorded(value: string) {
  const run = runFixture(source);
  run.log("agent_start", { callId: "c1", label: "judge" });
  run.log("agent_end", { callId: "c1", label: "judge", status: "completed", durationMs: 6400 });
  run.log("log", {
    source: "runtime",
    message: "[workflow:choice]",
    callId: "c1",
    label: "judge",
    choiceDecision: { value, source: "validated", returnVia: "tool", attempts: 1 },
  });
  run.log("agent_start", { callId: "c2", label: value === "yes" ? "publish" : "fix" });
  return projectWorkflowRun(run.input);
}

it("keeps a single status-free source diagram through choice changes and live updates", async () => {
  const yes = recorded("yes"),
    no = recorded("no");
  const preview = layoutWorkflowGraph(extractWorkflowGraph(source, "preview").nodes);
  expect(yes.scene).toEqual(preview);
  expect(no.scene).toEqual(preview);
  expect(JSON.stringify(yes.scene)).not.toMatch(/"status"|"statusLabel"|"chosen"|"childDisposition"/u);
  expect(renderSnapshotSvg(yes.scene)).not.toMatch(/data-status="[^"]+"|choice-pill chosen|role="button"/u);
  const { get, events, fetch } = await browser(yes, "live");
  const cards = () => get("map").children.filter((el) => el.dataset.kind === "agent");
  const mapText = () =>
    get("map")
      .all()
      .map((el) => el.textContent)
      .join(" ");
  expect(mapText()).toContain("✓ yes");
  cards()[0]!.onclick!();
  expect(get("panel").hidden).toBe(false);
  const reads = fetch.mock.calls.length;
  get("view-workflow").onclick!();
  expect(get("panel").hidden).toBe(true);
  expect(get("status").hidden).toBe(true);
  expect(get("focus-active").hidden).toBe(true);
  expect(get("activityText").textContent).toBe("");
  expect(mapText()).not.toMatch(/running|completed|not reached|6\.4s|✓/iu);
  expect(cards().map((c) => c.attrs["aria-label"])).toEqual(["Judge", "Publish", "Fix"]);
  const diagram = mapText();
  cards()[0]!.onclick!();
  events.get("state")!({ data: JSON.stringify(no) });
  expect(mapText()).toBe(diagram);
  expect(fetch.mock.calls).toHaveLength(reads);
  const panel = get("body")
    .all()
    .map((el) => el.textContent)
    .join(" ");
  expect(panel).toContain("Check the work");
  expect(panel).not.toMatch(/Dialogue|tokens|Final result|completed|running/u);
  get("view-run").onclick!();
  expect(get("status").hidden).toBe(false);
  expect(mapText()).toContain("✓ no");
  expect(cards().map((c) => c.attrs["aria-label"])).toEqual(["Judge", "Fix"]);
});

it("makes rules, group captions, return nodes and arrows passive even in a standalone source preview", async () => {
  const graph = extractWorkflowGraph(
    `export default async function run({agent},input){
    while(input.more) {
      if (input.ready) return {ok:true};
      await agent("Task",{label:"step"});
    }
  }`,
    "conditional",
  );
  const scene = layoutWorkflowGraph(graph.nodes);
  const { get } = await browser({ graph, scene, calls: [], status: "Source preview" }, "offline");
  expect(get("status").hidden).toBe(true);
  const els = get("map").all();
  expect(els.some((el) => el.dataset.kind === "if")).toBe(true);
  expect(els.some((el) => el.textContent.includes("input.ready"))).toBe(true);
  expect(
    els
      .filter((el) => el.onclick || el.onkeydown || el.attrs.tabindex || el.attrs.role === "button")
      .map((el) => el.dataset.kind),
  ).toEqual(["agent"]);
});

it("keeps unmatched runtime calls in Run details without inserting them into the source", async () => {
  const run = runFixture(source);
  run.log("agent_start", { callId: "c1", label: "generated", title: "Runtime only" });
  const state = projectWorkflowRun(run.input);
  expect(state.runScene).toBeUndefined();
  expect(state.scene).toEqual(layoutWorkflowGraph(extractWorkflowGraph(source, "preview").nodes));
  const { get } = await browser(state, "live");
  const labels = () => get("map").children.map((el) => el.attrs["aria-label"]);
  expect(get("view-run").textContent).toBe("Run details");
  expect(labels()).toContain("Runtime only");
  get("view-workflow").onclick!();
  expect(labels()).not.toContain("Runtime only");
  get("view-run").onclick!();
  expect(labels()).toContain("Runtime only");
});

it("keeps a mapped group passive in the source and shows its call count in Run details", async () => {
  const graph = extractWorkflowGraph(
    `export default async function run(dsl) {
    const items=["a","b","c"];
    await dsl.parallel(items.map(item=>()=>dsl.agent(item,{label:"check"})),{concurrency:2});
 }`,
    "mapped",
  );
  const scene = layoutWorkflowGraph(graph.nodes);
  const runOverview = layoutWorkflowGraph(graph.nodes, "run");
  const { get } = await browser(
    { graph, scene, runOverview, calls: [], runId: "example", status: "completed" },
    "offline",
  );
  const bar = () => get("map").children.find((el) => el.attrs.class === "bar bar-fork")!;
  bar().onclick!();
  const text = get("body")
    .all()
    .map((el) => el.textContent)
    .join(" ");
  expect(text).toContain("3 branches");
  expect(text).toContain("max 2");
  get("view-workflow").onclick!();
  expect(bar().onclick).toBeUndefined();
  expect(
    get("map")
      .all()
      .filter((el) => el.attrs.role === "button")
      .map((el) => el.dataset.kind),
  ).toEqual(["agent"]);
  expect(
    get("map")
      .all()
      .some((el) => el.textContent === "3 parallel branches · ×2"),
  ).toBe(true);
});

it("keeps grouped labels and independent visit geometry in the source, snapshot and recorded path", async () => {
  const src = `export default async function run(dsl){
   const route=await dsl.agent("choose",{label:"gate",choice:["ready","request_further_changes","needs_more_context","blocked","failed"]});
   if(route==="ready")return true;
   return dsl.agent("next",{label:"work"});
 }`;
  const run = runFixture(src);
  for (const [callId, label] of [
    ["id1", "gate"],
    ["id2", "work"],
  ]) {
    run.log("agent_start", { callId, label });
    run.log("agent_end", { callId, label, status: "completed" });
    if (label === "gate")
      run.log("log", {
        source: "runtime",
        message: "[workflow:choice]",
        callId,
        label,
        choiceDecision: { value: "needs_more_context", source: "validated", returnVia: "tool", attempts: 1 },
      });
  }
  const state = projectWorkflowRun(run.input);
  const diagram = state.scene.cards.find((c) => c.lines[0] === "gate")!;
  const actual = state.runScene!.cards.find((c) => c.nodeId === diagram.id)!;
  expect(actual.choices?.find((c) => c.chosen)?.label).toBe("needs_more_context");
  expect(actual.choices?.map((c) => c.offset)).toEqual(diagram.choices?.map((c) => c.offset));
  expect(actual.choices!.at(-1)!.offset).toBeGreaterThan(0);
  expect(actual.height).toBeGreaterThan(diagram.height);
  const { get } = await browser(state, "offline");
  const labelText = () =>
    get("map")
      .all()
      .filter((e) => e.attrs.class === "edge-label")
      .map((el) => el.children[1]!.textContent);
  expect(labelText()).toEqual(["needs_more_context"]);
  get("view-workflow").onclick!();
  const expected = ["ready", "request_further_changes", "needs_more_context", "blocked", "failed"];
  expect(labelText()).toEqual(expected);
  const svg = renderSnapshotSvg(state.scene);
  for (const word of expected) expect(svg).toContain(">" + word + "</text></g>");
  expect(svg).not.toContain("choice-pill chosen");
  get("view-run").onclick!();
  expect(labelText()).toEqual(["needs_more_context"]);
});

it.each([
  ['reason:"cap_reached"', "cap_reached"],
  ['"reason":"cap_reached"', "cap_reached"],
  ["reason:input.reason", "input.reason"],
  ['["reason"]:"cap_reached"', "cap_reached"],
  ["summary:input.summary", "input.summary"],
  ["summary", "summary"],
  ["reason", "reason"],
  ['...{"reason":"cap_reached"}', "cap_reached"],
  ['reason:"stale", reason:input.note', "input.note"],
  ['"status":"blocked",reason:input.code', "blocked · input.code"],
])("preserves %s after an agent in a guard and a parallel callback", (fields, expected) => {
  const body = 'await dsl.agent("plan",{label:"plan"});return {ok:false,' + fields + "};";
  for (const code of ["if(input){" + body + "}", "await dsl.parallel([async()=>{" + body + "}]);"]) {
    const graph = extractWorkflowGraph("export default async function run(dsl,input){" + code + "}", "failure");
    const scene = layoutWorkflowGraph(graph.nodes);
    const plan = scene.cards.find((c) => c.lines[0] === "plan")!;
    const failure = scene.cards.find((c) => c.kind === "return" && c.lines[0] === expected);
    expect(failure).toBeDefined();
    expect(scene.edges.some((e) => e.fromId === plan.id && e.toId === failure?.id)).toBe(true);
    expect(scene.edges.some((e) => e.fromId === failure?.id)).toBe(false);
  }
});

it.each(['"fixed"', "input.which"])("keeps recorded child %s in Run details only", async (target) => {
  const root = runFixture(
    'export default async function run(dsl,input){await dsl.invokeWorkflow({key:"sub", child:' + target + "});}",
  );
  const initial = projectWorkflowRun(root.input);
  const child = runFixture(
    'export default async function run(dsl){return dsl.agent("check",{label:"chosen-agent"});}',
    "selected-child",
    root.input.projectRoot,
    { storageRootRunId: root.input.runId, kind: "child" },
  );
  root.log("log", {
    source: "runtime",
    message: `[workflow:child-start] key="sub" runId=${child.input.runId} childScriptSha256=${child.scriptIdentity.scriptSha256}`,
  });
  const started = projectWorkflowRun(root.input);
  expect(started.scene).toEqual(initial.scene);
  expect(started.runOverview?.cards.some((c) => c.lines[0] === "chosen-agent")).toBe(true);
  child.log("agent_start", { callId: "child-1", label: "chosen-agent", slotKey: "child-slot" });
  const running = projectWorkflowRun(root.input);
  expect(running.scene).toEqual(initial.scene);
  expect(running.runOverview?.cards.find((c) => c.lines[0] === "chosen-agent")?.status).toBe("running");
});

it("opens each actual recipient after the same recorded decision fans out", async () => {
  const run = runFixture(`export default async function run(dsl){
   const choice=await dsl.agent("judge",{label:"judge",choice:["yes","no"]});
   if(choice==="yes")await dsl.parallel([()=>dsl.agent("left",{label:"one"}),()=>dsl.agent("right",{label:"two"})]);
 }`);
  const call = { callId: "judge", label: "judge" };
  run.log("agent_start", call);
  run.log("agent_end", { ...call, status: "completed" });
  run.log("log", {
    ...call,
    source: "runtime",
    message: "[workflow:choice]",
    choiceDecision: { value: "yes", source: "validated", returnVia: "tool", attempts: 1 },
  });
  const group = { groupId: "selected", groupKind: "parallel" };
  run.log("group_start", { ...group, groupTotal: 2 });
  for (const label of ["one", "two"]) run.log("agent_start", { ...group, callId: label, label, itemPath: [label] });
  const state = projectWorkflowRun(run.input);
  const edges = state.runScene!.edges.filter((e) => e.kind === "fork");
  expect(edges.map((e) => e.label?.text)).toEqual(["yes", "yes"]);
  expect(new Set(edges.map((e) => e.label?.x)).size).toBe(2);
  const { get } = await browser(state, "live", { nextCursor: null });
  for (const [i, edge] of edges.entries()) {
    get("map").children.find((el) => el.attrs["data-edge-id"] === edge.id)!.onclick!();
    expect(get("heading").textContent).toBe(["one", "two"][i]);
  }
});

it("preserves a fallback in both Run details renderers without marking the diagram", async () => {
  const run = runFixture(`export default async function run(dsl){
   const answer=await dsl.agent("ask",{label:"judge",choice:["yes","no"],choiceFallback:"no"});
   if(answer==="no")dsl.awaitOperator({reason:"check"});
 }`);
  const call = { callId: "c1", label: "judge" };
  run.log("agent_start", call);
  run.log("agent_end", { ...call, status: "completed" });
  run.log("log", {
    ...call,
    source: "runtime",
    message: "[workflow:choice]",
    choiceDecision: {
      value: "no",
      source: "fallback",
      returnVia: "tool",
      attempts: 1,
      reason: "output-contract-exhausted",
    },
  });
  const state = projectWorkflowRun(run.input);
  expect(renderSnapshotSvg(state.runOverview!)).toContain("↪ no");
  expect(renderSnapshotSvg(state.scene)).not.toMatch(/[✓↪] no/);
  const { get } = await browser(state, "offline");
  expect(
    get("map")
      .all()
      .some((el) => el.textContent === "↪ no"),
  ).toBe(true);
  get("view-workflow").onclick!();
  expect(
    get("map")
      .all()
      .some((el) => /[✓↪] no/.test(el.textContent)),
  ).toBe(false);
});
