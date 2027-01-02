import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerWorkflowCommands } from "../../../../extensions/workflows/command/command-router.js";
import workflows from "../../../../extensions/workflows/index.js";
import type { WorkflowCommandLauncher } from "../../../../extensions/workflows/launch/workflow-command-launcher.js";
import type { WorkflowHandoffPumpResult } from "../../../../extensions/workflows/operator/operator-handoff-controller.js";
import * as runner from "../../../../extensions/workflows/runtime/workflow-runner.js";
import { setOperatorStatus } from "../../../../extensions/_shared/operator/operator-status.js";
import { writeNativeHandoffRun } from "../../../fixtures/workflow-persisted-run.js";
import { createHarness, emit, type Harness } from "../../../test-harness.js";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "workflow-continue-oneshot-"));
  roots.push(root);
  return root;
}

function projectWithHandoff(runId: string): string {
  const root = makeRoot();
  writeNativeHandoffRun(root, runId);
  return root;
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flushBackground(): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) await Promise.resolve();
}

function completedResult(runId: string): runner.RunWorkflowScriptResult {
  return {
    runId,
    runDir: `/tmp/${runId}`,
    ok: true,
    result: { summary: "continued" },
    disposition: { status: "completed" },
    journal: [],
    resultPersistence: { ok: true, path: `/tmp/${runId}/result.json` },
  };
}

function registerContinueRouter(
  mode: "print" | "json" | "tui",
  hasUI: boolean,
  pumpResult: WorkflowHandoffPumpResult,
  awaitActive: () => Promise<void>,
): { harness: Harness; awaitActiveSpy: ReturnType<typeof vi.fn<() => Promise<void>>> } {
  const root = makeRoot();
  const harness = createHarness(root, { mode });
  harness.ctx.hasUI = hasUI;
  const awaitActiveSpy = vi.fn<() => Promise<void>>(awaitActive);
  const commandLauncher = {
    awaitActive: awaitActiveSpy,
    currentLease: () => undefined,
    isCurrent: () => true,
    hasActiveCommandRun: () => false,
    hasActiveRun: () => false,
    startSession: () => {
      throw new Error("unused");
    },
    launch: () => {
      throw new Error("unused");
    },
    attach: () => {
      throw new Error("unused");
    },
    unsettled: () => [],
    stop: () => {
      throw new Error("unused");
    },
    shutdown: async () => {},
  } as unknown as WorkflowCommandLauncher;
  registerWorkflowCommands(harness.pi, {
    commandLauncher,
    pumpCurrentHandoffs: async () => pumpResult,
    rememberCompletionContext: () => {},
    completionContext: () => ({ projectRoot: root, workingDirectory: root }),
    actionableRunIds: () => [],
    rememberCatalogLaunchSelection: () => {},
  });
  return { harness, awaitActiveSpy };
}

