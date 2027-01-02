import { afterEach, describe, expect, it } from "vitest";
import { extractWorkflowGraph, flattenGraph } from "../../../../../extensions/workflows/visualizer/graph.js";
import { readViewerEvidence } from "../../../../../extensions/workflows/visualizer/run/evidence.js";
import {
  projectWorkflowRun,
  readAuthorizedWorkflowTranscript,
} from "../../../../../extensions/workflows/visualizer/projection.js";
import { conversation, roots, runFixture, simple } from "../fixtures.js";

afterEach(roots.cleanup);

describe("visualizer child invocations and branch-local phases", () => {
  it("extracts static name, packageName, and scriptPath invokeWorkflow selectors while keeping dynamic and depth > 1 badges", () => {
    const source = `export default async function run(dsl, target) {
      await dsl.invokeWorkflow({ name: "review", key: "k-name", keys: ["k-name"] });
      await dsl.invokeWorkflow({ packageName: "task/draft", key: "k-pkg", keys: ["k-pkg"] });
      await dsl.invokeWorkflow({ scriptPath: "./sub/worker.workflow.mjs", key: "k-path", keys: ["k-path"] });
      await dsl.invokeWorkflow({ name: target, key: "k-dyn", keys: ["k-dyn"] });
    }`;
    const rootGraph = extractWorkflowGraph(source, "selectors", 0);
    const nodes = flattenGraph(rootGraph.nodes).filter((n) => n.kind === "invokeWorkflow");
    expect(nodes).toHaveLength(4);

    expect(nodes[0]).toMatchObject({ title: "review", child: "review", key: "k-name" });
    expect(nodes[0]!.badge).toBeUndefined();
    expect(nodes[1]).toMatchObject({ title: "task/draft", child: "task/draft", key: "k-pkg" });
    expect(nodes[1]!.badge).toBeUndefined();
    expect(nodes[2]).toMatchObject({
      title: "./sub/worker.workflow.mjs",
      child: "./sub/worker.workflow.mjs",
      key: "k-path",
    });
    expect(nodes[2]!.badge).toBeUndefined();
    expect(nodes[3]).toMatchObject({ title: "target", badge: "Dynamic child", key: "k-dyn" });
    expect(nodes[3]!.child).toBeUndefined();

    const nestedGraph = extractWorkflowGraph(
      `export default async function run(dsl) { await dsl.invokeWorkflow({ name: "nested", key: "k", keys: ["k"] }); }`,
      "nested-parent",
      1,
    );
    const nestedNode = flattenGraph(nestedGraph.nodes).find((n) => n.kind === "invokeWorkflow")!;
    expect(nestedNode).toMatchObject({ title: "nested", child: "nested", badge: "unsupported (depth > 1)" });
  });

  it("aggregates worst severity across multiple dynamic-key children without masking failed runs as completed", () => {
    const parentSource = `export default async function run(dsl) {
      const keys = ["slice-a", "slice-b"];
      for (const key of keys) {
        await dsl.invokeWorkflow({ child: "worker", key, keys });
      }
    }`;
    const root = runFixture(parentSource, "parent-multi");
    const { projectRoot, runId } = root.input;
    const loc = { storageRootRunId: runId, kind: "child" } as const;

    const childA = runFixture(simple, "child-a", projectRoot, loc);
    childA.log("agent_start", { callId: "call-a", slotKey: "s" });
    childA.end("call-a", conversation("slice a"), { slotKey: "s" });
    childA.settle("failed");

    const childB = runFixture(simple, "child-b", projectRoot, loc);
    childB.log("agent_start", { callId: "call-b", slotKey: "s" });
    childB.end("call-b", conversation("slice b"), { slotKey: "s" });
    childB.settle("completed");

    root.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="slice-a" runId=${childA.input.runId} childScriptSha256=${childA.scriptIdentity.scriptSha256}`,
    });
    root.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="slice-b" runId=${childB.input.runId} childScriptSha256=${childB.scriptIdentity.scriptSha256}`,
    });
    root.settle("failed");

    const evidence = readViewerEvidence(root.input);
    const invocation = flattenGraph(evidence.graph.nodes).find((n) => n.kind === "invokeWorkflow")!;
    expect(invocation.status).toBe("failed");
    expect(invocation.badge).toBe("2 children · 1 failed");
    expect(invocation.lanes).toHaveLength(2);
    expect(evidence.authorizedRunIds.has(childA.input.runId)).toBe(true);
    expect(evidence.authorizedRunIds.has(childB.input.runId)).toBe(true);

    // Also verify all-completed dynamic-key children produce an honest multi-child completed badge.
    const okRoot = runFixture(parentSource, "parent-multi-ok");
    const okLoc = { storageRootRunId: okRoot.input.runId, kind: "child" } as const;
    const okA = runFixture(simple, "ok-a", okRoot.input.projectRoot, okLoc);
    okA.settle("completed");
    const okB = runFixture(simple, "ok-b", okRoot.input.projectRoot, okLoc);
    okB.settle("completed");
    okRoot.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="slice-a" runId=${okA.input.runId} childScriptSha256=${okA.scriptIdentity.scriptSha256}`,
    });
    okRoot.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="slice-b" runId=${okB.input.runId} childScriptSha256=${okB.scriptIdentity.scriptSha256}`,
    });
    okRoot.settle("completed");

    const okEvidence = readViewerEvidence(okRoot.input);
    const okInvocation = flattenGraph(okEvidence.graph.nodes).find((n) => n.kind === "invokeWorkflow")!;
    expect(okInvocation.status).toBe("completed");
    expect(okInvocation.badge).toBe("2 children · completed");
    expect(okInvocation.lanes).toHaveLength(2);
  });

  it("disambiguates conditional unkeyed invokeWorkflow branches and authorizes their child transcripts", () => {
    const parentSource = `export default async function run(dsl, fast) {
      const keys = ["item-1"];
      const key = keys[0];
      if (fast) {
        return dsl.invokeWorkflow({ child: "fast", key, keys });
      }
      return dsl.invokeWorkflow({ child: "deep", key, keys });
    }`;
    const root = runFixture(parentSource, "parent-branch");
    const { projectRoot, runId } = root.input;
    const loc = { storageRootRunId: runId, kind: "child" } as const;

    const fastChild = runFixture(simple, "fast", projectRoot, loc);
    fastChild.log("agent_start", { callId: "call-fast", slotKey: "s" });
    fastChild.end("call-fast", conversation("fast prompt"), { slotKey: "s" });
    fastChild.settle("completed");

    root.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="item-1" runId=${fastChild.input.runId} childScriptSha256=${fastChild.scriptIdentity.scriptSha256}`,
    });
    root.settle("completed");

    const evidence = readViewerEvidence(root.input);
    const invocations = flattenGraph(evidence.graph.nodes).filter((n) => n.kind === "invokeWorkflow");
    const fastNode = invocations.find((n) => n.child === "fast")!;
    const deepNode = invocations.find((n) => n.child === "deep")!;

    expect(fastNode.status).toBe("completed");
    expect(fastNode.badge).toBe("item-1 · completed");
    expect(fastNode.lanes).toHaveLength(1);
    expect(deepNode.status).toBeUndefined();
    expect(evidence.authorizedRunIds.has(fastChild.input.runId)).toBe(true);

    const transcript = readAuthorizedWorkflowTranscript({
      ...root.input,
      evidenceRunId: fastChild.input.runId,
      callId: "call-fast",
    });
    expect(transcript.authorized).toBe(true);

    // Truly identical ambiguous unkeyed branches still fail closed as unavailable.
    const ambiguousSource = `export default async function run(dsl, flag) {
      const keys = ["item-1"];
      const key = keys[0];
      if (flag) return dsl.invokeWorkflow({ child: "fast", key, keys });
      return dsl.invokeWorkflow({ child: "fast", key, keys });
    }`;
    const ambRoot = runFixture(ambiguousSource, "parent-amb");
    const ambLoc = { storageRootRunId: ambRoot.input.runId, kind: "child" } as const;
    const ambChild = runFixture(simple, "fast", ambRoot.input.projectRoot, ambLoc);
    ambChild.settle("completed");
    ambRoot.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="item-1" runId=${ambChild.input.runId} childScriptSha256=${ambChild.scriptIdentity.scriptSha256}`,
    });
    ambRoot.settle("completed");

    const ambEvidence = readViewerEvidence(ambRoot.input);
    const ambInvocations = flattenGraph(ambEvidence.graph.nodes).filter((n) => n.kind === "invokeWorkflow");
    expect(ambInvocations.every((n) => n.status === "unavailable")).toBe(true);
    expect(ambEvidence.authorizedRunIds.has(ambChild.input.runId)).toBe(false);
  });

  it("does not leak branch-local phase() into activePhase of a subsequent root group", () => {
    const source = `export default async function run(dsl) {
      dsl.phase("outer");
      await dsl.pipeline(["item"], async () => {
        dsl.phase("branch-audit");
        return dsl.agent("a", { label: "a" });
      });
      await dsl.parallel([() => dsl.agent("b", { label: "dup" })]);
      dsl.phase("branch-audit");
      await dsl.parallel([() => dsl.agent("c", { label: "dup" })]);
    }`;
    const run = runFixture(source, "branch-phase-leak");
    run.log("phase", { phase: "outer" });
    run.log("group_start", { groupId: "g1", groupKind: "pipeline", groupTotal: 1 });
    run.log("phase", { phase: "branch-audit", groupId: "g1", groupKind: "pipeline" });
    run.log("group_end", {
      groupId: "g1",
      groupKind: "pipeline",
      groupTotal: 1,
      groupCompleted: 1,
      groupFailed: 0,
      status: "completed",
    });
    // Subsequent root group omits phase on group_start so markProgress relies on root activePhase.
    run.log("group_start", { groupId: "g2", groupKind: "parallel", groupTotal: 1 });
    run.log("group_end", {
      groupId: "g2",
      groupKind: "parallel",
      groupTotal: 1,
      groupCompleted: 1,
      groupFailed: 0,
      status: "completed",
    });
    run.settle("completed");

    const state = projectWorkflowRun(run.input);
    const parallels = flattenGraph(state.graph.nodes).filter((n) => n.kind === "parallel");
    expect(parallels).toHaveLength(2);
    expect(parallels[0]!.status).toBe("completed");
    expect(parallels[1]!.status).toBeUndefined();
  });
});
