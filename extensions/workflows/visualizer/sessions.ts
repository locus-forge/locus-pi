import { readdirSync } from "node:fs";
import path from "node:path";
import {
  SessionManager,
  parseSessionEntries,
  calculateContextTokens,
  estimateTokens,
  formatReadLineRange,
  parseSkillBlock,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { sameWorkflowArtifactRef } from "../runtime/workflow-artifact-format.js";
import { readWorkflowArtifactRecord } from "../runtime/workflow-artifacts.js";
import {
  assertWorkflowRunDirectoryPath,
  assertWorkflowRunId,
  readWorkflowRunFile,
  workflowRunArtifactsDir,
} from "../runtime/workflow-run-layout.js";
import type { AttemptEvidence } from "./run/evidence.js";

export interface ViewerDisplay {
  contextTokens?: number | null;
  contextWindow?: number;
  contextPercent?: number | null;
  executedModel?: string;
  thinking?: string;
}
export type ViewerDisplayLookup = (runId: string, callId: string) => ViewerDisplay | undefined;
export interface DialogueItem {
  kind: string;
  text: string;
  timestamp?: string;
  toolCallId?: string;
  toolName?: string;
  toolSummary?: string;
  isError?: boolean;
  diff?: string;
  skillName?: string;
  skillBody?: string;
  hidden?: boolean;
}
export interface SessionTelemetry extends ViewerDisplay {
  status: "ready" | "starting" | "unavailable" | "replayed";
  compactionCount: number;
  tokensBefore: number[];
  contextTokens: number | null;
  replaySourceRunId?: string;
}
export interface Conversation {
  items: DialogueItem[];
  telemetry: SessionTelemetry;
  requestText?: string;
  trailingAssistantText?: string;
}
export type VerifiedAnswerRead =
  { status: "ready"; text: string; replaySourceRunId?: string } | { status: "missing" | "unavailable" };

function activeSession(runDir: string, callId: string) {
  const directory = path.join(workflowRunArtifactsDir(runDir), "transcripts", assertWorkflowRunId(callId), ".sessions");
  if (!assertWorkflowRunDirectoryPath(runDir, directory, false)) return;
  const files = readdirSync(directory).filter((name) => name.endsWith(".jsonl"));
  if (!files.length) return;
  if (files.length !== 1) throw new Error("Ambiguous live sessions");
  const bytes = readWorkflowRunFile(runDir, path.join(directory, files[0]!));
  // Leave the incomplete tail in the writer-owned file, including split UTF-8 sequences.
  return bytes.subarray(0, bytes.lastIndexOf(10) + 1).toString("utf8");
}

function shortenHomePath(p: string): string {
  if (p.startsWith("/Users/")) {
    const parts = p.split("/");
    if (parts.length > 2) return "~" + p.slice(("/Users/" + parts[2]).length);
  }
  if (p.startsWith("/home/")) {
    const parts = p.split("/");
    if (parts.length > 2) return "~" + p.slice(("/home/" + parts[2]).length);
  }
  return p;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function formatCustomToolSummary(name: string, args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (!entries.length) return name;
  const parts: string[] = [];
  for (const [k, v] of entries.slice(0, 3)) {
    const raw =
      typeof v === "string"
        ? v.replace(/\s+/gu, " ").trim()
        : typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : Array.isArray(v)
            ? `[${v.length}]`
            : v && typeof v === "object"
              ? "{…}"
              : "";
    if (!raw) continue;
    const clipped = raw.length > 36 ? raw.slice(0, 35) + "…" : raw;
    parts.push(`${k}=${clipped}`);
  }
  return parts.length ? `${name} · ${parts.join(", ")}` : name;
}

function formatToolSummary(name: string, rawArgs: unknown): string {
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  switch (name) {
    case "bash": {
      const cmd = asString(args.command)
        .replace(/[\n\t]+/gu, " ")
        .trim();
      if (!cmd) return "$ bash";
      return `$ ${cmd.length > 88 ? cmd.slice(0, 87) + "…" : cmd}`;
    }
    case "read": {
      const filePath = shortenHomePath(asString(args.path ?? args.file_path));
      const range = formatReadLineRange(args.offset as number | undefined, args.limit as number | undefined);
      return `read ${filePath || "(file)"}${range}`;
    }
    case "write": {
      const filePath = shortenHomePath(asString(args.path ?? args.file_path));
      const content = asString(args.content);
      const count = content ? ` (${content.split("\n").length} lines)` : "";
      return `write ${filePath || "(file)"}${count}`;
    }
    case "edit": {
      const filePath = shortenHomePath(asString(args.path ?? args.file_path));
      return `edit ${filePath || "(file)"}`;
    }
    case "grep": {
      const pat = asString(args.pattern);
      const target = shortenHomePath(asString(args.path) || ".");
      return `grep /${pat}/ in ${target}`;
    }
    case "find": {
      const pat = asString(args.pattern);
      const target = shortenHomePath(asString(args.path) || ".");
      return `find ${pat || "*"} in ${target}`;
    }
    case "ls": {
      const target = shortenHomePath(asString(args.path) || ".");
      const lim = args.limit !== undefined ? ` (limit ${String(args.limit)})` : "";
      return `ls ${target}${lim}`;
    }
    default:
      return formatCustomToolSummary(name, args);
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b.type === "image") parts.push("[image]");
  }
  return parts.join("\n");
}

function extractEditDiff(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const diff = (details as Record<string, unknown>).diff;
  return typeof diff === "string" && diff.length > 0 ? diff : undefined;
}

// Unwrap the first Pi kickoff before any snapshot or transport limits. Later
// messages and arbitrary text resembling JSON are part of the conversation.
function kickoffTask(raw: string): string {
  const prefix = "Run the requested sub-agent task in this child session.\n\nPrompt capsule:\n";
  if (!raw.startsWith(prefix)) return raw;
  const end = raw.indexOf("\n}\n", prefix.length);
  if (end < 0) return raw;
  try {
    const capsule = JSON.parse(raw.slice(prefix.length, end + 2));
    if (capsule.version !== "locus.agent.prompt.v2" || typeof capsule.task !== "string") return raw;
    const task: string = capsule.task;
    const divider = "\n\n---\n\n";
    const split = task.indexOf(divider);
    return task.startsWith("## Workflow execution context\n") && split >= 0 ? task.slice(split + divider.length) : task;
  } catch {
    return raw;
  }
}

function messages(branch: SessionEntry[]) {
  let requestText: string | undefined;
  const items: DialogueItem[] = [];
  for (const entry of branch) {
    const base = entry.timestamp ? { timestamp: entry.timestamp } : {};
    if (entry.type === "compaction") {
      items.push({
        ...base,
        kind: "compaction",
        toolSummary: `Compacted from ${entry.tokensBefore.toLocaleString()} tokens`,
        text: `${entry.tokensBefore} tokens before\n${entry.summary}`,
      });
      continue;
    }
    if (entry.type === "branch_summary") {
      items.push({ ...base, kind: "branch summary", text: entry.summary });
      continue;
    }
    if (entry.type !== "message") continue;
    const m = entry.message as unknown as Record<string, unknown>;
    const role = asString(m.role);
    if (role === "user") {
      const raw = extractMessageText(m.content);
      const fullText = requestText === undefined ? kickoffTask(raw) : raw;
      requestText ??= fullText;
      // Only a literal Pi skill message has separate presentation metadata.
      // A task inside a kickoff is already the author's complete request.
      const skill = parseSkillBlock(raw);
      if (skill) {
        items.push({
          ...base,
          kind: "user",
          text: skill.userMessage ?? "",
          skillName: skill.name,
          skillBody: skill.content,
        });
      } else {
        items.push({ ...base, kind: "user", text: fullText });
      }
      continue;
    }
    if (role === "assistant") {
      const content = m.content;
      if (typeof content === "string") {
        items.push({ ...base, kind: "assistant", text: content });
      } else if (Array.isArray(content)) {
        for (const rawBlock of content) {
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const block = rawBlock as Record<string, unknown>;
          if (block.type === "text" && typeof block.text === "string") {
            items.push({ ...base, kind: "assistant", text: block.text });
          } else if (
            block.type === "thinking" &&
            !block.hidden &&
            !block.redacted &&
            typeof block.thinking === "string"
          ) {
            const text = block.thinking.trim();
            if (text) items.push({ ...base, kind: "thinking summary", text });
          } else if (block.type === "toolCall" && typeof block.name === "string") {
            const toolCallId = asString(block.id);
            items.push({
              ...base,
              kind: `tool call · ${block.name}`,
              text: JSON.stringify(block.arguments ?? {}, null, 2),
              toolName: block.name,
              toolSummary: formatToolSummary(block.name, block.arguments),
              ...(toolCallId ? { toolCallId } : {}),
            });
          } else if (block.type === "image") {
            items.push({ ...base, kind: "assistant", text: "[image]" });
          }
        }
      }
      if (typeof m.errorMessage === "string" && m.errorMessage) {
        items.push({ ...base, kind: "error", text: m.errorMessage, isError: true });
      } else if (m.stopReason === "aborted") {
        items.push({ ...base, kind: "error", text: "Aborted", isError: true });
      }
      continue;
    }
    if (role === "toolResult") {
      const toolName = asString(m.toolName) || "tool";
      const toolCallId = asString(m.toolCallId);
      const diff = extractEditDiff(m.details);
      items.push({
        ...base,
        kind: `tool result · ${toolName}`,
        text: extractMessageText(m.content),
        toolName,
        ...(toolCallId ? { toolCallId } : {}),
        ...(m.isError ? { isError: true } : {}),
        ...(diff ? { diff } : {}),
      });
      continue;
    }
    if (role === "bashExecution") {
      const cmd = asString(m.command);
      const out = asString(m.output);
      const isErr = Boolean(m.cancelled || (typeof m.exitCode === "number" && m.exitCode !== 0));
      const suffix = m.cancelled
        ? "\n(cancelled)"
        : typeof m.exitCode === "number" && m.exitCode !== 0
          ? `\n(exit ${m.exitCode})`
          : "";
      items.push({
        ...base,
        kind: "tool call · bash",
        toolName: "bash",
        toolSummary: `$ ${cmd.replace(/[\n\t]+/gu, " ").trim() || "bash"}`,
        text: `${out}${suffix}`.trim(),
        ...(isErr ? { isError: true } : {}),
      });
    }
  }
  return { items, requestText };
}

function lastAssistantText(branch: SessionEntry[]): string | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i]!;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const content: unknown = entry.message.content;
    if (typeof content === "string" && content.trim()) return content;
    if (Array.isArray(content)) {
      const parts = content.flatMap((block) =>
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text.trim()
          ? [block.text]
          : [],
      );
      if (parts.length) return parts.join("\n");
    }
  }
  return undefined;
}

