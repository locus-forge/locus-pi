/** Same-host liveness, terminal-result proof, serialized short-lock recovery, and actionable lease diagnostics. */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { findWorkflowRunDir } from "../workflow-run-layout.js";
import { projectWorkflowDisposition } from "../outcome/disposition.js";
import { readWorkflowRunResult, workflowPersistedResultInvalidity, workflowResultFile } from "../records/result.js";
import type { WorkflowWorkspaceDirectory } from "./workspace.js";
import type { WorkflowLeaseRecord } from "./workflow-location-lease.js";
import { projectRelativeStatePath, stateFileRemovalCommand } from "./workflow-state-files.js";

const PROCESS_STARTED_AT_MS = Date.now() - process.uptime() * 1000;
const LOCAL_BOOT_ID: string | undefined = readLocalBootId();
const MAX_CLAIM_LOCK_BYTES = 4096;
const CLAIM_LOCK_ATTEMPTS = 200;
const CLAIM_LOCK_WAIT_MS = 5;
const CLAIM_LOCK_RECLAIM_LIMIT = 4;
const CLAIM_GUARD_WAIT_ATTEMPTS = 20;

export interface ProcessOwnerIdentity {
  readonly pid: number;
  readonly acquiredAt?: string;
  readonly hostname?: string;
  readonly processStartedAtMs?: number;
  readonly bootId?: string;
}

export interface LocalProcessOwnerMetadata {
  readonly hostname?: string;
  readonly processStartedAtMs: number;
  readonly bootId?: string;
}

type WorkflowTerminalResultProof = { complete: true } | { complete: false; reason: string };

export type WorkflowLeaseOwnerInspection = {
  liveness: "alive" | "dead" | "unverifiable";
  terminalResult: WorkflowTerminalResultProof;
};

export function localProcessOwnerIdentity(): LocalProcessOwnerMetadata {
  const host = localHostname();
  return {
    ...(host === "" ? {} : { hostname: host }),
    processStartedAtMs: Math.round(PROCESS_STARTED_AT_MS),
    ...(LOCAL_BOOT_ID === undefined ? {} : { bootId: LOCAL_BOOT_ID }),
  };
}

export function inspectProcessOwnerLiveness(record: ProcessOwnerIdentity): "alive" | "dead" | "unverifiable" {
  if (!Number.isSafeInteger(record.pid) || record.pid < 1) return "unverifiable";
  if (record.hostname !== undefined && (typeof record.hostname !== "string" || record.hostname.trim() === "")) {
    return "unverifiable";
  }
  if (record.bootId !== undefined && (typeof record.bootId !== "string" || record.bootId.trim() === "")) {
    return "unverifiable";
  }
  if (
    record.processStartedAtMs !== undefined &&
    (typeof record.processStartedAtMs !== "number" || !Number.isFinite(record.processStartedAtMs))
  ) {
    return "unverifiable";
  }
  if (!isSameHost(record.hostname)) return "unverifiable";
  if (record.bootId !== undefined && LOCAL_BOOT_ID !== undefined && record.bootId !== LOCAL_BOOT_ID) {
    return "dead";
  }
  if (record.pid === process.pid) {
    if (record.processStartedAtMs !== undefined) {
      if (Math.abs(record.processStartedAtMs - PROCESS_STARTED_AT_MS) > 1000) return "dead";
    } else if (record.acquiredAt !== undefined) {
      const acquiredAtMs = Date.parse(record.acquiredAt);
      if (Number.isFinite(acquiredAtMs) && acquiredAtMs < PROCESS_STARTED_AT_MS - 1000) return "dead";
    }
  }
  return processLiveness(record.pid);
}

export function inspectLeaseOwner(projectRoot: string, record: WorkflowLeaseRecord): WorkflowLeaseOwnerInspection {
  const liveness = inspectProcessOwnerLiveness(record);
  return {
    liveness,
    terminalResult:
      liveness === "alive"
        ? inspectCompleteTerminalResult(projectRoot, record.rootRunId)
        : { complete: false, reason: "the recorded owner is not a verifiably live process" },
  };
}

export function leaseMayBeReclaimed(force: boolean, owner: WorkflowLeaseOwnerInspection): boolean {
  return owner.liveness === "dead" || (force && owner.liveness === "alive" && owner.terminalResult.complete);
}

