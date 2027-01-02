import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkflowViewerController,
  type WorkflowViewerController,
} from "../../../../../extensions/workflows/visualizer/index.js";
import {
  handleWorkflowViewCommand,
  isSafeViewerUrl,
  openViewerInBrowser,
  workflowViewCompletions,
  type BrowserOpenResult,
} from "../../../../../extensions/workflows/visualizer/pi/surface.js";
import { workflowRunViewerHtmlPath } from "../../../../../extensions/workflows/runtime/workflow-run-layout.js";
import { createHarness } from "../../../../test-harness.js";
import {
  osc8LinksOnWrappedLines,
  recoverWrappedTerminalValue,
  renderThroughTuiMainScreen,
  roots,
  runFixture,
  writeProjectWorkflow,
} from "../fixtures.js";

const controllers: WorkflowViewerController[] = [];

function makeController(): WorkflowViewerController {
  const controller = createWorkflowViewerController();
  controllers.push(controller);
  return controller;
}

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn<() => void>> };
  child.unref = vi.fn<() => void>();
  return child;
}

afterEach(async () => {
  for (const controller of controllers.splice(0)) {
    await controller.disposeAll();
  }
  vi.restoreAllMocks();
  roots.cleanup();
});

describe("/workflows view --open command modes and validation", () => {
  it("opens preview, snapshot, live, bare, and runId modes with --open before or after arguments", async () => {
    const projectRoot = roots.temporaryRoot();
    writeProjectWorkflow(projectRoot, "live-smoke");
    const run = runFixture(undefined, "demo-run-1", projectRoot);
    run.log("agent_start", { callId: "call-0001" });
    run.settle("completed");
    const h = createHarness(projectRoot, { liveViewer: true });
    const viewer = makeController();
    const openedUrls: string[] = [];
    const openBrowser = vi.fn((url: string): BrowserOpenResult => {
      openedUrls.push(url);
      return { status: "opened" };
    });

    // 1) source (flag after target, between keyword and target, and before keyword)
    for (const cmd of [
      "view source live-smoke --open",
      "view source --open live-smoke",
      "view --open source live-smoke",
    ]) {
      openedUrls.length = 0;
      await handleWorkflowViewCommand(cmd, h.ctx, projectRoot, viewer, { openBrowser });
      expect(openedUrls, cmd).toHaveLength(1);
      expect(openedUrls[0], cmd).toMatch(/^file:\/\//u);
      const widget = h.widgets.get("workflows") ?? "";
      expect(widget, cmd).toContain("Preview ready:");
      expect(widget, cmd).toContain("Opened in default browser.");
    }

    // 2) snapshot (last, implicit, and explicit runId)
    for (const cmd of ["view snapshot last --open", "view snapshot --open", "view --open snapshot demo-run-1"]) {
      openedUrls.length = 0;
      await handleWorkflowViewCommand(cmd, h.ctx, projectRoot, viewer, { openBrowser });
      expect(openedUrls, cmd).toHaveLength(1);
      expect(openedUrls[0], cmd).toMatch(/^file:\/\//u);
      const widget = h.widgets.get("workflows") ?? "";
      expect(widget, cmd).toContain("Snapshot ready:");
      expect(widget, cmd).toContain("Opened in default browser.");
    }

    // 3) live, bare --open, and <runId> --open (historical loopback server)
    for (const cmd of [
      "view live --open",
      "view --open",
      "view demo-run-1 --open",
      "view --open demo-run-1",
      "view live demo-run-1 --open",
    ]) {
      openedUrls.length = 0;
      await handleWorkflowViewCommand(cmd, h.ctx, projectRoot, viewer, { openBrowser });
      expect(openedUrls, cmd).toHaveLength(1);
      expect(openedUrls[0], cmd).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/runs\/demo-run-1\/#cap_/u);
      const widget = h.widgets.get("workflows") ?? "";
      expect(widget, cmd).toContain("Viewer:");
      expect(widget, cmd).toContain("Opened in default browser.");
    }

    // 4) active live run prefers liveRun() URL when bare `--open` or `live --open` is used
    const liveUrl = "http://127.0.0.1:44444/runs/live-now/#cap_live";
    const fakeViewer: WorkflowViewerController = {
      ...viewer,
      liveRun: () => ({
        runId: "live-now",
        runDir: run.runDir,
        url: liveUrl,
        htmlPath: workflowRunViewerHtmlPath(run.runDir),
      }),
    };
    openedUrls.length = 0;
    await handleWorkflowViewCommand("view --open", h.ctx, projectRoot, fakeViewer, { openBrowser });
    expect(openedUrls).toEqual([liveUrl]);
    expect(h.widgets.get("workflows")).toContain("Live view:");
    expect(h.widgets.get("workflows")).toContain("Opened in default browser.");

    // 5) Without --open, browser opener is never invoked
    openBrowser.mockClear();
    await handleWorkflowViewCommand("view source live-smoke", h.ctx, projectRoot, viewer, { openBrowser });
    expect(openBrowser).not.toHaveBeenCalled();
    expect(h.widgets.get("workflows")).not.toContain("Browser:");
  });

  it("rejects duplicate, unknown, or malformed --open usages without launching a browser", async () => {
    const projectRoot = roots.temporaryRoot();
    writeProjectWorkflow(projectRoot, "live-smoke");
    const h = createHarness(projectRoot, { liveViewer: true });
    const viewer = makeController();
    const openBrowser = vi.fn((): BrowserOpenResult => ({ status: "opened" }));

    const invalidCases: Array<[string, string]> = [
      ["view --open --open", "Duplicate --open"],
      ["view source live-smoke --open --open", "Duplicate --open"],
      ["view --open live --open", "Duplicate --open"],
      ["view snapshot last --open --open", "Duplicate --open"],
      ["view --bogus", "Unknown option for /workflows view: --bogus"],
      ["view -o", "Unknown option for /workflows view: -o"],
      ["view --open=true", "Unknown option for /workflows view: --open=true"],
      ["view source live-smoke --browser", "Unknown option for /workflows view: --browser"],
      ["view source --open", "Workflow source preview requires one workflow name"],
      ["view source a b --open", "Workflow source preview requires one workflow name"],
      ["view snapshot a b --open", "Workflow snapshot accepts at most one run id"],
      ["view live a b --open", "Workflow live view accepts at most one run id"],
      ["view a b --open", "Too many arguments for /workflows view."],
      ['view source "unterminated', "Invalid arguments for /workflows view."],
    ];

    for (const [cmd, expectedText] of invalidCases) {
      h.widgets.clear();
      await handleWorkflowViewCommand(cmd, h.ctx, projectRoot, viewer, { openBrowser });
      expect(h.widgets.get("workflows") ?? "", cmd).toContain(expectedText);
    }

    // Missing viewer also fails cleanly without calling openBrowser
    h.widgets.clear();
    await handleWorkflowViewCommand("view --open", h.ctx, projectRoot, undefined, { openBrowser });
    expect(h.widgets.get("workflows")).toContain("Workflow live viewer is unavailable");
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("keeps clickable URL and snapshot path visible when headless fallback skips browser launch", async () => {
    const projectRoot = roots.temporaryRoot();
    const run = runFixture(undefined, "headless-run", projectRoot);
    run.log("agent_start", { callId: "call-0001" });
    run.settle("completed");
    const h = createHarness(projectRoot, { liveViewer: true });
    const viewer = makeController();
    const spawnProcess = vi.fn();

    await handleWorkflowViewCommand("view snapshot last --open", h.ctx, projectRoot, viewer, {
      openBrowser: (url) => openViewerInBrowser(url, { platform: "linux", env: { CI: "true" }, spawnProcess }),
    });

    expect(spawnProcess).not.toHaveBeenCalled();
    const widget = h.widgets.get("workflows") ?? "";
    expect(widget).toContain("Snapshot ready:");
    expect(widget).toContain("file://");
    expect(widget).toContain("Skipped browser launch in headless/SSH session");
  });

  it("supports quoted source paths with spaces and quoted targets starting with a hyphen", async () => {
    const projectRoot = roots.temporaryRoot();
    const spacedDir = path.join(projectRoot, "dir with space");
    mkdirSync(spacedDir, { recursive: true });
    const workflowSrc =
      'export const meta = { name: "quoted-demo", profile: "standard" }; export default async function run() { return "ok"; }\n';
    writeFileSync(path.join(spacedDir, "my flow.workflow.mjs"), workflowSrc, "utf8");
    writeFileSync(path.join(projectRoot, "-demo.workflow.mjs"), workflowSrc, "utf8");
    const h = createHarness(projectRoot, { liveViewer: true });
    const viewer = makeController();
    const openedUrls: string[] = [];
    const openBrowser = vi.fn((url: string): BrowserOpenResult => {
      openedUrls.push(url);
      return { status: "opened" };
    });

    for (const cmd of [
      'view source "dir with space/my flow.workflow.mjs" --open',
      'view source "-demo.workflow.mjs" --open',
      'view --open source "-demo.workflow.mjs"',
    ]) {
      openedUrls.length = 0;
      await handleWorkflowViewCommand(cmd, h.ctx, projectRoot, viewer, { openBrowser });
      expect(openedUrls, cmd).toHaveLength(1);
      expect(openedUrls[0], cmd).toMatch(/^file:\/\/\//u);
      expect(h.widgets.get("workflows") ?? "", cmd).toContain("Preview ready:");
      expect(h.widgets.get("workflows") ?? "", cmd).toContain("Opened in default browser.");
    }

    expect(
      workflowViewCompletions('view source "-demo.workflow.mjs" ', projectRoot, projectRoot)?.map((c) => c.value),
    ).toEqual(['view source "-demo.workflow.mjs" --open']);
  });

  it("renders the Browser status line alongside the wrapped clickable URL in TUI mode", async () => {
    const projectRoot = roots.temporaryRoot();
    const run = runFixture(undefined, "tui-open-run", projectRoot);
    run.log("agent_start", { callId: "call-0001" });
    run.settle("completed");
    const h = createHarness(projectRoot, { mode: "tui", liveViewer: true });
    h.ctx.hasUI = true;
    const viewer = makeController();

    const tuiCases: Array<[BrowserOpenResult, string]> = [
      [{ status: "opened" }, "Opened in default browser."],
      [
        {
          status: "skipped",
          reason: "headless",
          notice: "Skipped browser launch in headless/SSH session; open the link manually.",
        },
        "Skipped browser launch in headless/SSH session; open the link manually.",
      ],
    ];
    for (const [outcome, expectedNotice] of tuiCases) {
      await handleWorkflowViewCommand("view tui-open-run --open", h.ctx, projectRoot, viewer, {
        openBrowser: () => outcome,
      });
      const factory = h.widgetPayloads.get("workflows") as () => Component;
      const lines = await renderThroughTuiMainScreen(40, () => factory());
      const recoveredUrl = recoverWrappedTerminalValue(lines, "Viewer");
      expect(recoveredUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/runs\/tui-open-run\/#cap_/u);
      expect(osc8LinksOnWrappedLines(lines, "Viewer")).toContain(recoveredUrl);
      expect(recoverWrappedTerminalValue(lines, "Browser")).toBe(expectedNotice);
      expect(lines.map((l) => stripTerminalSequences(l)).join("\n")).toContain("Browser:");
    }
  });
});

describe("workflowViewCompletions with --open", () => {
  it("suggests --open across view subcommands and omits it once already present", () => {
    const projectRoot = roots.temporaryRoot();
    writeProjectWorkflow(projectRoot, "live-smoke");
    const run = runFixture(undefined, "comp-run-1", projectRoot);
    run.log("agent_start", { callId: "call-0001" });
    run.settle("completed");

    const labels = (prefix: string) =>
      workflowViewCompletions(prefix, projectRoot, projectRoot)?.map((item) => item.label) ?? null;
    const values = (prefix: string) =>
      workflowViewCompletions(prefix, projectRoot, projectRoot)?.map((item) => item.value) ?? null;

    expect(labels("view ")).toEqual(
      expect.arrayContaining(["source", "live", "snapshot", "last", "--open", "comp-run-1"]),
    );
    expect(values("view --")).toEqual(["view --open"]);
    expect(labels("view --open ")).not.toContain("--open");
    expect(labels("view --open ")).toEqual(
      expect.arrayContaining(["source", "live", "snapshot", "last", "comp-run-1"]),
    );

    expect(labels("view source ")).toEqual(expect.arrayContaining(["live-smoke", "--open"]));
    expect(values("view source live-smoke ")).toEqual(["view source live-smoke --open"]);
    expect(values("view source live-smoke --o")).toEqual(["view source live-smoke --open"]);
    expect(workflowViewCompletions("view source live-smoke --open ", projectRoot, projectRoot)).toBeNull();
    expect(labels("view source --open ")).toContain("live-smoke");
    expect(labels("view source --open ")).not.toContain("--open");

    expect(labels("view snapshot ")).toEqual(expect.arrayContaining(["last", "--open", "comp-run-1"]));
    expect(values("view snapshot last ")).toEqual(["view snapshot last --open"]);
    expect(workflowViewCompletions("view snapshot last --open ", projectRoot, projectRoot)).toBeNull();

    expect(labels("view live ")).toEqual(expect.arrayContaining(["last", "--open", "comp-run-1"]));
    expect(values("view live last ")).toEqual(["view live last --open"]);
    expect(workflowViewCompletions("view live last --open ", projectRoot, projectRoot)).toBeNull();

    expect(values("view comp-run-1 ")).toEqual(["view comp-run-1 --open"]);
    expect(workflowViewCompletions("view comp-run-1 --open ", projectRoot, projectRoot)).toBeNull();
    expect(workflowViewCompletions("view --bogus ", projectRoot, projectRoot)).toBeNull();
  });
});

describe("isSafeViewerUrl and openViewerInBrowser safety, headless fallback, and spawn resilience", () => {
  it("validates URLs strictly before spawning anything", () => {
    const safeUrls = [
      "http://127.0.0.1:43210/runs/r1/#cap_0123456789abcdef",
      "file:///tmp/locus-preview/index.html",
      "file:///C:/Users/dev/a&b%20(1)/index.html",
    ];
    for (const url of safeUrls) expect(isSafeViewerUrl(url), url).toBe(true);

    const unsafeUrls = [
      "https://example.com/",
      "http://localhost:43210/runs/r1/",
      "http://0.0.0.0:43210/runs/r1/",
      "http://127.0.0.1:43210@evil.example/runs/r1/",
      "http://127.0.0.1:pass@127.0.0.1:43210/",
      "http://127.0.0.1:/",
      "http://127.0.0.1:43210/runs/r1 with space",
      'http://127.0.0.1:43210/runs/"quoted"',
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:/etc/passwd",
      "file://attacker.example/share/evil.exe",
      "file:////attacker.example/share/evil.exe",
      "file:///\\\\attacker.example\\share\\evil.exe",
      "file:///tmp/my preview.html",
      'file:///tmp/"preview".html',
      "http://127.0.0.1:43210/runs/r1\nnewline",
      "file:///tmp/preview.html\u001b]8;;",
      "file:///tmp/preview.html\u0000",
    ];
    const spawnProcess = vi.fn();
    for (const url of unsafeUrls) {
      expect(isSafeViewerUrl(url), url).toBe(false);
      expect(openViewerInBrowser(url, { platform: "darwin", env: {}, spawnProcess }), url).toMatchObject({
        status: "skipped",
        reason: "unsafe_url",
      });
    }
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("skips launch in CI, SSH, and headless Linux sessions without spawning", () => {
    const url = "http://127.0.0.1:43210/runs/r1/#cap_abc";
    const spawnProcess = vi.fn();

    for (const [label, platform, env] of [
      ["CI=true", "darwin", { CI: "true" }],
      ["CI=1", "darwin", { CI: "1" }],
      ["SSH_CONNECTION", "darwin", { SSH_CONNECTION: "1.2.3.4 5678 5.6.7.8 22" }],
      ["SSH_TTY", "darwin", { SSH_TTY: "/dev/pts/0" }],
      ["headless linux", "linux", {}],
    ] as const) {
      const result = openViewerInBrowser(url, { platform, env, spawnProcess });
      expect(result, label).toMatchObject({ status: "skipped", reason: "headless" });
    }
    expect(spawnProcess).not.toHaveBeenCalled();

    // CI=false / CI=0 do not count as headless
    const child = makeFakeChild();
    spawnProcess.mockReturnValue(child);
    expect(openViewerInBrowser(url, { platform: "darwin", env: { CI: "false" }, spawnProcess })).toEqual({
      status: "opened",
    });
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it("spawns platform-native openers detached without a shell and survives async errors and sync throws", () => {
    const url = "http://127.0.0.1:43210/runs/r1/#cap_abc";

    for (const [platform, env, expectedCmd, expectedArgs, expectedOpts] of [
      ["darwin", {}, "open", [url], { detached: true, stdio: "ignore" }],
      ["linux", { DISPLAY: ":0" }, "xdg-open", [url], { detached: true, stdio: "ignore" }],
      ["linux", { WAYLAND_DISPLAY: "wayland-0" }, "xdg-open", [url], { detached: true, stdio: "ignore" }],
      [
        "win32",
        {},
        "rundll32.exe",
        ["url.dll,FileProtocolHandler", url],
        { detached: true, stdio: "ignore", windowsHide: true },
      ],
    ] as const) {
      const child = makeFakeChild();
      const spawnProcess = vi.fn(() => child);
      const result = openViewerInBrowser(url, { platform, env, spawnProcess });
      expect(result, platform).toEqual({ status: "opened" });
      expect(spawnProcess).toHaveBeenCalledWith(expectedCmd, expectedArgs, expectedOpts);
      expect(child.unref).toHaveBeenCalledOnce();
      // Emitting an async spawn error must never throw an unhandled 'error' event
      expect(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))).not.toThrow();
    }

    // Windows file URLs with cmd metacharacters (&, (1), %20) go directly to rundll32.exe, never cmd.exe
    const winMetaUrl = "file:///C:/Users/dev/a&b%20(1)/index.html";
    const winChild = makeFakeChild();
    const winSpawn = vi.fn((_cmd: string) => winChild);
    expect(openViewerInBrowser(winMetaUrl, { platform: "win32", env: {}, spawnProcess: winSpawn })).toEqual({
      status: "opened",
    });
    expect(winSpawn).toHaveBeenCalledWith("rundll32.exe", ["url.dll,FileProtocolHandler", winMetaUrl], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    expect(winSpawn.mock.calls[0]?.[0]).not.toMatch(/cmd/iu);

    // Unsupported platform skips cleanly without spawning
    const unusedSpawn = vi.fn();
    expect(openViewerInBrowser(url, { platform: "freebsd", env: {}, spawnProcess: unusedSpawn })).toMatchObject({
      status: "skipped",
      reason: "unsupported_platform",
    });
    expect(unusedSpawn).not.toHaveBeenCalled();

    // Synchronous spawn throw is caught and converted to a clean fallback
    const throwingSpawn = vi.fn(() => {
      throw new Error("EACCES");
    });
    expect(openViewerInBrowser(url, { platform: "darwin", env: {}, spawnProcess: throwingSpawn })).toMatchObject({
      status: "skipped",
      reason: "spawn_failed",
    });
  });
});