/** Digest-verified read of an attempt's persisted `answerArtifact`. Rejects tampered or mismatched records. */
export function readVerifiedAnswer(projectRoot: string, attempt: AttemptEvidence): VerifiedAnswerRead {
  const { runDir, evidenceRunId, callId, record } = attempt;
  const ref = record.answerArtifact;
  if (!ref) return { status: "missing" };
  if (ref.runId !== evidenceRunId) return { status: "unavailable" };
  try {
    const read = readWorkflowArtifactRecord(projectRoot, evidenceRunId, ref.artifactId, runDir);
    if (
      read.status !== "ready" ||
      !sameWorkflowArtifactRef(read.record, ref) ||
      read.record.callId !== callId ||
      read.record.kind !== "answer"
    ) {
      return { status: "unavailable" };
    }
    const expectedProvenance = record.replayed ? "replay" : "fresh";
    if (read.record.provenance !== expectedProvenance) return { status: "unavailable" };
    return {
      status: "ready",
      text: read.bytes.toString("utf8"),
      ...(read.record.replaySourceRunId ? { replaySourceRunId: read.record.replaySourceRunId } : {}),
    };
  } catch {
    return { status: "unavailable" };
  }
}

/** Pi projects edits and retained pre-compaction messages into the context. Only
 * a valid assistant in that projection can re-establish usage after compaction. */
