import { runWorkflowScript } from "../../../../../extensions/workflows/runtime/workflow-runner.js";
import { createHarness } from "../../../../test-harness.js";
import { afterEach, expect, it } from "vitest";
import {
  assessWorkflowStructuredReplayCoverage,
  computeWorkflowDataflowPrefixIdentities,
} from "../../../../../extensions/workflows/runtime/scripts/script-identity.js";
import { withStructuredSourceSdk } from "../../../../fixtures/agent-runtime/structured-source-sdk.js";
import { rawTurn } from "../../../../fixtures/agent-runtime/structured-sdk.js";
import {
  cleanupReplayProjects,
  temporaryProject,
  runWorkflow,
  writeWorkflow,
} from "../../../../fixtures/workflow-replay-project.js";

afterEach(cleanupReplayProjects);
const source = `export const meta={profile:"dataflow-v1"};
const Tail={type:"string"};
function early(x){return x + '';}
function nested(x){return x + '';}
function middle(x){return nested(x);}
export default async function run({agent}, input){
  await agent(early(input),{label:"one", schema:{type:"string"}});
  await agent(middle(input),{label:"two", schema:{type:"string"}});
  return await agent("end",{label:"three",schema:Tail});
}`;
for (const typed of [false, true]) {
  const script = typed ? source.replace('profile:"dataflow-v1"', 'inputSchema:{type:"string"}') : source;
  const input = typed ? { inputValue: "a" } : { input: "a" };
  it.each([
    ["tail prompt", '"end"', '"new"', 2],
    ["tail schema", 'Tail={type:"string"}', 'Tail={type:"string",enum:["answer"]}', 2],
    ["transitive middle helper", "nested(x){return x + ''", "nested(x){return x", 1],
    ["early helper", "early(x){return x + ''", "early(x){return x", 0],
    ["comment", "await agent(early", "/* note */  await   agent(early", 3],
    ...(typed
      ? [["input schema", 'inputSchema:{type:"string"}', 'inputSchema:{type:"string",enum:["a"]}', 0] as const]
      : []),
  ] as const)(
    `replays the proven prefix for ${typed ? "typed input" : "dataflow"} after editing %s`,
    async (scenario, from, to, count) => {
      const turns = Array.from({ length: 6 }, () => rawTurn([JSON.stringify({ value: "answer" })]));
      await withStructuredSourceSdk(script, turns, async (fixture) => {
        const first = await fixture.run(input);
        expect(first.ok, first.error).toBe(true);
        const next = await fixture.run({ ...input, source: script.replace(from, to), resumeFromRunId: first.runId });
        expect(next.ok, next.error).toBe(true);
        expect(next.replay).toMatchObject({ replayedCalls: count, freshCalls: 3 - count });
        expect(next.replay?.divergedAtCall).toBe(count === 3 ? undefined : count);
        expect(fixture.counters.physical).toBe(6 - count);
        if (scenario !== "tail prompt") return;
        const again = await fixture.run({ ...input, resumeFromRunId: next.runId });
        expect(again.ok, again.error).toBe(true);
        expect(again.replay?.replayedCalls).toBe(3);
      });
    },
  );
}
it("refuses ambiguous labels, cycles and unproven dependencies", () => {
  expect(computeWorkflowDataflowPrefixIdentities(source)?.size).toBe(3);
  for (const changed of [
    source.replace('"two"', '"one"'),
    source.replace('"two"', "input"),
    source.replace("return nested(x)", "return middle(x)"),
    source.replace("return nested(x)", "return missing(x)"),
  ]) {
    expect(computeWorkflowDataflowPrefixIdentities(changed)).toBeUndefined();
  }
});

it("refuses an unproven recorded closure even after the current source is repaired", async () => {
  const root = temporaryProject();
  const plain = `export const meta={profile:"dataflow-v1"};export default async function run({agent},input){await agent("start",{label:"one"});const a=["a"];return a[input];}`;
  writeWorkflow(root, "prefix", plain);
  const first = await runWorkflow(root, "prefix", { input: "0" });
  expect(first.ok, first.error).toBe(true);
  writeWorkflow(root, "prefix", plain.replace("a[input]", "a[0]"));
  const harness = createHarness(root);
  const resumed = await runWorkflowScript({
    pi: harness.pi,
    ctx: harness.ctx,
    signal: new AbortController().signal,
    name: "prefix",
    input: "0",
    resumeFromRunId: first.runId,
    createExecutor: () => {
      throw new Error("unexpected child");
    },
  });
  expect(resumed.error).toMatch(/prefix coverage/);
  expect(resumed.ok).toBe(false);
});

