import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import workflows from "../../../../extensions/workflows/index.js";
import { WORKFLOW_RUN_CUSTOM_TYPE } from "../../../../extensions/workflows/command/receipts.js";
import { WorkflowProgressComponent } from "../../../../extensions/workflows/operator/progress-widget.js";
import { agentLiveStore } from "../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import {
  resetWorkflowLiveExecutions,
  trackWorkflowCallExecution,
} from "../../../../extensions/workflows/runtime/workflow-live.js";
import * as runner from "../../../../extensions/workflows/runtime/workflow-runner.js";
import {
  workflowRunViewerHtmlPath,
  workflowRunViewerMetadataPath,
} from "../../../../extensions/workflows/runtime/workflow-run-layout.js";
import {
  createWorkflowViewerController,
  liveWorkflowDisplayLookup,
  type WorkflowViewerMetadata,
} from "../../../../extensions/workflows/visualizer/index.js";
import { createHarness, emit, renderToolResult, runTool } from "../../../test-harness.js";
import { conversation, embedded, roots, runFixture } from "./fixtures.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function fetchViewerStateFromUrl(url: string): Promise<{ status: string; runId?: string; bootstrap: string }> {
  const parsed = new URL(url);
  const port = Number(parsed.port);
  const request = (opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });

  const bootstrap = await request({ path: parsed.pathname, headers: { Host: `127.0.0.1:${port}` } });
  expect(bootstrap.status).toBe(200);
  expect(bootstrap.body).not.toContain('id="state"');
  const auth = await request({
    method: "POST",
    path: `${parsed.pathname}api/auth`,
    headers: { Host: `127.0.0.1:${port}`, Origin: parsed.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ capability: parsed.hash.slice(1) }),
  });
  expect(auth.status).toBe(200);
  const cookie = auth.headers["set-cookie"]![0]!.split(";")[0]!;
  const state = await request({
    path: `${parsed.pathname}api/state`,
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookie },
  });
  expect(state.status).toBe(200);
  return { ...(JSON.parse(state.body) as { status: string; runId?: string }), bootstrap: bootstrap.body };
}

