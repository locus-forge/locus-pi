import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const SHA_A = "a".repeat(64);
export const SHA_B = "b".repeat(64);

export function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function createTempRootTracker() {
  const roots: string[] = [];
  return {
    makeTempDir(prefix = "run-diff-test-"): string {
      const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
      roots.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface FixtureSpec {
  runId: string;
  workflowName?: string;
  scriptSha256?: string;
  flatJournal?: boolean;
  journalLines?: Array<Record<string, unknown> | string>;
  resultJson?: Record<string, unknown> | null;
  replayLines?: Array<Record<string, unknown> | string>;
  artifacts?: Array<{
    artifactId: string;
    name: string;
    kind: "primary" | "published" | "result" | "transcript" | "answer";
    mediaType: string;
    relativePath: string;
    provenance: "fresh" | "replay" | "published";
    content?: string;
    callId?: string;
  }>;
}

export function writeRunFixture(root: string, name: string, spec: FixtureSpec): string {
  const runDir = path.join(root, name);
  const runtimeDir = path.join(runDir, "runtime");
  mkdirSync(runtimeDir, { recursive: true });

  if (spec.journalLines !== undefined) {
    const journalPath = spec.flatJournal
      ? path.join(runDir, "journal.ndjson")
      : path.join(runtimeDir, "journal.ndjson");
    const body = spec.journalLines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";
    writeFileSync(journalPath, body, "utf8");
  }

  if (spec.resultJson !== undefined && spec.resultJson !== null) {
    const base: Record<string, unknown> = {
      runId: spec.runId,
      ok: true,
      disposition: { status: "completed" },
      ...(spec.workflowName ? { target: { kind: "name", ref: spec.workflowName, source: "project" } } : {}),
      ...(spec.scriptSha256 ? { scriptIdentity: { schemaVersion: 2, scriptSha256: spec.scriptSha256 } } : {}),
      ...spec.resultJson,
    };
    writeFileSync(path.join(runtimeDir, "result.json"), `${JSON.stringify(base, null, 2)}\n`, "utf8");
  }

  if (spec.replayLines !== undefined) {
    const body = spec.replayLines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";
    writeFileSync(path.join(runtimeDir, "replay.ndjson"), body, "utf8");
  }

  if (spec.artifacts !== undefined) {
    const artifactsDir = path.join(runtimeDir, "artifacts");
    const records = spec.artifacts.map((art) => {
      const content = art.content ?? "";
      if (art.content !== undefined) {
        const fullPath = path.join(artifactsDir, art.relativePath);
        mkdirSync(path.dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, content, "utf8");
      }
      return {
        runId: spec.runId,
        artifactId: art.artifactId,
        name: art.name,
        sha256: sha256(content),
        kind: art.kind,
        mediaType: art.mediaType,
        size: Buffer.byteLength(content, "utf8"),
        relativePath: art.relativePath,
        provenance: art.provenance,
        createdAt: "2027-01-02T10:00:00.000Z",
        ...(art.callId ? { callId: art.callId } : {}),
      };
    });
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(
      path.join(artifactsDir, "index.json"),
      JSON.stringify({ version: "locus.workflow.artifacts.v1", runId: spec.runId, artifacts: records }, null, 2),
      "utf8",
    );
  }

  return runDir;
}

export function textArtifact(
  artifactId: string,
  name: string,
  relativePath: string,
  content?: string,
  kind: "primary" | "published" | "result" | "transcript" = "primary",
  callId?: string,
) {
  const mediaType =
    kind === "result"
      ? "application/json"
      : kind === "transcript"
        ? "application/x-ndjson"
        : "text/markdown; charset=utf-8";
  const provenance: "fresh" | "published" = kind === "result" || kind === "transcript" ? "fresh" : "published";
  return {
    artifactId,
    name,
    kind,
    mediaType,
    relativePath,
    provenance,
    ...(content !== undefined ? { content } : {}),
    ...(callId !== undefined ? { callId } : {}),
  };
}

export function callEvents(opts: {
  runId: string;
  callId: string;
  phase?: string;
  label?: string;
  agent?: string;
  startTs: string;
  endTs: string;
  durationMs: number;
  modelRole?: string;
  executedModel?: string;
  modelRoleFallback?: string;
  replayed?: boolean;
  usage?: { input: number; output: number; totalTokens: number };
  status?: "completed" | "failed";
  errorMessage?: string;
  choice?: { value: string; source: "validated" | "fallback"; reason?: string; agentReason?: string };
  resultEnvelopeArtifact?: { runId: string; artifactId: string; name: string; sha256: string };
  transcriptArtifact?: { runId: string; artifactId: string; name: string; sha256: string };
}): Record<string, unknown>[] {
  const base = {
    runId: opts.runId,
    callId: opts.callId,
    executionMode: "named",
    agent: opts.agent ?? "reviewer",
    ...(opts.phase !== undefined ? { phase: opts.phase } : {}),
    ...(opts.label !== undefined ? { label: opts.label } : {}),
    ...(opts.modelRole !== undefined ? { modelRole: opts.modelRole } : {}),
    ...(opts.replayed !== undefined ? { replayed: opts.replayed } : {}),
  };
  const lines: Record<string, unknown>[] = [{ ...base, ts: opts.startTs, kind: "agent_start" }];
  if (opts.choice) {
    lines.push({
      ts: opts.endTs,
      runId: opts.runId,
      kind: "log",
      source: "runtime",
      message: "[workflow:choice]",
      callId: opts.callId,
      ...(opts.label !== undefined ? { label: opts.label } : {}),
      choiceDecision: {
        value: opts.choice.value,
        source: opts.choice.source,
        returnVia: "tool",
        attempts: opts.choice.source === "fallback" ? 3 : 1,
        ...(opts.choice.reason ? { reason: opts.choice.reason } : {}),
        ...(opts.choice.agentReason ? { agentReason: opts.choice.agentReason } : {}),
      },
    });
  }
  lines.push({
    ...base,
    ts: opts.endTs,
    kind: "agent_end",
    status: opts.status ?? "completed",
    durationMs: opts.durationMs,
    ...(opts.errorMessage !== undefined ? { message: opts.errorMessage } : {}),
    ...(opts.executedModel !== undefined ? { executedModel: opts.executedModel } : {}),
    ...(opts.modelRoleFallback !== undefined ? { modelRoleFallback: opts.modelRoleFallback } : {}),
    ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
    ...(opts.resultEnvelopeArtifact ? { resultEnvelopeArtifact: opts.resultEnvelopeArtifact } : {}),
    ...(opts.transcriptArtifact ? { transcriptArtifact: opts.transcriptArtifact } : {}),
  });
  return lines;
}
