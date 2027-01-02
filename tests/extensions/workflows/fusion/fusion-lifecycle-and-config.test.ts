import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fusionConfigPath,
  loadFusionConfig,
  parseFusionSetArgs,
  validateFusionConfig,
  type AvailableFusionModel,
} from "../../../../extensions/workflows/fusion/config.js";
import type { DirectFusionRunOptions, DirectFusionRunResult } from "../../../../extensions/workflows/fusion/runner.js";
import { registerFusionSurface } from "../../../../extensions/workflows/fusion/surface.js";
import { createHarness, emit } from "../../../test-harness.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "fusion-lifecycle-"));
  roots.push(root);
  return root;
}

function completedResult(root: string, text = "The judge answer."): DirectFusionRunResult {
  return {
    runId: "20260731-120000-test",
    runDir: path.join(root, ".locus-pi", "runs", "20260731-120000-test"),
    workspaceDir: path.join(root, "tmp", "fusion"),
    ok: true,
    disposition: { status: "completed" },
    result: text,
    journal: [],
    resultPersistence: { ok: true, path: path.join(root, "result.json") },
  };
}

const MODELS = [
  { provider: "test", id: "alpha", name: "Alpha" },
  { provider: "test", id: "beta", name: "Beta" },
  { provider: "test", id: "judge", name: "Judge" },
  { provider: "ollama", id: "llama3:8b", name: "Llama 3 8B" },
];

const AVAILABLE: AvailableFusionModel[] = MODELS.map((m) => ({
  selector: `${m.provider}/${m.id}`,
  label: `${m.name} · ${m.provider}/${m.id}`,
}));

async function configureEnabledFusion(
  root: string,
  runFusion: (options: DirectFusionRunOptions) => Promise<DirectFusionRunResult>,
) {
  const harness = createHarness(root, { models: MODELS });
  registerFusionSurface(harness.pi, { runFusion });
  const command = harness.commands.get("fusion")!;
  await command.handler("set --mode agent --members test/alpha,test/beta --judge test/judge", harness.ctx);
  await command.handler("enable", harness.ctx);
  return { harness, command };
}