function writeProjectWorkflow(projectRoot: string, name: string, source: string): void {
  const dir = path.join(projectRoot, ".locus-pi", "workflows", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.workflow.mjs`), source, "utf8");
}

afterEach(() => {
  vi.restoreAllMocks();
  resetWorkflowLiveExecutions();
  agentLiveStore.reset();
  roots.cleanup();
});

describe("live workflow viewer surfaces, automatic untruncated links, and lifecycle", () => {
  it("surfaces complete untruncated live URL during /workflows run across narrow start card, progress widget (normal + compact), and 0o600 viewer.json, then finalizes runtime/index.html before settlement", async () => {
    const projectRoot = roots.temporaryRoot();
    const run = runFixture(undefined, "live-cmd-run", projectRoot);
    writeProjectWorkflow(
      projectRoot,
      "live-demo",
      'export const meta = { name: "live-demo", profile: "standard" }; export default async function run() { return "ok"; }\n',
    );
    const gate = deferred<void>();
    const started = deferred<void>();

    vi.spyOn(runner, "runWorkflowScript").mockImplementation(async (options) => {
      options.onRunStart?.({ runId: run.input.runId, runDir: run.runDir });
      started.resolve();
      await gate.promise;
      run.settle("completed");
      return {
        runId: run.input.runId,
        runDir: run.runDir,
        ok: true,
        result: "all done",
        journal: [],
        resultPersistence: { ok: true, path: path.join(run.runDir, "runtime", "result.json") },
      };
    });

    const h = createHarness(projectRoot, { liveViewer: true });
    h.ctx.hasUI = true;
    workflows(h.pi);

    await h.commands.get("workflows")!.handler("run live-demo", h.ctx);
    await started.promise;

    // 1) workflow_start receipt carries untruncated viewerUrl.
    const startMessage = h.sentMessages.find((m) => m.message.details?.eventKind === "workflow_start")!.message;
    const viewerUrl = String(startMessage.details?.viewerUrl ?? "");
    expect(viewerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/runs\/live-cmd-run\/#cap_/u);

    // 2) Start banner renderer survives narrow width (36 cols) without truncating viewerUrl.
    const startRenderer = h.messageRenderers.get(WORKFLOW_RUN_CUSTOM_TYPE)!;
    const startLines = startRenderer(
      startMessage,
      { expanded: false, outputPad: 0 },
      { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t },
    )!.render(36);
    expect(startLines.some((line) => line.includes(viewerUrl))).toBe(true);

    // 3) Progress widget renders complete untruncated viewerUrl in narrow normal mode AND compact mode.
    const widgetFactory = h.widgetPayloads.get("workflows-live") as (
      tui: unknown,
      theme: unknown,
    ) => WorkflowProgressComponent;
    const widget = widgetFactory(
      { requestRender() {}, terminal: { rows: 24, columns: 40 } },
      { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t },
    );
    expect(widget.render(40).some((line) => line.includes(viewerUrl))).toBe(true);
    const compactPanel = new WorkflowProgressComponent({ requestRender() {} }, {}, "live-demo", run.input.runId, {
      compactActivity: true,
      scope: "workflow",
      viewerUrl,
    });
    expect(compactPanel.render(34).some((line) => line.includes(viewerUrl))).toBe(true);
    compactPanel.dispose();

    // 4) External tmux-style disk readback: runtime/viewer.json exists with 0o600 permissions and works over HTTP before settlement.
    const metaPath = workflowRunViewerMetadataPath(run.runDir);
    const htmlPath = workflowRunViewerHtmlPath(run.runDir);
    expect(statSync(metaPath).mode & 0o777).toBe(0o600);
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as WorkflowViewerMetadata;
    expect(meta).toMatchObject({ version: 1, pid: process.pid, runId: run.input.runId, url: viewerUrl, htmlPath });
    expect(embedded(htmlPath).status).toBe("running / initial snapshot");
    const initialInode = statSync(htmlPath).ino;
    const liveState = await fetchViewerStateFromUrl(meta.url);
    expect(liveState.status).toBe("running");

    // 5) Settlement finalizes runtime/index.html atomically, removes viewer.json, closes port, and projects viewerHtmlPath.
    gate.resolve();
    await vi.waitFor(() =>
      expect(h.sentMessages.some((m) => m.message.details?.eventKind === "workflow_end")).toBe(true),
    );
    const endMessage = h.sentMessages.find((m) => m.message.details?.eventKind === "workflow_end")!.message;
    expect(endMessage.details?.viewerHtmlPath).toBe(htmlPath);
    expect(String(endMessage.content)).toContain(htmlPath);
    expect(existsSync(metaPath)).toBe(false);
    expect(embedded(htmlPath).status).toBe("completed");
    expect(statSync(htmlPath).ino).not.toBe(initialInode);
    await expect(fetchViewerStateFromUrl(viewerUrl)).rejects.toThrow();

    await emit(h, "session_shutdown");
  });

  it("emits complete viewerUrl on initial and all subsequent workflow tool onUpdate calls outside details.transcript and returns viewerHtmlPath", async () => {
    const projectRoot = roots.temporaryRoot();
    const run = runFixture(undefined, "live-tool-run", projectRoot);
    writeProjectWorkflow(
      projectRoot,
      "tool-demo",
      'export const meta = { name: "tool-demo", profile: "standard" }; export default async function run() { return "done"; }\n',
    );
    const gate = deferred<void>();
    const started = deferred<void>();

    vi.spyOn(runner, "runWorkflowScript").mockImplementation(async (options) => {
      options.onRunStart?.({ runId: run.input.runId, runDir: run.runDir });
      options.onEvent?.({ ts: new Date().toISOString(), runId: run.input.runId, kind: "phase", phase: "review" });
      options.onEvent?.({
        ts: new Date().toISOString(),
        runId: run.input.runId,
        kind: "log",
        source: "script",
        message: "working",
      });
      started.resolve();
      await gate.promise;
      run.settle("completed");
      return {
        runId: run.input.runId,
        runDir: run.runDir,
        ok: true,
        result: "tool complete",
        journal: [],
        resultPersistence: { ok: true, path: path.join(run.runDir, "runtime", "result.json") },
      };
    });

    const h = createHarness(projectRoot, { liveViewer: true });
    workflows(h.pi);
    const tool = h.tools.get("workflow")!;
    const updates: Array<{ content?: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }> = [];
    const execPromise = tool.execute(
      "call-tool-1",
      { name: "tool-demo" },
      new AbortController().signal,
      (partial) => updates.push(partial as (typeof updates)[number]),
      h.ctx,
    );

    await started.promise;
    expect(updates.length).toBeGreaterThanOrEqual(3);
    expect(h.sentMessages).toEqual([]);
    const viewerUrl = String(updates[0]?.details?.viewerUrl ?? "");
    expect(viewerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/runs\/live-tool-run\/#cap_/u);

    // Every update (initial + all subsequent onEvent updates) retains viewerUrl in text and top-level details.
    for (const update of updates) {
      expect(update.details?.viewerUrl).toBe(viewerUrl);
      expect(update.content?.[0]?.text).toContain(viewerUrl);
      expect(update.details).not.toHaveProperty("transcript");
    }

    // Collapsed tool card renders complete untruncated viewerUrl even at narrow width (42 cols).
    const card = renderToolResult(
      tool,
      { content: [{ type: "text", text: "running" }], details: updates.at(-1)!.details! },
      h.ctx,
      { name: "tool-demo" },
      { expanded: false, isPartial: true },
    );
    expect(card.render(42).some((line) => line.includes(viewerUrl))).toBe(true);
    card.dispose?.();

    // Reachable live before settlement!
    expect((await fetchViewerStateFromUrl(viewerUrl)).status).toBe("running");

    gate.resolve();
    const finalResult = await execPromise;
    const htmlPath = workflowRunViewerHtmlPath(run.runDir);
    expect(h.sentMessages).toEqual([]);
    expect(finalResult.details?.viewerHtmlPath).toBe(htmlPath);
    expect(finalResult.details?.transcript).not.toHaveProperty("viewerHtmlPath");
    expect(finalResult.details?.transcript).not.toHaveProperty("viewerUrl");
    expect((finalResult.content[0] as { text?: string })?.text).toContain(htmlPath);
    expect(existsSync(workflowRunViewerMetadataPath(run.runDir))).toBe(false);
    expect(embedded(htmlPath).status).toBe("completed");
  });

  it("exposes live viewerUrl in non-blocking JSON workflow_start receipt before settlement", async () => {
    const projectRoot = roots.temporaryRoot();
    const run = runFixture(undefined, "json-live-run", projectRoot);
    writeProjectWorkflow(
      projectRoot,
      "json-demo",
      'export const meta = { name: "json-demo", profile: "standard" }; export default async function run() { return "json ok"; }\n',
    );
    const gate = deferred<void>();
    const startObserved = deferred<string>();

    vi.spyOn(runner, "runWorkflowScript").mockImplementation(async (options) => {
      options.onRunStart?.({ runId: run.input.runId, runDir: run.runDir });
      await gate.promise;
      run.settle("completed");
      return {
        runId: run.input.runId,
        runDir: run.runDir,
        ok: true,
        result: "json ok",
        journal: [],
        resultPersistence: { ok: true, path: path.join(run.runDir, "runtime", "result.json") },
      };
    });

    const h = createHarness(projectRoot, { mode: "json", liveViewer: true });
    const originalSend = h.pi.sendMessage!.bind(h.pi);
    h.pi.sendMessage = async (message, options) => {
      await originalSend(message, options);
      if (message.details?.eventKind === "workflow_start" && typeof message.details.viewerUrl === "string") {
        startObserved.resolve(message.details.viewerUrl);
      }
    };
    workflows(h.pi);

    const commandPromise = h.commands.get("workflows")!.handler("run json-demo", h.ctx);
    const liveUrl = await startObserved.promise;
    // Reachable over HTTP while the JSON command is still unfinished!
    expect((await fetchViewerStateFromUrl(liveUrl)).status).toBe("running");

    gate.resolve();
    await commandPromise;

    const endMessage = h.sentMessages.find((m) => m.message.details?.eventKind === "workflow_end")!.message;
    expect(endMessage.details?.viewerHtmlPath).toBe(workflowRunViewerHtmlPath(run.runDir));
    expect(existsSync(workflowRunViewerMetadataPath(run.runDir))).toBe(false);
    expect(embedded(workflowRunViewerHtmlPath(run.runDir)).status).toBe("completed");
  });

  it("supports /workflows view commands, workflow_view tool, historical pagination, and session_shutdown disposal", async () => {
    const projectRoot = roots.temporaryRoot();
    const run = runFixture(undefined, "hist-run", projectRoot);
    run.log("agent_start", { callId: "call-0001" });
    run.end("call-0001", conversation("historical transcript body"));
    run.settle("completed");

    const h = createHarness(projectRoot, { liveViewer: true });
    workflows(h.pi);

    // 1) /workflows view source + workflow_view(mode: "source")
    await h.commands.get("workflows")!.handler("view source post-code-review", h.ctx);
    const sourceWidget = h.widgets.get("workflows") ?? "";
    expect(sourceWidget).toContain("Preview ready:");
    expect(sourceWidget).toContain("file://");
    const toolSource = await runTool(h, "workflow_view", { mode: "source", target: "post-code-review" });
    expect(toolSource.isError).not.toBe(true);
    expect(existsSync(String(toolSource.details?.htmlPath))).toBe(true);

    // Group-only namespace rejects with runnable children list.
    const groupErr = await runTool(h, "workflow_view", { mode: "source", target: "task" });
    expect(groupErr.isError).toBe(true);
    expect((groupErr.content[0] as { text?: string })?.text).toContain("task/plan");

    // 2) /workflows view snapshot + workflow_view(mode: "snapshot")
    await h.commands.get("workflows")!.handler("view snapshot hist-run", h.ctx);
    expect(h.widgets.get("workflows")).toContain(workflowRunViewerHtmlPath(run.runDir));
    const toolSnap = await runTool(h, "workflow_view", { mode: "snapshot", runId: "hist-run" });
    expect(toolSnap.isError).not.toBe(true);
    expect(toolSnap.details?.htmlPath).toBe(workflowRunViewerHtmlPath(run.runDir));

    // 3) /workflows view <runId> opens a historical server disposed cleanly on session_shutdown.
    await h.commands.get("workflows")!.handler("view hist-run", h.ctx);
    const viewWidget = h.widgets.get("workflows") ?? "";
    const urlMatch = /(http:\/\/127\.0\.0\.1:\d+\/runs\/hist-run\/#cap_[^\s\u0007\u001b]+)/u.exec(viewWidget);
    expect(urlMatch).not.toBeNull();
    const historicalUrl = urlMatch![1]!;
    expect((await fetchViewerStateFromUrl(historicalUrl)).status).toBe("completed");

    // session_shutdown closes the historical viewer server cleanly.
    await emit(h, "session_shutdown");
    await expect(fetchViewerStateFromUrl(historicalUrl)).rejects.toThrow();
  });

  it("closes pre-bound servers on pre-admission rejection and degrades cleanly on port-bind failures", async () => {
    const projectRoot = roots.temporaryRoot();
    const run = runFixture(undefined, "bind-fail-run", projectRoot);
    const closeSpy = vi.fn(async () => {});
    const preBoundController = createWorkflowViewerController({
      startServer: async () => ({
        port: 55555,
        origin: "http://127.0.0.1:55555",
        url: undefined,
        runId: undefined,
        activate: () => "http://127.0.0.1:55555/runs/x/#cap",
        notifyChange: () => {},
        finalize: async () => {},
        close: closeSpy,
      }),
    });
    const h = createHarness(projectRoot, { liveViewer: true });

    await expect(
      preBoundController.runScript(
        { pi: h.pi, ctx: h.ctx, signal: new AbortController().signal, name: "missing" },
        async () => {
          throw new Error("rejected before admission");
        },
      ),
    ).rejects.toThrow("rejected before admission");
    expect(closeSpy).toHaveBeenCalledOnce();

    // Port-bind failure never aborts or fails a workflow run, and finalized snapshot still writes!
    const failingBindController = createWorkflowViewerController({
      startServer: async () => {
        throw new Error("EADDRINUSE");
      },
    });
    const result = await failingBindController.runScript(
      { pi: h.pi, ctx: h.ctx, signal: new AbortController().signal, name: "demo" },
      async (opts) => {
        opts.onRunStart?.({ runId: run.input.runId, runDir: run.runDir });
        expect(failingBindController.liveUrl(run.input.runId)).toBeUndefined();
        run.settle("completed");
        return {
          runId: run.input.runId,
          runDir: run.runDir,
          ok: true,
          result: "still ok",
          journal: [],
          resultPersistence: { ok: true, path: path.join(run.runDir, "runtime", "result.json") },
        };
      },
    );
    expect(result.ok).toBe(true);
    expect(failingBindController.consumeSettledHtmlPath(run.input.runId)).toBe(workflowRunViewerHtmlPath(run.runDir));
    expect(embedded(workflowRunViewerHtmlPath(run.runDir)).status).toBe("completed");
  });

  it("attributes live SDK context display by (runId, callId) without label collisions across parallel calls", () => {
    const execA = agentLiveStore.beginExecution({ id: "slot-a", label: "review", workflowRunId: "run-p" });
    const execB = agentLiveStore.beginExecution({ id: "slot-b", label: "review", workflowRunId: "run-p" });
    agentLiveStore.registerConversation(
      execA,
      () => [],
      () => ({ model: "p/a", thinking: "low", contextTokens: 100, contextWindow: 1000, contextPercent: 10 }),
    );
    agentLiveStore.registerConversation(
      execB,
      () => [],
      () => ({ model: "p/b", thinking: "high", contextTokens: 800, contextWindow: 1000, contextPercent: 80 }),
    );
    const releaseA = trackWorkflowCallExecution("run-p", "call-0001", execA);
    const releaseB = trackWorkflowCallExecution("run-p", "call-0002", execB);

    expect(liveWorkflowDisplayLookup("run-p", "call-0001")).toEqual({
      executedModel: "p/a",
      thinking: "low",
      contextTokens: 100,
      contextWindow: 1000,
      contextPercent: 10,
    });
    expect(liveWorkflowDisplayLookup("run-p", "call-0002")).toEqual({
      executedModel: "p/b",
      thinking: "high",
      contextTokens: 800,
      contextWindow: 1000,
      contextPercent: 80,
    });
    releaseA();
    expect(liveWorkflowDisplayLookup("run-p", "call-0001")).toBeUndefined();
    expect(liveWorkflowDisplayLookup("run-p", "call-0002")?.executedModel).toBe("p/b");
    releaseB();
    expect(liveWorkflowDisplayLookup("run-p", "call-0002")).toBeUndefined();
  });

  it("documents pre-run preview, immediate live link relay, and viewer.json readback across shipped skills", () => {
    for (const file of [
      "skills/locus-pi-workflow-create/SKILL.md",
      "skills/locus-pi-workflow-create-detailed/SKILL.md",
      "skills/locus-pi-workflow-create/references/design-and-build.md",
    ]) {
      const text = readFileSync(file, "utf8");
      expect(text, file).toContain("workflow_view");
      expect(text, file).toContain("/workflows view source");
      expect(text, file).toContain("<name>-pipeline.svg");
    }
    const runSkill = readFileSync("skills/locus-pi-workflow-run/SKILL.md", "utf8");
    expect(runSkill).toContain("details.viewerUrl");
    expect(runSkill).toContain("details.viewerHtmlPath");
    expect(runSkill).toContain("zero bearing on workflow truth");
    const externalLifecycle = readFileSync("skills/locus-pi-workflow-run/references/external-lifecycle.md", "utf8");
    expect(externalLifecycle).toContain("details.viewerUrl");
    expect(externalLifecycle).toContain("details.viewerHtmlPath");
    const externalSkill = readFileSync("skills/external-locus-pi/SKILL.md", "utf8");
    expect(externalSkill).toContain("<runDir>/runtime/viewer.json");
    expect(externalSkill).toContain("<runDir>/runtime/index.html");
    expect(externalSkill).toContain("never scrape interactive PTY ANSI output as JSON receipts");
  });
});
