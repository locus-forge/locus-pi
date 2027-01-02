import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHarness } from "../../../../test-harness.js";
import { runWorkflowScript } from "../../../../../extensions/workflows/runtime/workflow-runner.js";
import type { AgentExecutor } from "../../../../../extensions/_shared/agent-runtime/agent-runner.js";

/**
 * Iskhod-1 regression: a workflow failure must be CONTAINED as ok:false with an
 * honest error, and must never crash the host pi process.
 *
 * The detached-rejection case is the load-bearing one: an unawaited Promise.reject
 * inside the workflow body escapes the awaited try/catch and, without the
 * run-scoped guard in runWorkflowScript, reaches Node's default unhandledRejection
 * handler and terminates the process. We assert the run resolves ok:false carrying
 * the real error text instead.
 */

function writeWorkflow(root: string, name: string, body: string): void {
  const dir = path.join(root, ".locus-pi", "workflows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.workflow.mjs`), body, "utf8");
}

async function runNamed(root: string, name: string) {
  const h = createHarness(root);
  return runWorkflowScript({
    pi: h.pi,
    ctx: h.ctx,
    signal: new AbortController().signal,
    name,
  });
}

describe("workflow runner — host-crash containment (Iskhod-1)", () => {
  it("contains a synchronous throw in the workflow body as ok:false", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-sync-"));
    try {
      writeWorkflow(root, "boom-sync", `export default async function () { throw new Error("boom"); }\n`);
      const res = await runNamed(root, "boom-sync");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("boom");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("contains a DETACHED promise rejection (out-of-band) as ok:false without crashing the host", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-detached-"));
    try {
      writeWorkflow(
        root,
        "boom-detached",
        // Unawaited, uncaught rejection — the class that killed pi under a dead model.
        `export default async function () {\n` +
          `  Promise.reject(new Error("model openai-codex gpt-5.5 failed to resolve/auth"));\n` +
          `  await new Promise((r) => setTimeout(r, 30));\n` +
          `  return { ok: true };\n` +
          `}\n`,
      );
      const res = await runNamed(root, "boom-detached");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("openai-codex");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still returns ok:true for a clean workflow (guard does not false-trip)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-clean-"));
    try {
      writeWorkflow(root, "clean", `export default async function () { return { ok: true, value: 42 }; }\n`);
      const res = await runNamed(root, "clean");
      expect(res.ok).toBe(true);
      expect(res.result).toMatchObject({ ok: true, value: 42 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // T-148: refcounted guard hardening (re-entrant safety + no listener leak).
  //
  // SCOPE NOTE (honest framing): the real Iskhod-1 crash-fix is the guard catching
  // an out-of-band reject/throw DURING a run (proven by `boom-detached` above) —
  // without it Node's default handler kills the host. The refcount is a separate
  // DESIGN change: it collapses the previous per-run install/remove into ONE shared
  // listener pair that lives while ANY run is active. It is robustness + simplicity
  // (one pair instead of N under overlap, no accumulation), NOT a fix for a
  // demonstrated overlap crash — the old per-run scheme used a fresh closure pair
  // per run, so one run's removeListener never touched another run's distinct
  // handler; overlap survived under the old scheme too. These cases therefore prove
  // CORRECTNESS of the refcount: (a) nested workflow() stays inline and never
  // re-installs, (b) overlapping top-level runs are each contained and attributed
  // to the right run, and (c) refcount returns to baseline with no listener leak.
  // ---------------------------------------------------------------------------

  function hostCrashListenerCounts(): { rej: number; exc: number } {
    return {
      rej: process.listeners("unhandledRejection").length,
      exc: process.listeners("uncaughtException").length,
    };
  }

  it("ground truth: nested workflow() runs INLINE and a detached rejection inside it is still contained", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-nested-"));
    try {
      // dsl.workflow(subFn) executes subFn inline (workflow-runtime.ts) — it does
      // NOT call runWorkflowScript recursively, so NO second guard is installed.
      // A detached rejection raised from the nested body is still caught by the
      // single top-level guard and contained as ok:false.
      const before = hostCrashListenerCounts();
      writeWorkflow(
        root,
        "nested",
        `export default async function (dsl) {\n` +
          `  return dsl.workflow(async () => {\n` +
          `    Promise.reject(new Error("nested-detached-boom"));\n` +
          `    await new Promise((r) => setTimeout(r, 30));\n` +
          `    return { ok: true };\n` +
          `  });\n` +
          `}\n`,
      );
      const res = await runNamed(root, "nested");
      expect(res.ok).toBe(false);
      expect(res.error).toContain("nested-detached-boom");
      // No leak after a nested run settles (refcount returns to its baseline).
      expect(hostCrashListenerCounts()).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("overlapping top-level runs: a late detached rejection in the still-open run is contained and attributed to it (refcount correctness)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-overlap-"));
    try {
      // FAST resolves quickly (its finally fires first). SLOW stays open long
      // enough that its detached rejection lands AFTER fast has finished. We assert
      // the shared refcounted guard is still armed for slow (so its late rejection
      // is contained as slow's ok:false, not a host crash) and that the refcount
      // returns to baseline once both settle — no listener leak.
      //
      // This is a CORRECTNESS check of the shared-pair refcount, NOT a regression
      // against the old per-run scheme: that scheme used a distinct closure pair per
      // run, so fast's removeListener removed only fast's own handler and slow's
      // separate handler stayed installed — overlap was already safe there. The
      // refcount's win is one shared pair instead of N (simpler, no accumulation),
      // which this test exercises rather than a previously-demonstrated overlap crash.
      const before = hostCrashListenerCounts();
      writeWorkflow(root, "fast", `export default async function () { return { ok: true }; }\n`);
      writeWorkflow(
        root,
        "slow",
        `export default async function () {\n` +
          `  await new Promise((r) => setTimeout(r, 40));\n` +
          `  Promise.reject(new Error("slow-late-detached"));\n` +
          `  await new Promise((r) => setTimeout(r, 40));\n` +
          `  return { ok: true };\n` +
          `}\n`,
      );
      const slowP = runNamed(root, "slow");
      const fastRes = await runNamed(root, "fast"); // finishes while slow is still open
      const slowRes = await slowP;
      expect(fastRes.ok).toBe(true);
      expect(slowRes.ok).toBe(false);
      expect(slowRes.error).toContain("slow-late-detached");
      // Both settled → refcount back to baseline, no leak.
      expect(hostCrashListenerCounts()).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("clean run leaves NO host-crash listener leak (refcount returns to zero)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-noleak-"));
    try {
      const before = hostCrashListenerCounts();
      writeWorkflow(root, "noleak", `export default async function () { return { ok: true }; }\n`);
      const res = await runNamed(root, "noleak");
      expect(res.ok).toBe(true);
      const after = hostCrashListenerCounts();
      expect(after).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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

  it("aborts parallel branches and waits for them to drain before releasing the lease on out-of-band crash", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-drain-"));
    try {
      let siblingAborted = false;
      let leasePresentAtSiblingExit = false;
      let lateWriteAfterLeaseRelease = false;
      let releaseDetachedCrash!: () => void;
      const siblingStarted = new Promise<void>((resolve) => {
        releaseDetachedCrash = resolve;
      });
      writeWorkflow(
        root,
        "drain-parallel",
        `export default async function (dsl) {\n` +
          `  return dsl.parallel([\n` +
          `    () => dsl.agent("sibling", { label: "sibling" }),\n` +
          `    async () => {\n` +
          `      await dsl.agent("trigger", { label: "trigger" });\n` +
          `      Promise.reject(new Error("detached-parallel-crash"));\n` +
          `      await new Promise((r) => setTimeout(r, 200));\n` +
          `      return "late";\n` +
          `    },\n` +
          `  ]);\n` +
          `}\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "drain-parallel",
        createExecutor: (): AgentExecutor => ({
          run: (req, signal) => {
            if (req.task.includes("trigger")) {
              return siblingStarted.then(() => ({
                status: "completed" as const,
                agentName: "sub-agent",
                reason: "armed",
                text: "armed",
                diagnostics: [],
                lifecycleEntryIds: [],
              }));
            }
            return new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  siblingAborted = true;
                  setTimeout(() => {
                    leasePresentAtSiblingExit = findLeaseFiles(root).length > 0;
                    if (!leasePresentAtSiblingExit) lateWriteAfterLeaseRelease = true;
                    resolve({
                      status: "cancelled",
                      agentName: "sub-agent",
                      reason: "aborted",
                      diagnostics: [],
                      lifecycleEntryIds: [],
                    });
                  }, 40);
                },
                { once: true },
              );
              releaseDetachedCrash();
            });
          },
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("detached-parallel-crash");
      expect(siblingAborted).toBe(true);
      expect(leasePresentAtSiblingExit).toBe(true);
      expect(lateWriteAfterLeaseRelease).toBe(false);
      expect(findLeaseFiles(root)).toEqual([]);
      expect(res.finalizationErrors ?? []).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains the workspace lease and records finalizationErrors when an undrained branch ignores abort", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-undrained-"));
    let releaseHung: (() => void) | undefined;
    try {
      writeWorkflow(
        root,
        "undrained",
        `export default async function (dsl) {\n` +
          `  return dsl.parallel([\n` +
          `    () => dsl.agent("hung", { label: "hung" }),\n` +
          `    async () => {\n` +
          `      await new Promise((r) => setTimeout(r, 20));\n` +
          `      Promise.reject(new Error("detached-undrained-crash"));\n` +
          `      await new Promise(() => {});\n` +
          `    },\n` +
          `  ]);\n` +
          `}\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "undrained",
        createExecutor: (): AgentExecutor => ({
          run: () =>
            new Promise((resolve) => {
              releaseHung = () =>
                resolve({
                  status: "cancelled",
                  agentName: "sub-agent",
                  reason: "released",
                  diagnostics: [],
                  lifecycleEntryIds: [],
                });
            }),
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("detached-undrained-crash");
      expect(findLeaseFiles(root)).toHaveLength(1);
      expect(res.finalizationErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "lease-release",
            message: expect.stringContaining("did not drain"),
          }),
        ]),
      );
      const persisted = JSON.parse(readFileSync(path.join(res.runDir, "runtime", "result.json"), "utf8"));
      expect(persisted.finalizationErrors).toEqual(
        expect.arrayContaining([expect.objectContaining({ stage: "lease-release" })]),
      );
    } finally {
      releaseHung?.();
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("retains the lease when fail-fast Promise.all settles before an undrained sibling finishes", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-promise-all-"));
    let releaseHung: (() => void) | undefined;
    try {
      let markFastReady!: () => void;
      let markHungReady!: () => void;
      const bothReady = Promise.all([
        new Promise<void>((resolve) => {
          markFastReady = resolve;
        }),
        new Promise<void>((resolve) => {
          markHungReady = resolve;
        }),
      ]);
      void bothReady.then(() => {
        Promise.reject(new Error("detached-promise-all-crash"));
      });
      writeWorkflow(
        root,
        "fail-fast-all",
        `export default async function (dsl) {\n` +
          `  return Promise.all([\n` +
          `    dsl.agent("fast", { label: "fast" }),\n` +
          `    dsl.agent("hung", { label: "hung" }),\n` +
          `  ]);\n` +
          `}\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "fail-fast-all",
        createExecutor: (): AgentExecutor => ({
          run: (req, signal) => {
            if (req.task.includes("fast")) {
              return new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new Error("fast aborted")), { once: true });
                markFastReady();
              });
            }
            return new Promise((resolve) => {
              releaseHung = () =>
                resolve({
                  status: "cancelled",
                  agentName: "sub-agent",
                  reason: "released",
                  diagnostics: [],
                  lifecycleEntryIds: [],
                });
              markHungReady();
            });
          },
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("detached-promise-all-crash");
      expect(findLeaseFiles(root)).toHaveLength(1);
      expect(res.finalizationErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "lease-release",
            message: expect.stringContaining("did not drain"),
          }),
        ]),
      );
    } finally {
      releaseHung?.();
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("retains the root lease when fail-fast Promise.all settles while a saved child hangs without an active agent", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-saved-child-"));
    let releaseChild: (() => void) | undefined;
    try {
      let markFastReady!: () => void;
      let markChildReady!: () => void;
      const bothReady = Promise.all([
        new Promise<void>((resolve) => {
          markFastReady = resolve;
        }),
        new Promise<void>((resolve) => {
          markChildReady = resolve;
        }),
      ]);
      void bothReady.then(() => {
        Promise.reject(new Error("detached-saved-child-crash"));
      });
      (globalThis as Record<string, unknown>).__locusCrashChildGate = {
        ready: () => markChildReady(),
        wait: () =>
          new Promise<void>((resolve) => {
            releaseChild = resolve;
          }),
      };
      writeWorkflow(
        root,
        "hung-child",
        `export default async function () {\n` +
          `  const gate = globalThis.__locusCrashChildGate;\n` +
          `  gate.ready();\n` +
          `  await gate.wait();\n` +
          `  return "done";\n` +
          `}\n`,
      );
      writeWorkflow(
        root,
        "parent-with-child",
        `export default async function (dsl) {\n` +
          `  return Promise.all([\n` +
          `    dsl.agent("fast", { label: "fast" }),\n` +
          `    dsl.invokeWorkflow({ name: "hung-child", key: "k1", keys: ["k1"] }),\n` +
          `  ]);\n` +
          `}\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "parent-with-child",
        createExecutor: (): AgentExecutor => ({
          run: (_req, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("fast aborted")), { once: true });
              markFastReady();
            }),
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("detached-saved-child-crash");
      expect(findLeaseFiles(root)).toHaveLength(1);
      expect(res.finalizationErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "lease-release",
            message: expect.stringContaining("did not drain"),
          }),
        ]),
      );
    } finally {
      releaseChild?.();
      delete (globalThis as Record<string, unknown>).__locusCrashChildGate;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
