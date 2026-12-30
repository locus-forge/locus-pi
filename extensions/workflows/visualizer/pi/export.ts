import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { readAuthorizedWorkflowAttempt, type ViewerOptions } from "../projection.js";
import { readVerifiedSessionJsonl } from "../sessions.js";

const DEFAULT_EXPORT_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_EXPORTS = 4;
const MAX_EXPORT_HTML_BYTES = 64 * 1024 * 1024;
const INPUT_FILENAME = "session.jsonl";
const OUTPUT_FILENAME = "export.html";

/** Deny-by-default CSP for native Pi HTML export in both embedded iframes and new tabs.
 * `sandbox allow-scripts` omits `allow-same-origin` so exported sessions run in an opaque
 * origin with no access to viewer cookies, DOM, or network requests. */
export const PI_EXPORT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";

const PI_EXPORT_ISOLATION_FLAGS = [
  "--offline",
  "--no-approve",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-mcp",
  "--no-session",
] as const;

export interface PiExportCommand {
  file: string;
  prefixArgs?: readonly string[];
}

export interface PiExportOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  command?: PiExportCommand | undefined;
}

export type PiExportResult = { status: "ok"; html: string } | { status: "timeout" | "aborted" | "failed" };

export type PiExportResponseResult =
  { ok: true; html: string } | { ok: false; status: 403 | 404 | 502 | 503 | 504; error: string };

function isContainedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Locate the installed Pi CLI from `getPackageDir()` + `package.json#bin.pi` (or a Bun compiled `pi` binary). */
export function resolvePiCliCommand(): PiExportCommand {
  try {
    const packageDir = realpathSync(getPackageDir());
    const pkg = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
      bin?: string | Record<string, unknown>;
    };
    const binRel = typeof pkg.bin === "string" ? pkg.bin : typeof pkg.bin?.pi === "string" ? pkg.bin.pi : undefined;
    if (binRel) {
      const realCli = realpathSync(path.resolve(packageDir, binRel));
      if (isContainedPath(packageDir, realCli) && lstatSync(realCli).isFile()) {
        return { file: process.execPath, prefixArgs: [realCli] };
      }
    }
  } catch {
    // Fall through to Bun standalone binary check.
  }
  if (
    "bun" in process.versions &&
    typeof process.versions.bun === "string" &&
    /^pi(?:\.exe)?$/iu.test(path.basename(process.execPath))
  ) {
    return { file: process.execPath, prefixArgs: [] };
  }
  throw new Error("Unable to locate native Pi CLI for HTML export");
}

function buildIsolatedExportEnv(tempDir: string, agentDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: tempDir,
    USERPROFILE: tempDir,
    XDG_CONFIG_HOME: tempDir,
    XDG_DATA_HOME: tempDir,
    XDG_CACHE_HOME: tempDir,
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    NO_COLOR: "1",
  };
  for (const key of ["LANG", "LC_ALL", "LC_CTYPE", "TZ", "SystemRoot", "WINDIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function runIsolatedProcess(
  file: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal | undefined },
): Promise<"ok" | "timeout" | "aborted" | "failed"> {
  if (options.signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });

    const killChild = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    };
    const finish = (outcome: "ok" | "timeout" | "aborted" | "failed"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => {
      aborted = true;
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", () => finish(aborted ? "aborted" : timedOut ? "timeout" : "failed"));
    child.once("close", (code, termSignal) => {
      if (aborted) return finish("aborted");
      if (timedOut) return finish("timeout");
      finish(code === 0 && termSignal === null ? "ok" : "failed");
    });
  });
}

function readPrivateExportHtml(tempDir: string, outputPath: string): string | undefined {
  const stat = lstatSync(outputPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  if (!isContainedPath(realpathSync(tempDir), realpathSync(outputPath))) return undefined;
  const fd = openSync(outputPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size <= 0 || opened.size > MAX_EXPORT_HTML_BYTES) return undefined;
    const html = readFileSync(fd, "utf8");
    return html.trim().length > 0 ? html : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Export already-verified Pi session JSONL through native `pi --export` inside an isolated private temp dir. */
export async function exportPiSessionHtml(
  verifiedJsonl: string,
  options: PiExportOptions = {},
): Promise<PiExportResult> {
  if (!verifiedJsonl) return { status: "failed" };
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_EXPORT_TIMEOUT_MS;
  if (options.signal?.aborted) return { status: "aborted" };

  let cli: PiExportCommand;
  try {
    cli = options.command ?? resolvePiCliCommand();
  } catch {
    return { status: "failed" };
  }

  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "locus-pi-export-")));
  try {
    chmodSync(tempDir, 0o700);
    const agentDir = path.join(tempDir, "agent");
    mkdirSync(agentDir, { mode: 0o700 });
    writeFileSync(path.join(tempDir, INPUT_FILENAME), verifiedJsonl, { encoding: "utf8", flag: "wx", mode: 0o600 });

    const outcome = await runIsolatedProcess(
      cli.file,
      [...(cli.prefixArgs ?? []), ...PI_EXPORT_ISOLATION_FLAGS, "--export", INPUT_FILENAME, OUTPUT_FILENAME],
      { cwd: tempDir, env: buildIsolatedExportEnv(tempDir, agentDir), timeoutMs, signal: options.signal },
    );
    if (outcome !== "ok") return { status: outcome };
    const html = readPrivateExportHtml(tempDir, path.join(tempDir, OUTPUT_FILENAME));
    return html === undefined ? { status: "failed" } : { status: "ok", html };
  } catch {
    return { status: "failed" };
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temporary workspace cleanup.
    }
  }
}

export function createPiSessionExporter(options: { timeoutMs?: number | undefined; signal: AbortSignal }) {
  let inFlight = 0;
  return {
    async exportForResponse(
      res: ServerResponse,
      input: ViewerOptions & { evidenceRunId: string; callId: string },
    ): Promise<PiExportResponseResult | undefined> {
      const resolved = readAuthorizedWorkflowAttempt(input);
      if (!resolved.authorized) return { ok: false, status: 403, error: "Forbidden" };
      const session = resolved.attempt ? readVerifiedSessionJsonl(input.projectRoot, resolved.attempt) : undefined;
      if (session?.status !== "ready") return { ok: false, status: 404, error: "Pi session export unavailable" };
      if (options.signal.aborted) return { ok: false, status: 503, error: "Viewer closed" };
      if (res.writableEnded || res.destroyed) return undefined;
      if (inFlight >= MAX_CONCURRENT_EXPORTS) return { ok: false, status: 503, error: "Export busy" };

      const controller = new AbortController();
      const onServerAbort = () => controller.abort();
      const onResClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      options.signal.addEventListener("abort", onServerAbort, { once: true });
      res.once("close", onResClose);
      inFlight += 1;
      try {
        const result = await exportPiSessionHtml(session.jsonl, {
          timeoutMs: options.timeoutMs,
          signal: controller.signal,
        });
        if (result.status === "ok") return { ok: true, html: result.html };
        if (result.status === "aborted") {
          return options.signal.aborted ? { ok: false, status: 503, error: "Viewer closed" } : undefined;
        }
        if (result.status === "timeout") return { ok: false, status: 504, error: "Pi session export timed out" };
        return { ok: false, status: 502, error: "Pi session export failed" };
      } finally {
        inFlight -= 1;
        options.signal.removeEventListener("abort", onServerAbort);
        res.off("close", onResClose);
      }
    },
  };
}
