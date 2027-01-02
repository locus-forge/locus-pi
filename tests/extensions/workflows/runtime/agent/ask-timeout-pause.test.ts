import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import {
  createPauseableDeadline,
  NODE_TIMER_MAX_DELAY_MS,
} from "../../../../../extensions/_shared/runtime/long-timer.js";
import {
  createAgentSdkSessionExecutor,
  type SdkAgentSessionEventLike,
} from "../../../../../extensions/_shared/agent-runtime/agent-sdk-host.js";
import { createWorkflowAgentRunner } from "../../../../../extensions/workflows/runtime/agent/bridge.js";
import { createWorkflowRuntime } from "../../../../../extensions/workflows/runtime/workflow-runtime.js";
import { createWorkflowArtifactStore } from "../../../../../extensions/workflows/runtime/records/artifacts.js";
import { checkWorkflowSourceText } from "../../../../../extensions/workflows/tool/workflow-source-check-tool.js";
import { createHarness } from "../../../../test-harness.js";
import { choiceHooks } from "../../../../fixtures/workflow-return-acceptance.js";

it.each([
  [150, 300, undefined],
  [500, 250, 80],
] as const)(
  "separates %i ms of active time from a %i ms operator delay",
  async (timeoutMs, delay, operatorWaitTimeoutMs) => {
    const root = mkdtempSync(path.join(tmpdir(), "ask-deadline-"));
    try {
      const h = createHarness(root);
      const runId = "wait";
      const runDir = path.join(root, ".locus-pi", "runs", runId);
      mkdirSync(runDir, { recursive: true });
      const store = createWorkflowArtifactStore({ projectRoot: root, runId, runDir });
      const abort = new AbortController();
      let listener: ((event: SdkAgentSessionEventLike) => void) | undefined;
      const agentRunner = createWorkflowAgentRunner({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        workflowRunId: runId,
        evidenceDestinations: (id) => store.childEvidenceDestinations(id),
        askRequestQuestion: async (_ctx, _spec, request) => {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delay);
            request?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          return { status: "answered", kind: "custom", answer: "done" };
        },
        createExecutor: ({ live, ...options }) =>
          createAgentSdkSessionExecutor({
            ...options,
            ...(live === undefined ? {} : { live }),
            createSession: async ({ customTools }) => ({
              session: {
                sessionId: "ask-session",
                agent: choiceHooks(),
                subscribe(fn) {
                  listener = fn;
                  return () => {
                    listener = undefined;
                  };
                },
                async prompt() {
                  listener?.({ type: "agent_start" });
                  const ask = customTools?.find((tool) => tool.name === "workflow_ask");
                  await ask!.execute(
                    "ask-1",
                    { questions: [{ id: "q", question: "Which?", options: [{ label: "Yes" }] }] },
                    abort.signal,
                  );
                  listener?.({ type: "agent_end", willRetry: false });
                },
                async abort() {
                  abort.abort();
                },
                getActiveToolNames: () => ["workflow_ask"],
                getSessionStats: () => ({ sessionId: "ask-session", toolCalls: 1, toolResults: 1 }),
                getLastAssistantText: () => "complete",
                exportToJsonl(file = path.join(root, "trace.jsonl")) {
                  writeFileSync(file, '{"type":"session","id":"ask-session"}\n');
                  return file;
                },
                dispose() {},
              },
            }),
          }),
      });
      const { dsl } = createWorkflowRuntime({ runId, agentRunner });
      const result = dsl.agent("ask", {
        ask: true,
        timeoutMs,
        ...(operatorWaitTimeoutMs && { operatorWaitTimeoutMs }),
      });
      if (operatorWaitTimeoutMs === undefined) await expect(result).resolves.toBe("complete");
      else
        await expect(result).rejects.toMatchObject({
          result: { failureCause: "call-timeout", summary: expect.stringMatching(/operatorWaitTimeoutMs.*80/) },
        });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("rejects a wait limit without live questions before dispatch", async () => {
  const agentRunner = vi.fn();
  const { dsl } = createWorkflowRuntime({ runId: "invalid", agentRunner });
  await expect(dsl.agent("ask", { operatorWaitTimeoutMs: 10 })).rejects.toThrow(/requires ask: true/);
  await expect(dsl.agent("ask", { ask: true, operatorWaitTimeoutMs: 0 })).rejects.toThrow(/positive safe integer/);
  expect(agentRunner).not.toHaveBeenCalled();
  for (const meta of ["", 'export const meta={profile:"dataflow-v1"};']) {
    const source =
      meta +
      'export default async function run({agent}){return await agent("ask",{label:"question",operatorWaitTimeoutMs:10});}';
    expect(JSON.stringify(checkWorkflowSourceText(source, "compatibility"))).toContain("requires ask: true");
  }
});

it("preserves remaining active milliseconds across timer slices and repeated pauses", () => {
  vi.useFakeTimers();
  try {
    const expired = vi.fn();
    const deadline = createPauseableDeadline(NODE_TIMER_MAX_DELAY_MS + 25, expired, "long");
    vi.advanceTimersByTime(NODE_TIMER_MAX_DELAY_MS + 5);
    deadline.pause();
    deadline.pause();
    vi.advanceTimersByTime(100);
    expect(deadline.remainingMs()).toBe(20);
    expect(deadline.isPaused()).toBe(true);
    deadline.resume();
    deadline.resume();
    vi.advanceTimersByTime(19);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledTimes(1);
    deadline.cancel();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["const WAIT_MS = 60_000;", "ask:true, operatorWaitTimeoutMs:WAIT_MS"],
  ["const askOpts={ask:true};", "...askOpts,operatorWaitTimeoutMs:60_000"],
  ["const ask=true;", "ask,operatorWaitTimeoutMs:60_000"],
  ["const ask=true;", "ask:ask,operatorWaitTimeoutMs:60_000"],
  ["const operatorWaitTimeoutMs=500;", "ask:true,operatorWaitTimeoutMs"],
  ["const operatorWaitTimeoutMs=500;", "ask:true,operatorWaitTimeoutMs:null,operatorWaitTimeoutMs"],
  ["const overrides={operatorWaitTimeoutMs:500};", "ask:true,operatorWaitTimeoutMs:null,...overrides"],
  ["", "ask:true,operatorWaitTimeoutMs:undefined"],
  ["", "ask:true,operatorWaitTimeoutMs:-1,operatorWaitTimeoutMs:60_000"],
])("defers compatible operator options to runtime: %s %s", (declaration, fields) => {
  const script = `export const meta={profile:"standard"};export default async function run({agent}){${declaration} return agent("ask",{${fields}});}`;
  expect(checkWorkflowSourceText(script, "compatibility").filter((item) => item.severity === "error")).toEqual([]);
});

it.each(["0", "-100", "null", "false", '"500"'])("rejects a literal wait of %s", (value) => {
  const script = `export const meta={profile:"standard"};export default async function run({agent}){return agent("ask",{ask:true,operatorWaitTimeoutMs:${value}});}`;
  expect(JSON.stringify(checkWorkflowSourceText(script, "compatibility"))).toContain(
    "operatorWaitTimeoutMs must be a positive safe integer",
  );
});

it.each(["...overrides", "operatorWaitTimeoutMs"])("checks the final explicit wait after %s", (earlier) => {
  const script = `export const meta={profile:"standard"};export default async function run({agent}){
    const operatorWaitTimeoutMs=500; const overrides={operatorWaitTimeoutMs};
    return agent("ask",{ask:true,${earlier},operatorWaitTimeoutMs:null});
  }`;
  expect(JSON.stringify(checkWorkflowSourceText(script, "compatibility"))).toContain(
    "operatorWaitTimeoutMs must be a positive safe integer",
  );
});
