/** Project-wide failure pointers. Source journals/results remain authoritative. */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { errorMessage } from "./error-text.js";
import { redactSecrets } from "./redaction.js";

export interface ProjectErrorFacts {
  ts: string;
  source: "workflow" | "agent";
  event: "agent_end" | "error" | "agent_result" | "catalog_error" | "workflow_result";
  message: string;
  status?: string | undefined;
  workflow?: string | undefined;
  runId?: string | undefined;
  agent?: string | undefined;
  displayName?: string | undefined;
  label?: string | undefined;
  title?: string | undefined;
  phase?: string | undefined;
  callId?: string | undefined;
  logicalCallId?: string | undefined;
  attempt?: number | undefined;
  cause?: string | undefined;
  sessionId?: string | undefined;
  parentSessionId?: string | undefined;
  replayed?: boolean | undefined;
  journalPath?: string | undefined;
  evidenceWarning?: string | undefined;
  resultPath?: string | undefined;
  transcriptPath?: string | undefined;
}

export interface ProjectErrorReceipt {
  path: string;
  /** Present only after the complete record was appended. */
  id?: string;
  warning?: string;
}

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_RECORD_BYTES = 32 * 1024;
const MAX_LOCK_BYTES = 4096;
const LOCK_ATTEMPTS = 100;
const LOCK_WAIT_MS = 5;
const LOCK_RECLAIM_LIMIT = 4;
const LOCK_GUARD_WAIT_ATTEMPTS = 20;
const PROCESS_STARTED_AT_MS = Date.now() - process.uptime() * 1000;
const LOCAL_BOOT_ID: string | undefined = readLocalBootId();

interface LockOwnerIdentity {
  readonly pid: number;
  readonly acquiredAt?: string;
  readonly hostname?: string;
  readonly processStartedAtMs?: number;
  readonly bootId?: string;
}

type InspectedLock =
  | { status: "missing" | "unsafe" | "empty" | "unstable" | "unverifiable" }
  | { status: "parsed"; dev: number; ino: number; owner: LockOwnerIdentity };

export function projectErrorJournalPath(projectRoot: string): string {
  // Shared host storage cannot depend on a feature's workflow layout owner.
  return path.join(projectRoot, ".locus-pi", "logs", "errors.jsonl");
}

/** No error from this optional index may replace an execution failure. */
export function appendProjectError(projectRoot: string, facts: ProjectErrorFacts): ProjectErrorReceipt {
  const logPath = projectErrorJournalPath(projectRoot);
  const lockPath = `${logPath}.lock`;
  let lock: number | undefined;
  let file: number | undefined;
  let initialSize: number | undefined;
  let lockIdentity: { dev: number; ino: number } | undefined;
  let id: string | undefined;
  let warning: string | undefined;
  try {
    const record = {
      schema: "locus.error.v1",
      id: randomUUID(),
      ...facts,
      message: shortText(facts.message),
      ...(facts.title === undefined ? {} : { title: shortText(facts.title) }),
      ...(facts.label === undefined ? {} : { label: shortText(facts.label) }),
      ...(facts.displayName === undefined ? {} : { displayName: shortText(facts.displayName) }),
    };
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
    if (bytes.length > MAX_RECORD_BYTES) throw new Error("error pointer exceeds 32 KiB; inspect the original evidence");
    for (const dir of [path.dirname(path.dirname(logPath)), path.dirname(logPath)]) {
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (err) {
        if (!hasCode(err, "EEXIST")) throw err;
      }
      if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink())
        throw new Error(`unsafe log directory: ${dir}`);
    }
    const acquired = acquireErrorLock(lockPath);
    lock = acquired.fd;
    lockIdentity = acquired.identity;
    const previous = path.join(path.dirname(logPath), "errors.1.jsonl");
    const size = regularFileSize(logPath);
    regularFileSize(previous); // Refuse symlinks/hardlinks even before a rotation is due.
    if (size !== undefined && size + bytes.length > MAX_LOG_BYTES) renameSync(logPath, previous);
    file = openSync(logPath, constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    if (!fstatSync(file).isFile() || fstatSync(file).nlink !== 1)
      throw new Error("error index is not a private regular file");
    initialSize = fstatSync(file).size;
    if (initialSize > 0) {
      const tail = Buffer.alloc(1);
      readSync(file, tail, 0, 1, initialSize - 1);
      if (tail[0] !== 10) throw new Error("incomplete last record; preserve and repair the index before appending");
    }
    if (writeSync(file, bytes) !== bytes.length) throw new Error("incomplete error index write");
    id = record.id;
  } catch (err) {
    // A short/failed write must not poison the next complete JSONL record.
    if (file !== undefined && initialSize !== undefined) {
      try {
        ftruncateSync(file, initialSize);
      } catch {
        /* Original evidence remains the fallback. */
      }
    }
    warning = `Error index unavailable: ${errorMessage(err)}. Original failure and evidence remain authoritative.`;
  } finally {
    for (const descriptor of [file, lock]) {
      if (descriptor === undefined) continue;
      try {
        closeSync(descriptor);
      } catch (err) {
        warning ??= `Error index close failed: ${errorMessage(err)}`;
      }
    }
    if (lock !== undefined && lockIdentity !== undefined) {
      try {
        unlinkIfSameRegularFile(lockPath, lockIdentity.dev, lockIdentity.ino);
      } catch (err) {
        warning ??= `Error index lock cleanup failed: ${errorMessage(err)}`;
      }
    }
  }
  return { path: logPath, ...(id === undefined ? {} : { id }), ...(warning === undefined ? {} : { warning }) };
}