function contextTokens(manager: SessionManager, branch: SessionEntry[]) {
  const projection = manager.buildSessionProjection();
  const compact = branch.map((e) => e.type).lastIndexOf("compaction");
  const edit = branch.map((e) => e.type).lastIndexOf("context_edit");
  const indexes = new Map(branch.map((entry, i) => [entry.id, i]));
  let total = 0,
    usage: number | undefined;
  for (const entry of projection.entries) {
    const index = indexes.get(entry.sourceEntry.id) ?? -1;
    for (const message of entry.messages) {
      const estimate = estimateTokens(message);
      total += estimate;
      if (usage !== undefined) usage += estimate;
      if (
        message.role !== "assistant" ||
        message.stopReason === "aborted" ||
        message.stopReason === "error" ||
        !message.usage
      )
        continue;
      const tokens = calculateContextTokens(message.usage);
      if (index > compact && tokens > 0 && Number.isFinite(tokens)) usage = index > edit ? tokens : undefined;
    }
  }
  if (compact >= 0 && usage === undefined) return null;
  return usage ?? (total || null);
}

export type VerifiedSessionRead =
  | { status: "ready"; jsonl: string; manager: SessionManager; branch: SessionEntry[] }
  | { status: "starting" | "unavailable" };

export function readVerifiedSessionJsonl(projectRoot: string, attempt: AttemptEvidence): VerifiedSessionRead {
  const { runDir, evidenceRunId, callId, terminal, record } = attempt;
  const unavailable = { status: "unavailable" as const };
  if (record.replayed) return unavailable;
  try {
    let content: string | undefined;
    if (terminal) {
      const ref = record.transcriptArtifact;
      if (!ref || ref.runId !== evidenceRunId) return unavailable;
      const read = readWorkflowArtifactRecord(projectRoot, evidenceRunId, ref.artifactId, runDir);
      if (read.status !== "ready" || !sameWorkflowArtifactRef(read.record, ref) || read.record.callId !== callId)
        return unavailable;
      if (read.record.kind !== "transcript" || read.record.provenance !== "fresh") return unavailable;
      content = read.bytes.toString("utf8");
    } else {
      content = activeSession(runDir, callId);
      if (!content) return { status: "starting" };
    }
    const entries = parseSessionEntries(content);
    const header = entries[0];
    if (header?.type !== "session" || typeof header.id !== "string" || !header.id) return unavailable;
    if (record.childSessionId && record.childSessionId !== header.id) return unavailable;
    // Reject cycles before passing persisted parent links to the SDK branch walker.
    const seen = new Set<string>();
    for (const entry of entries.slice(1)) {
      if (entry.type === "session" || typeof entry.id !== "string" || !entry.id) return unavailable;
      if (seen.has(entry.id) || (entry.parentId != null && !seen.has(entry.parentId))) return unavailable;
      seen.add(entry.id);
    }
    const manager = SessionManager.inMemory(projectRoot, undefined, structuredClone(entries));
    const branch = manager.getBranch();
    const jsonl = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    return { status: "ready", jsonl, manager, branch };
  } catch {
    return unavailable;
  }
}