function inspectCompleteTerminalResult(projectRoot: string, rootRunId: string): WorkflowTerminalResultProof {
  try {
    const runDir = findWorkflowRunDir(projectRoot, rootRunId);
    if (runDir === undefined) return { complete: false, reason: `no run directory exists for ${rootRunId}` };
    const result = readWorkflowRunResult(projectRoot, rootRunId, runDir);
    if (result === null) return { complete: false, reason: "the terminal result is missing or unreadable" };
    if (result.runUnbound !== undefined || result.runId === undefined) {
      return { complete: false, reason: "the terminal result has no bound runId" };
    }
    if (result.runId !== rootRunId) {
      return { complete: false, reason: `the terminal result belongs to run ${result.runId}` };
    }
    const invalidity = workflowPersistedResultInvalidity(result);
    if (invalidity !== undefined) {
      return { complete: false, reason: `the terminal result is invalid: ${invalidity}` };
    }
    if (typeof result.ok !== "boolean") {
      return { complete: false, reason: "the terminal result has no boolean ok field" };
    }
    if (result.disposition === undefined) {
      return { complete: false, reason: "the terminal result has no disposition" };
    }
    if (result.resultPersistence?.ok !== true || result.resultPersistence.path !== workflowResultFile(runDir)) {
      return { complete: false, reason: "the terminal result has no successful matching persistence record" };
    }
    const projection = projectWorkflowDisposition({
      ok: result.ok,
      result: result.result,
      ...(result.error === undefined ? {} : { error: result.error }),
      disposition: result.disposition,
    });
    if (projection.status === "unknown") {
      return { complete: false, reason: "the terminal disposition is malformed or inconsistent with ok" };
    }
    return { complete: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("Ambiguous workflow run id:")) {
      return { complete: false, reason: `run evidence is ambiguous for ${rootRunId}` };
    }
    if (message.startsWith("Invalid workflow run location:")) {
      return { complete: false, reason: `run evidence is stored at an invalid location for ${rootRunId}` };
    }
    return { complete: false, reason: "the terminal result could not be resolved or read" };
  }
}

export function workflowLeaseOwnershipError(
  input: {
    projectRoot: string;
    kind: "workspace";
    location: WorkflowWorkspaceDirectory;
    force: boolean;
  },
  lockFile: string,
  current: WorkflowLeaseRecord,
  owner: WorkflowLeaseOwnerInspection,
): Error {
  const leasePath = projectRelativeStatePath(input.projectRoot, lockFile);
  const hostNote = current.hostname !== undefined && !isSameHost(current.hostname) ? `, host ${current.hostname}` : "";
  const heading =
    owner.liveness === "alive"
      ? `workflow workspace ${JSON.stringify(input.location.relativePath)} is owned by live run ${current.rootRunId} (pid ${current.pid}, acquired ${current.acquiredAt})`
      : `workflow workspace ${JSON.stringify(input.location.relativePath)} has an unverifiable owner pid ${current.pid} (run ${current.rootRunId}${hostNote}, acquired ${current.acquiredAt})`;
  let recovery: string;
  if (owner.terminalResult.complete && !input.force) {
    recovery = "Retry the same launch with --force to reclaim this completed run's leaked lease.";
  } else if (leaseBelongsToCurrentProcessLifetime(current)) {
    recovery = `Run /workflows stop ${current.rootRunId}, then retry.`;
  } else if (process.platform === "win32") {
    const remove = stateFileRemovalCommand(leasePath);
    recovery =
      `Inspect with tasklist /FI \"PID eq ${current.pid}\". Exit Pi in its own window; ` +
      `fallback: taskkill /PID ${current.pid} /T /F. If the PID is unrelated, from the project root remove only ` +
      `the named lease with ${remove}.`;
  } else {
    const remove = stateFileRemovalCommand(leasePath);
    recovery =
      `Inspect with ps -p ${current.pid} -o pid,stat,lstart,command. Ctrl+Z suspends Pi: use fg in its original ` +
      `terminal and exit normally. If the PID is not Pi or started after ${current.acquiredAt}, from the project root ` +
      `remove only the named lease with ${remove}.`;
  }
  const forceRefusal =
    input.force && !owner.terminalResult.complete ? `\n--force refused: ${owner.terminalResult.reason}.` : "";
  return new Error(
    `${heading}.${forceRefusal}\nLease: ${leasePath}\nRecovery: ${recovery}\nOr choose another workspaceDir.`,
  );
}

