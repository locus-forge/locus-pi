import path from "node:path";
import {
  addDiag,
  isNonNegInt,
  isRecord,
  makeExcerpt,
  nonEmptyString,
  openRunRoot,
  readArtifactIndex,
  readCallMetricsFromArtifacts,
  readJournalLines,
  readReplayLog,
  safeReadJsonObject,
  sha256Text,
  subRecord,
  verifyResultTextProjection,
} from "./fs-safe.mjs";

const VALID_AGENT_END_STATUSES = new Set(["completed", "failed", "cancelled", "blocked"]);
const VALID_CANCELLATION_REASONS = new Set(["operator_stop", "session_shutdown", "aborted"]);

/**
 * @typedef {import("./fs-safe.mjs").RunReadDiagnostic} RunReadDiagnostic
 * @typedef {import("./fs-safe.mjs").PrimaryArtifactProjection} PrimaryArtifactProjection
 * @typedef {import("./fs-safe.mjs").ReplayLogSummary} ReplayLogSummary
 * @typedef {{ input: number, output: number, total: number }} NormalizedTokens
 * @typedef {{ value: string, source: "validated" | "fallback", returnVia: "text" | "tool" | null, attempts: number | null, reason: string | null, agentReason: string | null }} NormalizedChoiceDecision
 * @typedef {{ status: "completed" | "failed" | "awaiting_operator" | "cancelled", detail?: string, reason?: string }} NormalizedDisposition
 * @typedef {{ key: [string, string, number], phase: string, label: string, occurrence: number, callId: string | null, logicalCallId: string | null, attemptCount: number, agent: string | null, executionMode: "bare" | "named" | null, executedModel: string | null, requestedModel: string | null, modelRole: string | null, modelRoleFallback: string | null, choiceDecision: NormalizedChoiceDecision | null, replayed: boolean | null, elapsedMs: number | null, tokens: NormalizedTokens | null, turns: number | null, toolCalls: number | null, status: string, failureCause: string | null, error: string | null }} NormalizedCallRecord
 * @typedef {{ runDir: string, runId: string, workflowName: string | null, scriptSha256: string | null, status: string, disposition: NormalizedDisposition | null, ok: boolean | null, elapsedMs: number | null, replayedCalls: number, freshCalls: number, tokens: NormalizedTokens | null, calls: NormalizedCallRecord[], result: { present: boolean, summary: string | null, sha256: string | null, excerpt: string | null, decision: string | null, error: string | null }, primaryArtifact: PrimaryArtifactProjection | null, replayLog: ReplayLogSummary, diagnostics: RunReadDiagnostic[] }} WorkflowRunSnapshot
 */

/** @param {unknown} v @returns {v is number} */
const isNonNegNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** @param {NormalizedTokens | null} a @param {NormalizedTokens} b @returns {NormalizedTokens} */
const addTokens = (a, b) =>
  a ? { input: a.input + b.input, output: a.output + b.output, total: a.total + b.total } : { ...b };

/** @param {unknown} raw @returns {NormalizedDisposition | null} */
function parseDisposition(raw) {
  if (!isRecord(raw)) return null;
  if (raw.status === "completed" || raw.status === "failed") return { status: raw.status };
  if (raw.status === "awaiting_operator") {
    const detail = nonEmptyString(raw.detail);
    return detail ? { status: raw.status, detail } : null;
  }
  if (raw.status === "cancelled" && typeof raw.reason === "string" && VALID_CANCELLATION_REASONS.has(raw.reason)) {
    return { status: raw.status, reason: raw.reason };
  }
  return null;
}

/** @param {unknown} raw @returns {NormalizedTokens | null} */
function parseUsage(raw) {
  if (!isRecord(raw)) return null;
  const total = typeof raw.totalTokens === "number" ? raw.totalTokens : raw.total;
  return isNonNegNum(raw.input) && isNonNegNum(raw.output) && isNonNegNum(total)
    ? { input: raw.input, output: raw.output, total }
    : null;
}

