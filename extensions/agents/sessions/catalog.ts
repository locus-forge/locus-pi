import { errorMessage } from "../../_shared/host/error-text.js";
import { statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { getAgentDir, SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { getSessionId, type ExtensionContext } from "../../_shared/host/pi-api.js";
import { sortSessions } from "./model.js";
import type {
  SessionBrowserContext,
  SessionBrowserScope,
  SessionCatalogEntry,
  SessionCatalogProgress,
} from "./types.js";

const HEADER_PROBE_BYTES = 64 * 1024;
const STAT_CONCURRENCY = 8;
const MAX_GIT_ROOT_WALK_DEPTH = 64;

export interface ResolvedSessionDirectory {
  readonly cwd: string;
  readonly sessionDir: string;
  readonly isCustomSessionDir: boolean;
  readonly gitRoot?: string;
  readonly gitRootSessionDir?: string;
}

/**
 * Walk ancestor directories without spawning git to locate the nearest enclosing Git root
 * (`.git` directory or `.git` worktree/submodule file).
 */
export function findGitRoot(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  for (let depth = 0; depth <= MAX_GIT_ROOT_WALK_DEPTH; depth++) {
    try {
      const stats = statSync(path.join(current, ".git"));
      if (stats.isDirectory() || stats.isFile()) return current;
    } catch {
      // Missing or inaccessible `.git` at this level; continue walking ancestors.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/**
 * Resolve an alternate parent Git-root scope only when distinct from the active `cwd` and session directory.
 */
export function resolveAlternateGitRoot(
  context: SessionBrowserContext,
  agentDir?: string,
): { readonly gitRoot: string; readonly gitRootSessionDir: string } | undefined {
  if (context.gitRoot === undefined || context.gitRootSessionDir === undefined) return undefined;
  const cwd = path.resolve(context.cwd);
  const gitRoot = path.resolve(context.gitRoot);
  if (gitRoot === cwd) return undefined;
  const activeSessionDir = context.sessionDir
    ? path.resolve(context.sessionDir)
    : getDefaultSessionDirPath(cwd, agentDir);
  const gitRootSessionDir = path.resolve(context.gitRootSessionDir);
  if (gitRootSessionDir === activeSessionDir) return undefined;
  return { gitRoot, gitRootSessionDir };
}

/** Project a `SessionBrowserContext` onto the requested scope without widening default `"cwd"` behavior. */
export function resolveScopedBrowserContext(
  context: SessionBrowserContext,
  scope: SessionBrowserScope,
  agentDir?: string,
): SessionBrowserContext {
  if (scope !== "git-root") return context;
  const alternate = resolveAlternateGitRoot(context, agentDir);
  if (alternate === undefined) return context;
  return { ...context, cwd: alternate.gitRoot, sessionDir: alternate.gitRootSessionDir };
}

/**
 * Pure path resolution matching Pi 1.8.0 `getDefaultSessionDirPath` without creating directories.
 * Calling Pi's exported `getDefaultSessionDir` calls `mkdirSync`, which would mutate disk on read-only browse.
 */
export function getDefaultSessionDirPath(cwd: string, agentDir = getAgentDir()): string {
  const resolvedCwd = path.resolve(cwd);
  const resolvedAgentDir = path.resolve(agentDir);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
  return path.join(resolvedAgentDir, "sessions", safePath);
}

/**
 * Resolve exact working directory and Pi session directory from the current context.
 * Never silently widens `cwd` to a parent Git repository root.
 */
export function resolveSessionDirectory(
  ctx: Pick<ExtensionContext, "cwd" | "session" | "sessionManager">,
  agentDir?: string,
): ResolvedSessionDirectory {
  const rawCwd = ctx.sessionManager?.getCwd?.()?.trim() || ctx.session?.workingDirectory || ctx.cwd || process.cwd();
  const cwd = path.resolve(rawCwd);
  const defaultDir = getDefaultSessionDirPath(cwd, agentDir);
  const reportedDir = ctx.sessionManager?.getSessionDir?.()?.trim();
  const sessionDir = reportedDir ? path.resolve(reportedDir) : defaultDir;
  const isCustomSessionDir = path.resolve(sessionDir) !== path.resolve(defaultDir);
  if (!isCustomSessionDir) {
    const gitRoot = findGitRoot(cwd);
    if (gitRoot !== undefined && gitRoot !== cwd) {
      const gitRootSessionDir = getDefaultSessionDirPath(gitRoot, agentDir);
      if (path.resolve(gitRootSessionDir) !== sessionDir) {
        return { cwd, sessionDir, isCustomSessionDir, gitRoot, gitRootSessionDir };
      }
    }
  }
  return { cwd, sessionDir, isCustomSessionDir };
}

/** Snapshot plain session-browser metadata without capturing `ExtensionContext` or `ExtensionCommandContext`. */
export function buildSessionBrowserContext(
  ctx: ExtensionContext,
  options: { readonly canResume: boolean; readonly sourceEpoch: number; readonly agentDir?: string },
): SessionBrowserContext {
  const resolved = resolveSessionDirectory(ctx, options.agentDir);
  const rawSessionId = getSessionId(ctx);
  const currentSessionId = rawSessionId && rawSessionId !== "unknown-session" ? rawSessionId : undefined;
  const rawSessionFile = ctx.sessionManager?.getSessionFile?.()?.trim();
  const currentSessionFile = rawSessionFile ? path.resolve(rawSessionFile) : undefined;
  return {
    cwd: resolved.cwd,
    sessionDir: resolved.sessionDir,
    ...(resolved.gitRoot !== undefined ? { gitRoot: resolved.gitRoot } : {}),
    ...(resolved.gitRootSessionDir !== undefined ? { gitRootSessionDir: resolved.gitRootSessionDir } : {}),
    ...(currentSessionId !== undefined ? { currentSessionId } : {}),
    ...(currentSessionFile !== undefined ? { currentSessionFile } : {}),
    canResume: options.canResume,
    sourceEpoch: options.sourceEpoch,
  };
}

/** Per-instance read-only discovery and `(path, mtimeMs, size)` metadata cache for saved Pi sessions. */
export class SessionCatalog {
  readonly #cache = new Map<string, SessionCatalogEntry>();

  clear(): void {
    this.#cache.clear();
  }

  async list(
    context: SessionBrowserContext,
    options: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (progress: SessionCatalogProgress) => void;
      readonly agentDir?: string;
    } = {},
  ): Promise<SessionCatalogProgress> {
    const { signal, onProgress } = options;
    signal?.throwIfAborted();

    const cwd = path.resolve(context.cwd);
    const defaultDir = getDefaultSessionDirPath(cwd, options.agentDir);
    const sessionDir = context.sessionDir ? path.resolve(context.sessionDir) : defaultDir;
    const isCustomSessionDir = path.resolve(sessionDir) !== path.resolve(defaultDir);

    let dirExists = false;
    try {
      const dirStats = await stat(sessionDir);
      dirExists = dirStats.isDirectory();
      if (!dirExists) {
        const result: SessionCatalogProgress = {
          loaded: 0,
          total: 0,
          entries: [],
          loading: false,
          sessionDir,
          error: `Session directory is not a directory: ${sessionDir}`,
        };
        onProgress?.(result);
        return result;
      }
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        const empty: SessionCatalogProgress = { loaded: 0, total: 0, entries: [], loading: false, sessionDir };
        onProgress?.(empty);
        return empty;
      }
      const failed: SessionCatalogProgress = {
        loaded: 0,
        total: 0,
        entries: [],
        loading: false,
        sessionDir,
        error: `Cannot read session directory: ${errorMessage(error)}`,
      };
      onProgress?.(failed);
      return failed;
    }

    const listed = await SessionManager.list(
      cwd,
      sessionDir,
      (loaded, total, partialSessions) => {
        if (signal?.aborted || partialSessions === undefined) return;
        const partial = sortSessions(partialSessions.map((info) => this.#fromSessionInfo(info, context)));
        onProgress?.({ loaded, total, entries: partial, loading: true, sessionDir });
      },
      signal,
    );
    signal?.throwIfAborted();

    const entries: SessionCatalogEntry[] = [];
    const seenPaths = new Set<string>();

    const hydrated = await mapWithLimit(listed, STAT_CONCURRENCY, signal, async (info) => {
      const resolvedPath = path.resolve(info.path);
      seenPaths.add(resolvedPath);
      return this.#hydrateInfo(info, resolvedPath, context);
    });
    entries.push(...hydrated);

    // Surface unreadable/corrupt `.jsonl` files in this directory individually instead of hiding or crashing.
    let dirFiles: string[] = [];
    try {
      dirFiles = (await readdir(sessionDir)).filter((name) => name.endsWith(".jsonl")).sort();
    } catch {
      dirFiles = [];
    }

    const missingFiles = dirFiles
      .map((file) => path.resolve(path.join(sessionDir, file)))
      .filter((filePath) => !seenPaths.has(filePath));

    const brokenEntries = await mapWithLimit(missingFiles, STAT_CONCURRENCY, signal, async (filePath) =>
      this.#probeMissingFile(filePath, cwd, isCustomSessionDir, context, signal),
    );
    for (const entry of brokenEntries) {
      if (entry !== undefined) entries.push(entry);
    }

    const sorted = sortSessions(entries);
    const done: SessionCatalogProgress = {
      loaded: sorted.length,
      total: sorted.length,
      entries: sorted,
      loading: false,
      sessionDir,
    };
    onProgress?.(done);
    return done;
  }

  #fromSessionInfo(info: SessionInfo, context: SessionBrowserContext, mtimeMs = 0, sizeBytes = 0): SessionCatalogEntry {
    const resolvedPath = path.resolve(info.path);
    const createdAtMs = toValidTimestamp(info.created?.getTime(), mtimeMs);
    const updatedAtMs = toValidTimestamp(info.modified?.getTime(), mtimeMs || createdAtMs);
    const firstUserPrompt = info.firstMessage && info.firstMessage !== "(no messages)" ? info.firstMessage : undefined;
    const isCurrent = matchesCurrentSession(resolvedPath, info.id, context);
    return {
      identity: { path: resolvedPath, id: info.id },
      path: resolvedPath,
      id: info.id,
      cwd: info.cwd || context.cwd,
      ...(info.name !== undefined && info.name.trim() !== "" ? { name: info.name.trim() } : {}),
      ...(info.parentSessionPath !== undefined ? { parentSessionPath: info.parentSessionPath } : {}),
      createdAtMs,
      updatedAtMs,
      mtimeMs,
      sizeBytes,
      ...(firstUserPrompt !== undefined ? { firstUserPrompt } : {}),
      isCurrent,
      rawMessageCount: info.messageCount,
    };
  }

  async #hydrateInfo(
    info: SessionInfo,
    resolvedPath: string,
    context: SessionBrowserContext,
  ): Promise<SessionCatalogEntry> {
    let mtimeMs = info.modified?.getTime() ?? 0;
    let sizeBytes = 0;
    try {
      const fileStats = await stat(resolvedPath);
      mtimeMs = fileStats.mtimeMs;
      sizeBytes = fileStats.size;
    } catch (error) {
      const fallback = this.#fromSessionInfo(info, context);
      return { ...fallback, unreadableReason: `Cannot stat session file: ${errorMessage(error)}` };
    }
    const cacheKey = `${resolvedPath}\0${mtimeMs}\0${sizeBytes}`;
    const cached = this.#cache.get(cacheKey);
    const isCurrent = matchesCurrentSession(resolvedPath, info.id, context);
    if (cached !== undefined) {
      return cached.isCurrent === isCurrent ? cached : { ...cached, isCurrent };
    }
    const entry = this.#fromSessionInfo(info, context, mtimeMs, sizeBytes);
    this.#cache.set(cacheKey, entry);
    return entry;
  }

  async #probeMissingFile(
    filePath: string,
    cwd: string,
    isCustomSessionDir: boolean,
    context: SessionBrowserContext,
    signal?: AbortSignal,
  ): Promise<SessionCatalogEntry | undefined> {
    signal?.throwIfAborted();
    let mtimeMs = 0;
    let sizeBytes = 0;
    try {
      const info = await stat(filePath);
      if (!info.isFile()) return undefined;
      mtimeMs = info.mtimeMs;
      sizeBytes = info.size;
    } catch (error) {
      signal?.throwIfAborted();
      return unreadableEntry(filePath, cwd, 0, 0, errorMessage(error), context);
    }

    const cacheKey = `${filePath}\0${mtimeMs}\0${sizeBytes}`;
    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) {
      const isCurrent = matchesCurrentSession(filePath, cached.id, context);
      return cached.isCurrent === isCurrent ? cached : { ...cached, isCurrent };
    }

    try {
      const headerLine = await readFirstNonEmptyLine(filePath, signal);
      if (headerLine === undefined) {
        const emptyEntry = unreadableEntry(filePath, cwd, mtimeMs, sizeBytes, "Empty session file", context);
        this.#cache.set(cacheKey, emptyEntry);
        return emptyEntry;
      }
      const parsed = JSON.parse(headerLine) as Record<string, unknown>;
      if (parsed?.type === "session" && typeof parsed.id === "string" && parsed.id.trim() !== "") {
        const entryCwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
        if (isCustomSessionDir && !cwdMatches(entryCwd, cwd)) {
          // Valid session belonging to another cwd in a shared custom --session-dir.
          return undefined;
        }
        // Header looks valid, yet SessionManager.list skipped it (for example malformed body or mid-write).
        const entry = unreadableEntry(
          filePath,
          entryCwd || cwd,
          mtimeMs,
          sizeBytes,
          "Session file could not be indexed",
          context,
          parsed.id,
        );
        this.#cache.set(cacheKey, entry);
        return entry;
      }
      const invalidHeader = unreadableEntry(filePath, cwd, mtimeMs, sizeBytes, "Missing valid session header", context);
      this.#cache.set(cacheKey, invalidHeader);
      return invalidHeader;
    } catch (error) {
      signal?.throwIfAborted();
      const failed = unreadableEntry(filePath, cwd, mtimeMs, sizeBytes, errorMessage(error), context);
      this.#cache.set(cacheKey, failed);
      return failed;
    }
  }
}

function unreadableEntry(
  filePath: string,
  cwd: string,
  mtimeMs: number,
  sizeBytes: number,
  reason: string,
  context: SessionBrowserContext,
  id = path.basename(filePath),
): SessionCatalogEntry {
  const isCurrent = matchesCurrentSession(filePath, id, context);
  return {
    identity: { path: filePath, id },
    path: filePath,
    id,
    cwd,
    createdAtMs: mtimeMs,
    updatedAtMs: mtimeMs,
    mtimeMs,
    sizeBytes,
    isCurrent,
    unreadableReason: reason,
  };
}

function matchesCurrentSession(filePath: string, id: string, context: SessionBrowserContext): boolean {
  if (context.currentSessionFile !== undefined) {
    return path.resolve(filePath) === path.resolve(context.currentSessionFile);
  }
  return context.currentSessionId !== undefined && id === context.currentSessionId;
}

function cwdMatches(entryCwd: string, targetCwd: string): boolean {
  if (!entryCwd) return false;
  return path.resolve(entryCwd) === path.resolve(targetCwd);
}

function toValidTimestamp(candidate: number | undefined, fallback: number): number {
  return candidate !== undefined && Number.isFinite(candidate) && candidate > 0 ? candidate : fallback;
}

async function readFirstNonEmptyLine(filePath: string, signal?: AbortSignal): Promise<string | undefined> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HEADER_PROBE_BYTES);
    let text = "";
    let offset = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead === 0) break;
      text += buffer.subarray(0, bytesRead).toString("utf8");
      offset += bytesRead;
      const lines = text.split(/\r?\n/u);
      for (let i = 0; i < lines.length - 1; i++) {
        const trimmed = lines[i]!.trim();
        if (trimmed !== "") return trimmed;
      }
      if (offset >= 1024 * 1024) break;
    }
    const last = text.trim();
    return last === ""
      ? undefined
      : last
          .split(/\r?\n/u)
          .find((line) => line.trim() !== "")
          ?.trim();
  } finally {
    await handle.close();
  }
}

async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      signal?.throwIfAborted();
      const index = nextIndex++;
      results[index] = await mapper(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}
