import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import type {
  WorkflowAgentRequest,
  WorkflowAgentResult,
} from "../../../../../extensions/workflows/runtime/workflow-runtime.js";

export function temporaryRoot(prefix = "workflow-fusion-"): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function success(request: WorkflowAgentRequest, text: string): WorkflowAgentResult {
  return {
    ok: true,
    status: "completed",
    summary: "done",
    text,
    diagnostics: [],
    agent: request.agent,
    ...(request.returnContract === undefined
      ? {}
      : { outputAcceptance: { source: "tool" as const, attempts: 1, toolName: "workflow_return" as const } }),
    ...(request.capabilityMode === undefined
      ? {}
      : { activeToolNames: request.capabilityMode === "tool-free" ? [] : ["read"] }),
    ...(request.model !== undefined ? { model: request.model, executedModel: request.model } : {}),
    ...(request.modelRole !== undefined ? { executedModel: `resolved/${request.modelRole}` } : {}),
  };
}

export const BASE = {
  mode: "agent",
  members: [
    { label: "alpha", model: "test/alpha" },
    { label: "beta", model: "test/beta" },
  ],
  judge: { label: "synthesizer", model: "test/judge" },
} as const;