/** @param {unknown} raw @returns {NormalizedChoiceDecision | null} */
function parseChoiceDecision(raw) {
  if (!isRecord(raw)) return null;
  const value = nonEmptyString(raw.value);
  if (!value || (raw.source !== "validated" && raw.source !== "fallback")) return null;
  return {
    value,
    source: raw.source,
    returnVia: raw.returnVia === "text" || raw.returnVia === "tool" ? raw.returnVia : null,
    attempts: isNonNegInt(raw.attempts) ? raw.attempts : null,
    reason: nonEmptyString(raw.reason),
    agentReason: nonEmptyString(raw.agentReason),
  };
}

/** @param {unknown} val @param {string | null} err */
function summarizeResultValue(val, err) {
  if (val === undefined) return { summary: err, sha256: null, excerpt: err ? makeExcerpt(err) : null, decision: null };
  if (typeof val === "string") {
    const excerpt = makeExcerpt(val);
    return { summary: excerpt ?? err, sha256: sha256Text(val), excerpt, decision: null };
  }
  let json = null;
  try {
    json = JSON.stringify(val);
  } catch {
    json = null;
  }
  const rec = isRecord(val) ? val : null;
  const decision = rec ? nonEmptyString(rec.decision) : null;
  const excerpt = json !== null ? makeExcerpt(json) : null;
  const semantic = (rec && (nonEmptyString(rec.summary) ?? nonEmptyString(rec.verdict) ?? decision)) ?? excerpt;
  return { summary: semantic ?? err, sha256: json !== null ? sha256Text(json) : null, excerpt, decision };
}

/** @param {Record<string, unknown> | null} res @param {string} rel @param {number} nLines @param {boolean} cancelled @param {number} errLines @param {RunReadDiagnostic[]} diags */
function resolveRunOutcome(res, rel, nLines, cancelled, errLines, diags) {
  /** @type {boolean | null} */
  let ok = null;
  /** @type {NormalizedDisposition | null} */
  let disposition = null;
  let status = nLines > 0 ? (cancelled ? "cancelled" : errLines > 0 ? "failed" : "running") : "unknown";
  if (!res) return { ok, disposition, status };
  status = "unknown";
  if (Object.hasOwn(res, "ok")) {
    if (typeof res.ok === "boolean") ok = res.ok;
    else addDiag(diags, "invalid-result-ok", "Field ok must be a boolean.", rel);
  }
  if (Object.hasOwn(res, "disposition")) {
    const parsed = parseDisposition(res.disposition);
    const matchesOk =
      parsed !== null &&
      (ok === null || (parsed.status === "completed" || parsed.status === "awaiting_operator" ? ok : !ok));
    if (!parsed) addDiag(diags, "invalid-disposition", "Field disposition is malformed.", rel);
    else if (!matchesOk) {
      addDiag(diags, "disposition-ok-mismatch", `Disposition ${parsed.status} disagrees with ok=${ok}.`, rel);
    } else {
      disposition = parsed;
      status = parsed.status;
    }
  } else if (ok !== null) {
    disposition = ok ? { status: "completed" } : { status: "failed" };
    status = disposition.status;
  }
  return { ok, disposition, status };
}

/** @param {string | null} callId @param {string | null} logicalCallId @param {Record<string, unknown>} line */
function createCallState(callId, logicalCallId, line) {
  const mode = line.executionMode === "bare" || line.executionMode === "named" ? line.executionMode : null;
  /** @type {NormalizedCallRecord} */
  const record = {
    key: ["", "", 1],
    phase: typeof line.phase === "string" ? line.phase : "",
    label: typeof line.label === "string" ? line.label : "",
    occurrence: 1,
    callId,
    logicalCallId,
    attemptCount: 1,
    agent: nonEmptyString(line.agent),
    executionMode: mode,
    executedModel: null,
    requestedModel: null,
    modelRole: null,
    modelRoleFallback: null,
    choiceDecision: null,
    replayed: null,
    elapsedMs: null,
    tokens: null,
    turns: null,
    toolCalls: null,
    status: "incomplete",
    failureCause: null,
    error: null,
  };
  return {
    record,
    attempts: /** @type {Set<string>} */ (new Set()),
    durationMsSum: /** @type {number | null} */ (null),
    startedAtMs: /** @type {number | null} */ (null),
    endedAtMs: /** @type {number | null} */ (null),
    terminal: false,
    lastRecord: line,
  };
}

