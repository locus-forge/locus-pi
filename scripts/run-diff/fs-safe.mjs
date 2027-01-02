import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const ARTIFACT_INDEX_VERSION = "locus.workflow.artifacts.v1";
const EXCERPT_MAX_CHARS = 240;

/**
 * @typedef {{ code: string, message: string, file?: string, lineNumber?: number | null }} RunReadDiagnostic
 * @typedef {{ artifactId: string, name: string, sha256: string, size: number, relativePath: string, verified: boolean, excerpt: string | null }} PrimaryArtifactProjection
 * @typedef {{ present: boolean, entryCount: number, agentEntries: number, recordedNodes: string[] }} ReplayLogSummary
 */

/** @param {string} value */
export const sha256Text = (value) => createHash("sha256").update(value, "utf8").digest("hex");

/** @param {unknown} v @returns {v is Record<string, unknown>} */
export const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** @param {Record<string, unknown> | null} obj @param {string} key @returns {Record<string, unknown> | null} */
export const subRecord = (obj, key) => (obj && isRecord(obj[key]) ? obj[key] : null);

/** @param {unknown} v @returns {string | null} */
export function nonEmptyString(v) {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed === "" ? null : trimmed;
}

/** @param {string} text @returns {string | null} */
export function makeExcerpt(text) {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized === "") return null;
  return normalized.length <= EXCERPT_MAX_CHARS ? normalized : `${normalized.slice(0, EXCERPT_MAX_CHARS - 1)}…`;
}

/** @param {unknown} v @returns {v is number} */
export const isNonNegInt = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** @param {RunReadDiagnostic[]} list @param {string} code @param {string} message @param {string} [file] @param {number | null} [lineNumber] */
export function addDiag(list, code, message, file, lineNumber) {
  /** @type {RunReadDiagnostic} */
  const diag = { code, message };
  if (file !== undefined) diag.file = file;
  if (lineNumber !== undefined) diag.lineNumber = lineNumber;
  list.push(diag);
}

/** @param {string} runDir @returns {{ rootDir: string, rootReal: string }} */
export function openRunRoot(runDir) {
  if (typeof runDir !== "string" || runDir.trim() === "") {
    throw new Error("Run directory path must be a non-empty string.");
  }
  const rootDir = path.resolve(runDir);
  const stat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error(`Run directory does not exist: ${rootDir}`);
  if (stat.isSymbolicLink()) throw new Error(`Run directory must not be a symlink: ${rootDir}`);
  if (!stat.isDirectory()) throw new Error(`Run path is not a directory: ${rootDir}`);
  return { rootDir, rootReal: realpathSync(rootDir) };
}

/**
 * Read one regular file inside a validated run directory without following symlinks.
 * @param {string} rootDir @param {string} rootReal @param {string} relPath @param {RunReadDiagnostic[]} diags
 * @returns {{ status: "ok", bytes: Buffer } | { status: "missing" } | { status: "unsafe" }}
 */
