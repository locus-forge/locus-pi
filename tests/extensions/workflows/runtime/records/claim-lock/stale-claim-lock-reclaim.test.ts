import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const bootIdMock = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    readFileSync(file: Parameters<typeof actual.readFileSync>[0], options?: Parameters<typeof actual.readFileSync>[1]) {
      if (bootIdMock.value !== undefined && String(file) === "/proc/sys/kernel/random/boot_id") {
        return bootIdMock.value;
      }
      return actual.readFileSync(file, options as never);
    },
  };
});

import { claimNewWorkflowRun } from "../../../../../../extensions/workflows/runtime/records/journal.js";
import type { WorkflowJournalLine } from "../../../../../../extensions/workflows/runtime/workflow-runtime.js";

const roots: string[] = [];

function tempProject(): string {
  const root = mkdtempSync(path.join(tmpdir(), "claim-lock-reclaim-"));
  roots.push(root);
  mkdirSync(path.join(root, ".locus-pi", "runs"), { recursive: true });
  return root;
}

function claimLockPath(root: string): string {
  return path.join(root, ".locus-pi", "runs", ".run-claim.lock");
}

function spawnDeadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (result.pid === undefined) throw new Error("failed to obtain dead child PID");
  return result.pid;
}

function prelude(runId: string): WorkflowJournalLine {
  return { ts: "2026-09-03T00:00:00.000Z", runId, kind: "log", source: "runtime", message: "claimed" };
}

