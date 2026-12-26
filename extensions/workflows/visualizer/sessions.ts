import { readdirSync } from "node:fs";
import path from "node:path";
import {
  SessionManager,
  parseSessionEntries,
  calculateContextTokens,
  estimateTokens,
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

function messages(branch: SessionEntry[]): DialogueItem[] {
  const items: DialogueItem[] = [];
  for (const entry of branch) {
    if (entry.type === "compaction")
      items.push({ kind: "compaction", text: `${entry.tokensBefore} tokens before\n${entry.summary}` });
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "toolResult") continue;
    const kind = m.role === "toolResult" ? `tool result · ${m.toolName}` : m.role;
    if (typeof m.content === "string") items.push({ kind, text: m.content });
    else
      for (const block of m.content) {
        if (block.type === "text") items.push({ kind, text: block.text });
        if (block.type === "toolCall")
          items.push({ kind: `tool call · ${block.name}`, text: JSON.stringify(block.arguments, null, 2) });
        if (block.type === "image") items.push({ kind, text: "[image]" });
      }
    if (m.role === "assistant" && m.errorMessage) items.push({ kind: "error", text: m.errorMessage });
  }
  return items;
}

function firstUserPrompt(branch: SessionEntry[]): string | undefined {
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content;
    const parts = content.flatMap((block) => (block.type === "text" ? [block.text] : []));
    return parts.length ? parts.join("\n") : undefined;
  }
  return undefined;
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

export function readConversation(
  projectRoot: string,
  attempt: AttemptEvidence,
  lookup?: ViewerDisplayLookup,
): Conversation {
  const { runDir, evidenceRunId, callId, terminal, record } = attempt;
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

    let content: string | undefined;
    let display: ViewerDisplay | undefined;
    if (terminal) {
      const ref = record.transcriptArtifact;
      if (!ref || ref.runId !== evidenceRunId) return unavailable;
      const read = readWorkflowArtifactRecord(projectRoot, evidenceRunId, ref.artifactId, runDir);
      if (read.status !== "ready" || !sameWorkflowArtifactRef(read.record, ref) || read.record.callId !== callId)
        return unavailable;
      if (read.record.kind !== "transcript" || read.record.provenance !== "fresh") return unavailable;
      content = read.bytes.toString("utf8");
    } else {
      display = lookup?.(evidenceRunId, callId);
      content = activeSession(runDir, callId);
      if (!content) return { items: [], telemetry: { ...unavailable.telemetry, status: "starting", ...display } };
    }
    const entries = parseSessionEntries(content);
    const header = entries[0];
    if (header?.type !== "session" || (record.childSessionId && record.childSessionId !== header.id))
      return unavailable;
    // Reject cycles before passing persisted parent links to the SDK branch walker.
    const seen = new Set<string>();
    for (const entry of entries.slice(1)) {
      if (entry.type === "session" || seen.has(entry.id) || (entry.parentId != null && !seen.has(entry.parentId)))
        return unavailable;
      seen.add(entry.id);
    }
    const manager = SessionManager.inMemory(projectRoot, undefined, structuredClone(entries));
    const branch = manager.getBranch();
    const tokensBefore = branch.flatMap((e) => (e.type === "compaction" ? [e.tokensBefore] : []));
    const tokens = display?.contextTokens === undefined ? contextTokens(manager, branch) : display.contextTokens;
    const requestText = firstUserPrompt(branch);
    const trailingAssistantText = lastAssistantText(branch);
    return {
      items: messages(branch),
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
