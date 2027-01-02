import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentExecutor, AgentRunRequest } from "../../../../extensions/_shared/agent-runtime/agent-runner.js";
import * as resultModule from "../../../../extensions/workflows/runtime/records/result.js";
import { runDirectFusion } from "../../../../extensions/workflows/fusion/runner.js";
import { createHarness } from "../../../test-harness.js";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "fusion-lifecycle-"));
  roots.push(root);
  const agentsDir = path.join(root, ".agents", "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    path.join(agentsDir, "default.md"),
    "---\nname: default\ndescription: Fusion lifecycle test agent\nreadOnly: true\nevidence:\n  mode: none\n---\nAnswer.\n",
    "utf8",
  );
  return root;
}

function findLeaseFiles(root: string): string[] {
  const stateRoot = path.join(root, ".locus-pi", "workflow-state", "v1");
  if (!existsSync(stateRoot)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(stateRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const lease = path.join(stateRoot, entry.name, "lease.json");
    if (existsSync(lease)) found.push(lease);
  }
  return found;
}

describe("direct Fusion runner lifecycle", () => {
  it("propagates abort signal so queued members are not launched after cancellation", async () => {
    const root = fixtureRoot();
    const harness = createHarness(root, {
      mode: "json",
      models: [
        { provider: "test", id: "m1" },
        { provider: "test", id: "m2" },
        { provider: "test", id: "m3" },
        { provider: "test", id: "m4" },
        { provider: "test", id: "m5" },
        { provider: "test", id: "m6" },
        { provider: "test", id: "judge" },
      ],
    });
    const controller = new AbortController();
    const started: string[] = [];

    const result = await runDirectFusion({
      pi: harness.pi,
      ctx: harness.ctx,
      signal: controller.signal,
      question: "Compare options.",
      mode: "tool-free",
      members: [
        { label: "m1", model: "test/m1" },
        { label: "m2", model: "test/m2" },
        { label: "m3", model: "test/m3" },
        { label: "m4", model: "test/m4" },
        { label: "m5", model: "test/m5" },
        { label: "m6", model: "test/m6" },
      ],
      judge: { label: "judge", model: "test/judge" },
      createExecutor: ({ model }): AgentExecutor => ({
        run: (request: AgentRunRequest, signal) =>
          new Promise((resolve) => {
            const id = (model as { id?: string } | undefined)?.id ?? "unknown";
            started.push(id);
            if (started.length === 1) {
              setTimeout(() => controller.abort("operator cancelled"), 15);
            }
            signal.addEventListener(
              "abort",
              () =>
                resolve({
                  status: "cancelled",
                  agentName: request.agent?.name ?? "sub-agent",
                  reason: "cancelled",
                  diagnostics: [],
                  lifecycleEntryIds: [],
                }),
              { once: true },
            );
          }),
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.disposition.status).toBe("cancelled");
    expect(started.length).toBeLessThanOrEqual(4);
    expect(started).not.toContain("judge");
    expect(findLeaseFiles(root)).toEqual([]);
  });

  it("keeps the workspace lease held until after result.json is persisted", async () => {
    const root = fixtureRoot();
    const harness = createHarness(root, {
      mode: "json",
      models: [
        { provider: "test", id: "alpha" },
        { provider: "test", id: "beta" },
        { provider: "test", id: "judge" },
      ],
    });
    const originalWriteResultJson = resultModule.writeWorkflowResultJson;
    let leasePresentDuringResultWrite = false;
    let resultExistsAtWrite = false;
    vi.spyOn(resultModule, "writeWorkflowResultJson").mockImplementation((runDir, payload) => {
      leasePresentDuringResultWrite = findLeaseFiles(root).length === 1;
      const persistence = originalWriteResultJson(runDir, payload);
      resultExistsAtWrite = existsSync(path.join(runDir, "runtime", "result.json"));
      return persistence;
    });

    const result = await runDirectFusion({
      pi: harness.pi,
      ctx: harness.ctx,
      signal: new AbortController().signal,
      question: "Pick one.",
      mode: "tool-free",
      members: [
        { label: "m1", model: "test/alpha" },
        { label: "m2", model: "test/beta" },
      ],
      judge: { label: "judge", model: "test/judge" },
      createExecutor: ({ model }): AgentExecutor => ({
        async run(request: AgentRunRequest) {
          const id = (model as { id?: string } | undefined)?.id ?? "unknown";
          return {
            status: "completed",
            agentName: request.agent?.name ?? "sub-agent",
            reason: "answered",
            text: id === "judge" ? "Final answer." : `${id} answer`,
            executedModel: `test/${id}`,
            activeToolNames: [],
            diagnostics: [],
            lifecycleEntryIds: [],
          };
        },
      }),
    });

    expect(result.ok).toBe(true);
    expect(leasePresentDuringResultWrite).toBe(true);
    expect(resultExistsAtWrite).toBe(true);
    expect(findLeaseFiles(root)).toEqual([]);
  });
});