/** @param {Record<string, unknown>[]} lines @param {string} rootDir @param {string} rootReal @param {Map<string, Record<string, unknown>>} artifactById @param {RunReadDiagnostic[]} diags */
function extractCallsFromJournal(lines, rootDir, rootReal, artifactById, diags) {
  /** @type {Map<string, ReturnType<typeof createCallState>>} */
  const builders = new Map();
  /** @type {Map<string, ReturnType<typeof createCallState>>} */
  const byCallId = new Map();
  /** @type {ReturnType<typeof createCallState>[]} */
  const openLegacy = [];
  let sawCancellation = false;
  let errorLines = 0;
  /** @type {number | null} */
  let firstTsMs = null;
  /** @type {number | null} */
  let lastTsMs = null;

  for (const line of lines) {
    const tsMs = typeof line.ts === "string" ? Date.parse(line.ts) : Number.NaN;
    if (Number.isFinite(tsMs)) {
      firstTsMs ??= tsMs;
      lastTsMs = tsMs;
    }
    const kind = line.kind;
    if (kind === "log" && line.source === "runtime" && typeof line.message === "string") {
      if (line.message.startsWith("[workflow:cancelled]")) sawCancellation = true;
      if (line.message === "[workflow:choice]") {
        const choice = parseChoiceDecision(line.choiceDecision);
        if (!choice) addDiag(diags, "invalid-choice-decision", "Invalid choiceDecision on [workflow:choice] line.");
        else {
          const cid = nonEmptyString(line.callId);
          let target = cid ? byCallId.get(cid) : undefined;
          if (!target && !cid && typeof line.label === "string") {
            const matches = [...builders.values()].filter(
              (c) => c.record.label === line.label && !c.record.choiceDecision,
            );
            if (matches.length === 1) target = matches[0];
          }
          if (target) target.record.choiceDecision = choice;
        }
      }
      continue;
    }
    if (kind === "error") errorLines += 1;
    if (kind !== "agent_queued" && kind !== "agent_start" && kind !== "agent_end" && kind !== "error") continue;

    const callId = nonEmptyString(line.callId);
    const logicalCallId = nonEmptyString(line.logicalCallId);
    if (kind === "error" && !callId && !logicalCallId && !nonEmptyString(line.agent)) continue;

    let state = logicalCallId ? builders.get(`logical:${logicalCallId}`) : callId ? byCallId.get(callId) : undefined;
    if (!state && !callId && !logicalCallId && (kind === "agent_end" || kind === "error")) {
      const ph = typeof line.phase === "string" ? line.phase : "";
      const lb = typeof line.label === "string" ? line.label : "";
      const ag = nonEmptyString(line.agent);
      const idx = openLegacy.findIndex(
        (c) => !c.terminal && c.record.phase === ph && c.record.label === lb && (!ag || c.record.agent === ag),
      );
      if (idx >= 0) state = openLegacy.splice(idx, 1)[0];
    }
    if (!state) {
      const mapKey = logicalCallId ? `logical:${logicalCallId}` : callId ? `call:${callId}` : `legacy:${builders.size}`;
      state = createCallState(callId, logicalCallId, line);
      builders.set(mapKey, state);
      if (!callId && !logicalCallId && (kind === "agent_start" || kind === "agent_queued")) openLegacy.push(state);
    }

    const r = state.record;
    if (callId) {
      r.callId = callId;
      state.attempts.add(callId);
      byCallId.set(callId, state);
    }
    if (typeof line.phase === "string" && r.phase === "") r.phase = line.phase;
    if (typeof line.label === "string" && r.label === "") r.label = line.label;
    r.agent = nonEmptyString(line.agent) ?? r.agent;
    if (line.executionMode === "bare" || line.executionMode === "named") r.executionMode = line.executionMode;
    r.modelRole = nonEmptyString(line.modelRole) ?? r.modelRole;
    if (typeof line.replayed === "boolean") r.replayed = line.replayed;

    if (kind === "agent_start" || kind === "agent_queued") {
      r.requestedModel = nonEmptyString(line.requestedModel) ?? nonEmptyString(line.model) ?? r.requestedModel;
      if (Number.isFinite(tsMs) && state.startedAtMs === null) state.startedAtMs = tsMs;
    } else {
      state.terminal = true;
      state.lastRecord = line;
      if (Number.isFinite(tsMs)) state.endedAtMs = tsMs;
      r.executedModel = nonEmptyString(line.executedModel) ?? r.executedModel;
      r.modelRoleFallback = nonEmptyString(line.modelRoleFallback) ?? r.modelRoleFallback;
      if (isNonNegNum(line.durationMs)) state.durationMsSum = (state.durationMsSum ?? 0) + line.durationMs;
      const usage = parseUsage(line.usage);
      if (usage) r.tokens = addTokens(r.tokens, usage);
      r.failureCause = nonEmptyString(line.failureCause);
      r.status =
        kind === "error"
          ? "failed"
          : typeof line.status === "string" && VALID_AGENT_END_STATUSES.has(line.status)
            ? line.status
            : "unknown";
      r.error = r.status === "completed" ? null : nonEmptyString(line.message);
    }
  }

  /** @type {Map<string, number>} */
  const counts = new Map();
  /** @type {NormalizedCallRecord[]} */
  const calls = [];
  for (const state of builders.values()) {
    const r = state.record;
    const pairKey = JSON.stringify([r.phase, r.label]);
    const occ = (counts.get(pairKey) ?? 0) + 1;
    counts.set(pairKey, occ);
    const { turns, toolCalls } = readCallMetricsFromArtifacts(rootDir, rootReal, artifactById, state.lastRecord, diags);
    const spanMs =
      state.startedAtMs !== null && state.endedAtMs !== null && state.endedAtMs >= state.startedAtMs
        ? state.endedAtMs - state.startedAtMs
        : null;
    Object.assign(r, {
      key: [r.phase, r.label, occ],
      occurrence: occ,
      attemptCount: Math.max(1, state.attempts.size),
      elapsedMs: state.durationMsSum ?? spanMs,
      turns,
      toolCalls,
    });
    calls.push(r);
  }
  return { calls, sawCancellation, errorLines, firstTsMs, lastTsMs };
}

