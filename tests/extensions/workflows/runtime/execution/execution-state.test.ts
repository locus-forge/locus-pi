import { describe, expect, it } from "vitest";
import {
  DEFAULT_WORKFLOW_CONCURRENCY,
  resolveWorkflowBudget,
} from "../../../../../extensions/workflows/runtime/dsl/budget.js";
import {
  WorkflowInvocationCapError,
  WorkflowRunDeadlineError,
  createWorkflowSharedExecutionState,
} from "../../../../../extensions/workflows/runtime/dsl/execution-state.js";
import {
  createWorkflowRuntime,
  type WorkflowAgentResult,
} from "../../../../../extensions/workflows/runtime/workflow-runtime.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("the run's one execution state", () => {
  it("queues past the width, releases in order, and reports the executing peak", async () => {
    const state = createWorkflowSharedExecutionState({ maxConcurrentAgents: 2 });
    const gates = Array.from({ length: 4 }, deferred);
    const entered: number[] = [];
    const jobs = gates.map((gate, index) =>
      state.createInvocation("fresh").run(async () => {
        entered.push(index);
        await gate.promise;
      }),
    );
    await Promise.resolve();
    expect(entered).toEqual([0, 1]);
    expect(state.invocationCounts()).toEqual({ fresh: 2, replayed: 0 });
    expect(state.peakAgentConcurrency()).toBe(2);
    gates[0]!.resolve();
    await jobs[0];
    gates[1]!.resolve();
    await jobs[1];
    expect(entered).toEqual([0, 1, 2, 3]);
    gates[2]!.resolve();
    gates[3]!.resolve();
    await Promise.all(jobs);
    expect(state.activeAgentConcurrency()).toBe(0);
    expect(state.peakAgentConcurrency()).toBe(2);
  });

  it("defaults the width and refuses a width below one", () => {
    expect(createWorkflowSharedExecutionState({}).concurrency).toBe(DEFAULT_WORKFLOW_CONCURRENCY);
    expect(() => createWorkflowSharedExecutionState({ maxConcurrentAgents: 0 })).toThrow(
      "maxConcurrentAgents must be a positive integer when provided",
    );
  });

  it("does not charge or start an invocation whose deadline passed in the queue", async () => {
    let now = 1_000;
    const state = createWorkflowSharedExecutionState({ maxConcurrentAgents: 1, runtimeMs: 50, nowMs: () => now });
    const gate = deferred();
    const first = state.createInvocation("fresh").run(async () => gate.promise);
    let started = false;
    const second = state.createInvocation("fresh").run(async () => {
      started = true;
    });
    const refusal = expect(second).rejects.toBeInstanceOf(WorkflowRunDeadlineError);
    await Promise.resolve();
    now += 500;
    gate.resolve();
    await first;
    await refusal;
    expect(started).toBe(false);
    expect(state.invocationCounts()).toEqual({ fresh: 1, replayed: 0 });
    expect(state.activeAgentConcurrency()).toBe(0);
  });

  it("charges fresh launches while replay allocates evidence identity without work", async () => {
    const state = createWorkflowSharedExecutionState({ maxTotalAgentInvocations: 2 });
    expect(state.createInvocation("replayed").identity.sequence).toBe(1);
    const first = state.createInvocation("fresh");
    expect(first.identity.sequence).toBe(2);
    await first.run(async () => undefined);
    await state.createInvocation("fresh").run(async () => undefined);
    expect(state.invocationCounts()).toEqual({ fresh: 2, replayed: 1 });
    expect(state.remainingAgentInvocations()).toBe(0);
    await expect(state.createInvocation("fresh").run(async () => undefined)).rejects.toBeInstanceOf(
      WorkflowInvocationCapError,
    );
    expect(state.createInvocation("replayed").identity.sequence).toBe(5);
  });

  it("allows 10,000 fresh headless launches and refuses launch 10,001", async () => {
    const budget = resolveWorkflowBudget(undefined, true).budget;
    const state = createWorkflowSharedExecutionState({ maxTotalAgentInvocations: budget.totalAgents! });
    for (let i = 0; i < 10_000; i++) {
      state.createInvocation("replayed");
      await state.createInvocation("fresh").run(async () => undefined);
    }
    await expect(state.createInvocation("fresh").run(async () => undefined)).rejects.toBeInstanceOf(
      WorkflowInvocationCapError,
    );
    expect(state.invocationCounts()).toEqual({ fresh: 10_000, replayed: 10_000 });
    expect(state.createInvocation("replayed").identity.sequence).toBe(20_002);
  });

  it("leaves both stop axes unbounded when nobody declared them", () => {
    const state = createWorkflowSharedExecutionState({});
    expect(state.maxTotalAgentInvocations).toBeUndefined();
    expect(state.runtimeMs).toBeUndefined();
    expect(state.remainingAgentInvocations()).toBeUndefined();
    expect(() => state.assertDeadline()).not.toThrow();
  });
});

