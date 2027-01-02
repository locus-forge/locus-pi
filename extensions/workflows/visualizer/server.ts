import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { WorkflowDispositionStatus } from "../runtime/records/result.js";
import { assertWorkflowRunId } from "../runtime/workflow-run-layout.js";
import { renderLiveBootstrapDocument } from "./document.js";
import { createPiSessionExporter, PI_EXPORT_CSP } from "./pi/export.js";
import {
  projectWorkflowRunForServer,
  projectWorkflowRunWithExcerpts,
  readAuthorizedWorkflowTranscript,
  type ViewerState,
} from "./projection.js";
import type { ViewerDisplayLookup } from "./sessions.js";

const MAX_AUTH_BODY_BYTES = 4096;
const DEFAULT_HISTORICAL_IDLE_MS = 15 * 60_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 400;
const DEFAULT_DEBOUNCE_MS = 40;
const LOOPBACK_HOST = "127.0.0.1";
const BOOTSTRAP_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface LiveViewerServerOptions {
  lookup?: ViewerDisplayLookup;
  mode?: "live" | "historical";
  idleTimeoutMs?: number;
  reconcileIntervalMs?: number;
  debounceMs?: number;
  exportTimeoutMs?: number;
  onClose?: () => void;
}
export interface LiveViewerRunBinding {
  projectRoot: string;
  runId: string;
  runDir: string;
}
export interface LiveViewerServer {
  readonly port: number;
  readonly origin: string;
  readonly url: string | undefined;
  readonly runId: string | undefined;
  activate(binding: LiveViewerRunBinding): string;
  notifyChange(): void;
  finalize(settledStatus?: WorkflowDispositionStatus): Promise<void>;
  close(): Promise<void>;
}

function timingSafeEqualStrings(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq >= 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}
function sseJson(state: ViewerState): string {
  return JSON.stringify(state).replace(
    /[\u2028\u2029]/gu,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
function parseStrictIntParam(raw: string | null, fallback: number, min: number, max: number): number | undefined {
  if (raw === null) return fallback;
  if (!/^\d+$/u.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
}
function readJsonBody(req: IncomingMessage): Promise<{ status: number; body?: unknown }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (result: { status: number; body?: unknown }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_AUTH_BODY_BYTES) {
        req.resume();
        return done({ status: 413 });
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      try {
        done({ status: 200, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        done({ status: 400 });
      }
    });
    req.on("error", () => done({ status: 400 }));
  });
}
function parseWorkflowId(value: string): string | undefined {
  try {
    return assertWorkflowRunId(value);
  } catch {
    return undefined;
  }
}
function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}
function sendJson(res: ServerResponse, status: number, payload: unknown, extra?: Record<string, string>): void {
  setSecurityHeaders(res);
  if (extra) for (const [key, value] of Object.entries(extra)) res.setHeader(key, value);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}
function sendHtml(res: ServerResponse, html: string, csp: string): void {
  setSecurityHeaders(res);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp });
  res.end(html);
}
function closeQuietly(target: { close(): void }): void {
  try {
    target.close();
  } catch {
    // Best-effort watcher disposal.
  }
}

