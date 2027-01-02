import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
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

import {
  acquireWorkflowRootLease,
  releaseWorkflowRootLease,
  WORKFLOW_LEASE_RECLAIM_GUARD_FILE,
  WORKFLOW_WORKSPACE_LEASE_FILE,
  workflowWorkspaceStateDir,
  type WorkflowLeaseRecord,
} from "../../../../../../extensions/workflows/runtime/location-state/workflow-location-lease.js";
import { inspectLeaseOwner } from "../../../../../../extensions/workflows/runtime/location-state/workflow-lease-evidence.js";
import { resolveWorkflowWorkspaceDirectory } from "../../../../../../extensions/workflows/runtime/location-state/workspace.js";
import { project } from "../../../../../fixtures/workflow-durable-project.js";

function spawnDeadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  if (result.pid === undefined) throw new Error("failed to obtain dead child PID");
  return result.pid;
}

function makeRecord(
  workspace: ReturnType<typeof resolveWorkflowWorkspaceDirectory>,
  overrides: Partial<WorkflowLeaseRecord> = {},
): WorkflowLeaseRecord {
  return {
    schema: "locus-pi.workflow-location-lease.v2",
    kind: "workspace",
    rootRunId: "dead-owner",
    relativePath: workspace.relativePath,
    identity: workspace.identity,
    pid: spawnDeadPid(),
    fencingToken: "dead-token",
    acquiredAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  bootIdMock.value = undefined;
  vi.restoreAllMocks();
});