it("invalidates plain calls after an edited intermediate statement even with the same requests", async () => {
  const root = temporaryProject();
  const script = `export const meta={profile:"dataflow-v1"};
  export default async function run({agent,log},input){
    await agent("same",{label:"first"});
    log("original");
    await agent("same",{label:"second"});
    return agent("same",{label:"last"});
  }`;
  writeWorkflow(root, "plain", script);
  const first = await runWorkflow(root, "plain");
  expect(first.ok, first.error).toBe(true);
  writeWorkflow(root, "plain", script.replace("original", "edited"));
  const next = await runWorkflow(root, "plain", { resumeFromRunId: first.runId });
  expect(next.ok, next.error).toBe(true);
  expect(next.executedPrompts).toEqual(["same", "same"]);
  expect(next.replay).toMatchObject({ replayedCalls: 1, divergedAtCall: 1 });
});

const summarize = 'agent("summarize",{label:"one",schema:{type:"string"}})';
it.each([
  ["stored array", `const tasks=[()=>${summarize}];`],
  ["nested declaration", `const tasks=[input].map(()=>{function later(){return ${summarize};} return later;});`],
  ["custom map", `const box={map:fn=>[fn]};const tasks=box.map(()=>${summarize});`],
])("refuses edited replay when a %s delays work until after artifact publication", async (_kind, tasks) => {
  const script = `export const meta={inputSchema:{type:"string"}};
  export default async function run({agent,parallel,publishArtifact},input){
    ${tasks}
    publishArtifact("context.md","v1");
    return await parallel(tasks);
  }`;
  const edited = script.replace('"v1"', '"v2"');
  expect(assessWorkflowStructuredReplayCoverage(edited)).toBe(true);
  expect(computeWorkflowDataflowPrefixIdentities(edited)).toBeUndefined();
  await withStructuredSourceSdk(script, [rawTurn(['{"value":"summary of v1"}'])], async (fixture) => {
    const first = await fixture.run({ inputValue: "task" });
    expect(first.ok, first.error).toBe(true);
    const next = await fixture.run({ source: edited, inputValue: "task", resumeFromRunId: first.runId });
    expect(next.ok).toBe(false);
    expect(next.error).toContain("without proven prefix coverage");
    expect(fixture.counters.physical).toBe(1);
  });
});

it.each([
  'parallel([()=>agent("work",{label:"one"})])',
  'pipeline(input, (x)=>agent(x,{label:"one"}))',
  'workflow(async ({agent})=>agent("work",{label:"one"}))',
  'input.map(x=>agent(x,{label:"one"}))',
])("retains directly owned callbacks in %s", (expression) => {
  const script = `export const meta={profile:"dataflow-v1"};export default async function run({agent,parallel,pipeline,workflow},input){return await ${expression};}`;
  expect(computeWorkflowDataflowPrefixIdentities(script)?.has("one")).toBe(true);
});

it.each([
  [
    "block class",
    `const rows=[input]; {class rows { static map = fn => [fn]; } var tasks=rows.map(()=>${summarize});}`,
  ],
  ["items", `try { throw () => ({map:fn=>[fn]}); } catch(items) { var tasks=items().map(()=>${summarize}); }`],
  ["dsl", `try { throw {items:()=>({map:fn=>[fn]})}; } catch(dsl) { var tasks=dsl.items().map(()=>${summarize}); }`],
  ["parallel", `try { throw list=>list; } catch(parallel) { var tasks=parallel([()=>${summarize}]); }`],
  ["pipeline", `try { throw (value,fn)=>[fn]; } catch(pipeline) { var tasks=pipeline(input,()=>${summarize}); }`],
  ["workflow", `try { throw fn=>[fn]; } catch(workflow) { var tasks=workflow(()=>${summarize}); }`],
])("refuses stale replay when a local %s captures a task before publication", async (_kind, capture) => {
  // Function-scoped tasks survive the shadowing block and run after the edit.
  const script = `export const meta={inputSchema:{type:"string"}};
  export default async function run(dsl,input) {
    const {agent,parallel,items,pipeline,workflow,publishArtifact}=dsl;
    ${capture}
    publishArtifact("context.md","v1");
    return await parallel(tasks);
  }`;
  const edited = script.replace('"v1"', '"v2"');
  await withStructuredSourceSdk(script, [rawTurn(['{"value":"summary of v1"}'])], async (fixture) => {
    const first = await fixture.run({ inputValue: "task" });
    expect(first.ok, first.error).toBe(true);
    expect(first.result).toEqual(["summary of v1"]);
    const next = await fixture.run({ source: edited, inputValue: "task", resumeFromRunId: first.runId });
    expect(next.ok).toBe(false);
    expect(next.error).toContain("requires proven callable coverage");
    expect(fixture.counters.physical).toBe(1);
  });
  expect(assessWorkflowStructuredReplayCoverage(edited)).toBe(false);
  expect(computeWorkflowDataflowPrefixIdentities(edited)).toBeUndefined();
});

