import { expect, it } from "vitest";
import { extractWorkflowGraph, flattenGraph } from "../../../../../extensions/workflows/visualizer/graph.js";
import { layoutWorkflowGraph, type SceneEdge } from "../../../../../extensions/workflows/visualizer/layout.js";
import { renderSnapshotSvg } from "../../../../../extensions/workflows/visualizer/document.js";
import { browser } from "../helpers/browser-harness.js";

const call = (label: string) => `await dsl.agent("work",{label:"${label}"});`;
const gate = (values = ["accept", "revise", "blocked"]) =>
  `const v=await dsl.agent("judge",{label:"gate", choice:${JSON.stringify(values)},choiceFallback:"${values.at(-1)}"});`;
const labels = (edge: SceneEdge) =>
  edge.label ? [edge.label.text, ...(edge.label.more ?? []).map((l) => l.text)] : [];
function preview(body: string) {
  const graph = extractWorkflowGraph(`export default async function run(dsl,input){${body}}`, "probe");
  const scene = layoutWorkflowGraph(graph.nodes);
  const names = scene.cards.map((c) => c.lines.join(" "));
  const id = (title: string) => scene.cards.find((c) => c.lines.join(" ") === title)!.id;
  const routes = scene.edges.filter((e) => e.transition === "choice");
  const route = (text: string) => routes.find((e) => labels(e).includes(text));
  const repeats = scene.edges.filter((e) => e.kind === "feedback");
  return { graph, scene, names, id, route, routes, repeats };
}
it("collapses guards on the same immutable result, including a const alias, and preserves a conditional limit", () => {
  const v = preview(
    `for(let r=0;r<3;r++){${gate()}const alias=v;if(alias==="accept")return "ok";if("blocked"===v)return "stop";if(r===2)return "exhausted";${call("fix")}}`,
  );
  expect(v.routes.map((e) => [e.fromId, e.toId])).toEqual(
    ['"ok"', '"stop"', "Round limit"].map((name) => [v.id("gate"), v.id(name)]),
  );
  expect(v.route("revise")?.toId).toBe(v.id("Round limit"));
  expect(v.scene.edges.flatMap(labels)).toContain("another round");
  expect(v.repeats).toHaveLength(1);
});
it("keeps one continuation and groups equivalent outcomes with no extra fallback", () => {
  const v = preview(
    gate(["a", "b", "c", "d", "e", "f"]) +
      `if(v==="a"||v==="b"){${call("first")}}else if(v!=="c"){${call("second")}}else{${call("third")}}${call("common")}`,
  );
  expect(v.routes.map(labels)).toEqual([["a", "b"], ["d", "e", "f"], ["c"]]);
  expect(v.route("b")?.toId).toBe(v.id("first"));
  expect(v.route("c")?.toId).toBe(v.id("third"));
  expect(v.names).toEqual(["gate", "first", "second", "third", "common"]);
  expect(v.scene.edges.filter((e) => e.toId === v.id("common"))).toHaveLength(1);
});
it.each([
  gate() + call("other") + 'if(v==="accept")return 1;',
  gate() + '{const v=input;if(v==="accept")return 1;}',
  gate().replace("const v", "let v") + 'v=input;if(v==="accept")return 1;',
  gate() + call("next"),
])("does not move a decision to an unrelated call or infer a branch from a declaration", (body) => {
  expect(preview(body).routes).toEqual([]);
});
it("combines adjacent case labels and routes non-empty fallthrough through one copy of the next block", () => {
  const shared = preview(
    gate() + `switch(v){case "accept":case "revise":${call("done")}break;default:return false;}${call("merge")}`,
  );
  expect(shared.routes.map(labels)).toEqual([["accept", "revise"], ["blocked"]]);
  expect(shared.route("accept")?.toId).toBe(shared.id("done"));
  const v = preview(
    gate() +
      `switch(v){case "accept":${call("done")}case "revise":${call("fix")}break;default:return false;}${call("merge")}`,
  );
  expect(v.scene.edges.filter((e) => e.fromId === v.id("done"))).toMatchObject([
    { transition: "fallthrough", toId: v.id("fix") },
  ]);
  expect(v.names.filter((n) => n === "fix")).toHaveLength(1);
  expect(v.scene.edges.some((e) => e.fromId === v.id("fix") && e.kind === "join")).toBe(true);
});
it("removes no-match only with proof of coverage and keeps an incomplete switch open", () => {
  const body = (last: string) =>
    gate() + `switch(v){case "accept":return 1;case "revise":return 2;${last}}${call("after")}`;
  const full = preview(body('case "blocked": return 3;'));
  expect(full.names).not.toContain("after");
  expect(full.scene.edges.flatMap(labels)).not.toContain("no match");
  const partial = preview(body(""));
  expect(partial.names).toContain("after");
  expect(partial.route("blocked")).toBeDefined();
  expect(preview(body("").replace("switch(v)", "switch(input)")).scene.edges.flatMap(labels)).toContain("no match");
});
it("binds only unmodified required enum fields", () => {
  const schema =
    '{type:"object",properties:{route:{type:"string",enum:["a","b","c"]}},required:["route"],additionalProperties:false}';
  const source = `const v=await dsl.agent("judge",{label:"judge",schema:${schema}});if(v.route==="a"){${call("first")}}else{${call("other")}}`;
  expect(preview(source).routes.map(labels)).toEqual([["a"], ["b", "c"]]);
  expect(preview(source.replace('required:["route"]', "required:[]")).routes).toEqual([]);
  expect(preview(source.replace("if(", 'const alias=v;alias.route="z";if(')).routes).toEqual([]);
});
it.each([
  ["&&", "accept"],
  ["||", "revise"],
])("keeps a bypass for %s", (op, selected) => {
  const v = preview(
    `(await dsl.agent("judge",{label:"gate",choice:["accept","revise"]}))==="accept" ${op} ${call("optional")}${call("done")}`,
  );
  expect(v.routes).toHaveLength(2);
  expect(v.route(selected!)?.toId).toBe(v.id("optional"));
  expect(v.routes.filter((e) => e.toId === v.id("optional"))).toHaveLength(1);
  expect(v.names.at(-1)).toBe("done");
});
it.each([
  ["let i=1;i<=1;i++", 1],
  ["let i=0;i<0;i++", 0],
  ["let i=0;i<cap;i+=2", 3],
  ["let i=6;i>0;i-=2", 3],
] as const)("counts %s and omits impossible iterations", (header, count) => {
  const v = preview(`const cap=6;for(${header}){${call("work")}continue;${call("dead")}}${call("done")}`);
  expect(v.scene.frames[0]?.title).toBe("Loop (max " + count + ")");
  expect(v.names.includes("work")).toBe(count > 0);
  expect(v.names).not.toContain("dead");
  expect(v.repeats).toHaveLength(count > 1 ? 1 : 0);
});
it("honors both exits, inner loop scope, and writes to the counter", () => {
  const v = preview(
    `for(let i=0;i<2;i++){for(let k=0;k<3;k++){${gate()}if(v==="accept")break;else continue;${call("dead")}}${call("outer")}}${call("done")}`,
  );
  expect(v.names).not.toContain("dead");
  expect(v.names).toContain("outer");
  expect(v.repeats).toHaveLength(2);
  expect(v.scene.edges.find((e) => e.transition === "break")?.toId).toBe(v.scene.frames[1]?.nodeId);
  expect(preview("for(let i=0;i<3;i++){i++;}").scene.frames[0]?.title).not.toContain("max");
});
it("evaluates collection producers and initializer only once, checks the condition before each pass", () => {
  const pair = 'await dsl.parallel([()=>dsl.agent("x",{label:"left"}),()=>dsl.agent("y",{label:"right"})])';
  for (const source of [`for(const x of ${pair})`, `const list=${pair};for(const x of list)`]) {
    const v = preview(source + "{" + call("consumer") + "}");
    expect(v.names).toEqual(["left", "right", "consumer"]);
    expect(v.scene.frames[0]?.title).toContain("2 items");
    expect(v.scene.cards[1]!.y).toBeLessThan(v.scene.frames[0]!.y);
  }
  const init = preview('for(const flag=await dsl.agent("init",{label:"init"});flag;){break;}');
  expect(init.scene.cards[0]!.y).toBeLessThan(init.scene.frames[0]!.y);
  const w = preview(
    `while((await dsl.agent("test",{label:"gate",choice:["a","b"]}))==="a"){${call("body")}}${call("after")}`,
  );
  expect(w.route("a")?.toId).toBe(w.id("body"));
  expect(w.route("b")?.toId).toBe(w.id("exit loop"));
  expect(w.names.at(-1)).toBe("after");
});
it("counts mapped branches separately from concurrency, without guessing a changed collection size", () => {
  const body = `const list=["a","b","c"];await dsl.parallel(list.map(x=>()=>dsl.agent(x,{label:"lane"})),{concurrency:2});`;
  expect(preview(body).scene.bars[0]?.label).toBe("3 parallel branches · ×2");
  expect(preview(body.replace("await", "list.pop();await")).scene.bars[0]?.label).toContain("per item");
});
it("consumes successful returns at the callback boundary, stopping only the returning path", () => {
  const branch = gate() + 'if(v==="accept")return "pass";return "fail";' + call("dead");
  for (const expr of [
    `dsl.workflow(async()=>{${branch}})`,
    `dsl.parallel([async()=>{${branch}},async()=>{return "peer";}])`,
    `dsl.pipeline(["x"],async()=>{${branch}},x=>dsl.agent(x,{label:"stage"}))`,
  ]) {
    const v = preview("await " + expr + ";" + call("done"));
    expect(v.names).not.toContain("dead");
    expect(v.names.at(-1)).toBe("done");
    expect(v.scene.edges.some((e) => e.toId === v.id("done"))).toBe(true);
    expect(v.scene.edges.filter((e) => e.transition === "result").length).toBeGreaterThanOrEqual(2);
    if (expr.includes("pipeline")) expect(v.scene.edges.some((e) => e.toId === v.id("stage"))).toBe(true);
    if (expr.includes("parallel")) expect(v.scene.bars.some((bar) => bar.role === "join")).toBe(true);
  }
});
it.each([
  'throw Error("stop");',
  "return {ok:false};",
  "return {partial:true};",
  'return {status:"blocked",reason:input};',
])("does not join an explicitly failed group through a healthy sibling: %s", (exit) => {
  const v = preview(`await dsl.parallel([async()=>{${exit}},async()=>{return true;}]);${call("unreachable")}`);
  expect(v.names).not.toContain("unreachable");
  expect(v.scene.bars.some((b) => b.role === "join")).toBe(false);
});
it("uses identical multi-row choice positions in the live canvas and the standalone SVG", async () => {
  const { scene, graph } = preview(
    gate(["ready", "request_further_changes", "needs_more_context", "blocked", "failed", "x".repeat(100)]) +
      call("done"),
  );
  const card = scene.cards[0]!;
  const svg = renderSnapshotSvg(scene, flattenGraph(graph.nodes));
  const { get } = await browser({ scene, graph, calls: [], status: "Source preview" }, "offline");
  const pills = get("map")
    .all()
    .filter((el) => el.attrs["data-choice-id"]);
  expect(pills).toHaveLength(6);
  const rows = new Set<number>();
  for (const pill of pills) {
    const rect = pill.children[0]!.attrs;
    expect(svg).toContain(
      `data-choice-id="${pill.attrs["data-choice-id"]}"><rect x="${rect.x}" y="${rect.y}" width="${rect.width}"`,
    );
    expect(+rect.x! + +rect.width!).toBeLessThanOrEqual(card.width - 14);
    expect(+rect.y! + +rect.height!).toBeLessThan(card.height);
    rows.add(+rect.y!);
  }
  expect(rows.size).toBeGreaterThan(1);
  expect(scene.cards[1]!.y).toBeGreaterThan(card.y + card.height);
});

