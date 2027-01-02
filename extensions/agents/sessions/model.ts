import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { redactSecrets } from "../../_shared/host/redaction.js";
import type { SessionCatalogEntry, SessionIdentity, SessionPreview } from "./types.js";

export type PreviewTone = "heading" | "meta" | "warning" | "success" | "body" | "muted" | "error";

export interface PreviewLine {
  readonly text: string;
  readonly tone: PreviewTone;
}

export interface PreviewBuildOptions {
  readonly nowMs: number;
  readonly fullPaths: boolean;
  readonly sessionDir: string;
  readonly loading?: boolean;
  readonly loadingBytes?: { readonly loaded: number; readonly total: number };
}

const MONTHS: readonly string[] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PREVIEW_SECTION_MAX_LINES = 8;

/** Stable map key identifying one saved session file + header ID. */
export function sessionIdentityKey(identity: SessionIdentity): string {
  return `${identity.path}\0${identity.id}`;
}

/** True when both identities point at the exact same file path and session ID. */
export function sameSessionIdentity(a: SessionIdentity | undefined, b: SessionIdentity | undefined): boolean {
  return a !== undefined && b !== undefined && a.path === b.path && a.id === b.id;
}

/** Redact secrets and strip terminal escape/control sequences while preserving line breaks. */
export function sanitizeSessionText(text: string): string {
  const redacted = redactSecrets(text).text;
  return redacted
    .replace(/\r\n/gu, "\n")
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|$))/gu, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, " ")
    .replace(/\t/gu, "  ");
}

/** Collapse multi-line session text into a clean single-line snippet. */
export function compactSingleLine(text: string): string {
  return sanitizeSessionText(text).replace(/\s+/gu, " ").trim();
}

/** Compact 8-character short identifier for display. */
export function formatShortSessionId(id: string): string {
  const clean = compactSingleLine(id);
  return clean ? clean.slice(0, 8) : "unknown";
}

/** Resolve the primary list/header title for a saved session entry. */
export function sessionDisplayTitle(entry: SessionCatalogEntry, preview?: SessionPreview): string {
  const explicitName = preview?.name ?? entry.name;
  if (explicitName !== undefined) {
    const cleanName = compactSingleLine(explicitName);
    if (cleanName !== "") return cleanName;
  }
  const firstPrompt = preview?.firstUserPrompt ?? entry.firstUserPrompt;
  if (firstPrompt !== undefined) {
    const cleanPrompt = compactSingleLine(firstPrompt);
    if (cleanPrompt !== "") return cleanPrompt;
  }
  if (entry.unreadableReason !== undefined || preview?.error !== undefined) return "(unreadable session)";
  return "(untitled session)";
}

/** Resolve the secondary list snippet showing the last user prompt when known. */
export function sessionLastPromptSnippet(entry: SessionCatalogEntry, preview?: SessionPreview): string | undefined {
  const raw = preview?.lastUserPrompt ?? entry.lastUserPrompt;
  if (raw === undefined) return undefined;
  const clean = compactSingleLine(raw);
  return clean === "" ? undefined : clean;
}

/** Deterministic sort: newest saved activity first, then current session, then created/id/path. */
export function sortSessions(entries: readonly SessionCatalogEntry[]): SessionCatalogEntry[] {
  return [...entries].sort((a, b) => {
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
    const idOrder = a.id.localeCompare(b.id);
    return idOrder !== 0 ? idOrder : a.path.localeCompare(b.path);
  });
}

