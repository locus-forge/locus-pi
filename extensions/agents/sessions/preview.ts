import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import {
  parseSessionEntries,
  SessionManager,
  type BranchSummaryEntry,
  type CompactionEntry,
  type FileEntry,
  type SessionEntry,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { sessionIdentityKey } from "./model.js";
import type {
  SessionBranchItem,
  SessionBranchView,
  SessionCatalogEntry,
  SessionIdentity,
  SessionPreview,
} from "./types.js";

export const LARGE_SESSION_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PREVIEW_CONCURRENCY = 3;
const LARGE_READ_CHUNK_BYTES = 256 * 1024;
const MAX_FULL_READ_BYTES = 32 * 1024 * 1024;

export type HeaderProbeResult =
  | { readonly ok: true; readonly header: SessionHeader; readonly mtimeMs: number; readonly sizeBytes: number }
  | { readonly ok: false; readonly reason: string };

export interface ReadSessionOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (loadedBytes: number, totalBytes: number) => void;
  readonly largeThresholdBytes?: number;
  readonly maxFullReadBytes?: number;
}

interface ParsedContent {
  readonly header: SessionHeader;
  readonly entries: FileEntry[];
  readonly hasPartialTail: boolean;
  readonly skippedMalformedLines: number;
  readonly truncated: boolean;
  readonly headFirstUserPrompt?: string;
}

/** Strictly read-only header verification for pre-resume checks; never migrates or writes. */
export async function readSessionHeaderFromFile(filePath: string, signal?: AbortSignal): Promise<HeaderProbeResult> {
  signal?.throwIfAborted();
  let handle: FileHandle | undefined;
  try {
    const stats = await stat(filePath);
    if (!stats.isFile()) return { ok: false, reason: "Target session path is not a file." };
    handle = await open(filePath, "r");
    const decoder = new StringDecoder("utf8");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let text = "";
    for (let offset = 0; offset < 1024 * 1024;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      if (bytesRead === 0) break;
      text += decoder.write(buf.subarray(0, bytesRead));
      offset += bytesRead;
      const nl = text.indexOf("\n");
      if (nl >= 0) {
        const line = text.slice(0, nl).trim();
        if (line !== "") return parseHeaderLine(line, stats.mtimeMs, stats.size);
      }
    }
    const first = (text + decoder.end())
      .split(/\r?\n/u)
      .find((l) => l.trim() !== "")
      ?.trim();
    return first ? parseHeaderLine(first, stats.mtimeMs, stats.size) : { ok: false, reason: "Session file is empty." };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return { ok: false, reason: `Cannot read session file: ${errorMessage(error)}` };
  } finally {
    await handle?.close();
  }
}

function parseHeaderLine(line: string, mtimeMs: number, sizeBytes: number): HeaderProbeResult {
  try {
    const parsed = JSON.parse(line) as Partial<SessionHeader>;
    if (parsed?.type !== "session" || typeof parsed.id !== "string" || parsed.id.trim() === "") {
      return { ok: false, reason: "Missing valid session header." };
    }
    return { ok: true, header: parsed as SessionHeader, mtimeMs, sizeBytes };
  } catch {
    return { ok: false, reason: "Corrupted session header JSON." };
  }
}

/** Read a saved Pi session file read-only and extract its latest-branch preview. */
export async function readSessionPreviewFromFile(
  entry: SessionCatalogEntry,
  options: ReadSessionOptions = {},
): Promise<SessionPreview> {
  return (await readSessionBranchViewFromFile(entry, options)).preview;
}