it("keeps a second condition under only the relevant answer", () => {
  const v = preview(gate() + 'if(v==="revise"&&input.previous==="revise")return "stalled";' + call("after"));
  expect(v.route("revise")?.toId).toBe(v.id('input.previous==="revise"'));
  expect(v.route("accept")?.toId).not.toBe(v.id('input.previous==="revise"'));
  expect(v.names.filter((n) => n === "after")).toHaveLength(1);
});
it("distinguishes inline results from saved child failure and keeps recorded calls outside source flow", () => {
  const inline = preview("await dsl.workflow(async()=>{return {ok:false};});" + call("after"));
  expect(inline.names).toContain("after");
  const { graph } = preview('await dsl.invokeWorkflow({child:"c",key:"k"});' + call("after"));
  graph.nodes[0]!.lanes = [preview("return {ok:false};").graph.nodes];
  graph.nodes.push({ id: "observed-0", kind: "agent", line: 0, endLine: 0, title: "Recorded", lanes: [] });
  const scene = layoutWorkflowGraph(graph.nodes);
  expect(scene.cards.map((c) => c.lines.join(" "))).toEqual(["{ok:false}", "Recorded"]);
  expect(scene.edges.some((e) => e.toId === "observed-0")).toBe(false);
});
it("preserves numeric enum identity when a string looks like the same value", () => {
  const source =
    'const v=await dsl.agent("j",{schema:{type:"object",properties:{rank:{type:"integer",enum:[1,2,3]}},required:["rank"],additionalProperties:false}});if(v.rank===1)return "one";' +
    call("rest");
  expect(preview(source).routes.map(labels)).toEqual([["1"], ["2", "3"]]);
  expect(preview(source.replace("===1", '==="1"')).routes).toEqual([]);
});