export function safeReadRunFile(rootDir, rootReal, relPath, diags) {
  const norm = path.normalize(relPath);
  if (norm === "." || norm === ".." || path.isAbsolute(norm) || norm.startsWith(`..${path.sep}`)) {
    addDiag(diags, "unsafe-path", `Refused path outside run dir: ${relPath}`, relPath);
    return { status: "unsafe" };
  }
  const parts = norm.split(path.sep).filter(Boolean);
  let current = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined) continue;
    current = path.join(current, part);
    const isLeaf = i === parts.length - 1;
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return { status: "missing" };
    if (stat.isSymbolicLink()) {
      addDiag(diags, "unsafe-symlink", `Refused symlink: ${relPath}`, relPath);
      return { status: "unsafe" };
    }
    if (isLeaf ? !stat.isFile() : !stat.isDirectory()) {
      addDiag(diags, "unsafe-file-type", `Expected ${isLeaf ? "regular file" : "directory"} at ${relPath}`, relPath);
      return { status: "unsafe" };
    }
  }
  const relReal = path.relative(rootReal, realpathSync(current));
  if (relReal === ".." || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
    addDiag(diags, "path-escape", `Path escapes run boundary: ${relPath}`, relPath);
    return { status: "unsafe" };
  }
  let fd;
  try {
    fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    const listed = lstatSync(current);
    if (!opened.isFile() || opened.dev !== listed.dev || opened.ino !== listed.ino) {
      addDiag(diags, "file-changed", `File changed during read: ${relPath}`, relPath);
      return { status: "unsafe" };
    }
    return { status: "ok", bytes: readFileSync(fd) };
  } catch (err) {
    if (isRecord(err) && err.code === "ENOENT") return { status: "missing" };
    const msg = err instanceof Error ? err.message : String(err);
    addDiag(diags, "io-error", `Could not read ${relPath}: ${msg}`, relPath);
    return { status: "unsafe" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** @param {string} rootDir @param {string} rootReal @param {string} relPath @param {RunReadDiagnostic[]} diags @returns {Record<string, unknown> | null} */
export function safeReadJsonObject(rootDir, rootReal, relPath, diags) {
  const read = safeReadRunFile(rootDir, rootReal, relPath, diags);
  if (read.status !== "ok") return null;
  try {
    const parsed = JSON.parse(read.bytes.toString("utf8"));
    if (isRecord(parsed)) return parsed;
    addDiag(diags, "malformed-json", `Expected JSON object in ${relPath}.`, relPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addDiag(diags, "malformed-json", `Invalid JSON in ${relPath}: ${msg}`, relPath);
  }
  return null;
}

/** @param {Buffer} bytes @param {string} relPath @param {string} prefix @param {(row: Record<string, unknown>) => boolean} accept @param {RunReadDiagnostic[]} diags */
function parseNdjson(bytes, relPath, prefix, accept, diags) {
  /** @type {Record<string, unknown>[]} */
  const out = [];
  const rawLines = bytes.toString("utf8").split("\n");
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = (rawLines[i] ?? "").trim();
    if (trimmed === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      addDiag(diags, `${prefix}-malformed-json`, `Malformed JSON at ${relPath}:${i + 1}.`, relPath, i + 1);
      continue;
    }
    if (!isRecord(parsed) || !accept(parsed)) {
      addDiag(diags, `${prefix}-invalid-line`, `Invalid ${prefix} entry at ${relPath}:${i + 1}.`, relPath, i + 1);
      continue;
    }
    out.push(parsed);
  }
  return out;
}

/** @param {string} rootDir @param {string} rootReal @param {RunReadDiagnostic[]} diags @returns {Record<string, unknown>[]} */
export function readJournalLines(rootDir, rootReal, diags) {
  const canonicalRel = path.join("runtime", "journal.ndjson");
  const flatRel = "journal.ndjson";
  const canonical = safeReadRunFile(rootDir, rootReal, canonicalRel, diags);
  const flatExists = lstatSync(path.join(rootDir, flatRel), { throwIfNoEntry: false }) !== undefined;
  let selected = canonical;
  let file = canonical.status === "ok" ? canonicalRel : null;

  if (canonical.status === "ok" && flatExists) {
    addDiag(diags, "duplicate-journal", `Both ${canonicalRel} and ${flatRel} exist; using ${canonicalRel}.`, flatRel);
  } else if (canonical.status === "missing") {
    selected = safeReadRunFile(rootDir, rootReal, flatRel, diags);
    file = selected.status === "ok" ? flatRel : null;
  }
  if (selected.status !== "ok" || file === null) {
    if (canonical.status === "missing" && selected.status === "missing") {
      addDiag(diags, "journal-missing", `Missing journal.ndjson (${canonicalRel} / ${flatRel}).`, canonicalRel);
    }
    return [];
  }
  return parseNdjson(selected.bytes, file, "journal", (row) => typeof row.kind === "string", diags);
}

/** @param {string} rootDir @param {string} rootReal @param {RunReadDiagnostic[]} diags @returns {ReplayLogSummary} */
export function readReplayLog(rootDir, rootReal, diags) {
  const rel = path.join("runtime", "replay.ndjson");
  const read = safeReadRunFile(rootDir, rootReal, rel, diags);
  if (read.status !== "ok") return { present: false, entryCount: 0, agentEntries: 0, recordedNodes: [] };
  const validReplay = (/** @type {Record<string, unknown>} */ row) =>
    (row.v === 3 || row.v === 4) &&
    isNonNegInt(row.seq) &&
    (row.kind === "agent" || row.kind === "clock" || row.kind === "random");
  const rows = parseNdjson(read.bytes, rel, "replay", validReplay, diags);
  let agentEntries = 0;
  /** @type {string[]} */
  const recordedNodes = [];
  for (const row of rows) {
    if (row.kind !== "agent") continue;
    agentEntries += 1;
    const node = nonEmptyString(row.node);
    if (node !== null) recordedNodes.push(node);
  }
  return { present: true, entryCount: rows.length, agentEntries, recordedNodes };
}

/** @param {string} rootDir @param {string} rootReal @param {Record<string, unknown>} rec @param {RunReadDiagnostic[]} diags */
function readIndexedArtifact(rootDir, rootReal, rec, diags) {
  if (typeof rec.relativePath !== "string") return null;
  const normArt = path.normalize(rec.relativePath);
  if (normArt === "." || normArt === ".." || path.isAbsolute(normArt) || normArt.startsWith(`..${path.sep}`)) {
    addDiag(
      diags,
      "unsafe-artifact-path",
      `Artifact path escapes artifacts dir: ${rec.relativePath}`,
      rec.relativePath,
    );
    return null;
  }
  const fullRel = path.join("runtime", "artifacts", normArt);
  const read = safeReadRunFile(rootDir, rootReal, fullRel, diags);
  if (read.status !== "ok") return null;
  const sha = createHash("sha256").update(read.bytes).digest("hex");
  const sizeOk = typeof rec.size !== "number" || read.bytes.byteLength === rec.size;
  const shaOk = typeof rec.sha256 !== "string" || sha === rec.sha256;
  if (!sizeOk || !shaOk) addDiag(diags, "artifact-digest-mismatch", `Digest/size mismatch for ${fullRel}.`, fullRel);
  return { bytes: read.bytes, verified: sizeOk && shaOk, fullRel };
}

/** @param {string} rootDir @param {string} rootReal @param {Map<string, Record<string, unknown>>} byId @param {unknown} ref @param {RunReadDiagnostic[]} diags */
function readArtifactByRef(rootDir, rootReal, byId, ref, diags) {
  const id = isRecord(ref) ? nonEmptyString(ref.artifactId) : null;
  const rec = id ? byId.get(id) : undefined;
  return rec ? { id, ...readIndexedArtifact(rootDir, rootReal, rec, diags) } : null;
}

/** @param {string} rootDir @param {string} rootReal @param {string | null} expectedRunId @param {RunReadDiagnostic[]} diags @returns {{ byId: Map<string, Record<string, unknown>>, primary: PrimaryArtifactProjection | null }} */
export function readArtifactIndex(rootDir, rootReal, expectedRunId, diags) {
  const rel = path.join("runtime", "artifacts", "index.json");
  /** @type {Map<string, Record<string, unknown>>} */
  const byId = new Map();
  const parsed = safeReadJsonObject(rootDir, rootReal, rel, diags);
  if (parsed === null) return { byId, primary: null };

  const indexRunId = nonEmptyString(parsed.runId);
  if (parsed.version !== ARTIFACT_INDEX_VERSION || !Array.isArray(parsed.artifacts)) {
    addDiag(diags, "artifact-index-invalid", `Unexpected artifact index schema in ${rel}.`, rel);
    return { byId, primary: null };
  }
  if (expectedRunId && indexRunId && indexRunId !== expectedRunId) {
    addDiag(diags, "artifact-index-runid-mismatch", `Index runId ${indexRunId} != ${expectedRunId}.`, rel);
  }
  /** @type {Record<string, unknown>[]} */
  const primaries = [];
  for (const entry of parsed.artifacts) {
    if (!isRecord(entry) || typeof entry.artifactId !== "string") continue;
    byId.set(entry.artifactId, entry);
    if (entry.kind === "primary") primaries.push(entry);
  }
  /** @type {PrimaryArtifactProjection | null} */
  let primary = null;
  if (primaries.length > 1) {
    addDiag(diags, "multiple-primary-artifacts", `Artifact index has ${primaries.length} primary artifacts.`, rel);
  } else if (primaries.length === 1) {
    const rec = primaries[0];
    if (
      rec &&
      typeof rec.artifactId === "string" &&
      typeof rec.name === "string" &&
      typeof rec.sha256 === "string" &&
      typeof rec.size === "number" &&
      typeof rec.relativePath === "string"
    ) {
      const read = readIndexedArtifact(rootDir, rootReal, rec, diags);
      primary = {
        artifactId: rec.artifactId,
        name: rec.name,
        sha256: rec.sha256,
        size: rec.size,
        relativePath: rec.relativePath,
        verified: read !== null && read.verified,
        excerpt: read !== null ? makeExcerpt(read.bytes.toString("utf8")) : null,
      };
    } else {
      addDiag(diags, "primary-artifact-invalid", "Primary artifact entry is missing required fields.", rel);
    }
  }
  return { byId, primary };
}

/** @param {string} rootDir @param {string} rootReal @param {Map<string, Record<string, unknown>>} artifactById @param {Record<string, unknown>} callRecord @param {RunReadDiagnostic[]} diags @returns {{ turns: number | null, toolCalls: number | null }} */
export function readCallMetricsFromArtifacts(rootDir, rootReal, artifactById, callRecord, diags) {
  /** @type {number | null} */
  let turns = null;
  /** @type {number | null} */
  let toolCalls = null;

  const envRead = readArtifactByRef(rootDir, rootReal, artifactById, callRecord.resultEnvelopeArtifact, diags);
  if (envRead?.bytes) {
    try {
      const parsed = JSON.parse(envRead.bytes.toString("utf8"));
      if (isRecord(parsed)) {
        const spent = subRecord(subRecord(subRecord(parsed, "outputAcceptance"), "structuredReceipt"), "spent");
        if (spent && isNonNegInt(spent.assistantTurns)) turns = spent.assistantTurns;
        if (spent && isNonNegInt(spent.toolCalls)) toolCalls = spent.toolCalls;
        const stats = subRecord(parsed, "childOutputStats");
        if (toolCalls === null && stats && isNonNegInt(stats.assistantToolCallCount)) {
          toolCalls = stats.assistantToolCallCount;
        }
        if (turns === null && stats && isNonNegInt(stats.assistantMessageCount) && stats.assistantMessageCount > 0) {
          turns = stats.assistantMessageCount;
        }
      }
    } catch {
      addDiag(diags, "malformed-child-result", `Malformed child result JSON for ${envRead.id}.`, envRead.fullRel);
    }
  }
  if (turns !== null && toolCalls !== null) return { turns, toolCalls };

  const trRead = readArtifactByRef(rootDir, rootReal, artifactById, callRecord.transcriptArtifact, diags);
  if (trRead?.bytes) {
    let countedTurns = 0;
    let countedTools = 0;
    let sawHeader = false;
    for (const rawLine of trRead.bytes.toString("utf8").split("\n")) {
      const trimmed = rawLine.trim();
      if (trimmed === "") continue;
      try {
        const entry = JSON.parse(trimmed);
        if (!isRecord(entry)) continue;
        if (entry.type === "session") sawHeader = true;
        if (entry.type !== "message" || !isRecord(entry.message)) continue;
        if (entry.message.role === "assistant") {
          countedTurns += 1;
          if (Array.isArray(entry.message.content)) {
            for (const b of entry.message.content) if (isRecord(b) && b.type === "toolCall") countedTools += 1;
          }
        } else if (entry.message.role === "bashExecution") {
          countedTools += 1;
        }
      } catch {
        // Malformed transcript line skipped; journal remains primary truth.
      }
    }
    if (sawHeader || countedTurns > 0 || countedTools > 0) {
      turns ??= countedTurns;
      toolCalls ??= countedTools;
    }
  }
  return { turns, toolCalls };
}

/** @param {string} rootDir @param {string} rootReal @param {Record<string, unknown> | null} resultJson @param {RunReadDiagnostic[]} diags */
export function verifyResultTextProjection(rootDir, rootReal, resultJson, diags) {
  const outputRel = path.join("outputs", "workflow-result.md");
  const read = safeReadRunFile(rootDir, rootReal, outputRel, diags);
  if (read.status !== "ok" || !resultJson || typeof resultJson.result !== "string") return;
  const expected = resultJson.result.endsWith("\n") ? resultJson.result : `${resultJson.result}\n`;
  if (read.bytes.toString("utf8") !== expected) {
    addDiag(diags, "result-text-mismatch", "outputs/workflow-result.md disagrees with runtime/result.json.", outputRel);
  }
}
