import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createPersistedRunFixtures, digest } from "../../../fixtures/workflow-persisted-run.js";
import { createWorkflowArtifactStore } from "../../../../extensions/workflows/runtime/workflow-artifacts.js";
import {
  createWorkflowLaunchBinding,
  writeWorkflowLaunchBinding,
} from "../../../../extensions/workflows/runtime/workflow-launch-binding.js";
import { resolveWorkflowWorkspaceDirectory } from "../../../../extensions/workflows/runtime/workflow-output.js";
import { workflowSemanticInputIdentity } from "../../../../extensions/workflows/runtime/workflow-run-resume.js";
import { createWorkflowScriptSnapshot } from "../../../../extensions/workflows/runtime/workflow-script-identity.js";
import {
  ensureWorkflowRunDir,
  workflowRunRuntimeDir,
  workflowRunArtifactsDir,
  workflowJournalFile,
  type WorkflowRunLocation,
} from "../../../../extensions/workflows/runtime/workflow-run-layout.js";
import { workflowJournalLineProblem } from "../../../../extensions/workflows/runtime/workflow-journal-format.js";
import type { ViewerState } from "../../../../extensions/workflows/visualizer/index.js";

export const roots = createPersistedRunFixtures("workflow-viewer-");
export const simple = 'export default async function run({agent}) {return agent("review", {label:"review"})}';
export const hostile =
  "</script><script>globalThis.leaked=true</script><!--<img onerror=alert(1)><svg onload=alert(2)>javascript:evil data:text/html,v vbscript:evil & \u2028\u2029";
export function embedded(file: string): ViewerState {
  return JSON.parse(
    readFileSync(file, "utf8").match(/<script id="state" type="application\/json">([^<]*)<\/script>/u)![1]!,
  );
}
export function runFixture(
  source = simple,
  runId = "root",
  projectRoot = roots.temporaryRoot(),
  location?: WorkflowRunLocation,
) {
  const runDir = ensureWorkflowRunDir(projectRoot, runId, location);
  const sourcePath = path.join(projectRoot, runId + ".workflow.mjs");
  writeFileSync(sourcePath, source);
  const scriptIdentity = createWorkflowScriptSnapshot(sourcePath, workflowRunRuntimeDir(runDir));
  const target = { kind: "scriptPath", ref: path.basename(sourcePath), source: "project" } as const;
  if (location?.kind !== "child") {
    const binding = createWorkflowLaunchBinding({
      runId,
      rootLineageId: location?.storageRootRunId ?? runId,
      recoveryInputSha256: digest("input"),
      target,
      scriptIdentity,
      workspace: resolveWorkflowWorkspaceDirectory(projectRoot, "viewer-workspace", runId, projectRoot),
      workspaceExplicit: true,
      semanticInput: workflowSemanticInputIdentity(undefined),
    });
    writeWorkflowLaunchBinding(runDir, binding);
  }
  const input = { projectRoot, runId };
  const store = createWorkflowArtifactStore({ ...input, runDir });
  function log(kind: string, fields: Record<string, unknown>) {
    const line = {
      kind,
      ts: new Date().toISOString(),
      runId,
      ...(kind.startsWith("agent_") ? { executionMode: "bare", label: "review" } : {}),
      ...fields,
    };
    const problem = workflowJournalLineProblem(line, runId);
    if (problem) throw Error(problem + JSON.stringify(line));
    appendFileSync(workflowJournalFile(runDir), JSON.stringify(line) + "\n");
  }
  function live(callId: string, content: string) {
    const directory = path.join(workflowRunArtifactsDir(runDir), "transcripts", callId, ".sessions");
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "active.jsonl");
    writeFileSync(file, content);
    return file;
  }
  function end(callId: string, content: string, extra = {}) {
    const folder = path.join(workflowRunArtifactsDir(runDir), "transcripts", callId);
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "settled.jsonl");
    writeFileSync(file, content);
    const { transcript } = store.recordAgentEvidence({ callId, name: callId, replayed: false, childTracePath: file });
    log("agent_end", { callId, status: "completed", transcriptArtifact: transcript, ...extra });
    return file;
  }
  function settle(status = "completed") {
    const disposition =
      status === "awaiting_operator"
        ? { status, detail: "review" }
        : status === "cancelled"
          ? { status, reason: "operator_stop" }
          : { status };
    roots.writeResult(
      runDir,
      scriptIdentity.snapshotPath,
      scriptIdentity.scriptSha256,
      { ...target, path: sourcePath },
      {
        ok: status === "completed" || status === "awaiting_operator",
        disposition,
        scriptIdentity,
        storageRootRunId: location?.storageRootRunId ?? runId,
      },
    );
  }
  return { input, sourcePath, runDir, scriptIdentity, log, live, end, settle, store };
}
export function jsonl(...entries: unknown[]) {
  return entries.map((e) => JSON.stringify(e) + "\n").join("");
}
export function conversation(text: string) {
  return jsonl(
    { type: "session", id: "s", timestamp: new Date().toISOString(), version: 3, cwd: "." },
    { type: "message", id: "u", parentId: null, message: { role: "user", content: text, timestamp: 1 } },
  );
}
export function assistant(id: string, parentId: string, stopReason = "stop", totalTokens = 17) {
  return {
    type: "message",
    id,
    parentId,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
      stopReason,
      usage: { input: totalTokens - 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens },
    },
  };
}