it("rejects callbacks passed through an arbitrary helper", () => {
  const script = `function save(task){return task;}
  export default async function run({agent,parallel},input){
    const task=save(()=>agent("work",{label:"one"}));
    return input;
  }`;
  expect(assessWorkflowStructuredReplayCoverage(script)).toBe(true);
  expect(computeWorkflowDataflowPrefixIdentities(script)).toBeUndefined();
});

it("records prefix identities on a fresh fallback after a source with no recorded calls", async () => {
  const root = temporaryProject();
  const workflow = (body: string) => `export const meta={profile:"dataflow-v1"};
  export default async function run({agent},input){${body}}`;
  writeWorkflow(root, "fallback", workflow("return input;"));
  const empty = await runWorkflow(root, "fallback", { input: "task" });
  expect(empty.ok, empty.error).toBe(true);
  const body = 'await agent("prefix",{label:"one"});return agent("tail",{label:"two"});';
  writeWorkflow(root, "fallback", workflow(body));
  const recorded = await runWorkflow(root, "fallback", { input: "task", resumeFromRunId: empty.runId });
  expect(recorded.ok, recorded.error).toBe(true);
  expect(recorded.replay.refusedReason).toBe("no-recorded-calls");
  expect(recorded.executedPrompts).toEqual(["prefix", "tail"]);
  writeWorkflow(root, "fallback", workflow(body.replace("tail", "edited")));
  const repaired = await runWorkflow(root, "fallback", { input: "task", resumeFromRunId: recorded.runId });
  expect(repaired.ok, repaired.error).toBe(true);
  expect(repaired.executedPrompts).toEqual(["edited"]);
  expect(repaired.replay.replayedCalls).toBe(1);
});

it.each([
  "[input]",
  "input",
  "input.groups[0].rows",
  "items()",
  "Array.from(input)",
  "JSON.parse(input)",
  "Object.keys(input)",
  "Object.values(input)",
  "Object.entries(input)",
  "[input].filter(x=>true).slice(0).concat([]).flat().map(x=>x)",
])("proves native map through a const alias of %s", (receiver) => {
  const script = `export const meta={profile:"dataflow-v1"};
  export default async function run({agent,items},input){
    const rows=${receiver};const alias=rows;
    return alias.map(()=>agent("work",{label:"one"}));
  }`;
  expect(computeWorkflowDataflowPrefixIdentities(script)?.has("one")).toBe(true);
});

it("recognizes items on the actual DSL receiver", () => {
  const script = `export default function run(dsl,input){
    return dsl.items().map(()=>dsl.agent("work",{label:"one"}));
  }`;
  expect(computeWorkflowDataflowPrefixIdentities(script)?.has("one")).toBe(true);
});

it.each([
  "const rows=make(input);",
  "const rows=JSON.parse(input,(key,value)=>make(value));",
  "const rows={map:fn=>[fn]};",
  "const rows=[{map:fn=>[fn]}][0];",
  "const JSON={parse:make}; const rows=JSON.parse(input);",
  "const Object={keys:make}; const rows=Object.keys(input);",
  "const Array={from:make}; const rows=Array.from(input);",
  "let rows=[input];",
  "const rows=[input]; rows.map=fn=>[fn];",
  'const rows=[input]; rows["map"]=fn=>[fn];',
  "const rows=[input]; Object.assign(rows,{map:fn=>[fn]});",
  'const rows=[input]; Object.defineProperty(rows,"map",{value:fn=>[fn]});',
  'const rows=[input]; Reflect.set(rows,"map",fn=>[fn]);',
  'const rows=[input]; Reflect.defineProperty(rows,"map",{value:fn=>[fn]});',
])("refuses unproven or mutable map receivers: %s", (setup) => {
  const script = `export const meta={profile:"dataflow-v1"};
  function make(value){return {map:fn=>[fn]};}
  export default function run({agent},input){
    ${setup}
    return rows.map(()=>agent("work",{label:"one"}));
  }`;
  expect(computeWorkflowDataflowPrefixIdentities(script)).toBeUndefined();
});

it("rejects a helper's parameter shadowing the input parameter", () => {
  const script = `export const meta={profile:"dataflow-v1"};
 export default function run({agent},input){
   return [input].map(input=>input.map(()=>agent("work",{label:"one"})));
 }`;
  expect(computeWorkflowDataflowPrefixIdentities(script)).toBeUndefined();
});

it.each([
  "function* later(){yield CALL;}",
  "const later=function*(){yield CALL;};",
  "class Later { run(){return CALL;} }",
  "class Later { work=CALL; }",
  "const Later=class { work=CALL; };",
  "class Later { static { CALL; } }",
])("rejects calls inside nested generator or class bodies: %s", (body) => {
  const script = `export default function run({agent},input){
    return [input].map(()=>{ ${body.replace("CALL", summarize)} });
  }`;
  expect(computeWorkflowDataflowPrefixIdentities(script)).toBeUndefined();
});
