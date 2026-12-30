import type { ExtensionContext } from "../../../_shared/host/pi-api.js";
import { getProjectRoot } from "../../../_shared/host/pi-api.js";
import { agentLiveStore } from "../../../_shared/agent-runtime/agent-live-store.js";
import { workflowCallSessionDisplay } from "../../runtime/workflow-live.js";
import { projectWorkflowDisposition } from "../../runtime/outcome/disposition.js";
import type { WorkflowDispositionStatus } from "../../runtime/records/result.js";
import {
  removeWorkflowRunFile,
  replaceWorkflowRunFileAtomically,
  workflowRunFileExists,
  workflowRunViewerHtmlPath,
  workflowRunViewerMetadataPath,
} from "../../runtime/workflow-run-layout.js";
import {
  runWorkflowScript,
  type RunWorkflowScriptOptions,
  type RunWorkflowScriptResult,
} from "../../runtime/workflow-runner.js";
import { writeWorkflowRunSnapshotHtml } from "../projection.js";
import { startWorkflowViewerServer, type LiveViewerServer, type LiveViewerServerOptions } from "../server.js";
import type { ViewerDisplay } from "../sessions.js";

const LIVE_VIEWER_SETTING_KEY = "locus.workflowLiveViewer";
const MAX_RETAINED_SETTLED_HTML_PATHS = 32;

export interface WorkflowViewerMetadata {
  version: 1;
  pid: number;
  runId: string;
  url: string;
  htmlPath: string;
  startedAt: string;
}

export interface ActiveWorkflowViewerEntry {
  runId: string;
  runDir: string;
  url: string;
  htmlPath?: string;
}

export interface WorkflowViewerControllerOptions {
  startServer?: (options?: LiveViewerServerOptions) => Promise<LiveViewerServer>;
}

export interface WorkflowViewerController {
  runScript(
    options: RunWorkflowScriptOptions,
    runFn?: (options: RunWorkflowScriptOptions) => Promise<RunWorkflowScriptResult>,
  ): Promise<RunWorkflowScriptResult>;
  liveRun(runId?: string): ActiveWorkflowViewerEntry | undefined;
  liveUrl(runId: string): string | undefined;
  consumeSettledHtmlPath(runId: string): string | undefined;
  openHistorical(input: {
    projectRoot: string;
    runId: string;
    runDir: string;
    idleTimeoutMs?: number;
  }): Promise<{ url: string; htmlPath: string; live: boolean }>;
  disposeAll(): Promise<void>;
}

export function liveWorkflowDisplayLookup(runId: string, callId: string): ViewerDisplay | undefined {
  const display = workflowCallSessionDisplay(runId, callId);
  if (display === undefined) return undefined;
  return {
    ...(display.contextTokens !== undefined ? { contextTokens: display.contextTokens } : {}),
    ...(display.contextWindow !== undefined ? { contextWindow: display.contextWindow } : {}),
    ...(display.contextPercent !== undefined ? { contextPercent: display.contextPercent } : {}),
    ...(display.model !== undefined ? { executedModel: display.model } : {}),
    ...(display.thinking !== undefined ? { thinking: display.thinking } : {}),
  };
}

function isLiveViewerDisabled(ctx: ExtensionContext): boolean {
  try {
    return ctx.settings?.get(LIVE_VIEWER_SETTING_KEY) === false;
  } catch {
    return false;
  }
}

function settledDispositionStatus(result: RunWorkflowScriptResult): WorkflowDispositionStatus | undefined {
  const status = projectWorkflowDisposition({
    ok: result.ok,
    result: result.result,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.disposition !== undefined ? { disposition: result.disposition } : {}),
  }).status;
  return status === "unknown" ? undefined : status;
}