function acquireErrorLock(lockPath: string): { fd: number; identity: { dev: number; ino: number } } {
  // Error-only synchronous critical section, like the run-id claim lock. Bound contention;
  // never steal a live or unknown lock or change the original cancellation/timeout outcome.
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let reclaimAttempts = 0;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      const fd = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      let identity: { dev: number; ino: number } | undefined;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error(`unsafe lock file: ${lockPath}`);
        identity = { dev: stat.dev, ino: stat.ino };
        const payload = Buffer.from(serializedLockOwner());
        if (writeSync(fd, payload) !== payload.length) throw new Error("incomplete error index lock write");
        return { fd, identity };
      } catch (err) {
        try {
          closeSync(fd);
        } catch {
          /* Best-effort close on failed lock initialization. */
        }
        if (identity !== undefined) {
          try {
            unlinkIfSameRegularFile(lockPath, identity.dev, identity.ino);
          } catch {
            /* Best-effort cleanup of our own incomplete lock file. */
          }
        }
        throw err;
      }
    } catch (err) {
      if (!hasCode(err, "EEXIST")) throw err;
      if (attempt >= 2 && attempt % 4 === 2) {
        const inspected = inspectLockFile(lockPath, parseErrorLockOwner);
        if (inspected.status === "unsafe") throw new Error(`unsafe lock file: ${lockPath}`);
        if (inspected.status === "missing") continue;
        if (
          inspected.status === "parsed" &&
          reclaimAttempts < LOCK_RECLAIM_LIMIT &&
          inspectLockOwnerLiveness(inspected.owner) === "dead"
        ) {
          reclaimAttempts += 1;
          reclaimDeadErrorLock(lockPath, inspected.dev, inspected.ino, wait);
          continue;
        }
      }
      Atomics.wait(wait, 0, 0, LOCK_WAIT_MS);
    }
  }
  throw new Error(`error index is busy; inspect lock ${lockPath} before removing it`);
}

function inspectLockFile(lockPath: string, parseOwner: (raw: string) => LockOwnerIdentity | undefined): InspectedLock {
  const ls = lstatSync(lockPath, { throwIfNoEntry: false });
  if (ls === undefined || ls.nlink === 0) return { status: "missing" };
  if (ls.isSymbolicLink() || !ls.isFile() || ls.nlink > 1) return { status: "unsafe" };

  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if (hasCode(err, "ENOENT")) return { status: "missing" };
    if (hasCode(err, "ELOOP")) return { status: "unsafe" };
    return { status: "unverifiable" };
  }

  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink > 1) return { status: "unsafe" };
    if (before.nlink === 0) return { status: "missing" };
    if (before.dev !== ls.dev || before.ino !== ls.ino) return { status: "unstable" };
    if (before.size === 0) return { status: "empty" };
    if (!Number.isSafeInteger(before.size) || before.size > MAX_LOCK_BYTES) return { status: "unverifiable" };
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
    const owner = parseOwner(bytes.toString("utf8"));
    return owner === undefined
      ? { status: "unverifiable" }
      : { status: "parsed", dev: before.dev, ino: before.ino, owner };
  } finally {
    closeSync(fd);
  }
}

