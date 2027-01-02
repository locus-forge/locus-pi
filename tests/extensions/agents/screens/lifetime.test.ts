import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentLiveStore,
  type AgentLiveExecutionHandle,
} from "../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import { type SdkAgentSessionLike } from "../../../../extensions/_shared/agent-runtime/agent-sdk-host.js";
import { retainAgentSession } from "../../../../extensions/_shared/agent-runtime/session/lifetime.js";
import { AgentSessionState } from "../../../../extensions/_shared/agent-runtime/session/state.js";
import { driveChildTurn } from "../../../../extensions/_shared/agent-runtime/session/turn-driver.js";
import { type ExtensionCommandContext } from "../../../../extensions/_shared/host/pi-api.js";
import agents from "../../../../extensions/agents/index.js";
import { createHarness } from "../../../test-harness.js";

afterEach(async () => {
  await agentLiveStore.shutdownAgents();
  agentLiveStore.reset();
});

describe("flat agent lifetime", () => {
  it("keeps the same execution through repeated idle turns and disposes only on exit", async () => {
    const execution = agentLiveStore.beginExecution({ id: "a", label: "A" });
    const session = { dispose: vi.fn(), getLastAssistantText: () => "answer" };
    const run = vi.fn(async () => {});
    retainAgentSession(execution, session, run);
    expect(await agentLiveStore.sendInputForExecution(execution, "first")).toEqual({ ok: true });
    expect(await agentLiveStore.sendInputForExecution(execution, "second")).toEqual({ ok: true });
    expect(run).toHaveBeenCalledTimes(2);
    expect(agentLiveStore.captureExecutionAuthority("a")).toBe(execution);
    expect(session.dispose).not.toHaveBeenCalled();
    await agentLiveStore.exitAgent("a");
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(agentLiveStore.rows.has("a")).toBe(false);
  });

  it("cancels one turn but keeps the agent available; exit never cascades to creator peers", async () => {
    const a = agentLiveStore.beginExecution({ id: "a", label: "A" });
    const b = agentLiveStore.beginExecution({ id: "b", label: "B", parentRowId: "a" });
    const disposeA = vi.fn(),
      disposeB = vi.fn();
    retainAgentSession(a, { dispose: disposeA, getLastAssistantText: () => "" }, async (_text, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    retainAgentSession(b, { dispose: disposeB, getLastAssistantText: () => "" }, async () => {});
    const pending = agentLiveStore.sendInputForExecution(a, "slow");
    expect(agentLiveStore.cancel("a")).toBe(true);
    await pending;
    expect(agentLiveStore.canSendInputForExecution(a)).toBe(true);
    expect(disposeA).not.toHaveBeenCalled();
    await agentLiveStore.exitAgent("a");
    expect(agentLiveStore.rows.has("b")).toBe(true);
    expect(disposeB).not.toHaveBeenCalled();
    await agentLiveStore.shutdownAgents();
    expect(disposeB).toHaveBeenCalledOnce();
  });
});

it("retires a superseded idle workflow round without cancelling an active peer", async () => {
  const first = agentLiveStore.beginExecution({ id: "workflow-agent:run:slot", label: "A" });
  const dispose = vi.fn();
  retainAgentSession(first, { dispose, getLastAssistantText: () => "done" }, async () => {});
  agentLiveStore.patchExecution(first, { status: "done" });
  const second = agentLiveStore.beginExecution({ id: "workflow-agent:run:slot", label: "A", round: 2 });
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  expect(agentLiveStore.captureExecutionAuthority("workflow-agent:run:slot")).toBe(second);
  expect(agentLiveStore.rowForExecution(second)?.status).toBe("queued");
});

it("does not pollute a replacement execution's errors[] when the superseded execution's exit fails late (L-2b)", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let failExit!: (error: Error) => void;
    const first = agentLiveStore.beginExecution({ id: "workflow-agent:run:slot-err", label: "A" });
    agentLiveStore.registerInputForExecution(first, async () => {});
    agentLiveStore.registerAgentLifetime(
      first,
      () =>
        new Promise<void>((_resolve, reject) => {
          failExit = reject;
        }),
    );
    agentLiveStore.patchExecution(first, { status: "done" });

    const second = agentLiveStore.beginExecution({ id: "workflow-agent:run:slot-err", label: "A", round: 2 });
    expect(agentLiveStore.captureExecutionAuthority("workflow-agent:run:slot-err")).toBe(second);

    await vi.waitFor(() => expect(failExit).toBeTypeOf("function"));
    failExit(new Error("late teardown failure"));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(agentLiveStore.rowForExecution(second)?.errors).toEqual([]);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

it("main exit aborts streaming main and joins main plus child before host shutdown", async () => {
  const h = createHarness();
  const ctx = h.ctx as ExtensionCommandContext;
  ctx.isIdle = () => false;
  const abort = vi.fn();
  ctx.abort = abort;
  let mainDone = () => {},
    childDone = () => {};
  ctx.waitForIdle = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        mainDone = resolve;
      }),
  );
  const shutdown = vi.fn();
  ctx.shutdown = shutdown;
  agents(h.pi);
  const execution = agentLiveStore.beginExecution({ id: "shutdown-child", label: "child" });
  const exit = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        childDone = resolve;
      }),
  );
  agentLiveStore.registerAgentLifetime(execution, exit);
  const pending = h.commands.get("exit")!.handler("", ctx);
  await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce());
  expect(abort).toHaveBeenCalledOnce();
  expect(ctx.waitForIdle).toHaveBeenCalledOnce();
  expect(shutdown).not.toHaveBeenCalled();
  childDone();
  await Promise.resolve();
  expect(shutdown).not.toHaveBeenCalled();
  mainDone();
  await pending;
  expect(shutdown).toHaveBeenCalledOnce();
});

describe("agent shutdown ownership", () => {
  it("global shutdown and repeated exit join an in-flight child exit", async () => {
    const state = new AgentSessionState<object>();
    const execution = {};
    let finish = () => {};
    const exit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    state.registerLifetime(execution, exit);
    const first = state.exit(execution);
    expect(state.exit(execution)).toBe(first);
    const settled = vi.fn();
    const shutdown = state.shutdown().then(settled);
    await Promise.resolve();
    expect(exit).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    finish();
    await Promise.all([first, shutdown]);
    expect(settled).toHaveBeenCalledOnce();
  });
});

describe("failure cleanup", () => {
  it("waits for every agent even when one exit rejects", async () => {
    const state = new AgentSessionState<object>();
    const a = {},
      b = {};
    let finish = () => {};
    state.registerLifetime(a, async () => {
      throw new Error("failed turn");
    });
    state.registerLifetime(
      b,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const outcome = state.shutdown().catch((error: unknown) => error);
    await Promise.resolve();
    finish();
    expect(await outcome).toBeInstanceOf(AggregateError);
    await expect(state.shutdown()).resolves.toBeUndefined();
  });
});

it("never dispatches an already-cancelled turn", async () => {
  const prompt = vi.fn();
  const session = { prompt } as unknown as SdkAgentSessionLike;
  const controller = new AbortController();
  controller.abort();
  expect(
    await driveChildTurn(
      session,
      "must not run",
      controller.signal,
      undefined,
      undefined,
      {} as AgentLiveExecutionHandle,
    ),
  ).toMatchObject({ settlement: "aborted", promptAccepted: false });
  expect(prompt).not.toHaveBeenCalled();
});