export function createWorkflowViewerController(
  controllerOptions: WorkflowViewerControllerOptions = {},
): WorkflowViewerController {
  const startServer = controllerOptions.startServer ?? startWorkflowViewerServer;
  const activeRuns = new Map<string, ActiveWorkflowViewerEntry & { server: LiveViewerServer }>();
  const historicalRuns = new Map<string, { url: string; htmlPath: string; server: LiveViewerServer }>();
  const settledHtmlPaths = new Map<string, string>();
  const pendingServers = new Set<LiveViewerServer>();

  const rememberSettledHtmlPath = (runId: string, htmlPath: string): void => {
    settledHtmlPaths.delete(runId);
    settledHtmlPaths.set(runId, htmlPath);
    while (settledHtmlPaths.size > MAX_RETAINED_SETTLED_HTML_PATHS) {
      const oldest = settledHtmlPaths.keys().next().value;
      if (oldest === undefined) break;
      settledHtmlPaths.delete(oldest);
    }
  };

  async function runWithLiveViewer(
    options: RunWorkflowScriptOptions,
    runFn: (options: RunWorkflowScriptOptions) => Promise<RunWorkflowScriptResult>,
  ): Promise<RunWorkflowScriptResult> {
    let server: LiveViewerServer | undefined;
    try {
      server = await startServer({ lookup: liveWorkflowDisplayLookup, mode: "live" });
      pendingServers.add(server);
    } catch {
      server = undefined;
    }

    let started: { projectRoot: string; runId: string; runDir: string } | undefined;
    let storeListener: (() => void) | undefined;

    const wrappedOptions: RunWorkflowScriptOptions = {
      ...options,
      onRunStart: ({ runId, runDir }) => {
        const projectRoot = getProjectRoot(options.ctx);
        started = { projectRoot, runId, runDir };
        let url: string | undefined;
        let initialHtmlPath: string | undefined;
        if (server !== undefined) {
          try {
            url = server.activate({ projectRoot, runId, runDir });
          } catch {
            url = undefined;
          }
        }
        try {
          initialHtmlPath = writeWorkflowRunSnapshotHtml({ projectRoot, runId, lookup: liveWorkflowDisplayLookup });
        } catch {
          initialHtmlPath = undefined;
        }
        if (url !== undefined) {
          try {
            const metadata: WorkflowViewerMetadata = {
              version: 1,
              pid: process.pid,
              runId,
              url,
              htmlPath: initialHtmlPath ?? workflowRunViewerHtmlPath(runDir),
              startedAt: new Date().toISOString(),
            };
            replaceWorkflowRunFileAtomically(
              runDir,
              workflowRunViewerMetadataPath(runDir),
              `${JSON.stringify(metadata, null, 2)}\n`,
              { mode: 0o600 },
            );
          } catch {
            // Viewer metadata write failure degrades cleanly without aborting the run.
          }
        }
        if (server !== undefined && url !== undefined) {
          activeRuns.set(runId, {
            runId,
            runDir,
            url,
            ...(initialHtmlPath === undefined ? {} : { htmlPath: initialHtmlPath }),
            server,
          });
          storeListener = () => server?.notifyChange();
          agentLiveStore.emitter.on("change", storeListener);
        }
        options.onRunStart?.({ runId, runDir });
      },
      onEvent: (line) => {
        options.onEvent?.(line);
        server?.notifyChange();
      },
    };

    let result: RunWorkflowScriptResult | undefined;
    let failure: unknown;
    let hasFailure = false;
    try {
      result = await runFn(wrappedOptions);
    } catch (error) {
      failure = error;
      hasFailure = true;
    }

    if (storeListener !== undefined) {
      agentLiveStore.emitter.off("change", storeListener);
      storeListener = undefined;
    }

    if (started !== undefined) {
      const settledStatus: WorkflowDispositionStatus | undefined =
        result !== undefined ? settledDispositionStatus(result) : options.signal?.aborted ? "cancelled" : "failed";
      try {
        const finalizedHtmlPath = writeWorkflowRunSnapshotHtml({
          projectRoot: started.projectRoot,
          runId: started.runId,
          ...(settledStatus === undefined ? {} : { settledStatus }),
        });
        rememberSettledHtmlPath(started.runId, finalizedHtmlPath);
      } catch {
        // Snapshot failure degrades cleanly without changing workflow outcome.
      }
      if (server !== undefined) {
        try {
          await server.finalize(settledStatus);
        } catch {
          // Best-effort terminal SSE flush.
        }
      }
      try {
        const metadataPath = workflowRunViewerMetadataPath(started.runDir);
        if (workflowRunFileExists(started.runDir, metadataPath)) removeWorkflowRunFile(started.runDir, metadataPath);
      } catch {
        // Best-effort metadata cleanup.
      }
      if (activeRuns.get(started.runId)?.server === server) activeRuns.delete(started.runId);
    }

    if (server !== undefined) {
      pendingServers.delete(server);
      try {
        await server.close();
      } catch {
        // Best-effort server shutdown.
      }
    }

    if (hasFailure) throw failure;
    return result!;
  }

  return {
    runScript(options, runFn = runWorkflowScript) {
      // Standard unit test harnesses opt out synchronously so mocked launch tests
      // incur zero extra microtasks or loopback binds.
      if (isLiveViewerDisabled(options.ctx)) return runFn(options);
      return runWithLiveViewer(options, runFn);
    },
    liveRun(runId) {
      if (runId !== undefined) {
        const entry = activeRuns.get(runId);
        return entry === undefined
          ? undefined
          : {
              runId: entry.runId,
              runDir: entry.runDir,
              url: entry.url,
              ...(entry.htmlPath === undefined ? {} : { htmlPath: entry.htmlPath }),
            };
      }
      const latest = [...activeRuns.values()].at(-1);
      return latest === undefined
        ? undefined
        : {
            runId: latest.runId,
            runDir: latest.runDir,
            url: latest.url,
            ...(latest.htmlPath === undefined ? {} : { htmlPath: latest.htmlPath }),
          };
    },
    liveUrl(runId) {
      return activeRuns.get(runId)?.url;
    },
    consumeSettledHtmlPath(runId) {
      const htmlPath = settledHtmlPaths.get(runId);
      if (htmlPath !== undefined) settledHtmlPaths.delete(runId);
      return htmlPath;
    },
    async openHistorical({ projectRoot, runId, runDir, idleTimeoutMs }) {
      const active = activeRuns.get(runId);
      if (active !== undefined) {
        return { url: active.url, htmlPath: active.htmlPath ?? workflowRunViewerHtmlPath(runDir), live: true };
      }
      const key = `${projectRoot}\u0000${runId}`;
      const existing = historicalRuns.get(key);
      if (existing !== undefined) return { url: existing.url, htmlPath: existing.htmlPath, live: false };

      let htmlPath = workflowRunViewerHtmlPath(runDir);
      if (!workflowRunFileExists(runDir, htmlPath)) {
        try {
          htmlPath = writeWorkflowRunSnapshotHtml({ projectRoot, runId });
        } catch {
          // Keep expected path even if run directory is read-only.
        }
      }
      const server = await startServer({
        mode: "historical",
        ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
        onClose: () => {
          if (historicalRuns.get(key)?.server === server) historicalRuns.delete(key);
        },
      });
      const url = server.activate({ projectRoot, runId, runDir });
      historicalRuns.set(key, { url, htmlPath, server });
      return { url, htmlPath, live: false };
    },
    async disposeAll() {
      const servers = new Set<LiveViewerServer>([
        ...pendingServers,
        ...[...activeRuns.values()].map((entry) => entry.server),
        ...[...historicalRuns.values()].map((entry) => entry.server),
      ]);
      pendingServers.clear();
      activeRuns.clear();
      historicalRuns.clear();
      await Promise.allSettled([...servers].map((server) => server.close()));
    },
  };
}