/** Read a saved Pi session file read-only and reconstruct its latest active branch for viewing. */
export async function readSessionBranchViewFromFile(
  entry: SessionCatalogEntry,
  options: ReadSessionOptions = {},
): Promise<SessionBranchView> {
  options.signal?.throwIfAborted();
  let mtimeMs = 0;
  let sizeBytes = 0;
  let parsed: ParsedContent;
  try {
    const fileStats = await stat(entry.path);
    mtimeMs = fileStats.mtimeMs;
    sizeBytes = fileStats.size;
    if (!fileStats.isFile()) return errorBranchView(entry, mtimeMs, sizeBytes, "Session path is not a regular file.");
    parsed = await loadReadOnlyEntries(entry.path, sizeBytes, options);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return errorBranchView(entry, mtimeMs, sizeBytes, errorMessage(error));
  }

  // Deep-clone before SessionManager.inMemory because Pi runs migrateSessionEntries in place.
  const sessionCwd = typeof parsed.header.cwd === "string" && parsed.header.cwd !== "" ? parsed.header.cwd : entry.cwd;
  const manager = SessionManager.inMemory(sessionCwd, undefined, structuredClone(parsed.entries));
  const fullBranch = manager.getBranch();
  const contextEntries = manager.buildContextEntries();
  const projection = manager.buildSessionProjection();

  const sessionName = manager.getSessionName()?.trim() || entry.name;
  const compactions = fullBranch.filter((item): item is CompactionEntry => item.type === "compaction");
  const latestCompaction = compactions.at(-1);
  const compactedBeforeCount = computeCompactedBeforeCount(fullBranch, latestCompaction);
  const branchSummaries = contextEntries.filter((item): item is BranchSummaryEntry => item.type === "branch_summary");
  const model = projection.model
    ? projection.model.provider
      ? `${projection.model.provider}/${projection.model.modelId}`
      : projection.model.modelId
    : undefined;
  const branchMessageCount = projection.entries.filter(
    (p) => p.sourceEntry.type === "message" && p.messages.length > 0,
  ).length;

  const fullBranchPrompts = extractUserPrompts(fullBranch);
  const contextPrompts = extractUserPrompts(contextEntries);
  const firstFromContext = contextPrompts[0];
  const firstFromFull = fullBranchPrompts[0] ?? parsed.headFirstUserPrompt;
  const firstUserPromptCompacted =
    compactions.length > 0 && firstFromFull !== undefined && firstFromFull !== firstFromContext;
  const firstUserPrompt = (firstFromFull ?? firstFromContext) || entry.firstUserPrompt;
  const lastUserPrompt = contextPrompts.at(-1) ?? fullBranchPrompts.at(-1);
  const lastAssistantReply = extractLastAssistantReply(projection.messages);

  const preview: SessionPreview = {
    ...basePreview(entry, parsed.header.id, sessionCwd, mtimeMs, sizeBytes),
    ...(sessionName !== undefined ? { name: sessionName } : {}),
    ...(firstUserPrompt !== undefined ? { firstUserPrompt } : {}),
    ...(firstUserPromptCompacted ? { firstUserPromptCompacted: true } : {}),
    ...(lastUserPrompt !== undefined ? { lastUserPrompt } : {}),
    ...(lastAssistantReply !== undefined ? { lastAssistantReply } : {}),
    ...(model !== undefined ? { model } : {}),
    branchMessageCount,
    hasCompaction: compactions.length > 0,
    compactionCount: compactions.length,
    ...(compactedBeforeCount !== undefined ? { compactedBeforeCount } : {}),
    ...(latestCompaction?.summary ? { compactionSummary: latestCompaction.summary } : {}),
    hasBranchSummary: branchSummaries.length > 0,
    branchSummaryCount: branchSummaries.length,
    hasPartialTail: parsed.hasPartialTail,
    skippedMalformedLines: parsed.skippedMalformedLines,
    truncated: parsed.truncated,
  };
  return {
    identity: preview.identity,
    cwd: sessionCwd,
    ...(sessionName !== undefined ? { name: sessionName } : {}),
    updatedAtMs: entry.updatedAtMs || mtimeMs,
    preview,
    items: buildBranchItems(projection.entries),
  };
}