describe("/workflows continue one-shot await behavior", () => {
  it.each([
    ["print", "--answer Last commit", "Last commit"],
    ["json", "--answer Last commit", "Last commit"],
    ["print", "--decline", "The operator declined to answer this workflow's questions."],
    ["json", "--decline", "The operator declined to answer this workflow's questions."],
  ] as const)(
    "awaits active continuation in one-shot %s mode (%s) before session_shutdown can cancel it",
    async (mode, flags, expectedInputSubstring) => {
      const sourceRunId = `20260725-140000-${mode}-${flags === "--decline" ? "decline" : "answer"}`;
      const childRunId = `20260725-140100-${mode}-child`;
      const root = projectWithHandoff(sourceRunId);
      const harness = createHarness(root, {
        sessionId: `handoff-oneshot-${mode}-${Date.now()}`,
        mode,
      });
      harness.ctx.hasUI = false;
      const gate = deferred<void>();
      const requests: runner.RunWorkflowScriptOptions[] = [];
      let observedResult: runner.RunWorkflowScriptResult | undefined;
      const runScript = vi.spyOn(runner, "runWorkflowScript").mockImplementation(async (request) => {
        requests.push(request);
        request.onRunStart?.({ runId: childRunId, runDir: `/tmp/${childRunId}` });
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) {
            resolve();
            return;
          }
          const onAbort = (): void => resolve();
          request.signal?.addEventListener("abort", onAbort, { once: true });
          void gate.promise.then(() => {
            request.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        const result: runner.RunWorkflowScriptResult = request.signal?.aborted
          ? {
              runId: childRunId,
              runDir: `/tmp/${childRunId}`,
              ok: false,
              result: undefined,
              error: "Workflow launch cancelled before execution.",
              disposition: { status: "cancelled", reason: "session_shutdown" },
              journal: [],
              resultPersistence: { ok: true, path: `/tmp/${childRunId}/result.json` },
            }
          : completedResult(childRunId);
        observedResult = result;
        return result;
      });
      workflows(harness.pi);
      await emit(harness, "session_start");

      let handlerResolved = false;
      const pending = Promise.resolve(
        harness.commands.get("workflows")!.handler(`continue ${sourceRunId} ${flags}`, harness.ctx),
      ).then(() => {
        handlerResolved = true;
      });

      await vi.waitFor(() => expect(runScript).toHaveBeenCalledTimes(1));
      await flushBackground();
      expect(handlerResolved).toBe(false);

      gate.resolve();
      await pending;
      expect(handlerResolved).toBe(true);

      const receiptBeforeShutdown = harness.sentMessages.find(
        (entry) => entry.message.details?.eventKind === "workflow_end" && entry.message.details?.runId === childRunId,
      );
      expect(receiptBeforeShutdown?.message.details).toMatchObject({
        eventKind: "workflow_end",
        runId: childRunId,
        workflowStatus: "completed",
      });

      await emit(harness, "session_shutdown");

      expect(requests[0]?.continuation?.originRunId).toBe(sourceRunId);
      expect(requests[0]?.input).toContain(expectedInputSubstring);
      expect(requests[0]?.signal?.aborted).toBe(false);
      expect(observedResult).toMatchObject({
        runId: childRunId,
        ok: true,
        disposition: { status: "completed" },
      });
    },
  );

  it("returns without awaiting active continuation in interactive TUI mode", async () => {
    const sourceRunId = "20260725-141000-tui-nonblocking";
    const childRunId = "20260725-141100-tui-child";
    const root = projectWithHandoff(sourceRunId);
    const harness = createHarness(root, {
      sessionId: `handoff-tui-nonblocking-${Date.now()}`,
      mode: "tui",
    });
    harness.ctx.hasUI = true;
    const gate = deferred<void>();
    let observedResult: runner.RunWorkflowScriptResult | undefined;
    const runScript = vi.spyOn(runner, "runWorkflowScript").mockImplementation(async (request) => {
      request.onRunStart?.({ runId: childRunId, runDir: `/tmp/${childRunId}` });
      await gate.promise;
      const result = completedResult(childRunId);
      observedResult = result;
      return result;
    });
    workflows(harness.pi);
    await emit(harness, "session_start");

    try {
      await harness.commands.get("workflows")!.handler(`continue ${sourceRunId} --answer Last commit`, harness.ctx);
      await vi.waitFor(() => expect(runScript).toHaveBeenCalledTimes(1));
      expect(observedResult).toBeUndefined();
    } finally {
      gate.resolve();
      await vi.waitFor(() => expect(observedResult?.ok).toBe(true));
      await emit(harness, "session_shutdown");
    }
  });

  it.each(["print", "json"] as const)(
    "does not call awaitActive in one-shot %s mode for non-started pump results",
    async (mode) => {
      const runId = "20260726-212752-98cc";
      const nonStartedResults: WorkflowHandoffPumpResult[] = [
        { status: "none" },
        { status: "busy" },
        { status: "invalid", message: "Malformed handoff", runId },
        { status: "failed", message: "Launch failed", runId },
        { status: "unavailable", runId },
      ];
      for (const pumpResult of nonStartedResults) {
        const { harness, awaitActiveSpy } = registerContinueRouter(mode, false, pumpResult, async () => {});
        await harness.commands.get("workflows")!.handler(`continue ${runId} --answer yes`, harness.ctx);
        expect(awaitActiveSpy, `${mode}:${pumpResult.status}`).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["print", "json"] as const)(
    "clears the handoff notice before awaiting active continuation in one-shot %s mode",
    async (mode) => {
      const runId = "20260726-212752-98cc";
      const handoffKey = `workflow.handoff.${runId}`;
      const gate = deferred<void>();
      let noticeClearedBeforeAwait = false;
      const { harness, awaitActiveSpy } = registerContinueRouter(
        mode,
        false,
        { status: "started", sourceRunId: runId },
        async () => {
          noticeClearedBeforeAwait = harness.widgetPayloads.get(handoffKey) === undefined;
          await gate.promise;
        },
      );
      setOperatorStatus(harness.ctx, {
        id: handoffKey,
        lane: "blocking",
        priority: 75,
        wide: "awaiting",
        compact: "awaiting",
        narrow: "awaiting",
      });
      harness.ctx.ui.setWidget(handoffKey, ["pending handoff"]);

      let resolved = false;
      const pending = Promise.resolve(
        harness.commands.get("workflows")!.handler(`continue ${runId} --answer yes`, harness.ctx),
      ).then(() => {
        resolved = true;
      });

      await vi.waitFor(() => expect(awaitActiveSpy).toHaveBeenCalledTimes(1));
      expect(noticeClearedBeforeAwait).toBe(true);
      expect(resolved).toBe(false);

      gate.resolve();
      await pending;
      expect(resolved).toBe(true);
    },
  );

  it("does not call awaitActive for started continuation in interactive TUI mode", async () => {
    const runId = "20260726-212752-98cc";
    const { harness, awaitActiveSpy } = registerContinueRouter(
      "tui",
      true,
      { status: "started", sourceRunId: runId },
      async () => {},
    );

    await harness.commands.get("workflows")!.handler(`continue ${runId} --answer yes`, harness.ctx);

    expect(awaitActiveSpy).not.toHaveBeenCalled();
  });
});