describe("stale reclaim guard recovery and host/boot/process identity", () => {
  it("reclaims an orphaned dead-PID reclaim.json and dead recovery guard cleanly", () => {
    const root = project();
    const workspace = resolveWorkflowWorkspaceDirectory(root, "outputs/dead-reclaim-guard", "unused", root);
    const stateDir = workflowWorkspaceStateDir(root, workspace.identity);
    mkdirSync(stateDir, { recursive: true });
    const lockFile = path.join(stateDir, WORKFLOW_WORKSPACE_LEASE_FILE);
    const guardFile = path.join(stateDir, WORKFLOW_LEASE_RECLAIM_GUARD_FILE);
    const recoveryFile = `${guardFile}.reclaim`;

    const deadLease = makeRecord(workspace, { rootRunId: "crashed-lease", fencingToken: "lease-dead" });
    const deadGuard = makeRecord(workspace, {
      rootRunId: "crashed-guard",
      fencingToken: "guard-dead",
      hostname: hostname().trim(),
    });
    const deadRecovery = makeRecord(workspace, {
      rootRunId: "crashed-recovery",
      fencingToken: "recovery-dead",
      hostname: hostname().trim(),
    });
    writeFileSync(lockFile, `${JSON.stringify(deadLease)}\n`, "utf8");
    writeFileSync(guardFile, `${JSON.stringify(deadGuard)}\n`, "utf8");
    writeFileSync(recoveryFile, `${JSON.stringify(deadRecovery)}\n`, "utf8");

    const acquired = acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "fresh-run" });
    expect(acquired.record.rootRunId).toBe("fresh-run");
    expect(acquired.record.hostname).toBe(hostname().trim());
    expect(typeof acquired.record.processStartedAtMs).toBe("number");
    expect(existsSync(guardFile)).toBe(false);
    expect(existsSync(recoveryFile)).toBe(false);
    expect(readdirSync(stateDir)).toEqual([WORKFLOW_WORKSPACE_LEASE_FILE]);
    releaseWorkflowRootLease(acquired);
  });

  it("refuses live, unverifiable, cross-host, empty, corrupt, symlinked, and hardlinked reclaim guards", async () => {
    const root = project();
    const workspace = resolveWorkflowWorkspaceDirectory(root, "outputs/guard-refusals", "unused", root);
    const stateDir = workflowWorkspaceStateDir(root, workspace.identity);
    mkdirSync(stateDir, { recursive: true });
    const lockFile = path.join(stateDir, WORKFLOW_WORKSPACE_LEASE_FILE);
    const guardFile = path.join(stateDir, WORKFLOW_LEASE_RECLAIM_GUARD_FILE);
    const deadLease = makeRecord(workspace);
    writeFileSync(lockFile, `${JSON.stringify(deadLease)}\n`, "utf8");

    // Live child process guard
    const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await once(child.stdout!, "data");
      const liveGuard = makeRecord(workspace, {
        rootRunId: "live-child-guard",
        pid: child.pid!,
        acquiredAt: new Date().toISOString(),
        hostname: hostname().trim(),
      });
      writeFileSync(guardFile, `${JSON.stringify(liveGuard)}\n`, "utf8");
      expect(() => acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "blocked-live" })).toThrow(
        /reclaim is already in progress for run live-child-guard/u,
      );
      expect(existsSync(guardFile)).toBe(true);
      unlinkSync(guardFile);
    } finally {
      child.kill("SIGKILL");
      await once(child, "exit");
    }

    // Cross-host guard with a locally dead PID must stay unverifiable and untouched
    const crossHostGuard = makeRecord(workspace, {
      rootRunId: "remote-guard",
      hostname: "remote-host.invalid",
    });
    writeFileSync(guardFile, `${JSON.stringify(crossHostGuard)}\n`, "utf8");
    expect(() => acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "blocked-remote" })).toThrow(
      /host remote-host\.invalid/u,
    );
    expect(existsSync(guardFile)).toBe(true);
    unlinkSync(guardFile);

    // Empty and corrupt guards fail closed
    for (const [label, body] of [
      ["empty", ""],
      ["corrupt", '{"schema":'],
    ] as const) {
      writeFileSync(guardFile, body, "utf8");
      expect(
        () => acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: `blocked-${label}` }),
        label,
      ).toThrow(/reclaim guard owner is unreadable/u);
      expect(readFileSync(guardFile, "utf8")).toBe(body);
      unlinkSync(guardFile);
    }

    // Symlinked guard fails closed without touching target
    const outsideTarget = path.join(root, "outside-guard-target.json");
    writeFileSync(outsideTarget, `${JSON.stringify(makeRecord(workspace))}\n`, "utf8");
    symlinkSync(outsideTarget, guardFile);
    expect(() => acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "blocked-symlink" })).toThrow(
      /symlink/u,
    );
    expect(existsSync(outsideTarget)).toBe(true);
    unlinkSync(guardFile);

    // Hardlinked guard (nlink > 1) fails closed without unlinking target
    if (process.platform !== "win32") {
      const hardlinkTarget = path.join(root, "hardlink-guard-target.json");
      writeFileSync(hardlinkTarget, `${JSON.stringify(makeRecord(workspace))}\n`, "utf8");
      linkSync(hardlinkTarget, guardFile);
      expect(() => acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "blocked-hardlink" })).toThrow(
        /unsafe/u,
      );
      expect(existsSync(guardFile)).toBe(true);
      expect(existsSync(hardlinkTarget)).toBe(true);
      unlinkSync(guardFile);
    }
  });

  it("enforces cross-host hostname refusal and same-PID processStartedAtMs / legacy acquiredAt reuse proof", () => {
    const root = project();
    const workspace = resolveWorkflowWorkspaceDirectory(root, "outputs/host-pid-identity", "unused", root);
    const stateDir = workflowWorkspaceStateDir(root, workspace.identity);
    mkdirSync(stateDir, { recursive: true });
    const lockFile = path.join(stateDir, WORKFLOW_WORKSPACE_LEASE_FILE);

    // Cross-host dead PID is unverifiable and refused even with --force
    const remoteDead = makeRecord(workspace, { rootRunId: "remote-dead", hostname: "other-machine.invalid" });
    expect(inspectLeaseOwner(root, remoteDead).liveness).toBe("unverifiable");
    writeFileSync(lockFile, `${JSON.stringify(remoteDead)}\n`, "utf8");
    expect(() =>
      acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "force-remote", force: true }),
    ).toThrow(/unverifiable owner pid.*host other-machine\.invalid/u);
    unlinkSync(lockFile);

    // Same PID with stale processStartedAtMs is proven dead and reclaimed
    const staleStart = makeRecord(workspace, {
      rootRunId: "same-pid-old-start",
      pid: process.pid,
      hostname: hostname().trim(),
      acquiredAt: new Date().toISOString(),
      processStartedAtMs: Date.now() - process.uptime() * 1000 - 60_000,
    });
    expect(inspectLeaseOwner(root, staleStart).liveness).toBe("dead");
    writeFileSync(lockFile, `${JSON.stringify(staleStart)}\n`, "utf8");
    const reclaimed = acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "after-pid-reuse" });
    expect(reclaimed.record.rootRunId).toBe("after-pid-reuse");
    releaseWorkflowRootLease(reclaimed);

    // Same PID with current processStartedAtMs stays alive even if acquiredAt looks older
    const currentStart = makeRecord(workspace, {
      rootRunId: "same-pid-current-start",
      pid: process.pid,
      hostname: hostname().trim(),
      acquiredAt: "2000-01-01T00:00:00.000Z",
      processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000),
    });
    expect(inspectLeaseOwner(root, currentStart).liveness).toBe("alive");

    // Same PID with unparseable legacy acquiredAt fails closed as alive
    const badAcquiredAt = makeRecord(workspace, {
      rootRunId: "same-pid-bad-ts",
      pid: process.pid,
      acquiredAt: "not-a-timestamp",
    });
    expect(inspectLeaseOwner(root, badAcquiredAt).liveness).toBe("alive");
  });

  it("reclaims same-host bootId mismatch after container reboot while refusing matching bootId or cross-host bootId", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    bootIdMock.value = "22222222-2222-2222-2222-222222222222\n";
    vi.resetModules();
    try {
      const leaseMod =
        await import("../../../../../../extensions/workflows/runtime/location-state/workflow-location-lease.js");
      const evidenceMod =
        await import("../../../../../../extensions/workflows/runtime/location-state/workflow-lease-evidence.js");

      const root = project();
      const workspace = resolveWorkflowWorkspaceDirectory(root, "outputs/boot-id", "unused", root);
      const stateDir = leaseMod.workflowWorkspaceStateDir(root, workspace.identity);
      mkdirSync(stateDir, { recursive: true });
      const lockFile = path.join(stateDir, leaseMod.WORKFLOW_WORKSPACE_LEASE_FILE);
      const guardFile = path.join(stateDir, leaseMod.WORKFLOW_LEASE_RECLAIM_GUARD_FILE);

      // Even with a LIVE pid (process.pid) and current timestamp, a prior bootId proves rebooted PID reuse.
      const rebootedLease = makeRecord(workspace, {
        rootRunId: "pre-reboot-lease",
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
        hostname: hostname().trim(),
        processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000),
        bootId: "11111111-1111-1111-1111-111111111111",
      });
      const rebootedGuard = makeRecord(workspace, {
        ...rebootedLease,
        rootRunId: "pre-reboot-guard",
        fencingToken: "pre-reboot-guard-token",
      });
      expect(evidenceMod.inspectLeaseOwner(root, rebootedLease).liveness).toBe("dead");

      // Matching bootId remains live
      expect(
        evidenceMod.inspectLeaseOwner(root, { ...rebootedLease, bootId: "22222222-2222-2222-2222-222222222222" })
          .liveness,
      ).toBe("alive");

      // Cross-host record with different bootId stays unverifiable (never reclaimed)
      expect(
        evidenceMod.inspectLeaseOwner(root, { ...rebootedLease, hostname: "remote-container.invalid" }).liveness,
      ).toBe("unverifiable");

      writeFileSync(lockFile, `${JSON.stringify(rebootedLease)}\n`, "utf8");
      writeFileSync(guardFile, `${JSON.stringify(rebootedGuard)}\n`, "utf8");
      const acquired = leaseMod.acquireWorkflowRootLease({ projectRoot: root, workspace, rootRunId: "post-reboot" });
      expect(acquired.record.bootId).toBe("22222222-2222-2222-2222-222222222222");
      expect(existsSync(guardFile)).toBe(false);
      leaseMod.releaseWorkflowRootLease(acquired);
    } finally {
      bootIdMock.value = undefined;
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      vi.resetModules();
    }
  });

  it("serializes concurrent processes reclaiming an orphaned dead lease and dead reclaim guard", async () => {
    const root = project();
    const workspace = resolveWorkflowWorkspaceDirectory(root, "outputs/concurrent-guard-reclaim", "unused", root);
    const stateDir = workflowWorkspaceStateDir(root, workspace.identity);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, WORKFLOW_WORKSPACE_LEASE_FILE),
      `${JSON.stringify(makeRecord(workspace, { rootRunId: "dead-lease" }))}\n`,
      "utf8",
    );
    writeFileSync(
      path.join(stateDir, WORKFLOW_LEASE_RECLAIM_GUARD_FILE),
      `${JSON.stringify(makeRecord(workspace, { rootRunId: "dead-guard", fencingToken: "dead-guard-token" }))}\n`,
      "utf8",
    );

    const leaseUrl = new URL(
      "../../../../../../extensions/workflows/runtime/location-state/workflow-location-lease.ts",
      import.meta.url,
    ).href;
    const workspaceUrl = new URL(
      "../../../../../../extensions/workflows/runtime/location-state/workspace.ts",
      import.meta.url,
    ).href;

    const outcomes = await Promise.all(
      ["contender-a", "contender-b"].map(
        (runId) =>
          new Promise<{ status: "won" | "blocked"; runId: string; message?: string }>((resolve, reject) => {
            const script = `import { acquireWorkflowRootLease, releaseWorkflowRootLease } from ${JSON.stringify(leaseUrl)};
import { resolveWorkflowWorkspaceDirectory } from ${JSON.stringify(workspaceUrl)};
const ws = resolveWorkflowWorkspaceDirectory(${JSON.stringify(root)}, "outputs/concurrent-guard-reclaim", "unused", ${JSON.stringify(root)});
try {
  const lease = acquireWorkflowRootLease({ projectRoot: ${JSON.stringify(root)}, workspace: ws, rootRunId: ${JSON.stringify(runId)} });
  setTimeout(() => {
    releaseWorkflowRootLease(lease);
    console.log(JSON.stringify({ status: "won", runId: ${JSON.stringify(runId)} }));
  }, 150);
} catch (error) {
  console.log(JSON.stringify({ status: "blocked", runId: ${JSON.stringify(runId)}, message: error instanceof Error ? error.message : String(error) }));
}`;
            const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (d) => (stdout += d));
            child.stderr.on("data", (d) => (stderr += d));
            child.on("error", reject);
            child.on("close", (code) => {
              if (code !== 0) return reject(new Error(stderr));
              resolve(JSON.parse(stdout.trim()));
            });
          }),
      ),
    );

    expect(outcomes.filter((o) => o.status === "won")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "blocked")).toHaveLength(1);
    expect(readdirSync(stateDir)).toEqual([]);
  });
});