function basePreview(
  entry: SessionCatalogEntry,
  id: string,
  cwd: string,
  mtimeMs: number,
  sizeBytes: number,
): SessionPreview {
  return {
    identity: { path: entry.path, id },
    mtimeMs,
    sizeBytes,
    cwd,
    branchMessageCount: 0,
    hasCompaction: false,
    compactionCount: 0,
    hasBranchSummary: false,
    branchSummaryCount: 0,
    hasPartialTail: false,
    skippedMalformedLines: 0,
    truncated: false,
  };
}

function computeCompactedBeforeCount(
  fullBranch: readonly SessionEntry[],
  latest: CompactionEntry | undefined,
): number | undefined {
  if (latest === undefined) return undefined;
  const compIdx = fullBranch.findIndex((item) => item.id === latest.id);
  const kept = fullBranch.findIndex((item) => item.id === latest.firstKeptEntryId);
  if (compIdx < 0) return kept > 0 ? kept : undefined;
  const count = kept >= 0 ? Math.min(kept, compIdx) : compIdx;
  return count > 0 ? count : undefined;
}

function buildBranchItems(
  projectedEntries: ReturnType<SessionManager["buildSessionProjection"]>["entries"],
): SessionBranchItem[] {
  const items: SessionBranchItem[] = [];
  for (let i = 0; i < projectedEntries.length; i++) {
    const { sourceEntry: src, messages } = projectedEntries[i]!;
    if (src.type === "compaction") {
      if (i === 0)
        items.push({
          kind: "compaction",
          summary: src.summary,
          tokensBefore: src.tokensBefore,
          timestamp: src.timestamp,
        });
    } else if (src.type === "branch_summary") {
      items.push({ kind: "branch_summary", summary: src.summary, fromId: src.fromId, timestamp: src.timestamp });
    } else for (const message of messages) items.push({ kind: "message", message });
  }
  return items;
}

async function loadReadOnlyEntries(
  filePath: string,
  sizeBytes: number,
  options: ReadSessionOptions,
): Promise<ParsedContent> {
  const largeThreshold = options.largeThresholdBytes ?? LARGE_SESSION_THRESHOLD_BYTES;
  const maxFullBytes = options.maxFullReadBytes ?? MAX_FULL_READ_BYTES;
  if (sizeBytes <= largeThreshold) {
    options.signal?.throwIfAborted();
    const raw = await readFile(filePath, "utf8");
    options.signal?.throwIfAborted();
    return parseRawSessionText(raw, false);
  }
  const handle = await open(filePath, "r");
  const report = (n: number) => options.onProgress?.(n, sizeBytes);
  try {
    report(0);
    if (sizeBytes <= maxFullBytes)
      return parseRawSessionText(await readRangeUtf8(handle, 0, sizeBytes, options.signal, report), false);
    const headLen = Math.min(512 * 1024, sizeBytes);
    const headParsed = parseSessionEntries(await readRangeUtf8(handle, 0, headLen, options.signal, report));
    const header = findValidHeader(headParsed);
    const headFirstUserPrompt = extractUserPrompts(
      headParsed.filter((item): item is SessionEntry => item.type !== "session"),
    )[0];
    const tailStart = Math.max(0, sizeBytes - 3 * 1024 * 1024);
    let tailText = await readRangeUtf8(handle, tailStart, sizeBytes - tailStart, options.signal, (n) =>
      report(Math.min(sizeBytes, headLen + n)),
    );
    if (tailStart > 0) tailText = tailText.includes("\n") ? tailText.slice(tailText.indexOf("\n") + 1) : "";
    const parsed = parseRawSessionText(`${JSON.stringify(header)}\n${tailText}`, true);
    return headFirstUserPrompt !== undefined ? { ...parsed, headFirstUserPrompt } : parsed;
  } finally {
    await handle.close();
  }
}