function reclaimDeadErrorLock(lockPath: string, expectedDev: number, expectedIno: number, wait: Int32Array): void {
  const guardPath = `${lockPath}.reclaim`;
  let guardFd: number;
  try {
    guardFd = openSync(
      guardPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (err) {
    if (!hasCode(err, "EEXIST")) throw err;
    waitOrClearDeadErrorGuard(guardPath, wait);
    return;
  }

  let guardIdentity: { dev: number; ino: number } | undefined;
  try {
    const stat = fstatSync(guardFd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`unsafe lock guard: ${guardPath}`);
    guardIdentity = { dev: stat.dev, ino: stat.ino };
    const payload = Buffer.from(serializedLockOwner());
    if (writeSync(guardFd, payload) !== payload.length) throw new Error(`incomplete lock guard write: ${guardPath}`);
    const current = inspectLockFile(lockPath, parseErrorLockOwner);
    if (current.status === "unsafe") throw new Error(`unsafe lock file: ${lockPath}`);
    if (
      current.status === "parsed" &&
      current.dev === expectedDev &&
      current.ino === expectedIno &&
      inspectLockOwnerLiveness(current.owner) === "dead"
    ) {
      unlinkIfSameRegularFile(lockPath, expectedDev, expectedIno);
    }
  } finally {
    closeSync(guardFd);
    if (guardIdentity !== undefined) unlinkIfSameRegularFile(guardPath, guardIdentity.dev, guardIdentity.ino);
  }
}

function waitOrClearDeadErrorGuard(guardPath: string, wait: Int32Array): void {
  let deadSeen: { dev: number; ino: number; count: number } | undefined;
  for (let attempt = 0; attempt < LOCK_GUARD_WAIT_ATTEMPTS; attempt += 1) {
    const inspected = inspectLockFile(guardPath, parseJsonLockOwner);
    if (inspected.status === "missing") return;
    if (inspected.status === "unsafe") throw new Error(`unsafe lock guard: ${guardPath}`);
    if (inspected.status === "parsed" && inspectLockOwnerLiveness(inspected.owner) === "dead") {
      deadSeen =
        deadSeen !== undefined && deadSeen.dev === inspected.dev && deadSeen.ino === inspected.ino
          ? { dev: inspected.dev, ino: inspected.ino, count: deadSeen.count + 1 }
          : { dev: inspected.dev, ino: inspected.ino, count: 1 };
      if (deadSeen.count >= 2) {
        unlinkIfSameRegularFile(guardPath, inspected.dev, inspected.ino);
        return;
      }
    } else {
      deadSeen = undefined;
    }
    if (attempt + 1 < LOCK_GUARD_WAIT_ATTEMPTS) Atomics.wait(wait, 0, 0, LOCK_WAIT_MS);
  }
}

function parseErrorLockOwner(raw: string): LockOwnerIdentity | undefined {
  const trimmed = raw.trim();
  if (/^[1-9]\d*$/u.test(trimmed)) {
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid >= 1 ? { pid } : undefined;
  }
  return parseJsonLockOwner(raw);
}

function parseJsonLockOwner(raw: string): LockOwnerIdentity | undefined {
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

function inspectLockOwnerLiveness(record: LockOwnerIdentity): "alive" | "dead" | "unverifiable" {
  if (!Number.isSafeInteger(record.pid) || record.pid < 1) return "unverifiable";
  if (record.hostname !== undefined) {
    const localHost = hostname().trim();
    if (localHost === "" || record.hostname !== localHost) return "unverifiable";
  }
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
  try {
    process.kill(record.pid, 0);
    return "alive";
  } catch (err) {
    return hasCode(err, "ESRCH") ? "dead" : "unverifiable";
  }
}

function serializedLockOwner(): string {
  const localHost = hostname().trim();
  return `${JSON.stringify({
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
    ...(localHost === "" ? {} : { hostname: localHost }),
    processStartedAtMs: Math.round(PROCESS_STARTED_AT_MS),
    ...(LOCAL_BOOT_ID === undefined ? {} : { bootId: LOCAL_BOOT_ID }),
  })}\n`;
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

function unlinkIfSameRegularFile(filePath: string, dev: number, ino: number): void {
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
  } catch (err) {
    if (!hasCode(err, "ENOENT")) throw err;
  }
}

function regularFileSize(file: string): number | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`unsafe log file: ${file}`);
    return stat.size;
  } catch (err) {
    if (hasCode(err, "ENOENT")) return undefined;
    throw err;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function shortText(value: string): string {
  const text = redactSecrets(value).text.replace(/[\r\n\t]+/gu, " ");
  return text.length <= 1000 ? text : `${text.slice(0, 999)}…`;
}
