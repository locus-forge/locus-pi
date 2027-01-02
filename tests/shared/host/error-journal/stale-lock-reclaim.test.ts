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

import { appendProjectError, projectErrorJournalPath } from "../../../../extensions/_shared/host/error-journal.js";

const roots: string[] = [];

function tempProject(): string {
  const root = mkdtempSync(path.join(tmpdir(), "error-journal-reclaim-"));
  roots.push(root);
  mkdirSync(path.dirname(projectErrorJournalPath(root)), { recursive: true });
  return root;
}

function spawnDeadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (result.pid === undefined) throw new Error("failed to obtain dead child PID");
  return result.pid;
}

const sampleFacts = {
  ts: "2026-09-11T00:00:00Z",
  source: "workflow",
  event: "error",
  message: "crash evidence",
} as const;

function readRows(root: string): Array<Record<string, unknown>> {
  return readFileSync(projectErrorJournalPath(root), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  bootIdMock.value = undefined;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("error journal stale lock recovery", () => {
  it("reclaims legacy dead-PID and JSON dead-PID locks plus dead .reclaim guards", () => {
    const root = tempProject();
    const lockPath = `${projectErrorJournalPath(root)}.lock`;
    const guardPath = `${lockPath}.reclaim`;
    const deadPid = spawnDeadPid();

    // Legacy "<pid>\n" format
    writeFileSync(lockPath, `${deadPid}\n`);
    const first = appendProjectError(root, { ...sampleFacts, callId: "legacy-dead" });
    expect(first.warning).toBeUndefined();
    expect(first.id).toBeDefined();
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(guardPath)).toBe(false);

    // Double-crash: JSON dead lock + dead .reclaim guard
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: deadPid, acquiredAt: "2026-01-01T00:00:00.000Z", hostname: hostname().trim() })}\n`,
    );
    writeFileSync(
      guardPath,
      `${JSON.stringify({ pid: deadPid, acquiredAt: "2026-01-01T00:00:00.000Z", hostname: hostname().trim() })}\n`,
    );
    const second = appendProjectError(root, { ...sampleFacts, callId: "double-crash" });
    expect(second.warning).toBeUndefined();
    expect(second.id).toBeDefined();
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(guardPath)).toBe(false);
    expect(readRows(root).map((row) => row.callId)).toEqual(["legacy-dead", "double-crash"]);
  });

  it("reclaims same-PID prior lifetime locks while refusing live PID locks", async () => {
    const root = tempProject();
    const lockPath = `${projectErrorJournalPath(root)}.lock`;

    // Same PID with stale processStartedAtMs
    writeFileSync(
      lockPath,
      `${JSON.stringify({
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
        hostname: hostname().trim(),
        processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000 - 60_000),
      })}\n`,
    );
    expect(appendProjectError(root, { ...sampleFacts, callId: "reused-start" }).warning).toBeUndefined();

    // Same PID with stale legacy acquiredAt
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, acquiredAt: "2000-01-01T00:00:00.000Z" })}\n`);
    expect(appendProjectError(root, { ...sampleFacts, callId: "reused-acquired" }).warning).toBeUndefined();
    expect(readRows(root).map((row) => row.callId)).toEqual(["reused-start", "reused-acquired"]);

    // Live legacy "<pid>\n" lock (current process) fails closed
    writeFileSync(lockPath, `${process.pid}\n`);
    const selfLive = appendProjectError(root, { ...sampleFacts, callId: "self-live" });
    expect(selfLive.warning).toContain("busy");
    expect(selfLive.id).toBeUndefined();
    expect(readFileSync(lockPath, "utf8")).toBe(`${process.pid}\n`);

    // Live child process JSON lock fails closed
    const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await once(child.stdout!, "data");
      const liveBody = `${JSON.stringify({ pid: child.pid!, acquiredAt: new Date().toISOString(), hostname: hostname().trim() })}\n`;
      writeFileSync(lockPath, liveBody);
      const childLive = appendProjectError(root, { ...sampleFacts, callId: "child-live" });
      expect(childLive.warning).toContain("busy");
      expect(childLive.id).toBeUndefined();
      expect(readFileSync(lockPath, "utf8")).toBe(liveBody);
    } finally {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  });

  it("refuses cross-host, empty, corrupt, invalid-PID, and missing-metadata locks without deleting them", () => {
    const deadPid = spawnDeadPid();
    const cases: Array<[string, string]> = [
      [
        "cross-host",
        `${JSON.stringify({ pid: deadPid, acquiredAt: "2026-01-01T00:00:00.000Z", hostname: "remote-host.invalid" })}\n`,
      ],
      ["empty", ""],
      ["corrupt-json", '{"pid":'],
      ["zero-pid", "0\n"],
      ["negative-pid", "-42\n"],
      ["missing-acquiredAt", `${JSON.stringify({ pid: deadPid })}\n`],
    ];
    for (const [label, body] of cases) {
      const root = tempProject();
      const lockPath = `${projectErrorJournalPath(root)}.lock`;
      writeFileSync(lockPath, body);
      const receipt = appendProjectError(root, sampleFacts);
      expect(receipt.warning, label).toContain("busy");
      expect(receipt.id, label).toBeUndefined();
      expect(readFileSync(lockPath, "utf8"), label).toBe(body);
    }
  });

  it("refuses symlinked lock, symlinked reclaim guard, and hardlinked lock without modifying targets", () => {
    const deadBody = `${spawnDeadPid()}\n`;

    const root1 = tempProject();
    const target1 = path.join(root1, "outside-error-lock.txt");
    writeFileSync(target1, deadBody);
    symlinkSync(target1, `${projectErrorJournalPath(root1)}.lock`);
    const symLock = appendProjectError(root1, sampleFacts);
    expect(symLock.warning).toContain("unsafe");
    expect(symLock.id).toBeUndefined();
    expect(readFileSync(target1, "utf8")).toBe(deadBody);

    const root2 = tempProject();
    const lock2 = `${projectErrorJournalPath(root2)}.lock`;
    const target2 = path.join(root2, "outside-error-guard.txt");
    writeFileSync(lock2, deadBody);
    writeFileSync(target2, deadBody);
    symlinkSync(target2, `${lock2}.reclaim`);
    const symGuard = appendProjectError(root2, sampleFacts);
    expect(symGuard.warning).toContain("unsafe");
    expect(symGuard.id).toBeUndefined();
    expect(readFileSync(target2, "utf8")).toBe(deadBody);
    expect(existsSync(lock2)).toBe(true);

    if (process.platform !== "win32") {
      const root3 = tempProject();
      const lock3 = `${projectErrorJournalPath(root3)}.lock`;
      const target3 = path.join(root3, "hardlink-error-lock.txt");
      writeFileSync(target3, deadBody);
      linkSync(target3, lock3);
      const hardLock = appendProjectError(root3, sampleFacts);
      expect(hardLock.warning).toContain("unsafe");
      expect(hardLock.id).toBeUndefined();
      expect(existsSync(lock3)).toBe(true);
      expect(readFileSync(target3, "utf8")).toBe(deadBody);
    }
  });

  it("reclaims same-host bootId mismatch after container reboot even for a live PID", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    bootIdMock.value = "dddddddd-dddd-dddd-dddd-dddddddddddd\n";
    vi.resetModules();
    try {
      const errorMod = await import("../../../../extensions/_shared/host/error-journal.js");
      const root = tempProject();
      const lockPath = `${errorMod.projectErrorJournalPath(root)}.lock`;
      writeFileSync(
        lockPath,
        `${JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
          hostname: hostname().trim(),
          processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000),
          bootId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
        })}\n`,
      );
      const receipt = errorMod.appendProjectError(root, { ...sampleFacts, callId: "post-reboot" });
      expect(receipt.warning).toBeUndefined();
      expect(receipt.id).toBeDefined();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      bootIdMock.value = undefined;
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      vi.resetModules();
    }
  });

  it("safely serializes concurrent processes reclaiming an orphaned dead errors.jsonl.lock", async () => {
    const root = tempProject();
    const lockPath = `${projectErrorJournalPath(root)}.lock`;
    writeFileSync(lockPath, `${spawnDeadPid()}\n`);
    const modulePath = path.resolve("extensions/_shared/host/error-journal.ts");
    const script = `import { appendProjectError } from ${JSON.stringify(modulePath)};
const r = appendProjectError(process.argv[1], { ts: new Date().toISOString(), source: "workflow", event: "error", message: "recovered", callId: "worker-" + process.argv[2] });
if (r.warning || !r.id) throw new Error(r.warning ?? "missing id");`;

    await Promise.all(
      Array.from(
        { length: 4 },
        (_, index) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              ["--import", "tsx", "--input-type=module", "-e", script, root, String(index)],
              { stdio: ["ignore", "ignore", "pipe"] },
            );
            let stderr = "";
            child.stderr.on("data", (d) => (stderr += d));
            child.on("error", reject);
            child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
          }),
      ),
    );

    const rows = readRows(root);
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((r) => r.callId)).size).toBe(4);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });
});
