import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentExecutor } from "../../../../../extensions/_shared/agent-runtime/agent-runner.js";
import { runGuardedAgainstHostCrash } from "../../../../../extensions/workflows/runtime/lifecycle/host-crash-guard.js";
import { runWorkflowScript } from "../../../../../extensions/workflows/runtime/workflow-runner.js";
import { createHarness } from "../../../../test-harness.js";

function writeWorkflow(root: string, name: string, body: string): void {
  const dir = path.join(root, ".locus-pi", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.workflow.mjs`), body, "utf8");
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

describe("workflow runner — exit draining and drain-time containment", () => {
  it("runs bounded drain and reports undrained when run() throws synchronously", async () => {
    let drainReason: Error | undefined;
    let undrained: [number, boolean] | undefined;
    await expect(
      runGuardedAgainstHostCrash(
        () => {
          throw new Error("sync-throw-boom");
        },
        {
          drainGraceMs: 30,
          drain: (error) => {
            drainReason = error;
            return new Promise(() => {});
          },
          onUndrained: (graceMs, outOfBand) => {
            undrained = [graceMs, outOfBand];
          },
        },
      ),
    ).rejects.toThrow("sync-throw-boom");
    expect(drainReason?.message).toContain("sync-throw-boom");
    expect(undrained).toEqual([30, false]);

    const root = mkdtempSync(path.join(os.tmpdir(), "wf-sync-throw-drain-"));
    try {
      writeWorkflow(
        root,
        "sync-throw",
        `export default function (dsl) { dsl.agent("hung", { label: "hung" }); throw new Error("sync-throw-boom"); }\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "sync-throw",
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("sync-throw-boom");
      expect(findLeaseFiles(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("fails the run when an out-of-band fatal error arrives during ordinary exit draining", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-drain-time-fatal-"));
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    (globalThis as Record<string, unknown>).__locusDrainFatalStarted = () => started;
    try {
      writeWorkflow(
        root,
        "drain-fatal",
        `export default async (dsl) => { dsl.agent("slow-abort", { label: "slow-abort" }); await globalThis.__locusDrainFatalStarted(); return "ok"; }\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "drain-fatal",
        createExecutor: (): AgentExecutor => ({
          run: (_req, signal) =>
            new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  void Promise.reject(new Error("fatal-during-drain"));
                  setTimeout(
                    () =>
                      resolve({
                        status: "cancelled",
                        agentName: "sub-agent",
                        reason: "aborted",
                        diagnostics: [],
                        lifecycleEntryIds: [],
                      }),
                    25,
                  );
                },
                { once: true },
              );
              markStarted();
            }),
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("fatal-during-drain");
      expect(findLeaseFiles(root)).toEqual([]);
    } finally {
      delete (globalThis as Record<string, unknown>).__locusDrainFatalStarted;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("observes detached agent cancellation on ordinary exit with zero unhandledRejections", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-detached-agent-cancel-"));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    let aborted = false;
    (globalThis as Record<string, unknown>).__locusDetachedAgentStarted = () => started;
    process.on("unhandledRejection", onUnhandled);
    try {
      writeWorkflow(
        root,
        "detached-agent-exit",
        `export default async (dsl) => { dsl.agent("detached-cancel", { label: "detached-cancel" }); await globalThis.__locusDetachedAgentStarted(); return "done"; }\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "detached-agent-exit",
        createExecutor: (): AgentExecutor => ({
          run: (_req, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(new Error("detached-agent-aborted"));
                },
                { once: true },
              );
              markStarted();
            }),
        }),
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(aborted).toBe(true);
      expect(res.ok).toBe(true);
      expect(findLeaseFiles(root)).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      delete (globalThis as Record<string, unknown>).__locusDetachedAgentStarted;
      process.removeListener("unhandledRejection", onUnhandled);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("drains and contains non-coercible Object.create(null) throws and detached rejections", async () => {
    let drainReason: Error | undefined;
    let undrained: [number, boolean] | undefined;
    await expect(
      runGuardedAgainstHostCrash(
        () => {
          throw Object.create(null);
        },
        {
          drainGraceMs: 30,
          drain: (error) => {
            drainReason = error;
            return new Promise(() => {});
          },
          onUndrained: (graceMs, outOfBand) => {
            undrained = [graceMs, outOfBand];
          },
        },
      ),
    ).rejects.toBeDefined();
    expect(drainReason?.message).toBe("[unprintable error]");
    expect(undrained).toEqual([30, false]);

    const root = mkdtempSync(path.join(os.tmpdir(), "wf-non-coercible-"));
    try {
      writeWorkflow(root, "sync-null-proto", `export default function () { throw Object.create(null); }\n`);
      writeWorkflow(
        root,
        "detached-null-proto",
        `export default async () => { Promise.reject(Object.create(null)); await new Promise((r) => setTimeout(r, 30)); return "ok"; }\n`,
      );
      const h = createHarness(root);
      const syncRes = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "sync-null-proto",
      });
      expect(syncRes.ok).toBe(false);
      expect(syncRes.disposition?.status).toBe("failed");
      expect(syncRes.error).toBe("[unprintable error]");

      const detachedRes = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "detached-null-proto",
      });
      expect(detachedRes.ok).toBe(false);
      expect(detachedRes.disposition?.status).toBe("failed");
      expect(detachedRes.error).toContain("[unprintable error]");

      writeWorkflow(root, "top-level-null-proto", `throw Object.create(null);\nexport default () => "ok";\n`);
      const loadRes = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "top-level-null-proto",
      });
      expect(loadRes.ok).toBe(false);
      expect(loadRes.disposition?.status).toBe("failed");
      expect(loadRes.error).toBe("[unprintable error]");
      expect(findLeaseFiles(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("finalizes and releases the lease when entry throws a proxy whose getPrototypeOf throws", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-hostile-proxy-"));
    try {
      writeWorkflow(
        root,
        "throw-hostile-proxy",
        `export default function () { throw new Proxy({}, { getPrototypeOf() { throw new Error("proto trap"); } }); }\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "throw-hostile-proxy",
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toBe("[unprintable error]");
      expect(findLeaseFiles(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("triggers abort and bounded drain immediately for a thenable Error with a never-settling then()", async () => {
    let outOfBandSeen: Error | undefined;
    let undrained: [number, boolean] | undefined;
    await expect(
      runGuardedAgainstHostCrash(
        () => {
          const err = Object.assign(new Error("thenable-crash"), { then() {} });
          void Promise.reject(err);
          return new Promise(() => {});
        },
        {
          drainGraceMs: 30,
          onOutOfBandFailure: (error) => {
            outOfBandSeen = error;
          },
          onUndrained: (graceMs, outOfBand) => {
            undrained = [graceMs, outOfBand];
          },
        },
      ),
    ).rejects.toThrow("thenable-crash");
    expect(outOfBandSeen?.message).toBe("thenable-crash");
    expect(undrained).toEqual([30, true]);

    const root = mkdtempSync(path.join(os.tmpdir(), "wf-thenable-error-"));
    try {
      writeWorkflow(
        root,
        "detached-thenable-error",
        `export default async () => { const err = Object.assign(new Error("thenable-crash"), { then() {} }); Promise.reject(err); await new Promise((r) => setTimeout(r, 50)); return "ok"; };\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "detached-thenable-error",
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("thenable-crash");
      expect(findLeaseFiles(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 5_000);
});
