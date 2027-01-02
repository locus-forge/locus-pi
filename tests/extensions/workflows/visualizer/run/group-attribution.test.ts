import { afterEach, expect, it } from "vitest";
import { projectWorkflowRun } from "../../../../../extensions/workflows/visualizer/index.js";
import { flattenGraph } from "../../../../../extensions/workflows/visualizer/graph.js";
import { roots, runFixture } from "../fixtures.js";

afterEach(roots.cleanup);

it("scopes duplicate-label agent matching to uniquely correlated groups and falls back to observed calls when ambiguous", () => {
  const groupStatuses = (state: ReturnType<typeof projectWorkflowRun>, kind: "parallel" | "pipeline") =>
    flattenGraph(state.graph.nodes)
      .filter((n) => n.kind === kind)
      .map((n) => n.status ?? "");
  const runCase = (
    name: string,
    source: string,
    opts: {
      groupKind: "parallel" | "pipeline";
      groupKeys?: readonly string[];
      label: string;
      title: string;
      expectedActive: [string, string];
      expectedFailed: [string, string];
      expectObserved: boolean;
    },
  ) => {
    const run = runFixture(source, name);
    run.log("group_start", {
      groupId: "g2",
      groupKind: opts.groupKind,
      groupTotal: 1,
      ...(opts.groupKeys ? { groupKeys: opts.groupKeys } : {}),
    });
    run.log("agent_start", {
      callId: "c1",
      label: opts.label,
      title: opts.title,
      groupId: "g2",
      groupKind: opts.groupKind,
      slotKey: opts.label,
    });
    const active = projectWorkflowRun(run.input);
    expect(groupStatuses(active, opts.groupKind)).toEqual(opts.expectedActive);
    if (opts.groupKind === "parallel") {
      expect(active.runOverview!.bars.filter((b) => b.role === "fork").map((b) => b.status ?? "")).toEqual(
        opts.expectedActive,
      );
    } else {
      expect(active.runOverview!.frames.filter((f) => f.kind === "pipeline").map((f) => f.status ?? "")).toEqual(
        opts.expectedActive,
      );
    }
    const activeCall = active.calls[0]!;
    const activeNodes = flattenGraph(active.graph.nodes);
    const groups = activeNodes.filter((n) => n.kind === opts.groupKind);
    const firstAgents = flattenGraph(groups[0]!.lanes.flat()).filter((n) => n.kind === "agent");
    const secondAgents = flattenGraph(groups[1]!.lanes.flat()).filter((n) => n.kind === "agent");
    expect(firstAgents.every((a) => a.status === undefined)).toBe(true);
    if (opts.expectObserved) {
      expect(activeCall.nodeId).toBe("observed-0");
      expect(activeNodes.find((n) => n.id === "observed-0")).toMatchObject({
        badge: "Recorded call · source unknown",
        status: "running",
      });
      expect(secondAgents.every((a) => a.status === undefined)).toBe(true);
    } else {
      expect(activeCall.nodeId).toBe(secondAgents[0]!.id);
      expect(secondAgents[0]!.status).toBe("running");
    }

    run.log("agent_end", {
      callId: "c1",
      label: opts.label,
      title: opts.title,
      groupId: "g2",
      groupKind: opts.groupKind,
      slotKey: opts.label,
      status: "failed",
    });
    run.log("group_end", {
      groupId: "g2",
      groupKind: opts.groupKind,
      groupTotal: 1,
      groupCompleted: 0,
      groupFailed: 1,
      status: "failed",
    });
    run.settle("failed");
    const failed = projectWorkflowRun(run.input);
    expect(groupStatuses(failed, opts.groupKind)).toEqual(opts.expectedFailed);
    if (opts.groupKind === "parallel") {
      expect(failed.runOverview!.bars.filter((b) => b.role === "fork").map((b) => b.status ?? "")).toEqual(
        opts.expectedFailed,
      );
    } else {
      expect(failed.runOverview!.frames.filter((f) => f.kind === "pipeline").map((f) => f.status ?? "")).toEqual(
        opts.expectedFailed,
      );
    }
    const failedNodes = flattenGraph(failed.graph.nodes);
    const failedGroups = failedNodes.filter((n) => n.kind === opts.groupKind);
    expect(flattenGraph(failedGroups[0]!.lanes.flat()).every((n) => n.status === undefined)).toBe(true);
    if (opts.expectObserved) {
      expect(failed.calls[0]!.nodeId).toBe("observed-0");
      expect(failedNodes.find((n) => n.id === "observed-0")?.status).toBe("failed");
    } else {
      const targetAgent = flattenGraph(failedGroups[1]!.lanes.flat()).find((n) => n.kind === "agent")!;
      expect(failed.calls[0]!.nodeId).toBe(targetAgent.id);
      expect(targetAgent.status).toBe("failed");
    }
  };

  // 1. Distinct labels + distinct group keys
  runCase(
    "group-distinct-keyed",
    `export default async function run(dsl, flag) {
      if (flag) await dsl.parallel([() => dsl.agent("first", { label: "first", title: "First" })], { keys: ["first"] });
      await dsl.parallel([() => dsl.agent("second", { label: "second", title: "Second" })], { keys: ["second"] });
    }`,
    {
      groupKind: "parallel",
      groupKeys: ["second"],
      label: "second",
      title: "Second",
      expectedActive: ["", "running"],
      expectedFailed: ["", "failed"],
      expectObserved: false,
    },
  );

  // 2. Identical labels & titles + distinct group keys
  runCase(
    "group-dup-keyed",
    `export default async function run(dsl, flag) {
      if (flag) await dsl.parallel([() => dsl.agent("a", { label: "check", title: "Check" })], { keys: ["first"] });
      await dsl.parallel([() => dsl.agent("b", { label: "check", title: "Check" })], { keys: ["second"] });
    }`,
    {
      groupKind: "parallel",
      groupKeys: ["second"],
      label: "check",
      title: "Check",
      expectedActive: ["", "running"],
      expectedFailed: ["", "failed"],
      expectObserved: false,
    },
  );

  // 3. Identical labels & titles + no group keys (parallel)
  runCase(
    "group-dup-unkeyed-parallel",
    `export default async function run(dsl, flag) {
      if (flag) await dsl.parallel([() => dsl.agent("a", { label: "check", title: "Check" })]);
      await dsl.parallel([() => dsl.agent("b", { label: "check", title: "Check" })]);
    }`,
    {
      groupKind: "parallel",
      label: "check",
      title: "Check",
      expectedActive: ["", ""],
      expectedFailed: ["", ""],
      expectObserved: true,
    },
  );

  // 4. Identical labels & titles + unkeyed pipeline
  runCase(
    "group-dup-unkeyed-pipeline",
    `export default async function run(dsl, flag) {
      if (flag) await dsl.pipeline(["a"], (item) => dsl.agent(item, { label: "check", title: "Check" }));
      await dsl.pipeline(["b"], (item) => dsl.agent(item, { label: "check", title: "Check" }));
    }`,
    {
      groupKind: "pipeline",
      label: "check",
      title: "Check",
      expectedActive: ["", ""],
      expectedFailed: ["", ""],
      expectObserved: true,
    },
  );
});