afterEach(() => {
  bootIdMock.value = undefined;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workflow run-claim lock stale recovery", () => {
  it("reclaims legacy and enriched dead-PID .run-claim.lock and dead .reclaim guard", () => {
    const root = tempProject();
    const lock = claimLockPath(root);
    const guard = `${lock}.reclaim`;
    const deadPid = spawnDeadPid();

    // Legacy format: { pid, acquiredAt }
    writeFileSync(lock, `${JSON.stringify({ pid: deadPid, acquiredAt: "2026-01-01T00:00:00.000Z" })}\n`);
    const first = claimNewWorkflowRun(root, prelude);
    expect(first.runId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/u);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(guard)).toBe(false);

    // Double-crash: dead lock + dead .reclaim guard with same-host metadata
    writeFileSync(
      lock,
      `${JSON.stringify({ pid: deadPid, acquiredAt: "2026-01-01T00:00:00.000Z", hostname: hostname().trim() })}\n`,
    );
    writeFileSync(
      guard,
      `${JSON.stringify({ pid: deadPid, acquiredAt: "2026-01-01T00:00:00.000Z", hostname: hostname().trim() })}\n`,
    );
    const second = claimNewWorkflowRun(root, prelude);
    expect(second.runId).not.toBe(first.runId);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(guard)).toBe(false);
  });

  it("reclaims same-PID prior lifetime locks (processStartedAtMs or legacy acquiredAt)", () => {
    const root = tempProject();
    const lock = claimLockPath(root);

    writeFileSync(
      lock,
      `${JSON.stringify({
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
        hostname: hostname().trim(),
        processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000 - 60_000),
      })}\n`,
    );
    const first = claimNewWorkflowRun(root, prelude);
    expect(existsSync(lock)).toBe(false);

    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, acquiredAt: "2000-01-01T00:00:00.000Z" })}\n`);
    const second = claimNewWorkflowRun(root, prelude);
    expect(second.runId).not.toBe(first.runId);
    expect(existsSync(lock)).toBe(false);
  });

  it("refuses live PID and cross-host dead PID locks without removing them", async () => {
    const root = tempProject();
    const lock = claimLockPath(root);

    // Live child process lock
    const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await once(child.stdout!, "data");
      const liveBody = `${JSON.stringify({ pid: child.pid!, acquiredAt: new Date().toISOString(), hostname: hostname().trim() })}\n`;
      writeFileSync(lock, liveBody);
      expect(() => claimNewWorkflowRun(root, prelude)).toThrow(/Workflow run claim is locked/u);
      expect(readFileSync(lock, "utf8")).toBe(liveBody);
    } finally {
      child.kill("SIGKILL");
      await once(child, "exit");
    }

    const remoteRoot = tempProject();
    const remoteLock = claimLockPath(remoteRoot);
    const remoteBody = `${JSON.stringify({ pid: spawnDeadPid(), acquiredAt: "2026-01-01T00:00:00.000Z", hostname: "remote-host.invalid" })}\n`;
    writeFileSync(remoteLock, remoteBody);
    expect(() => claimNewWorkflowRun(remoteRoot, prelude)).toThrow(/Workflow run claim is locked/u);
    expect(readFileSync(remoteLock, "utf8")).toBe(remoteBody);
  });

  const invalidClaimLockCases: ReadonlyArray<readonly [string, () => string]> = [
    ["empty", () => ""],
    ["corrupt-json", () => '{"pid":'],
    ["missing-acquiredAt", () => `${JSON.stringify({ pid: spawnDeadPid() })}\n`],
    ["invalid-pid", () => `${JSON.stringify({ pid: 0, acquiredAt: "2026-01-01T00:00:00.000Z" })}\n`],
  ];

  it.each(invalidClaimLockCases)("refuses %s claim lock without removing it", (_label, makeBody) => {
    const root = tempProject();
    const lock = claimLockPath(root);
    const body = makeBody();
    writeFileSync(lock, body);
    expect(() => claimNewWorkflowRun(root, prelude)).toThrow(/Workflow run claim is locked/u);
    expect(readFileSync(lock, "utf8")).toBe(body);
  });

  it("refuses symlinked lock, symlinked reclaim guard, and hardlinked lock without modifying targets", () => {
    const deadPayload = `${JSON.stringify({ pid: spawnDeadPid(), acquiredAt: "2026-01-01T00:00:00.000Z" })}\n`;

    // Symlinked lock
    const root1 = tempProject();
    const target1 = path.join(root1, "outside-claim-lock.json");
    writeFileSync(target1, deadPayload);
    symlinkSync(target1, claimLockPath(root1));
    expect(() => claimNewWorkflowRun(root1, prelude)).toThrow(/Unsafe workflow run claim lock/u);
    expect(readFileSync(target1, "utf8")).toBe(deadPayload);

    // Symlinked .reclaim guard
    const root2 = tempProject();
    const target2 = path.join(root2, "outside-claim-guard.json");
    writeFileSync(claimLockPath(root2), deadPayload);
    writeFileSync(target2, deadPayload);
    symlinkSync(target2, `${claimLockPath(root2)}.reclaim`);
    expect(() => claimNewWorkflowRun(root2, prelude)).toThrow(/Unsafe workflow run claim reclaim guard/u);
    expect(readFileSync(target2, "utf8")).toBe(deadPayload);
    expect(existsSync(claimLockPath(root2))).toBe(true);

    // Hardlinked lock (nlink > 1)
    if (process.platform !== "win32") {
      const root3 = tempProject();
      const target3 = path.join(root3, "hardlink-claim-lock.json");
      writeFileSync(target3, deadPayload);
      linkSync(target3, claimLockPath(root3));
      expect(() => claimNewWorkflowRun(root3, prelude)).toThrow(/Unsafe workflow run claim lock/u);
      expect(existsSync(claimLockPath(root3))).toBe(true);
      expect(readFileSync(target3, "utf8")).toBe(deadPayload);
    }
  });

  it("reclaims same-host bootId mismatch after container reboot even for a live PID", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    bootIdMock.value = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb\n";
    vi.resetModules();
    try {
      const journalMod = await import("../../../../../../extensions/workflows/runtime/records/journal.js");
      const root = tempProject();
      const lock = claimLockPath(root);
      writeFileSync(
        lock,
        `${JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
          hostname: hostname().trim(),
          processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000),
          bootId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        })}\n`,
      );
      const claimed = journalMod.claimNewWorkflowRun(root, prelude);
      expect(claimed.runId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/u);
      expect(existsSync(lock)).toBe(false);
    } finally {
      bootIdMock.value = undefined;
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      vi.resetModules();
    }
  });

  it("safely serializes concurrent processes reclaiming an orphaned dead .run-claim.lock", async () => {
    const root = tempProject();
    const lock = claimLockPath(root);
    writeFileSync(lock, `${JSON.stringify({ pid: spawnDeadPid(), acquiredAt: "2026-01-01T00:00:00.000Z" })}\n`);
    const moduleUrl = new URL("../../../../../../extensions/workflows/runtime/records/journal.ts", import.meta.url)
      .href;

    const runIds = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          new Promise<string>((resolve, reject) => {
            const source = `import { claimNewWorkflowRun } from ${JSON.stringify(moduleUrl)};
const claimed = claimNewWorkflowRun(${JSON.stringify(root)}, runId => ({ ts: "2026-09-03T00:00:00.000Z", runId, kind: "log", source: "runtime", message: "claimed" }));
console.log(claimed.runId);`;
            const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (d) => (stdout += d));
            child.stderr.on("data", (d) => (stderr += d));
            child.on("error", reject);
            child.on("close", (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr))));
          }),
      ),
    );

    expect(new Set(runIds).size).toBe(4);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}.reclaim`)).toBe(false);
  });
});
