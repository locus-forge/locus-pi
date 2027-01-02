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

it("refuses edited replay when a stored task runs after a changed artifact publication", async () => {
  const script = `export const meta={inputSchema:{type:"string"}};
  export default async function run({agent,parallel,publishArtifact},input){
    const tasks=[()=>agent("summarize",{label:"one",schema:{type:"string"}})];
    publishArtifact("context.md","v1");
    return await parallel(tasks);
  }`;
  const edited = script.replace('"v1"', '"v2"');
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