/** Filter saved sessions using space-separated case-insensitive tokens across title, prompts, model, and ID. */
export function filterSessions(
  entries: readonly SessionCatalogEntry[],
  query: string,
  previews?: ReadonlyMap<string, SessionPreview>,
): SessionCatalogEntry[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return [...entries];

  return entries.filter((entry) => {
    const preview = previews?.get(sessionIdentityKey(entry.identity));
    const haystack = [
      entry.id,
      formatShortSessionId(entry.id),
      preview?.name ?? entry.name ?? "",
      preview?.firstUserPrompt ?? entry.firstUserPrompt ?? "",
      preview?.lastUserPrompt ?? entry.lastUserPrompt ?? "",
      preview?.model ?? "",
      preview?.error ?? entry.unreadableReason ?? "",
    ]
      .join("\n")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/** Keep selection attached to the same SessionIdentity across catalog refreshes or filtering. */
export function resolveSelectedSession(
  visible: readonly SessionCatalogEntry[],
  currentSelected: SessionIdentity | undefined,
): SessionIdentity | undefined {
  if (visible.length === 0) return undefined;
  if (currentSelected !== undefined) {
    const retained = visible.find((entry) => sameSessionIdentity(entry.identity, currentSelected));
    if (retained !== undefined) return retained.identity;
  }
  return visible[0]?.identity;
}

/** Honest relative timestamp formatting without inventing process state from mtime. */
export function formatRelativeSessionTime(timestampMs: number, nowMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "unknown";
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  const date = new Date(timestampMs);
  const month = MONTHS[date.getMonth()] ?? "Jan";
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${month} ${day} ${hours}:${minutes}`;
}

/** Format a local wall-clock timestamp (`YYYY-MM-DD HH:MM`) alongside relative time. */
export function formatExactSessionTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "unknown";
  const date = new Date(timestampMs);
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

/** Extract a clean project/folder name from a directory path without touching node:path. */
export function directoryBaseName(dirPath: string): string {
  const clean = sanitizeSessionText(dirPath)
    .replace(/\s*\n\s*/gu, " ")
    .trim()
    .replace(/[/\\]+$/u, "");
  if (clean === "") return "(unknown)";
  const parts = clean.split(/[/\\]+/u).filter(Boolean);
  return parts.at(-1) ?? clean;
}

/** Honest status label distinguishing only current session vs saved history. */
export function formatSessionStatusLabel(entry: SessionCatalogEntry, nowMs: number): string {
  if (entry.unreadableReason !== undefined) return "Unreadable file";
  if (entry.isCurrent) return "[current] Current session";
  return `Saved history · updated ${formatRelativeSessionTime(entry.updatedAtMs, nowMs)}`;
}

/** Pure path compaction for UI display (never touches node:path or filesystem). */
export function compactDirectoryDisplay(dirPath: string, maxWidth: number, fullPaths: boolean): string {
  const clean = sanitizeSessionText(dirPath)
    .replace(/\s*\n\s*/gu, " ")
    .trim();
  if (clean === "") return "(unknown)";
  if (fullPaths || visibleWidth(clean) <= maxWidth) return clean;
  const separator = clean.includes("\\") && !clean.includes("/") ? "\\" : "/";
  const parts = clean.split(/[/\\]+/u).filter(Boolean);
  if (parts.length <= 2) return truncateToWidth(clean, Math.max(1, maxWidth));
  const tail = parts.slice(-2).join(separator);
  const prefix = clean.startsWith("/") ? "/" : "";
  const candidate = `${prefix}…${separator}${tail}`;
  if (visibleWidth(candidate) <= maxWidth) return candidate;
  const leaf = parts.at(-1) ?? clean;
  const leafCandidate = `…${separator}${leaf}`;
  return visibleWidth(leafCandidate) <= maxWidth ? leafCandidate : truncateToWidth(leaf, Math.max(1, maxWidth));
}

/** Format a byte count cleanly for large-file async progress indicators. */
export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.floor(bytes))} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** Build structured lines for the SessionsBrowser preview pane. */
export function buildPreviewLines(
  entry: SessionCatalogEntry,
  preview: SessionPreview | undefined,
  options: PreviewBuildOptions,
): PreviewLine[] {
  const lines: PreviewLine[] = [];
  const title = sessionDisplayTitle(entry, preview);
  lines.push({ text: `${title} · ${formatShortSessionId(entry.id)}`, tone: "heading" });
  lines.push({
    text: `${formatSessionStatusLabel(entry, options.nowMs)} · Scope: Current folder`,
    tone: entry.unreadableReason || preview?.error ? "error" : entry.isCurrent ? "success" : "meta",
  });
  lines.push({
    text: `Updated: ${formatRelativeSessionTime(entry.updatedAtMs, options.nowMs)} (${formatExactSessionTime(entry.updatedAtMs)})`,
    tone: "meta",
  });

  const effectiveCwd = preview?.cwd || entry.cwd || "(unknown)";
  lines.push({
    text: `Project: ${directoryBaseName(effectiveCwd)}`,
    tone: "meta",
  });
  lines.push({
    text: `Folder: ${compactDirectoryDisplay(effectiveCwd, 56, options.fullPaths)}`,
    tone: "meta",
  });

  const metaParts = [`ID: ${options.fullPaths ? sanitizeSessionText(entry.id) : formatShortSessionId(entry.id)}`];
  if (preview?.model !== undefined) metaParts.push(`Model: ${sanitizeSessionText(preview.model)}`);
  if (preview !== undefined && preview.error === undefined) {
    const compactedNote =
      preview.compactedBeforeCount !== undefined && preview.compactedBeforeCount > 0
        ? ` (${preview.compactedBeforeCount} earlier compacted)`
        : "";
    metaParts.push(
      `Branch: ${preview.branchMessageCount} msg${preview.branchMessageCount === 1 ? "" : "s"}${compactedNote}`,
    );
  } else if (entry.rawMessageCount !== undefined) {
    metaParts.push(`Saved entries: ${entry.rawMessageCount}`);
  }
  lines.push({ text: metaParts.join(" · "), tone: "meta" });
  if (options.fullPaths) {
    lines.push({ text: `File: ${sanitizeSessionText(entry.path)}`, tone: "muted" });
    lines.push({ text: `Session dir: ${sanitizeSessionText(options.sessionDir)}`, tone: "muted" });
  }

  const badges: string[] = [];
  if (preview?.hasCompaction) badges.push("[compacted]");
  if (preview?.hasBranchSummary) badges.push("[branch summary]");
  if (preview?.hasPartialTail) badges.push("[partial tail]");
  if (preview?.truncated) badges.push("[truncated]");
  if (preview !== undefined && preview.skippedMalformedLines > 0) {
    badges.push(`[malformed lines skipped: ${preview.skippedMalformedLines}]`);
  }
  if (badges.length > 0) lines.push({ text: badges.join(" "), tone: "warning" });

  const errorText = preview?.error ?? entry.unreadableReason;
  if (errorText !== undefined) {
    lines.push({ text: "", tone: "body" });
    lines.push({ text: "ERROR", tone: "error" });
    lines.push({ text: `File unreadable or corrupted: ${sanitizeSessionText(errorText)}`, tone: "error" });
    return lines;
  }

  if (options.loading) {
    lines.push({ text: "", tone: "body" });
    if (options.loadingBytes !== undefined) {
      lines.push({
        text: `Loading large session (${formatByteCount(options.loadingBytes.loaded)} / ${formatByteCount(options.loadingBytes.total)})… [Esc cancels]`,
        tone: "warning",
      });
    } else {
      lines.push({ text: "Loading saved branch preview…", tone: "muted" });
    }
  }

  const firstPrompt = preview?.firstUserPrompt ?? entry.firstUserPrompt;
  const firstLabel = preview?.firstUserPromptCompacted ? "FIRST PROMPT (before compaction)" : "FIRST PROMPT";
  lines.push({ text: "", tone: "body" });
  lines.push({ text: firstLabel, tone: "meta" });
  appendBodyBlock(lines, firstPrompt, options.loading ? "(loading…)" : "(no user prompt)");

  const lastPrompt = preview?.lastUserPrompt ?? entry.lastUserPrompt;
  lines.push({ text: "", tone: "body" });
  lines.push({ text: "LAST PROMPT", tone: "meta" });
  appendBodyBlock(lines, lastPrompt, options.loading ? "(loading…)" : "(no user prompt)");

  lines.push({ text: "", tone: "body" });
  lines.push({ text: "LAST REPLY", tone: "meta" });
  appendBodyBlock(lines, preview?.lastAssistantReply, options.loading ? "(loading…)" : "(no assistant reply)");

  if (preview?.compactionSummary) {
    lines.push({ text: "", tone: "body" });
    lines.push({ text: "COMPACTION SUMMARY", tone: "warning" });
    appendBodyBlock(lines, preview.compactionSummary, "");
  }

  lines.push({ text: "", tone: "body" });
  lines.push({ text: "Saved branch · read-only preview (file is never modified)", tone: "muted" });
  return lines;
}

function appendBodyBlock(target: PreviewLine[], raw: string | undefined, fallback: string): void {
  if (raw === undefined || raw.trim() === "") {
    if (fallback !== "") target.push({ text: fallback, tone: "muted" });
    return;
  }
  const cleanLines = sanitizeSessionText(raw)
    .split("\n")
    .map((line) => line.trimEnd());
  const nonEmpty = cleanLines.slice(0, PREVIEW_SECTION_MAX_LINES);
  for (const line of nonEmpty) target.push({ text: line, tone: "body" });
  if (cleanLines.length > PREVIEW_SECTION_MAX_LINES) {
    target.push({
      text: `… (${cleanLines.length - PREVIEW_SECTION_MAX_LINES} more lines — press Enter to read)`,
      tone: "muted",
    });
  }
}