export async function startWorkflowViewerServer(options: LiveViewerServerOptions = {}): Promise<LiveViewerServer> {
  const mode = options.mode ?? "live";
  const idleTimeoutMs = options.idleTimeoutMs ?? (mode === "historical" ? DEFAULT_HISTORICAL_IDLE_MS : 0);
  const reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const capability = `cap_${randomBytes(24).toString("base64url")}`;
  const sessionToken = randomBytes(32).toString("base64url");

  let binding: LiveViewerRunBinding | undefined;
  let runPrefix: string | undefined;
  let cookieName: string | undefined;
  let activeUrl: string | undefined;
  let finalized = false;
  let finalizedStatus: WorkflowDispositionStatus | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let lastStateJson: string | undefined;
  const timers: Partial<Record<"debounce" | "reconcile" | "idle", ReturnType<typeof setTimeout>>> = {};
  const sseClients = new Set<ServerResponse>();
  const watchers = new Map<string, FSWatcher>();
  const closeAbort = new AbortController();
  const piExporter = createPiSessionExporter({ timeoutMs: options.exportTimeoutMs, signal: closeAbort.signal });

  const clearTimer = (kind: "debounce" | "reconcile" | "idle"): void => {
    const timer = timers[kind];
    if (timer === undefined) return;
    if (kind === "reconcile") clearInterval(timer);
    else clearTimeout(timer);
    delete timers[kind];
  };
  const stopWatchers = (): void => {
    for (const watcher of watchers.values()) closeQuietly(watcher);
    watchers.clear();
  };
  const touchIdle = (): void => {
    if (closed || idleTimeoutMs <= 0) return;
    clearTimer("idle");
    timers.idle = setTimeout(() => void api.close(), idleTimeoutMs);
    timers.idle.unref?.();
  };
  const runScope = () => ({
    projectRoot: binding!.projectRoot,
    runId: binding!.runId,
    ...(finalizedStatus === undefined ? {} : { settledStatus: finalizedStatus }),
  });
  const currentProjection = (terminal = false) => {
    if (!binding) return;
    const input = { ...runScope(), ...(finalized || !options.lookup ? {} : { lookup: options.lookup }) };
    return terminal && finalized ? projectWorkflowRunWithExcerpts(input) : projectWorkflowRunForServer(input, terminal);
  };

  const syncWatchers = (watchDirs: readonly string[]): void => {
    if (closed || finalized || mode !== "live") return;
    const wanted = new Set(watchDirs);
    for (const [dir, watcher] of watchers) {
      if (wanted.has(dir)) continue;
      closeQuietly(watcher);
      watchers.delete(dir);
    }
    for (const dir of wanted) {
      if (watchers.has(dir)) continue;
      try {
        const stat = lstatSync(dir, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
        const watcher = watch(dir, { persistent: false }, () => scheduleEmit());
        watcher.on("error", () => {
          closeQuietly(watcher);
          if (watchers.get(dir) === watcher) watchers.delete(dir);
        });
        watchers.set(dir, watcher);
      } catch {
        // Periodic reconciliation covers unwatchable or transient directories.
      }
    }
  };
  const emitState = (force: boolean): void => {
    if (closed || !binding || sseClients.size === 0) return;
    try {
      const projection = currentProjection();
      if (!projection) return;
      syncWatchers(projection.watchDirs);
      const serialized = sseJson(projection.state);
      if (!force && serialized === lastStateJson) return;
      lastStateJson = serialized;
      const frame = `event: state\ndata: ${serialized}\n\n`;
      for (const client of [...sseClients]) {
        try {
          if (client.writableEnded || client.destroyed) sseClients.delete(client);
          else client.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
    } catch {
      // Transient partial write; next tick reconciles.
    }
  };
  const scheduleEmit = (): void => {
    if (closed || finalized || !binding || sseClients.size === 0 || timers.debounce !== undefined) return;
    timers.debounce = setTimeout(() => {
      delete timers.debounce;
      emitState(false);
    }, debounceMs);
    timers.debounce.unref?.();
  };
  const ensureReconcileTimer = (): void => {
    if (closed || finalized || mode !== "live" || timers.reconcile !== undefined || sseClients.size === 0) return;
    timers.reconcile = setInterval(() => {
      if (closed || finalized || sseClients.size === 0) clearTimer("reconcile");
      else emitState(false);
    }, reconcileIntervalMs);
    timers.reconcile.unref?.();
  };

  let port = 0;
  let expectedHost = "";
  let expectedOrigin = "";
  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
      else if (!res.writableEnded) res.end();
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (closed) return sendJson(res, 503, { error: "Viewer closed" });
    const originHeader = req.headers.origin;
    if (req.headers.host !== expectedHost || (originHeader !== undefined && originHeader !== expectedOrigin))
      return sendJson(res, 403, { error: "Forbidden" });
    if (!binding || !runPrefix || !cookieName) return sendJson(res, 404, { error: "Not found" });

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", expectedOrigin);
    } catch {
      return sendJson(res, 400, { error: "Bad request" });
    }
    const pathname = parsedUrl.pathname;
    if (pathname === runPrefix) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
      setSecurityHeaders(res);
      res.writeHead(302, { Location: `${runPrefix}/` });
      res.end();
      return;
    }
    if (pathname === `${runPrefix}/`) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
      touchIdle();
      return sendHtml(res, renderLiveBootstrapDocument(), BOOTSTRAP_CSP);
    }

    const subPath = pathname.startsWith(`${runPrefix}/`)
      ? pathname.slice(runPrefix.length)
      : pathname.startsWith("/api/") || pathname === "/events"
        ? pathname
        : undefined;
    if (subPath === undefined) return sendJson(res, 404, { error: "Not found" });

    if (subPath === "/api/auth") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
      if (originHeader !== expectedOrigin) return sendJson(res, 403, { error: "Forbidden" });
      const parsed = await readJsonBody(req);
      if (parsed.status !== 200)
        return sendJson(res, parsed.status, { error: parsed.status === 413 ? "Payload too large" : "Bad request" });
      const candidate =
        typeof parsed.body === "object" && parsed.body !== null && !Array.isArray(parsed.body)
          ? (parsed.body as Record<string, unknown>).capability
          : undefined;
      if (typeof candidate !== "string") return sendJson(res, 400, { error: "Bad request" });
      if (!timingSafeEqualStrings(candidate, capability)) return sendJson(res, 403, { error: "Forbidden" });
      touchIdle();
      return sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": `${cookieName}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/` },
      );
    }

    if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
    const providedCookie = parseCookie(req.headers.cookie, cookieName);
    if (!providedCookie || !timingSafeEqualStrings(providedCookie, sessionToken))
      return sendJson(res, 401, { error: "Unauthorized" });
    touchIdle();

    if (subPath === "/api/state") {
      const projection = currentProjection();
      if (!projection) return sendJson(res, 404, { error: "Not found" });
      syncWatchers(projection.watchDirs);
      return sendJson(res, 200, projection.state);
    }
    if (subPath === "/events") {
      setSecurityHeaders(res);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      const projection = currentProjection(mode === "historical" || finalized);
      if (mode === "historical" || finalized) {
        if (projection) res.write(`event: terminal\ndata: ${sseJson(projection.state)}\n\n`);
        res.end();
        return;
      }
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
        if (sseClients.size === 0) clearTimer("reconcile");
      });
      if (projection) {
        syncWatchers(projection.watchDirs);
        lastStateJson = sseJson(projection.state);
        res.write(`event: state\ndata: ${lastStateJson}\n\n`);
      } else res.write(": connected\n\n");
      ensureReconcileTimer();
      return;
    }

    const match = /^\/api\/runs\/([^/]+)\/calls\/([^/]+)\/(transcript|pi\.html)$/u.exec(subPath);
    if (match !== null) {
      let evidenceRunId: string, callId: string;
      try {
        [evidenceRunId, callId] = [decodeURIComponent(match[1]!), decodeURIComponent(match[2]!)];
      } catch {
        return sendJson(res, 400, { error: "Bad request" });
      }
      if (!parseWorkflowId(evidenceRunId)) return sendJson(res, 403, { error: "Forbidden" });
      if (!parseWorkflowId(callId)) return sendJson(res, 400, { error: "Invalid call id" });
      const runInput = { ...runScope(), evidenceRunId, callId };
      if (match[3] === "pi.html") {
        const exported = await piExporter.exportForResponse(res, runInput);
        if (!exported || res.writableEnded || res.destroyed) return;
        return exported.ok
          ? sendHtml(res, exported.html, PI_EXPORT_CSP)
          : sendJson(res, exported.status, { error: exported.error });
      }
      const cursor = parseStrictIntParam(parsedUrl.searchParams.get("cursor"), 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = parseStrictIntParam(parsedUrl.searchParams.get("limit"), 40, 1, 100);
      if (cursor === undefined || limit === undefined) return sendJson(res, 400, { error: "Invalid transcript page" });
      const result = readAuthorizedWorkflowTranscript({
        ...runInput,
        ...(finalized || options.lookup === undefined ? {} : { lookup: options.lookup }),
        cursor,
        limit,
      });
      return result.authorized ? sendJson(res, 200, result.page) : sendJson(res, 403, { error: "Forbidden" });
    }
    sendJson(res, 404, { error: "Not found" });
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address() as AddressInfo | null;
      if (!address || typeof address.port !== "number")
        return reject(new Error("Workflow viewer failed to resolve port"));
      port = address.port;
      expectedHost = `${LOOPBACK_HOST}:${port}`;
      expectedOrigin = `http://${expectedHost}`;
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, LOOPBACK_HOST);
  });
  server.unref();

  const api: LiveViewerServer = {
    get port() {
      return port;
    },
    get origin() {
      return expectedOrigin;
    },
    get url() {
      return activeUrl;
    },
    get runId() {
      return binding?.runId;
    },
    activate(next) {
      const safeRunId = assertWorkflowRunId(next.runId);
      binding = { ...next, runId: safeRunId };
      runPrefix = `/runs/${encodeURIComponent(safeRunId)}`;
      cookieName = `locus_viewer_${port}_${safeRunId}`;
      activeUrl = `${expectedOrigin}${runPrefix}/#${capability}`;
      if (mode === "live") {
        try {
          const projection = currentProjection();
          if (projection) syncWatchers(projection.watchDirs);
        } catch {
          // Run runtime files may still be initializing; watcher sync retries on events.
        }
      } else touchIdle();
      return activeUrl;
    },
    notifyChange() {
      scheduleEmit();
    },
    async finalize(settledStatus) {
      if (closed || finalized) return;
      finalized = true;
      finalizedStatus = settledStatus;
      stopWatchers();
      clearTimer("debounce");
      clearTimer("reconcile");
      if (!binding || sseClients.size === 0) return;
      let frame = "";
      try {
        const projection = currentProjection(true);
        if (projection) frame = `event: terminal\ndata: ${sseJson(projection.state)}\n\n`;
      } catch {
        // Best-effort terminal flush.
      }
      const clients = [...sseClients];
      sseClients.clear();
      await Promise.all(
        clients.map(
          (client) =>
            new Promise<void>((resolve) => {
              if (client.writableEnded || client.destroyed) return resolve();
              const timer = setTimeout(resolve, 150);
              timer.unref?.();
              client.end(frame, () => {
                clearTimeout(timer);
                resolve();
              });
            }),
        ),
      );
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closeAbort.abort();
      for (const kind of ["debounce", "reconcile", "idle"] as const) clearTimer(kind);
      stopWatchers();
      for (const client of [...sseClients]) {
        try {
          if (!client.writableEnded && !client.destroyed) client.end();
        } catch {}
      }
      sseClients.clear();
      closePromise = new Promise<void>((resolve) => {
        server.close(() => {
          options.onClose?.();
          resolve();
        });
        server.closeAllConnections?.();
      });
      return closePromise;
    },
  };
  return api;
}