const check = (name: string) => `(await dsl.agent("decide",{label:"${name}",choice:["a","b"]}))==="a"`;
it.each(["&&", "||"])("short-circuits %s inside an if, sharing the actual destinations", (op) => {
  const v = preview(`if(${check("g")}${op}${check("h")}){${call("yes")}}else{${call("no")}}`);
  const dest = (title: string) => v.routes.filter((e) => e.fromId === v.id(title)).map((e) => [e.label?.text, e.toId]);
  expect(dest("g")).toEqual([
    ["a", v.id(op === "&&" ? "h" : "yes")],
    ["b", v.id(op === "&&" ? "no" : "h")],
  ]);
  expect(dest("h")).toEqual([
    ["a", v.id("yes")],
    ["b", v.id("no")],
  ]);
  expect(v.names).toEqual(["g", "h", "yes", "no"]);
});
it("short-circuits chained tests before the loop body without duplicating nodes", () => {
  const v = preview(`while(${check("g")}&&${check("h")}&&${check("j")}){${call("yes")}}${call("after")}`);
  const ids = flattenGraph(v.graph.nodes).map((n) => n.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(v.routes.filter((e) => e.label?.text === "a").map((e) => e.toId)).toEqual(["h", "j", "yes"].map(v.id));
  expect(v.routes.filter((e) => e.label?.text === "b").map((e) => e.toId)).toEqual(Array(3).fill(v.id("exit loop")));
});
it("evaluates a computed case only on the remaining path", () => {
  const v = preview(
    `switch(input){case "a":${call("first")}break;case (await dsl.agent("x",{label:"test"})):${call("second")}break;default:${call("miss")}}`,
  );
  expect(v.names.filter((n) => n === "test")).toHaveLength(1);
  expect(v.scene.edges.filter((e) => e.toId === v.id("test")).map((e) => e.label?.text)).toEqual(["No"]);
  expect(v.scene.edges.some((e) => e.toId === v.id("second") && e.label?.text === "Yes")).toBe(true);
});
it("distinguishes a statically impossible case from one entered by falling through", () => {
  const start = gate(["a", "b"]) + 'switch(v){case "a":return 1;case "b":';
  const end = `case "c":${call("maybe")}break;}${call("tail")}`;
  expect(preview(start + "return 2;" + end).names).toEqual(["gate", "1", "2"]);
  const v = preview(start + call("enter") + end);
  expect(v.names).toContain("maybe");
  expect(v.route("c")).toBeUndefined();
  expect(v.scene.edges.some((e) => e.fromId === v.id("enter") && e.toId === v.id("maybe"))).toBe(true);
  const empty = preview(gate(["a", "b"]) + `switch(v){case "a":${call("work")}case "b":break;}${call("tail")}`);
  expect(empty.scene.edges.filter((e) => e.fromId === empty.id("work"))).toMatchObject([{ transition: "join" }]);
});
it("skips stages of an empty pipeline while retaining the next call", () => {
  const v = preview("await dsl.pipeline([],async()=>{" + call("never") + "return {ok:false};});" + call("tail"));
  expect(v.names).toEqual(["tail"]);
});
it.each(["{ok:false,note}", "{...note,ok:false}", "{ok:false,...{}}", "{...{ok:false},note}"])(
  "keeps explicit failures even with other dynamic fields: %s",
  (expr) => {
    const v = preview(`const note=input;await dsl.parallel([async()=>{return ${expr};}]);${call("dead")}`);
    expect(v.names).not.toContain("dead");
  },
);
it("classifies shorthand and conditional results at their actual return", () => {
  const v = preview("const ok=false;await dsl.parallel([async()=>{return {ok};}]);" + call("dead"));
  expect(v.names).not.toContain("dead");
  const mixed = preview(
    "await dsl.parallel([async()=>{" + gate(["a", "b"]) + 'return v==="a"?{ok:false}:{ok:true};}]);' + call("done"),
  );
  expect(mixed.scene.edges.filter((e) => e.transition === "result")).toMatchObject([{ fromId: mixed.id("{ok:true}") }]);
  expect(mixed.scene.edges.some((e) => e.fromId === mixed.id("{ok:false}"))).toBe(false);
  expect(mixed.names).toContain("done");
});
it("uses the final choice property and keeps observed calls even outside predicted paths", () => {
  const v = preview(
    'const v=await dsl.agent("x",{label:"gate",choice:["a","b"],choice:["c","d"]});if(v==="a")return;if(v==="b")return;' +
      call("tail"),
  );
  expect(v.names).toContain("tail");
  expect(v.scene.cards[0]?.choices?.map((c) => c.label)).toEqual(["c", "d"]);
  const { graph } = preview("return;" + call("recorded"));
  const observed = graph.nodes.at(-1)!;
  observed.status = "completed";
  const scene = layoutWorkflowGraph(graph.nodes);
  expect(scene.cards.at(-1)).toMatchObject({
    id: observed.id,
    status: "completed",
    detail: "Recorded · outside predicted path",
  });
  expect(scene.edges.some((e) => e.toId === observed.id)).toBe(false);
});
it("allows a later spread to override a failure flag", () => {
  const v = preview("await dsl.parallel([async()=>{return {ok:false,...{ok:true}}}]);" + call("tail"));
  expect(v.names).toContain("tail");
});
it.each(["null", "false", "0", '"text"', "[]", "known"])(
  "retains failure across a known spread without flags: %s",
  (value) => {
    const v = preview(
      'const known="note";await dsl.parallel([async()=>{return {ok:false,...' + value + "};}]);" + call("dead"),
    );
    expect(v.names).not.toContain("dead");
  },
);
it("keeps a possible success when a dynamic spread can override failure", () => {
  expect(preview("await dsl.parallel([async()=>{return {ok:false,...input};}]);" + call("tail")).names).toContain(
    "tail",
  );
});
