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

  function expectLeaseRetained(
    res: Awaited<ReturnType<typeof runWorkflowScript>>,
    root: string,
    errorText: string,
  ): void {
    expect(res.ok).toBe(false);
    expect(res.disposition?.status).toBe("failed");
    expect(res.error).toContain(errorText);
    expect(findLeaseFiles(root)).toHaveLength(1);
    expect(res.finalizationErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: "lease-release", message: expect.stringContaining("did not drain") }),
      ]),
    );
  }

  function hungResult(reason: string) {
    return { status: "cancelled" as const, agentName: "sub-agent", reason, diagnostics: [], lifecycleEntryIds: [] };
  }

  it("aborts parallel branches and waits for them to drain before releasing the lease on out-of-band crash", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-crash-drain-"));
    try {
      let siblingAborted = false;
      let leasePresentAtSiblingExit = false;
      let releaseDetachedCrash!: () => void;
      const siblingStarted = new Promise<void>((r) => (releaseDetachedCrash = r));
      writeWorkflow(
        root,
        "drain-parallel",
        `export default (dsl) => dsl.parallel([() => dsl.agent("sibling", { label: "sibling" }), async () => { await dsl.agent("trigger", { label: "trigger" }); Promise.reject(new Error("detached-parallel-crash")); await new Promise((r) => setTimeout(r, 200)); return "late"; }]);\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "drain-parallel",
        createExecutor: (): AgentExecutor => ({
          run: (req, signal) =>
            req.task.includes("trigger")
              ? siblingStarted.then(() => ({
                  status: "completed" as const,
                  agentName: "sub-agent",
                  reason: "armed",
                  text: "armed",
                  diagnostics: [],
                  lifecycleEntryIds: [],
                }))
              : new Promise((resolve) => {
                  signal.addEventListener(
                    "abort",
                    () => {
                      siblingAborted = true;
                      setTimeout(() => {
                        leasePresentAtSiblingExit = findLeaseFiles(root).length > 0;
                        resolve(hungResult("aborted"));
                      }, 40);
                    },
                    { once: true },
                  );
                  releaseDetachedCrash();
                }),
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.disposition?.status).toBe("failed");
      expect(res.error).toContain("detached-parallel-crash");
      expect(siblingAborted).toBe(true);
      expect(leasePresentAtSiblingExit).toBe(true);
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
        `export default (dsl) => dsl.parallel([() => dsl.agent("hung", { label: "hung" }), async () => { await new Promise((r) => setTimeout(r, 20)); Promise.reject(new Error("detached-undrained-crash")); await new Promise(() => {}); }]);\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "undrained",
        createExecutor: (): AgentExecutor => ({
          run: () => new Promise((resolve) => (releaseHung = () => resolve(hungResult("released")))),
        }),
      });
      expectLeaseRetained(res, root, "detached-undrained-crash");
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
      void Promise.all([
        new Promise<void>((r) => (markFastReady = r)),
        new Promise<void>((r) => (markHungReady = r)),
      ]).then(() => Promise.reject(new Error("detached-promise-all-crash")));
      writeWorkflow(
        root,
        "fail-fast-all",
        `export default (dsl) => Promise.all([dsl.agent("fast", { label: "fast" }), dsl.agent("hung", { label: "hung" })]);\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "fail-fast-all",
        createExecutor: (): AgentExecutor => ({
          run: (req, signal) =>
            req.task.includes("fast")
              ? new Promise((_r, reject) => {
                  signal.addEventListener("abort", () => reject(new Error("fast aborted")), { once: true });
                  markFastReady();
                })
              : new Promise((resolve) => {
                  releaseHung = () => resolve(hungResult("released"));
                  markHungReady();
                }),
        }),
      });
      expectLeaseRetained(res, root, "detached-promise-all-crash");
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
      void Promise.all([
        new Promise<void>((r) => (markFastReady = r)),
        new Promise<void>((r) => (markChildReady = r)),
      ]).then(() => Promise.reject(new Error("detached-saved-child-crash")));
      (globalThis as Record<string, unknown>).__locusCrashChildGate = {
        ready: () => markChildReady(),
        wait: () => new Promise<void>((r) => (releaseChild = r)),
      };
      writeWorkflow(
        root,
        "hung-child",
        `export default async () => { globalThis.__locusCrashChildGate.ready(); await globalThis.__locusCrashChildGate.wait(); return "done"; };\n`,
      );
      writeWorkflow(
        root,
        "parent-with-child",
        `export default (dsl) => Promise.all([dsl.agent("fast", { label: "fast" }), dsl.invokeWorkflow({ name: "hung-child", key: "k1", keys: ["k1"] })]);\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "parent-with-child",
        createExecutor: (): AgentExecutor => ({
          run: (_req, signal) =>
            new Promise((_r, reject) => {
              signal.addEventListener("abort", () => reject(new Error("fast aborted")), { once: true });
              markFastReady();
            }),
        }),
      });
      expectLeaseRetained(res, root, "detached-saved-child-crash");
    } finally {
      releaseChild?.();
      delete (globalThis as Record<string, unknown>).__locusCrashChildGate;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("retains the root lease on ordinary Promise.all rejection while a saved child hangs in JS", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-ordinary-saved-child-"));
    let releaseChild: (() => void) | undefined;
    try {
      let markChildReady!: () => void;
      const childReady = new Promise<void>((r) => (markChildReady = r));
      (globalThis as Record<string, unknown>).__locusOrdinaryChildGate = {
        ready: () => markChildReady(),
        wait: () => new Promise<void>((r) => (releaseChild = r)),
      };
      writeWorkflow(
        root,
        "hung-ordinary-child",
        `export default async () => { globalThis.__locusOrdinaryChildGate.ready(); await globalThis.__locusOrdinaryChildGate.wait(); return "done"; };\n`,
      );
      writeWorkflow(
        root,
        "parent-ordinary-fail-fast",
        `export default (dsl) => Promise.all([dsl.agent("fast-error", { label: "fast-error" }), dsl.invokeWorkflow({ name: "hung-ordinary-child", key: "k1", keys: ["k1"] })]);\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "parent-ordinary-fail-fast",
        createExecutor: (): AgentExecutor => ({
          run: () =>
            childReady.then(() => {
              throw new Error("ordinary-fast-failure");
            }),
        }),
      });
      expectLeaseRetained(res, root, "ordinary-fast-failure");
    } finally {
      releaseChild?.();
      delete (globalThis as Record<string, unknown>).__locusOrdinaryChildGate;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("retains the root lease when a caught rejection returns { ok: false } while a saved child hangs", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-returned-saved-child-"));
    let releaseChild: (() => void) | undefined;
    try {
      let markChildReady!: () => void;
      const childReady = new Promise<void>((r) => (markChildReady = r));
      (globalThis as Record<string, unknown>).__locusReturnedChildGate = {
        ready: () => markChildReady(),
        wait: () => new Promise<void>((r) => (releaseChild = r)),
      };
      writeWorkflow(
        root,
        "hung-returned-child",
        `export default async () => { globalThis.__locusReturnedChildGate.ready(); await globalThis.__locusReturnedChildGate.wait(); return "done"; };\n`,
      );
      writeWorkflow(
        root,
        "parent-returned-fail",
        `export default async (dsl) => { try { await Promise.all([dsl.agent("fast", { label: "fast" }), dsl.invokeWorkflow({ name: "hung-returned-child", key: "k1", keys: ["k1"] })]); } catch { return { ok: false }; } };\n`,
      );
      const h = createHarness(root);
      const res = await runWorkflowScript({
        pi: h.pi,
        ctx: h.ctx,
        signal: new AbortController().signal,
        name: "parent-returned-fail",
        createExecutor: (): AgentExecutor => ({
          run: () => childReady.then(() => Promise.reject(new Error("caught-fast-failure"))),
        }),
      });
      expectLeaseRetained(res, root, "did not drain");
    } finally {
      releaseChild?.();
      delete (globalThis as Record<string, unknown>).__locusReturnedChildGate;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("contains an immediate detached invalid invokeWorkflow rejection when the parent throws", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wf-detached-invalid-child-"));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      writeWorkflow(
        root,
        "parent-detached-child",
        `export default async (dsl) => { dsl.invokeWorkflow({ name: "missing-child", key: "k1", keys: ["k1"] }); throw new Error("parent-boom"); };\n`,
      );
      const res = await runNamed(root, "parent-detached-child");
      await new Promise((r) => setTimeout(r, 30));
      expect(res.ok).toBe(false);
      expect(res.error).toContain("parent-boom");
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