export function readConversation(
  projectRoot: string,
  attempt: AttemptEvidence,
  lookup?: ViewerDisplayLookup,
): Conversation {
  const { evidenceRunId, callId, terminal, record } = attempt;
  const unavailable: Conversation = {
    items: [],
    telemetry: { status: "unavailable", compactionCount: 0, tokensBefore: [], contextTokens: null },
  };
  try {
    if (record.replayed) {
      const answer = readVerifiedAnswer(projectRoot, attempt);
      if (answer.status !== "ready") return unavailable;
      return {
        items: [{ kind: "recorded answer", text: answer.text }],
        telemetry: {
          ...unavailable.telemetry,
          status: "replayed",
          ...(answer.replaySourceRunId ? { replaySourceRunId: answer.replaySourceRunId } : {}),
        },
      };
    }
    const display = terminal ? undefined : lookup?.(evidenceRunId, callId);
    const verified = readVerifiedSessionJsonl(projectRoot, attempt);
    if (verified.status === "starting")
      return { items: [], telemetry: { ...unavailable.telemetry, status: "starting", ...display } };
    if (verified.status !== "ready") return unavailable;
    const { manager, branch } = verified;
    const tokensBefore = branch.flatMap((e) => (e.type === "compaction" ? [e.tokensBefore] : []));
    const tokens = display?.contextTokens === undefined ? contextTokens(manager, branch) : display.contextTokens;
    const { items, requestText } = messages(branch);
    const trailingAssistantText = lastAssistantText(branch);
    return {
      items,
      ...(requestText !== undefined ? { requestText } : {}),
      ...(trailingAssistantText !== undefined ? { trailingAssistantText } : {}),
      telemetry: {
        ...display,
        status: "ready",
        compactionCount: tokensBefore.length,
        tokensBefore,
        contextTokens: tokens,
      },
    };
  } catch {
    return unavailable;
  }
}
