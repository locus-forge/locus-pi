import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkflowScriptSnapshot } from "../../../../../extensions/workflows/runtime/scripts/script-identity.js";
import {
  ensureWorkflowRunDir,
  workflowRunRuntimeDir,
} from "../../../../../extensions/workflows/runtime/workflow-run-layout.js";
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

  it("fails closed on dynamic unkeyed invokeWorkflow siblings instead of misattributing by stem or identifier title", () => {
    const settleTargetChild = (
      projectRoot: string,
      storageRootRunId: string,
      childId: string,
      relFile: string,
      target: { kind: "name" | "scriptPath"; ref: string; source: "project" },
    ) => {
      const childDir = ensureWorkflowRunDir(projectRoot, childId, { storageRootRunId, kind: "child" });
      const sourcePath = path.join(projectRoot, relFile);
      mkdirSync(path.dirname(sourcePath), { recursive: true });
      writeFileSync(sourcePath, simple);
      const identity = createWorkflowScriptSnapshot(sourcePath, workflowRunRuntimeDir(childDir));
      roots.writeResult(
        childDir,
        identity.snapshotPath,
        identity.scriptSha256,
        { ...target, path: sourcePath },
        { ok: true, disposition: { status: "completed" }, scriptIdentity: identity, storageRootRunId },
      );
      return { childId, sha: identity.scriptSha256 };
    };

    // Repro A: static scriptPath ./a/worker.workflow.mjs + dynamic scriptPath target running ./b/worker.workflow.mjs
    const dynamicSiblingSource = `export default async function run(dsl, target) {
      const keys = ["item-1"];
      const key = keys[0];
      if (target === "use-a") return dsl.invokeWorkflow({ scriptPath: "./a/worker.workflow.mjs", key, keys });
      return dsl.invokeWorkflow({ scriptPath: target, key, keys });
    }`;
    const rootA = runFixture(dynamicSiblingSource, "parent-dyn-stem");
    const childA = settleTargetChild(
      rootA.input.projectRoot,
      rootA.input.runId,
      "child-b-worker",
      path.join("b", "worker.workflow.mjs"),
      { kind: "scriptPath", ref: "./b/worker.workflow.mjs", source: "project" },
    );
    rootA.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="item-1" runId=${childA.childId} childScriptSha256=${childA.sha}`,
    });
    rootA.settle("completed");

    const evA = readViewerEvidence(rootA.input);
    const invA = flattenGraph(evA.graph.nodes).filter((n) => n.kind === "invokeWorkflow");
    expect(invA).toHaveLength(2);
    expect(invA.every((n) => n.status === "unavailable" && n.lanes.length === 0)).toBe(true);
    expect(evA.authorizedRunIds.has(childA.childId)).toBe(false);

    // Repro B: dead branch with JS variable identifier `worker` must not match runtime workflow named "worker"
    const deadIdentSource = `export default async function run(dsl, worker, fallback) {
      const keys = ["item-1"];
      const key = keys[0];
      if (false) return dsl.invokeWorkflow({ name: worker, key, keys });
      return dsl.invokeWorkflow({ name: fallback, key, keys });
    }`;
    const rootB = runFixture(deadIdentSource, "parent-dead-ident");
    const childB = settleTargetChild(
      rootB.input.projectRoot,
      rootB.input.runId,
      "child-named-worker",
      path.join(".locus-pi", "workflows", "worker.workflow.mjs"),
      { kind: "name", ref: "worker", source: "project" },
    );
    rootB.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="item-1" runId=${childB.childId} childScriptSha256=${childB.sha}`,
    });
    rootB.settle("completed");

    const evB = readViewerEvidence(rootB.input);
    const invB = flattenGraph(evB.graph.nodes).filter((n) => n.kind === "invokeWorkflow");
    expect(invB).toHaveLength(2);
    expect(invB.every((n) => n.status === "unavailable" && n.lanes.length === 0)).toBe(true);
    expect(evB.authorizedRunIds.has(childB.childId)).toBe(false);

    // Static non-child selector (`scriptPath`) must not match a different directory merely by basename stem.
    const staticScriptSource = `export default async function run(dsl, flag) {
      const keys = ["item-1"];
      const key = keys[0];
      if (flag) return dsl.invokeWorkflow({ scriptPath: "./a/worker.workflow.mjs", key, keys });
      return dsl.invokeWorkflow({ scriptPath: "./c/other.workflow.mjs", key, keys });
    }`;
    const rootC = runFixture(staticScriptSource, "parent-script-stem");
    const childC = settleTargetChild(
      rootC.input.projectRoot,
      rootC.input.runId,
      "child-b-static",
      path.join("b", "worker.workflow.mjs"),
      { kind: "scriptPath", ref: "./b/worker.workflow.mjs", source: "project" },
    );
    rootC.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="item-1" runId=${childC.childId} childScriptSha256=${childC.sha}`,
    });
    rootC.settle("completed");
    const evC = readViewerEvidence(rootC.input);
    const invC = flattenGraph(evC.graph.nodes).filter((n) => n.kind === "invokeWorkflow");
    expect(invC.every((n) => n.status === "unavailable" && n.lanes.length === 0)).toBe(true);
    expect(evC.authorizedRunIds.has(childC.childId)).toBe(false);
  });

  it("keeps markUnavailable monotonic with childStatuses in both directions", () => {
    const singleDynamicSource = `export default async function run(dsl) {
      const keys = ["k1", "k2"];
      for (const key of keys) await dsl.invokeWorkflow({ child: "worker", key, keys });
    }`;

    // Repro A: self-link (unavailable) followed by completed must stay unavailable (not masked as completed).
    const rootA = runFixture(singleDynamicSource, "parent-unavail-then-ok");
    const locA = { storageRootRunId: rootA.input.runId, kind: "child" } as const;
    const okChild = runFixture(simple, "child-ok", rootA.input.projectRoot, locA);
    okChild.settle("completed");
    rootA.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="k1" runId=${rootA.input.runId} childScriptSha256=${rootA.scriptIdentity.scriptSha256}`,
    });
    rootA.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="k2" runId=${okChild.input.runId} childScriptSha256=${okChild.scriptIdentity.scriptSha256}`,
    });
    rootA.settle("completed");
    const invA = flattenGraph(readViewerEvidence(rootA.input).graph.nodes).find((n) => n.kind === "invokeWorkflow")!;
    expect(invA.status).toBe("unavailable");
    expect(invA.badge).toBe("2 children · 1 unavailable");

    // Repro B: failed followed by self-link (unavailable) must stay failed (not downgraded to unavailable).
    const rootB = runFixture(singleDynamicSource, "parent-fail-then-unavail");
    const locB = { storageRootRunId: rootB.input.runId, kind: "child" } as const;
    const failChild = runFixture(simple, "child-fail", rootB.input.projectRoot, locB);
    failChild.settle("failed");
    rootB.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="k1" runId=${failChild.input.runId} childScriptSha256=${failChild.scriptIdentity.scriptSha256}`,
    });
    rootB.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="k2" runId=${rootB.input.runId} childScriptSha256=${rootB.scriptIdentity.scriptSha256}`,
    });
    rootB.settle("failed");
    const invB = flattenGraph(readViewerEvidence(rootB.input).graph.nodes).find((n) => n.kind === "invokeWorkflow")!;
    expect(invB.status).toBe("failed");
    expect(invB.badge).toBe("2 children · 1 failed");

    // Repro C: two unkeyed branches where link 1 matches fast (failed) and link 2 is unmatched must not downgrade fast.
    const twoBranchSource = `export default async function run(dsl, mode) {
      const keys = ["k1", "k2"];
      for (const key of keys) {
        if (mode === "fast") await dsl.invokeWorkflow({ child: "fast", key, keys });
        else await dsl.invokeWorkflow({ child: "deep", key, keys });
      }
    }`;
    const rootC = runFixture(twoBranchSource, "parent-fail-then-unmatched");
    const locC = { storageRootRunId: rootC.input.runId, kind: "child" } as const;
    const fastFail = runFixture(simple, "fast", rootC.input.projectRoot, locC);
    fastFail.settle("failed");
    const unmatched = runFixture(simple, "other", rootC.input.projectRoot, locC);
    unmatched.settle("completed");
    rootC.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="k1" runId=${fastFail.input.runId} childScriptSha256=${fastFail.scriptIdentity.scriptSha256}`,
    });
    rootC.log("log", {
      source: "runtime",
      message: `[workflow:child-start] key="k2" runId=${unmatched.input.runId} childScriptSha256=${unmatched.scriptIdentity.scriptSha256}`,
    });
    rootC.settle("failed");
    const evC = readViewerEvidence(rootC.input);
    const invC = flattenGraph(evC.graph.nodes).filter((n) => n.kind === "invokeWorkflow");
    const fastNode = invC.find((n) => n.child === "fast")!;
    const deepNode = invC.find((n) => n.child === "deep")!;
    expect(fastNode.status).toBe("failed");
    expect(fastNode.badge).toBe("2 children · 1 failed");
    expect(deepNode.status).toBe("unavailable");
    expect(deepNode.badge).toBe("unavailable");
    expect(evC.authorizedRunIds.has(fastFail.input.runId)).toBe(true);
    expect(evC.authorizedRunIds.has(unmatched.input.runId)).toBe(false);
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