const completed = (): WorkflowAgentResult => ({
  ok: true,
  status: "completed",
  summary: "done",
  text: "answer",
  diagnostics: [],
});

describe("workflow physical admission through the shared owner", () => {
  it("does not charge queued work before its runner starts", async () => {
    const sharedExecution = createWorkflowSharedExecutionState({ maxConcurrentAgents: 1 });
    const entered = deferred();
    const finish = deferred();
    let launches = 0;
    const { dsl, getJournal } = createWorkflowRuntime({
      runId: "queued-charge",
      sharedExecution,
      agentRunner: async () => {
        launches++;
        entered.resolve();
        await finish.promise;
        return completed();
      },
    });
    const first = dsl.agent("first");
    const second = dsl.agent("second");
    await entered.promise;
    const countsWhileQueued = sharedExecution.invocationCounts();
    finish.resolve();
    await Promise.all([first, second]);
    expect(countsWhileQueued).toEqual({ fresh: 1, replayed: 0 });
    expect(launches).toBe(2);
    expect(sharedExecution.invocationCounts().fresh).toBe(2);
    expect(
      getJournal()
        .filter((line) => line.kind === "agent_start")
        .map((line) => line.callId),
    ).toEqual(["call-0001", "call-0002"]);
  });

  it("keeps a deadline-refused queued attempt's identity without charging it", async () => {
    let now = 0;
    const sharedExecution = createWorkflowSharedExecutionState({
      maxConcurrentAgents: 1,
      runtimeMs: 10,
      nowMs: () => now,
    });
    const entered = deferred();
    const finish = deferred();
    let launches = 0;
    const { dsl, getJournal } = createWorkflowRuntime({
      runId: "queued-deadline",
      sharedExecution,
      agentRunner: async () => {
        launches++;
        entered.resolve();
        await finish.promise;
        return completed();
      },
    });
    const first = dsl.agent("first");
    const second = dsl.agent("second");
    const results = Promise.allSettled([first, second]);
    await entered.promise;
    now = 11;
    finish.resolve();
    expect((await results).map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(launches).toBe(1);
    expect(sharedExecution.invocationCounts()).toEqual({ fresh: 1, replayed: 0 });
    expect(getJournal()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "agent_queued", callId: "call-0002" }),
        expect.objectContaining({ kind: "error", callId: "call-0002" }),
        expect.objectContaining({ kind: "log", message: expect.stringContaining("stopped by budget runtimeMs") }),
      ]),
    );
  });

  it("cancels queued work without starting a child or losing terminal evidence", async () => {
    const controller = new AbortController();
    const sharedExecution = createWorkflowSharedExecutionState({
      maxConcurrentAgents: 1,
      ...{ signal: controller.signal },
    });
    const entered = deferred();
    const finish = deferred();
    let launches = 0;
    const { dsl, getJournal } = createWorkflowRuntime({
      runId: "queued-cancel",
      sharedExecution,
      agentRunner: async () => {
        launches++;
        entered.resolve();
        await finish.promise;
        return completed();
      },
    });
    const results = Promise.allSettled([dsl.agent("first"), dsl.agent("second")]);
    await entered.promise;
    controller.abort(new Error("root cancelled"));
    finish.resolve();
    expect((await results).map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(launches).toBe(1);
    expect(sharedExecution.invocationCounts().fresh).toBe(1);
    expect(getJournal()).toContainEqual(
      expect.objectContaining({ kind: "error", callId: "call-0002", message: "root cancelled" }),
    );
  });
});

describe("direct runtime fallback owner cancellation", () => {
  it("refuses pre-aborted work without an explicitly supplied shared owner", async () => {
    const controller = new AbortController();
    controller.abort(new Error("embedding cancelled"));
    let launches = 0;
    const { dsl } = createWorkflowRuntime({
      runId: "fallback-pre-aborted",
      signal: controller.signal,
      agentRunner: async () => {
        launches++;
        return completed();
      },
    });
    await expect(dsl.agent("must not start")).rejects.toThrow("embedding cancelled");
    expect(launches).toBe(0);
  });

  it("cancels queued direct calls through the runtime signal", async () => {
    const controller = new AbortController();
    const entered = deferred();
    const finish = deferred();
    let launches = 0;
    const { dsl, getJournal } = createWorkflowRuntime({
      runId: "fallback-queued-cancel",
      signal: controller.signal,
      maxConcurrentAgents: 1,
      agentRunner: async () => {
        launches++;
        entered.resolve();
        await finish.promise;
        return completed();
      },
    });
    const results = Promise.allSettled([dsl.agent("first"), dsl.agent("second")]);
    await entered.promise;
    controller.abort(new Error("embedding cancelled"));
    finish.resolve();
    expect((await results).map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(launches).toBe(1);
    expect(getJournal()).toContainEqual(
      expect.objectContaining({ kind: "error", callId: "call-0002", message: "embedding cancelled" }),
    );
  });
});