it("keeps an unrelated concurrent call outside a group that skipped its matching label", () => {
  const run = runFixture(`export default async function run(dsl) {
    dsl.phase("gate");
    dsl.parallel([async () => {
      if (dsl.items().length > 0) await dsl.agent("skipped", { label: "check", title: "Distinct" });
      return true;
    }], { keys: ["first"] });
    await dsl.agent("actual", { label: "check", title: "Check" });
  }`);
  const group = { groupId: "g1", groupKind: "parallel", groupTotal: 1 };
  const call = { callId: "outside", label: "check", title: "Check" };
  run.log("phase", { phase: "gate" });
  run.log("group_start", { ...group, groupKeys: ["first"] });
  run.log("agent_start", call);
  run.log("group_end", { ...group, groupCompleted: 1, groupFailed: 0, status: "completed" });

  function checkAttribution(expected: string) {
    const state = projectWorkflowRun(run.input);
    const nodes = flattenGraph(state.graph.nodes);
    expect(nodes.find((n) => n.kind === "parallel")?.status).toBe("completed");
    const agents = nodes.filter((n) => n.kind === "agent");
    expect(agents.map((n) => [n.title, n.status])).toEqual([
      ["Distinct", undefined],
      ["Check", expected],
    ]);
    expect(state.calls[0]?.nodeId).toBe(agents[1]!.id);
  }
  checkAttribution("running");
  run.log("agent_end", { ...call, status: "failed" });
  run.settle("failed");
  checkAttribution("failed");
});