/** @param {string} runDir @returns {WorkflowRunSnapshot} */
export function readWorkflowRun(runDir) {
  const { rootDir, rootReal } = openRunRoot(runDir);
  /** @type {RunReadDiagnostic[]} */
  const diags = [];
  const resultRel = path.join("runtime", "result.json");
  const journalLines = readJournalLines(rootDir, rootReal, diags);
  const resultJson = safeReadJsonObject(rootDir, rootReal, resultRel, diags);
  const launchBinding = safeReadJsonObject(rootDir, rootReal, path.join("runtime", "launch-binding.json"), diags);
  const replayLog = readReplayLog(rootDir, rootReal, diags);

  const journalRunId = journalLines.map((l) => nonEmptyString(l.runId)).find((id) => id !== null) ?? null;
  const resultRunId = resultJson ? nonEmptyString(resultJson.runId) : null;
  const bindingRunId = launchBinding ? nonEmptyString(launchBinding.runId) : null;
  const runId = resultRunId ?? bindingRunId ?? journalRunId ?? path.basename(rootDir);
  if (resultRunId && journalRunId && resultRunId !== journalRunId)
    addDiag(diags, "runid-mismatch", `result.json runId ${resultRunId} != journal ${journalRunId}.`, resultRel);
  if (!resultRunId && !bindingRunId && !journalRunId)
    addDiag(diags, "runid-inferred", `Inferred runId ${JSON.stringify(runId)} from directory name.`);

  const artifacts = readArtifactIndex(rootDir, rootReal, runId, diags);
  const ex = extractCallsFromJournal(journalLines, rootDir, rootReal, artifacts.byId, diags);
  const outcome = resolveRunOutcome(
    resultJson,
    resultRel,
    journalLines.length,
    ex.sawCancellation,
    ex.errorLines,
    diags,
  );
  const workflowName =
    nonEmptyString(subRecord(resultJson, "target")?.ref) ??
    nonEmptyString(subRecord(launchBinding, "target")?.ref) ??
    nonEmptyString(subRecord(resultJson, "failureDiagnostic")?.workflow);
  const scriptSha256 =
    nonEmptyString(subRecord(resultJson, "scriptIdentity")?.scriptSha256) ??
    nonEmptyString(subRecord(launchBinding, "scriptIdentity")?.scriptSha256);

  let replayedCalls = ex.calls.filter((c) => c.replayed === true).length;
  let freshCalls = ex.calls.filter((c) => c.replayed === false).length;
  const sawReplayFlag = replayedCalls + freshCalls > 0;
  /** @type {NormalizedTokens | null} */
  const tokens = ex.calls.reduce(
    (acc, c) => (c.tokens ? addTokens(acc, c.tokens) : acc),
    /** @type {NormalizedTokens | null} */ (null),
  );
  const callElapsed = ex.calls.filter((c) => c.elapsedMs !== null).map((c) => /** @type {number} */ (c.elapsedMs));
  const callElapsedSum = callElapsed.reduce((sum, n) => sum + n, 0);

  const resReplay = subRecord(resultJson, "replay");
  if (resReplay && isNonNegInt(resReplay.replayedCalls) && isNonNegInt(resReplay.freshCalls)) {
    if (!sawReplayFlag && ex.calls.length === 0) {
      replayedCalls = resReplay.replayedCalls;
      freshCalls = resReplay.freshCalls;
    } else if (sawReplayFlag && (resReplay.replayedCalls !== replayedCalls || resReplay.freshCalls !== freshCalls)) {
      const msg = `result.json replay (${resReplay.replayedCalls}/${resReplay.freshCalls}) != journal (${replayedCalls}/${freshCalls}).`;
      addDiag(diags, "replay-count-mismatch", msg, resultRel);
    }
  }

  /** @type {number | null} */
  let elapsedMs = callElapsed.length > 0 ? callElapsedSum : null;
  if (ex.firstTsMs !== null && ex.lastTsMs !== null) {
    if (ex.lastTsMs < ex.firstTsMs) addDiag(diags, "non-monotonic-timestamps", "Journal timestamps are non-monotonic.");
    else if (ex.lastTsMs > ex.firstTsMs) elapsedMs = ex.lastTsMs - ex.firstTsMs;
    else elapsedMs = callElapsedSum > 0 ? callElapsedSum : 0;
  }

  const resultError = resultJson ? nonEmptyString(resultJson.error) : null;
  const resVal = resultJson && Object.hasOwn(resultJson, "result") ? resultJson.result : undefined;
  const resSummary = summarizeResultValue(resVal, resultError);
  verifyResultTextProjection(rootDir, rootReal, resultJson, diags);

  return {
    runDir: rootDir,
    runId,
    workflowName,
    scriptSha256,
    ...outcome,
    elapsedMs,
    replayedCalls,
    freshCalls,
    tokens,
    calls: ex.calls,
    result: { present: resultJson !== null, ...resSummary, error: resultError },
    primaryArtifact: artifacts.primary,
    replayLog,
    diagnostics: diags,
  };
}