/** Run one short exclusive claim critical section with serialized dead-owner recovery. */
export function withWorkflowClaimLock<T>(lockPath: string, action: () => T): T {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let descriptor: number | undefined;
  let owned: { dev: number; ino: number } | undefined;
  let reclaimAttempts = 0;

  for (let contention = 0; contention < CLAIM_LOCK_ATTEMPTS; contention += 1) {
    try {
      descriptor = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      const stat = fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1) {
        closeSync(descriptor);
        descriptor = undefined;
        throw new Error(`Unsafe workflow run claim lock: ${lockPath}`);
      }
      owned = { dev: stat.dev, ino: stat.ino };
      break;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
      if (contention >= 2 && contention % 4 === 2) {
        const inspected = inspectClaimLockFile(lockPath);
        if (inspected.status === "unsafe") {
          throw new Error(
            `Unsafe workflow run claim lock: ${lockPath}; verify the owner has stopped before removing an interrupted claim lock.`,
          );
        }
        if (inspected.status === "missing") continue;
        if (
          inspected.status === "parsed" &&
          reclaimAttempts < CLAIM_LOCK_RECLAIM_LIMIT &&
          inspectProcessOwnerLiveness(inspected.owner) === "dead"
        ) {
          reclaimAttempts += 1;
          reclaimDeadClaimLock(lockPath, inspected.dev, inspected.ino, wait);
          continue;
        }
      }
      Atomics.wait(wait, 0, 0, CLAIM_LOCK_WAIT_MS);
    }
  }

  if (descriptor === undefined || owned === undefined) {
    throw new Error(
      `Workflow run claim is locked: ${lockPath}; verify the owner has stopped before removing an interrupted claim lock.`,
    );
  }

  try {
    const payload = Buffer.from(serializedClaimLockOwner());
    if (writeSync(descriptor, payload) !== payload.length) {
      throw new Error(`Incomplete workflow run claim lock write: ${lockPath}`);
    }
    return action();
  } finally {
    closeSync(descriptor);
    unlinkSameRegularFile(lockPath, owned.dev, owned.ino);
  }
}

type InspectedLockFile =
  | { status: "missing" | "unsafe" | "empty" | "unstable" | "unverifiable" }
  | { status: "parsed"; dev: number; ino: number; owner: ProcessOwnerIdentity };

function inspectClaimLockFile(lockPath: string): InspectedLockFile {
  const ls = lstatSync(lockPath, { throwIfNoEntry: false });
  if (ls === undefined || ls.nlink === 0) return { status: "missing" };
  if (ls.isSymbolicLink() || !ls.isFile() || ls.nlink > 1) return { status: "unsafe" };

  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return { status: "missing" };
    if (hasErrorCode(error, "ELOOP")) return { status: "unsafe" };
    return { status: "unverifiable" };
  }

  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink > 1) return { status: "unsafe" };
    if (before.nlink === 0) return { status: "missing" };
    if (before.dev !== ls.dev || before.ino !== ls.ino) return { status: "unstable" };
    if (before.size === 0) return { status: "empty" };
    if (!Number.isSafeInteger(before.size) || before.size > MAX_CLAIM_LOCK_BYTES) return { status: "unverifiable" };
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (after.nlink === 0) return { status: "missing" };
    if (after.nlink > 1) return { status: "unsafe" };
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      return { status: "unstable" };
    }
    const owner = parseClaimLockOwner(bytes.toString("utf8"));
    return owner === undefined
      ? { status: "unverifiable" }
      : { status: "parsed", dev: before.dev, ino: before.ino, owner };
  } finally {
    closeSync(fd);
  }
}

