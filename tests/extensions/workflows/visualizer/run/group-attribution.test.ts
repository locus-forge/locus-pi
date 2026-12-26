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
      expect(active.scene.bars.filter((b) => b.role === "fork").map((b) => b.status ?? "")).toEqual(
        opts.expectedActive,
      );
    } else {
      expect(active.scene.frames.filter((f) => f.kind === "pipeline").map((f) => f.status ?? "")).toEqual(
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
      expect(failed.scene.bars.filter((b) => b.role === "fork").map((b) => b.status ?? "")).toEqual(
        opts.expectedFailed,
      );
    } else {
      expect(failed.scene.frames.filter((f) => f.kind === "pipeline").map((f) => f.status ?? "")).toEqual(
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