describe("direct /fusion run lifecycle guards", () => {
  it("refuses /fusion run while Pi is streaming so it never steers an active turn", async () => {
    const root = temporaryRoot();
    const runFusion = vi.fn(async () => completedResult(root));
    const { harness, command } = await configureEnabledFusion(root, runFusion);
    harness.setStreaming(true);

    await command.handler("run Which migration is safer?", harness.ctx);

    expect(runFusion).not.toHaveBeenCalled();
    expect(harness.sentMessages).toEqual([]);
    expect(harness.customMessageDeliveries).toEqual([]);
    expect(harness.widgets.get("fusion")).toContain("Pi is busy streaming");
  });

  it("fails closed when ctx.isIdle is missing or throws", async () => {
    const root = temporaryRoot();
    const runFusion = vi.fn(async () => completedResult(root));
    const { harness, command } = await configureEnabledFusion(root, runFusion);
    delete (harness.ctx as { isIdle?: unknown }).isIdle;

    await command.handler("run Which migration is safer?", harness.ctx);

    expect(runFusion).not.toHaveBeenCalled();
    expect(harness.sentMessages).toEqual([]);
    expect(harness.widgets.get("fusion")).toContain("could not read the session idle state");

    harness.ctx.isIdle = () => {
      throw new Error("host unavailable");
    };

    await command.handler("run Which migration is safer?", harness.ctx);

    expect(runFusion).not.toHaveBeenCalled();
    expect(harness.sentMessages).toEqual([]);
    expect(harness.widgets.get("fusion")).toContain("could not read the session idle state");
  });

  it("does not steer if Pi becomes busy or unreadable while /fusion run is executing", async () => {
    const root = temporaryRoot();
    let releaseFirst!: (value: DirectFusionRunResult) => void;
    let releaseSecond!: (value: DirectFusionRunResult) => void;
    const runFusion = vi
      .fn<(options: DirectFusionRunOptions) => Promise<DirectFusionRunResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<DirectFusionRunResult>((resolve) => {
            releaseFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DirectFusionRunResult>((resolve) => {
            releaseSecond = resolve;
          }),
      );
    const { harness, command } = await configureEnabledFusion(root, runFusion);

    const first = command.handler("run Which migration is safer?", harness.ctx);
    await vi.waitFor(() => expect(runFusion).toHaveBeenCalledTimes(1));
    harness.setStreaming(true);
    releaseFirst(completedResult(root));
    await first;

    expect(harness.sentMessages).toEqual([]);
    expect(harness.customMessageDeliveries).toEqual([]);
    expect(harness.widgets.get("fusion")).toContain("not posted because Pi is busy streaming");

    harness.setStreaming(false);
    const second = command.handler("run Second question?", harness.ctx);
    await vi.waitFor(() => expect(runFusion).toHaveBeenCalledTimes(2));
    harness.ctx.isIdle = () => {
      throw new Error("lost idle probe");
    };
    releaseSecond(completedResult(root));
    await second;

    expect(harness.sentMessages).toEqual([]);
    expect(harness.widgets.get("fusion")).toContain("not posted because Pi idle state could not be verified");
  });

  it("aborts in-flight /fusion run on session_shutdown and suppresses late sendMessage and widgets", async () => {
    const root = temporaryRoot();
    let capturedSignal: AbortSignal | undefined;
    let release!: (value: DirectFusionRunResult) => void;
    const runFusion = vi.fn(
      (options: DirectFusionRunOptions) =>
        new Promise<DirectFusionRunResult>((resolve) => {
          capturedSignal = options.signal;
          release = resolve;
        }),
    );
    const { harness, command } = await configureEnabledFusion(root, runFusion);
    harness.widgets.clear();

    const pending = command.handler("run Question before shutdown", harness.ctx);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    await emit(harness, "session_shutdown");

    expect(capturedSignal?.aborted).toBe(true);
    expect(capturedSignal?.reason).toEqual({ kind: "session_shutdown" });

    // Even if a slow runner resolves late with a result, nothing reaches the closed session.
    const setWidgetSpy = vi.spyOn(harness.ctx.ui, "setWidget");
    release(completedResult(root, "Stale late answer"));
    await pending;

    expect(harness.sentMessages).toEqual([]);
    expect(setWidgetSpy).not.toHaveBeenCalled();
    expect(harness.widgets.get("fusion") ?? "").toBe("");
  });

  it("suppresses late errors after session_shutdown and allows fresh runs after session_start reload", async () => {
    const root = temporaryRoot();
    let rejectFirst!: (reason?: unknown) => void;
    const runFusion = vi
      .fn<(options: DirectFusionRunOptions) => Promise<DirectFusionRunResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<DirectFusionRunResult>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(async () => completedResult(root, "Fresh post-reload answer"));
    const { harness, command } = await configureEnabledFusion(root, runFusion);
    harness.widgets.clear();

    const first = command.handler("run Stale question", harness.ctx);
    await vi.waitFor(() => expect(runFusion).toHaveBeenCalledTimes(1));

    await emit(harness, "session_shutdown");
    await emit(harness, "session_start");

    // Stale pre-shutdown run rejects after reload: must not clobber the reloaded session.
    const setWidgetSpy = vi.spyOn(harness.ctx.ui, "setWidget");
    rejectFirst(new Error("aborted"));
    await first;
    expect(harness.sentMessages).toEqual([]);
    expect(setWidgetSpy).not.toHaveBeenCalled();
    expect(harness.widgets.get("fusion") ?? "").toBe("");
    setWidgetSpy.mockRestore();

    // New run in reloaded session completes normally with unchanged sendMessage shape.
    await command.handler("run Fresh question", harness.ctx);
    expect(runFusion).toHaveBeenCalledTimes(2);
    expect(harness.sentMessages).toEqual([
      {
        message: expect.objectContaining({
          customType: "fusion-result",
          content: "Fresh post-reload answer",
          display: true,
        }),
      },
    ]);
    expect(harness.widgets.get("fusion")).toContain("Fusion completed");
  });

  it("fences stale /fusion run editor prompts across session_shutdown -> session_start and suppresses late rejections", async () => {
    const root = temporaryRoot();
    const runFusion = vi.fn(async (_options: DirectFusionRunOptions) => completedResult(root));
    const { harness, command } = await configureEnabledFusion(root, runFusion);
    let resolveEditor!: (value: { value: string; cancelled?: boolean }) => void;
    harness.ctx.ui.editor = () =>
      new Promise((resolve) => {
        resolveEditor = resolve;
      });
    harness.widgets.clear();

    const editorRun = command.handler("run", harness.ctx);
    await vi.waitFor(() => expect(resolveEditor).toBeDefined());
    await emit(harness, "session_shutdown");
    await emit(harness, "session_start");

    const setWidgetSpy = vi.spyOn(harness.ctx.ui, "setWidget");
    resolveEditor({ value: "Question from dead session", cancelled: false });
    await editorRun;

    expect(runFusion).not.toHaveBeenCalled();
    expect(harness.sentMessages).toEqual([]);
    expect(setWidgetSpy).not.toHaveBeenCalled();
    setWidgetSpy.mockRestore();

    // Late sendMessage rejection after session_shutdown must not write "Fusion error".
    let rejectSend!: (reason?: unknown) => void;
    harness.pi.sendMessage = () =>
      new Promise((_resolve, reject) => {
        rejectSend = reject;
      });
    const sendPending = command.handler("run Question with late sendMessage error", harness.ctx);
    await vi.waitFor(() => expect(rejectSend).toBeDefined());
    await emit(harness, "session_shutdown");
    const postShutdownSpy = vi.spyOn(harness.ctx.ui, "setWidget");
    rejectSend(new Error("transport closed"));
    await sendPending;
    expect(postShutdownSpy).not.toHaveBeenCalled();
    postShutdownSpy.mockRestore();

    // Late enabledFusionConfig rejection after session_shutdown must not write "Fusion error".
    await emit(harness, "session_start");
    let rejectModels!: (reason?: unknown) => void;
    harness.ctx.modelRegistry!.getAvailable = () =>
      new Promise((_resolve, reject) => {
        rejectModels = reject;
      });
    const configPending = command.handler("run Question with late config error", harness.ctx);
    await vi.waitFor(() => expect(rejectModels).toBeDefined());
    await emit(harness, "session_shutdown");
    const postConfigSpy = vi.spyOn(harness.ctx.ui, "setWidget");
    rejectModels(new Error("registry disposed"));
    await configPending;
    expect(postConfigSpy).not.toHaveBeenCalled();
  });

  it("aborts in-flight /fusion run if session_start fires without a prior session_shutdown", async () => {
    const root = temporaryRoot();
    let capturedSignal: AbortSignal | undefined;
    let release!: (value: DirectFusionRunResult) => void;
    const runFusion = vi.fn(
      (options: DirectFusionRunOptions) =>
        new Promise<DirectFusionRunResult>((resolve) => {
          capturedSignal = options.signal;
          release = resolve;
        }),
    );
    const { harness, command } = await configureEnabledFusion(root, runFusion);

    const pending = command.handler("run Question interrupted by session_start", harness.ctx);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    await emit(harness, "session_start");
    expect(capturedSignal?.aborted).toBe(true);

    const setWidgetSpy = vi.spyOn(harness.ctx.ui, "setWidget");
    release(completedResult(root, "Stale answer"));
    await pending;
    expect(harness.sentMessages).toEqual([]);
    expect(setWidgetSpy).not.toHaveBeenCalled();
  });
});

describe("Fusion :thinking selectors and strict /fusion set parsing", () => {
  it("accepts valid :thinking suffixes on members and judge, including models with colons in their id", async () => {
    const root = temporaryRoot();
    const runFusion = vi.fn(async (_options: DirectFusionRunOptions) => completedResult(root));
    const harness = createHarness(root, { models: MODELS });
    registerFusionSurface(harness.pi, { runFusion });
    const command = harness.commands.get("fusion")!;

    await command.handler(
      "set --mode tool-free --members test/alpha:high,ollama/llama3:8b:minimal --judge test/judge:xhigh",
      harness.ctx,
    );
    await command.handler("enable", harness.ctx);

    expect(await loadFusionConfig(harness.ctx)).toEqual({
      version: 2,
      enabled: true,
      mode: "tool-free",
      members: ["test/alpha:high", "ollama/llama3:8b:minimal"],
      judge: "test/judge:xhigh",
    });

    await command.handler("run Compare options", harness.ctx);
    expect(runFusion).toHaveBeenCalledOnce();
    expect(runFusion.mock.calls[0]?.[0]).toMatchObject({
      members: [
        { label: "member-01", model: "test/alpha:high" },
        { label: "member-02", model: "ollama/llama3:8b:minimal" },
      ],
      judge: { label: "judge", model: "test/judge:xhigh" },
    });
  });

  it("validates all six thinking levels, rejects invalid levels/selectors, and enforces normalized uniqueness", () => {
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh"]) {
      expect(
        validateFusionConfig(
          {
            version: 2,
            enabled: true,
            mode: "agent",
            members: [`test/alpha:${level}`, "ollama/llama3:8b"],
            judge: `test/judge:${level}`,
          },
          AVAILABLE,
        ),
      ).toMatchObject({
        members: [{ model: `test/alpha:${level}` }, { model: "ollama/llama3:8b" }],
        judge: { model: `test/judge:${level}` },
      });
    }

    // Distinct thinking levels on the same base model are distinct selectors (matching dsl.fusion).
    expect(
      validateFusionConfig(
        {
          version: 2,
          enabled: true,
          mode: "agent",
          members: ["test/alpha:low", "test/alpha:high"],
          judge: "test/judge",
        },
        AVAILABLE,
      ).members.map((m) => m.model),
    ).toEqual(["test/alpha:low", "test/alpha:high"]);

    // Duplicate exact selectors are rejected even with surrounding whitespace.
    expect(() =>
      validateFusionConfig(
        {
          version: 2,
          enabled: true,
          mode: "agent",
          members: ["test/alpha:high", " test/alpha:high "],
          judge: "test/judge",
        },
        AVAILABLE,
      ),
    ).toThrow(/member models must be unique/u);

    expect(() =>
      validateFusionConfig(
        {
          version: 2,
          enabled: true,
          mode: "agent",
          members: ["test/alpha:high", "test/beta"],
          judge: "test/alpha:high",
        },
        AVAILABLE,
      ),
    ).toThrow(/judge must be different/u);

    // Invalid thinking suffixes on available base models fail with a clear thinking-level error.
    expect(() =>
      validateFusionConfig(
        {
          version: 2,
          enabled: true,
          mode: "agent",
          members: ["test/alpha:bogus", "test/beta"],
          judge: "test/judge",
        },
        AVAILABLE,
      ),
    ).toThrow(/Invalid Fusion thinking level "bogus"/u);

    expect(() =>
      validateFusionConfig(
        {
          version: 2,
          enabled: true,
          mode: "agent",
          members: ["test/alpha:", "test/beta"],
          judge: "test/judge",
        },
        AVAILABLE,
      ),
    ).toThrow(/Invalid Fusion thinking level ""/u);

    // Unavailable base model with valid suffix fails as unavailable.
    expect(() =>
      validateFusionConfig(
        {
          version: 2,
          enabled: true,
          mode: "agent",
          members: ["test/alpha:high", "test/beta"],
          judge: "test/missing:high",
        },
        AVAILABLE,
      ),
    ).toThrow(/not currently available: test\/missing:high/u);

    // Malformed selector without provider/id slash fails cleanly.
    expect(() =>
      validateFusionConfig(
        {
          version: 2,
          enabled: true,
          mode: "agent",
          members: ["alpha", "test/beta"],
          judge: "test/judge",
        },
        AVAILABLE,
      ),
    ).toThrow(/Invalid Fusion model selector "alpha"/u);
  });

  it("rejects missing or flag-like values for --members, --judge, and --mode in parseFusionSetArgs and /fusion set", async () => {
    expect(() => parseFusionSetArgs("--mode agent --members --judge test/judge")).toThrow(
      /Missing value for --members/u,
    );
    expect(() => parseFusionSetArgs("--mode agent --members test/alpha,test/beta --judge --mode tool-free")).toThrow(
      /Missing value for --judge/u,
    );
    expect(() => parseFusionSetArgs("--mode --members test/alpha,test/beta --judge test/judge")).toThrow(
      /Missing value for --mode/u,
    );
    expect(() => parseFusionSetArgs("--mode agent --members test/alpha,test/beta --judge")).toThrow(
      /Missing value for --judge/u,
    );
    expect(() => parseFusionSetArgs("--mode")).toThrow(/Missing value for --mode/u);

    const root = temporaryRoot();
    const harness = createHarness(root, { models: MODELS });
    registerFusionSurface(harness.pi);
    await harness.commands.get("fusion")!.handler("set --mode agent --members --judge test/judge", harness.ctx);

    expect(harness.widgets.get("fusion")).toContain("Missing value for --members");
    expect(await loadFusionConfig(harness.ctx)).toMatchObject({ members: [], enabled: false });
    expect(fusionConfigPath(root)).toContain("config.json");
  });
});