function reclaimDeadClaimLock(lockPath: string, expectedDev: number, expectedIno: number, wait: Int32Array): void {
  const guardPath = `${lockPath}.reclaim`;
  let guardFd: number | undefined;
  try {
    guardFd = openSync(
      guardPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
    waitOrClearDeadClaimGuard(guardPath, wait);
    return;
  }

  let guardStat: { dev: number; ino: number } | undefined;
  try {
    const st = fstatSync(guardFd);
    if (!st.isFile() || st.nlink !== 1) throw new Error(`Unsafe workflow run claim reclaim guard: ${guardPath}`);
    guardStat = { dev: st.dev, ino: st.ino };
    const payload = Buffer.from(serializedClaimLockOwner());
    if (writeSync(guardFd, payload) !== payload.length) {
      throw new Error(`Incomplete workflow run claim reclaim guard write: ${guardPath}`);
    }
    const current = inspectClaimLockFile(lockPath);
    if (current.status === "unsafe") {
      throw new Error(
        `Unsafe workflow run claim lock: ${lockPath}; verify the owner has stopped before removing an interrupted claim lock.`,
      );
    }
    if (
      current.status === "parsed" &&
      current.dev === expectedDev &&
      current.ino === expectedIno &&
      inspectProcessOwnerLiveness(current.owner) === "dead"
    ) {
      unlinkSameRegularFile(lockPath, expectedDev, expectedIno);
    }
  } finally {
    closeSync(guardFd);
    if (guardStat !== undefined) unlinkSameRegularFile(guardPath, guardStat.dev, guardStat.ino);
  }
}

function waitOrClearDeadClaimGuard(guardPath: string, wait: Int32Array): void {
  let deadSeen: { dev: number; ino: number; count: number } | undefined;
  for (let attempt = 0; attempt < CLAIM_GUARD_WAIT_ATTEMPTS; attempt += 1) {
    const inspected = inspectClaimLockFile(guardPath);
    if (inspected.status === "missing") return;
    if (inspected.status === "unsafe") throw new Error(`Unsafe workflow run claim reclaim guard: ${guardPath}`);
    if (inspected.status === "parsed" && inspectProcessOwnerLiveness(inspected.owner) === "dead") {
      deadSeen =
        deadSeen !== undefined && deadSeen.dev === inspected.dev && deadSeen.ino === inspected.ino
          ? { dev: inspected.dev, ino: inspected.ino, count: deadSeen.count + 1 }
          : { dev: inspected.dev, ino: inspected.ino, count: 1 };
      if (deadSeen.count >= 2) {
        unlinkSameRegularFile(guardPath, inspected.dev, inspected.ino);
        return;
      }
    } else {
      deadSeen = undefined;
    }
    if (attempt + 1 < CLAIM_GUARD_WAIT_ATTEMPTS) Atomics.wait(wait, 0, 0, CLAIM_LOCK_WAIT_MS);
  }
}

function parseClaimLockOwner(raw: string): ProcessOwnerIdentity | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid < 1) return undefined;
  if (typeof record.acquiredAt !== "string" || !Number.isFinite(Date.parse(record.acquiredAt))) return undefined;
  if (record.hostname !== undefined && (typeof record.hostname !== "string" || record.hostname.trim() === "")) {
    return undefined;
  }
  if (
    record.processStartedAtMs !== undefined &&
    (typeof record.processStartedAtMs !== "number" || !Number.isFinite(record.processStartedAtMs))
  ) {
    return undefined;
  }
  if (record.bootId !== undefined && (typeof record.bootId !== "string" || record.bootId.trim() === "")) {
    return undefined;
  }
  return {
    pid: record.pid,
    acquiredAt: record.acquiredAt,
    ...(record.hostname === undefined ? {} : { hostname: record.hostname }),
    ...(record.processStartedAtMs === undefined ? {} : { processStartedAtMs: record.processStartedAtMs }),
    ...(record.bootId === undefined ? {} : { bootId: record.bootId }),
  };
}

function serializedClaimLockOwner(): string {
  return `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), ...localProcessOwnerIdentity() })}\n`;
}

function unlinkSameRegularFile(filePath: string, dev: number, ino: number): void {
  const current = lstatSync(filePath, { throwIfNoEntry: false });
  if (
    current === undefined ||
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.nlink !== 1 ||
    current.dev !== dev ||
    current.ino !== ino
  ) {
    return;
  }
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
  }
}

function leaseBelongsToCurrentProcessLifetime(record: WorkflowLeaseRecord): boolean {
  if (record.pid !== process.pid) return false;
  if (!isSameHost(record.hostname)) return false;
  if (record.bootId !== undefined && LOCAL_BOOT_ID !== undefined && record.bootId !== LOCAL_BOOT_ID) return false;
  if (record.processStartedAtMs !== undefined) {
    return Math.abs(record.processStartedAtMs - PROCESS_STARTED_AT_MS) <= 1000;
  }
  const acquiredAt = Date.parse(record.acquiredAt);
  return Number.isFinite(acquiredAt) && acquiredAt >= PROCESS_STARTED_AT_MS - 1000;
}

function localHostname(): string {
  return hostname().trim();
}

function isSameHost(recordedHostname: string | undefined): boolean {
  if (recordedHostname === undefined) return true;
  const local = localHostname();
  return local !== "" && recordedHostname === local;
}

function readLocalBootId(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function processLiveness(pid: number): "alive" | "dead" | "unverifiable" {
  if (!Number.isSafeInteger(pid) || pid < 1) return "unverifiable";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (hasErrorCode(error, "ESRCH")) return "dead";
    return "unverifiable";
  }
}