async function readRangeUtf8(
  handle: FileHandle,
  startOffset: number,
  length: number,
  signal: AbortSignal | undefined,
  onRead: (bytesReadSoFar: number) => void,
): Promise<string> {
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.allocUnsafe(LARGE_READ_CHUNK_BYTES);
  const chunks: string[] = [];
  for (let readTotal = 0; readTotal < length;) {
    signal?.throwIfAborted();
    const toRead = Math.min(buffer.length, length - readTotal);
    const { bytesRead } = await handle.read(buffer, 0, toRead, startOffset + readTotal);
    if (bytesRead === 0) break;
    chunks.push(decoder.write(buffer.subarray(0, bytesRead)));
    readTotal += bytesRead;
    onRead(readTotal);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const remainder = decoder.end();
  return remainder ? chunks.join("") + remainder : chunks.join("");
}

function findValidHeader(entries: readonly FileEntry[]): SessionHeader {
  const header = entries.find((entry): entry is SessionHeader => entry.type === "session");
  if (header === undefined || typeof header.id !== "string" || header.id.trim() === "")
    throw new Error("Missing or invalid session header.");
  return header;
}

function parseRawSessionText(raw: string, truncated: boolean): ParsedContent {
  const rawLines = raw.split(/\r?\n/u);
  let lastIdx = rawLines.length - 1;
  while (lastIdx >= 0 && rawLines[lastIdx]!.trim() === "") lastIdx -= 1;
  if (lastIdx < 0) throw new Error("Session file is empty.");
  let hasPartialTail = false;
  let skippedMalformedLines = 0;
  const validLines: string[] = [];
  for (let i = 0; i <= lastIdx; i++) {
    const trimmed = rawLines[i]!.trim();
    if (trimmed === "") continue;
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown } | null;
      if (typeof parsed !== "object" || parsed === null || typeof parsed.type !== "string") throw new Error("Invalid");
      validLines.push(trimmed);
    } catch {
      if (i === lastIdx) hasPartialTail = true;
      else skippedMalformedLines += 1;
    }
  }
  const entries = parseSessionEntries(validLines.join("\n"));
  return { header: findValidHeader(entries), entries, hasPartialTail, skippedMalformedLines, truncated };
}

function extractUserPrompts(entries: readonly SessionEntry[]): string[] {
  return entries
    .filter(
      (entry): entry is SessionEntry & { type: "message" } => entry.type === "message" && entry.message.role === "user",
    )
    .map((entry) => extractMessageText((entry.message as { content?: unknown }).content))
    .filter((text): text is string => text !== undefined);
}

function extractLastAssistantReply(messages: readonly unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; content?: unknown; errorMessage?: unknown };
    if (msg?.role !== "assistant") continue;
    const text = extractMessageText(msg.content);
    if (text !== undefined) return text;
    if (typeof msg.errorMessage === "string" && msg.errorMessage.trim() !== "") return msg.errorMessage.trim();
  }
  return undefined;
}

function extractMessageText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const raw of content) {
    const item = raw as { type?: unknown; text?: unknown } | null;
    if (typeof item === "object" && item?.type === "text" && typeof item.text === "string") {
      const t = item.text.trim();
      if (t !== "") parts.push(t);
    }
  }
  return parts.join("\n").trim() || undefined;
}

function errorBranchView(
  entry: SessionCatalogEntry,
  mtimeMs: number,
  sizeBytes: number,
  error: string,
): SessionBranchView {
  return {
    identity: entry.identity,
    cwd: entry.cwd,
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    updatedAtMs: entry.updatedAtMs || mtimeMs,
    preview: {
      ...basePreview(entry, entry.id, entry.cwd, mtimeMs, sizeBytes),
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      error,
    },
    items: [],
  };
}

interface PreviewQueueTask {
  readonly entry: SessionCatalogEntry;
  readonly key: string;
  readonly options: ReadSessionOptions & { readonly priority?: "high" | "low" };
  readonly resolve: (preview: SessionPreview) => void;
  readonly reject: (error: unknown) => void;
}