it("aggregates mapped parallel branch failures by severity while preserving sequential loop retry semantics", () => {
  const mappedParallelSource = `export default async function run(dsl) {
    await dsl.parallel(["a", "b"].map((item) => () => dsl.agent(item, { label: "worker", title: "Worker" })));
  }`;

  // 1. Mapped parallel: iter 1 fails, iter 2 completes -> node.status must be failed (never green!).
  const failedFirst = runFixture(mappedParallelSource, "mapped-par-fail-first");
  failedFirst.log("group_start", { groupId: "g1", groupKind: "parallel", groupTotal: 2 });
  failedFirst.log("agent_start", {
    callId: "c1",
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    slotKey: "w1",
  });
  failedFirst.log("agent_start", {
    callId: "c2",
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    slotKey: "w2",
  });
  failedFirst.log("agent_end", {
    callId: "c1",
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    slotKey: "w1",
    status: "failed",
  });
  // While iter 2 is still running, severity priority keeps the node running.
  const midState = projectWorkflowRun(failedFirst.input);
  const midWorker = flattenGraph(midState.graph.nodes).find((n) => n.kind === "agent")!;
  expect(midWorker.status).toBe("running");

  failedFirst.log("agent_end", {
    callId: "c2",
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    slotKey: "w2",
    status: "completed",
  });
  failedFirst.log("group_end", {
    groupId: "g1",
    groupKind: "parallel",
    groupTotal: 2,
    groupCompleted: 1,
    groupFailed: 1,
    status: "failed",
  });
  failedFirst.settle("failed");
  const doneState = projectWorkflowRun(failedFirst.input);
  const doneWorker = flattenGraph(doneState.graph.nodes).find((n) => n.kind === "agent")!;
  expect(doneWorker.status).toBe("failed");

  // 2. Severity priority order across parallel siblings: running > queued > failed > blocked > unavailable > cancelled > completed > replayed.
  const checkSeverity = (name: string, statuses: string[], expected: string) => {
    const run = runFixture(mappedParallelSource, name);
    run.log("group_start", { groupId: "g1", groupKind: "parallel", groupTotal: statuses.length });
    for (const [i, st] of statuses.entries()) {
      const id = `c${i + 1}`;
      if (st === "queued") {
        run.log("agent_queued", { callId: id, label: "worker", groupId: "g1", groupKind: "parallel", slotKey: id });
      } else if (st === "running") {
        run.log("agent_start", { callId: id, label: "worker", groupId: "g1", groupKind: "parallel", slotKey: id });
      } else if (st === "unavailable") {
        run.log("agent_start", { callId: id, label: "worker", groupId: "g1", groupKind: "parallel", slotKey: id });
      } else if (st === "replayed") {
        run.log("agent_end", {
          callId: id,
          label: "worker",
          groupId: "g1",
          groupKind: "parallel",
          slotKey: id,
          status: "completed",
          replayed: true,
        });
      } else {
        run.log("agent_start", { callId: id, label: "worker", groupId: "g1", groupKind: "parallel", slotKey: id });
        run.log("agent_end", {
          callId: id,
          label: "worker",
          groupId: "g1",
          groupKind: "parallel",
          slotKey: id,
          status: st,
        });
      }
    }
    if (!statuses.includes("running") && !statuses.includes("queued")) run.settle("failed");
    const state = projectWorkflowRun(run.input);
    expect(flattenGraph(state.graph.nodes).find((n) => n.kind === "agent")?.status).toBe(expected);
  };
  checkSeverity("sev-run-vs-q", ["queued", "running", "failed"], "running");
  checkSeverity("sev-fail-vs-blocked", ["blocked", "failed", "completed"], "failed");
  checkSeverity("sev-blocked-vs-unavail", ["unavailable", "blocked", "completed"], "blocked");
  checkSeverity("sev-fail-vs-unavail", ["unavailable", "failed", "completed"], "failed");
  checkSeverity("sev-unavail-vs-cancel", ["cancelled", "unavailable", "completed"], "unavailable");
  checkSeverity("sev-cancel-vs-ok", ["cancelled", "completed"], "cancelled");
  checkSeverity("sev-ok-vs-replay", ["replayed", "completed"], "completed");
  checkSeverity("sev-all-replay", ["replayed", "replayed"], "replayed");

  // 3. Repeated parallel batches inside a loop: latest batch determines status (round 1 fail -> round 2 all ok => completed).
  const loopParallelSource = `export default async function run(dsl) {
    for (let r = 1; r <= 2; r += 1) {
      await dsl.parallel(["a", "b"].map((item) => () => dsl.agent(item, { label: "worker", title: "Worker" })));
    }
  }`;
  const loopPar = runFixture(loopParallelSource, "loop-mapped-par");
  loopPar.log("group_start", { groupId: "g1", groupKind: "parallel", groupTotal: 2 });
  loopPar.log("agent_start", { callId: "r1-1", label: "worker", groupId: "g1", groupKind: "parallel", slotKey: "w1" });
  loopPar.log("agent_end", {
    callId: "r1-1",
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    slotKey: "w1",
    status: "failed",
  });
  loopPar.log("agent_start", { callId: "r1-2", label: "worker", groupId: "g1", groupKind: "parallel", slotKey: "w2" });
  loopPar.log("agent_end", {
    callId: "r1-2",
    label: "worker",
    groupId: "g1",
    groupKind: "parallel",
    slotKey: "w2",
    status: "completed",
  });
  loopPar.log("group_end", {
    groupId: "g1",
    groupKind: "parallel",
    groupTotal: 2,
    groupCompleted: 1,
    groupFailed: 1,
    status: "failed",
  });
  loopPar.log("group_start", { groupId: "g2", groupKind: "parallel", groupTotal: 2 });
  for (const id of ["r2-1", "r2-2"]) {
    loopPar.log("agent_start", { callId: id, label: "worker", groupId: "g2", groupKind: "parallel", slotKey: id });
    loopPar.log("agent_end", {
      callId: id,
      label: "worker",
      groupId: "g2",
      groupKind: "parallel",
      slotKey: id,
      status: "completed",
    });
  }
  loopPar.log("group_end", {
    groupId: "g2",
    groupKind: "parallel",
    groupTotal: 2,
    groupCompleted: 2,
    groupFailed: 0,
    status: "completed",
  });
  loopPar.settle("completed");
  expect(flattenGraph(projectWorkflowRun(loopPar.input).graph.nodes).find((n) => n.kind === "agent")?.status).toBe(
    "completed",
  );

  // 4. Ordinary sequential loop retry: round 1 fails, round 2 completes -> still completed!
  const seqLoopSource = `export default async function run(dsl) {
    for (let r = 1; r <= 2; r += 1) {
      await dsl.agent("retry", { label: "worker", title: "Worker" });
    }
  }`;
  const seqLoop = runFixture(seqLoopSource, "seq-loop-retry");
  seqLoop.log("agent_start", { callId: "s1", label: "worker", slotKey: "worker" });
  seqLoop.log("agent_end", { callId: "s1", label: "worker", slotKey: "worker", status: "failed", round: 1 });
  seqLoop.log("agent_start", { callId: "s2", label: "worker", slotKey: "worker" });
  seqLoop.log("agent_end", { callId: "s2", label: "worker", slotKey: "worker", status: "completed", round: 2 });
  seqLoop.settle("completed");
  expect(flattenGraph(projectWorkflowRun(seqLoop.input).graph.nodes).find((n) => n.kind === "agent")?.status).toBe(
    "completed",
  );
});