/** Per-instance bounded preview loader (`<= 3` concurrent reads) with `(path, mtimeMs, size)` cache and cancellation. */
export class SessionPreviewLoader {
  readonly #cache = new Map<string, SessionPreview>();
  readonly #highQueue: PreviewQueueTask[] = [];
  readonly #lowQueue: PreviewQueueTask[] = [];
  readonly #inFlight = new Set<string>();
  readonly #maxConcurrency: number;
  #activeCount = 0;
  #disposed = false;

  constructor(maxConcurrency = DEFAULT_PREVIEW_CONCURRENCY) {
    this.#maxConcurrency = Math.max(1, Math.min(3, Math.floor(maxConcurrency)));
  }

  getCachedPreview(entry: Pick<SessionCatalogEntry, "identity" | "mtimeMs" | "sizeBytes">): SessionPreview | undefined {
    const cached = this.#cache.get(sessionIdentityKey(entry.identity));
    if (cached === undefined) return undefined;
    return entry.mtimeMs > 0 && (cached.mtimeMs !== entry.mtimeMs || cached.sizeBytes !== entry.sizeBytes)
      ? undefined
      : cached;
  }

  hasCachedOrPending(identity: SessionIdentity): boolean {
    const key = sessionIdentityKey(identity);
    return (
      this.#cache.has(key) ||
      this.#inFlight.has(key) ||
      this.#highQueue.some((t) => t.key === key) ||
      this.#lowQueue.some((t) => t.key === key)
    );
  }

  loadPreview(
    entry: SessionCatalogEntry,
    options: ReadSessionOptions & { readonly priority?: "high" | "low" } = {},
  ): Promise<SessionPreview> {
    if (this.#disposed || options.signal?.aborted) return Promise.reject(abortError());
    const cached = this.getCachedPreview(entry);
    if (cached !== undefined) return Promise.resolve(cached);

    return new Promise<SessionPreview>((resolve, reject) => {
      const task: PreviewQueueTask = { entry, key: sessionIdentityKey(entry.identity), options, resolve, reject };
      options.signal?.addEventListener(
        "abort",
        () => {
          for (const q of [this.#highQueue, this.#lowQueue]) {
            const i = q.indexOf(task);
            if (i >= 0) q.splice(i, 1);
          }
          reject(abortError());
        },
        { once: true },
      );
      (options.priority === "high" ? this.#highQueue : this.#lowQueue).push(task);
      this.#pump();
    });
  }

  dispose(): void {
    this.#disposed = true;
    for (const q of [this.#highQueue, this.#lowQueue]) while (q.length > 0) q.shift()!.reject(abortError());
    this.#cache.clear();
    this.#inFlight.clear();
  }

  #pump(): void {
    if (this.#disposed) return;
    while (this.#activeCount < this.#maxConcurrency) {
      const task = this.#highQueue.shift() ?? this.#lowQueue.shift();
      if (task === undefined) break;
      if (task.options.signal?.aborted) {
        task.reject(abortError());
        continue;
      }
      const cached = this.getCachedPreview(task.entry);
      if (cached !== undefined) {
        task.resolve(cached);
        continue;
      }
      this.#activeCount += 1;
      this.#inFlight.add(task.key);
      void readSessionPreviewFromFile(task.entry, task.options)
        .then((preview) => {
          if (!this.#disposed) this.#storeCache(task.key, preview);
          task.resolve(preview);
        }, task.reject)
        .finally(() => {
          this.#activeCount -= 1;
          this.#inFlight.delete(task.key);
          this.#pump();
        });
    }
  }

  #storeCache(key: string, preview: SessionPreview): void {
    this.#cache.delete(key);
    this.#cache.set(key, preview);
    if (this.#cache.size > 200) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
  }
}

const abortError = (): Error => Object.assign(new Error("Aborted"), { name: "AbortError" });
export const isAbortError = (error: unknown): boolean =>
  error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
