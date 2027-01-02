/**
 * @typedef {import("./read-run.mjs").WorkflowRunSnapshot} WorkflowRunSnapshot
 * @typedef {import("./read-run.mjs").NormalizedCallRecord} NormalizedCallRecord
 * @typedef {import("./read-run.mjs").NormalizedDisposition} NormalizedDisposition
 * @typedef {{ a: number | null, b: number | null, delta: number | null }} NullableNumericDelta
 * @typedef {{ a: number, b: number, delta: number }} NumericDelta
 * @typedef {{ scope: "run-a" | "run-b" | "compare", code: string, message: string, file?: string, lineNumber?: number | null }} DiffDiagnostic
 * @typedef {{
 *   key: [string, string, number], phase: string, label: string, occurrence: number,
 *   matchStatus: "matched" | "only-in-a" | "only-in-b",
 *   callA: NormalizedCallRecord | null, callB: NormalizedCallRecord | null,
 *   modelChanged: boolean,
 *   model: { a: string | null, b: string | null, roleA: string | null, roleB: string | null, fallbackA: string | null, fallbackB: string | null, fallbackChanged: boolean },
 *   choiceChanged: boolean, choiceFallback: boolean,
 *   choice: { valueA: string | null, valueB: string | null, sourceA: "validated" | "fallback" | null, sourceB: "validated" | "fallback" | null, agentReasonA: string | null, agentReasonB: string | null, fallbackA: boolean, fallbackB: boolean },
 *   replayChanged: boolean, replay: { a: boolean | null, b: boolean | null },
 *   elapsedDeltaMs: number | null, tokenDelta: { input: number, output: number, total: number } | null,
 *   turnsDelta: number | null, toolCallsDelta: number | null,
 *   statusChanged: boolean, status: { a: string | null, b: string | null, errorA: string | null, errorB: string | null },
 * }} StageDiffRow
 * @typedef {{
 *   identity: {
 *     runIdA: string, runIdB: string, workflowNameA: string | null, workflowNameB: string | null, workflowIdentityKnown: boolean, workflowChanged: boolean,
 *     scriptSha256A: string | null, scriptSha256B: string | null, scriptIdentityKnown: boolean, scriptChanged: boolean,
 *     statusA: string, statusB: string, statusChanged: boolean, okA: boolean | null, okB: boolean | null, okChanged: boolean,
 *     dispositionA: NormalizedDisposition | null, dispositionB: NormalizedDisposition | null,
 *   },
 *   totals: {
 *     elapsedMs: NullableNumericDelta,
 *     tokens: { input: NullableNumericDelta, output: NullableNumericDelta, total: NullableNumericDelta },
 *     calls: NumericDelta, replayedCalls: NumericDelta, freshCalls: NumericDelta,
 *   },
 *   stages: StageDiffRow[],
 *   resultDiff: {
 *     dispositionChanged: boolean, statusA: string, statusB: string,
 *     dispositionA: NormalizedDisposition | null, dispositionB: NormalizedDisposition | null,
 *     presentA: boolean, presentB: boolean, resultChanged: boolean | null,
 *     summaryA: string | null, summaryB: string | null, sha256A: string | null, sha256B: string | null,
 *     excerptA: string | null, excerptB: string | null, decisionA: string | null, decisionB: string | null, decisionChanged: boolean,
 *     errorA: string | null, errorB: string | null, errorChanged: boolean,
 *     primaryArtifact: {
 *       presentA: boolean, presentB: boolean, nameA: string | null, nameB: string | null,
 *       sha256A: string | null, sha256B: string | null, verifiedA: boolean | null, verifiedB: boolean | null,
 *       changed: boolean, excerptA: string | null, excerptB: string | null,
 *     },
 *   },
 *   diagnostics: DiffDiagnostic[],
 * }} WorkflowRunDiff
 */

/** @param {[string, string, number]} key */
const stageKeyId = (key) => JSON.stringify(key);

/** @param {[string, string, number]} key */
const formatStageKey = ([phase, label, occ]) => `${phase ? `${phase}/` : ""}${label || "<unlabeled>"}#${occ}`;

/** @param {number | null} a @param {number | null} b @returns {NullableNumericDelta} */
const nullableDelta = (a, b) => ({ a, b, delta: a !== null && b !== null ? b - a : null });

/** @param {number} a @param {number} b @returns {NumericDelta} */
const exactDelta = (a, b) => ({ a, b, delta: b - a });

/** @param {NormalizedDisposition | null} a @param {NormalizedDisposition | null} b */
function dispositionsEqual(a, b) {
  if (a === null || b === null) return a === b;
  return (
    a.status === b.status && (a.detail ?? null) === (b.detail ?? null) && (a.reason ?? null) === (b.reason ?? null)
  );
}

/**
 * @param {"matched" | "only-in-a" | "only-in-b"} matchStatus
 * @param {NormalizedCallRecord | null} callA
 * @param {NormalizedCallRecord | null} callB
 * @returns {StageDiffRow}
 */
function buildStageRow(matchStatus, callA, callB) {
  const anchor = callA ?? callB;
  if (anchor === null) throw new Error("Stage diff row requires at least one call record.");
  const matched = matchStatus === "matched" && callA !== null && callB !== null;

  const fallbackA = callA?.modelRoleFallback ?? null;
  const fallbackB = callB?.modelRoleFallback ?? null;
  const fallbackChanged = matched && fallbackA !== fallbackB;
  const replayedMissingModel =
    matched &&
    ((callA.replayed === true && callA.executedModel === null) ||
      (callB.replayed === true && callB.executedModel === null));
  const execModelChanged =
    matched &&
    (replayedMissingModel
      ? callA.executedModel !== null && callB.executedModel !== null && callA.executedModel !== callB.executedModel
      : (callA.executedModel ?? null) !== (callB.executedModel ?? null));
  const roleChanged =
    matched &&
    (replayedMissingModel
      ? callA.modelRole !== null && callB.modelRole !== null && callA.modelRole !== callB.modelRole
      : (callA.modelRole ?? null) !== (callB.modelRole ?? null));
  const modelChanged = matched && (execModelChanged || roleChanged || fallbackChanged);

  const cA = callA?.choiceDecision ?? null;
  const cB = callB?.choiceDecision ?? null;
  const fallbackChoiceA = cA?.source === "fallback";
  const fallbackChoiceB = cB?.source === "fallback";
  const choiceChanged =
    matched && ((cA?.value ?? null) !== (cB?.value ?? null) || (cA?.source ?? null) !== (cB?.source ?? null));

  const replayA = callA?.replayed ?? null;
  const replayB = callB?.replayed ?? null;
  const tokenDelta =
    matched && callA.tokens && callB.tokens
      ? {
          input: callB.tokens.input - callA.tokens.input,
          output: callB.tokens.output - callA.tokens.output,
          total: callB.tokens.total - callA.tokens.total,
        }
      : null;

  return {
    key: [...anchor.key],
    phase: anchor.phase,
    label: anchor.label,
    occurrence: anchor.occurrence,
    matchStatus,
    callA,
    callB,
    modelChanged,
    model: {
      a: callA?.executedModel ?? null,
      b: callB?.executedModel ?? null,
      roleA: callA?.modelRole ?? null,
      roleB: callB?.modelRole ?? null,
      fallbackA,
      fallbackB,
      fallbackChanged,
    },
    choiceChanged,
    choiceFallback: fallbackChoiceA || fallbackChoiceB,
    choice: {
      valueA: cA?.value ?? null,
      valueB: cB?.value ?? null,
      sourceA: cA?.source ?? null,
      sourceB: cB?.source ?? null,
      agentReasonA: cA?.agentReason ?? null,
      agentReasonB: cB?.agentReason ?? null,
      fallbackA: fallbackChoiceA,
      fallbackB: fallbackChoiceB,
    },
    replayChanged: matched && replayA !== replayB,
    replay: { a: replayA, b: replayB },
    elapsedDeltaMs:
      matched && callA.elapsedMs !== null && callB.elapsedMs !== null ? callB.elapsedMs - callA.elapsedMs : null,
    tokenDelta,
    turnsDelta: matched && callA.turns !== null && callB.turns !== null ? callB.turns - callA.turns : null,
    toolCallsDelta:
      matched && callA.toolCalls !== null && callB.toolCalls !== null ? callB.toolCalls - callA.toolCalls : null,
    statusChanged: matched && callA.status !== callB.status,
    status: {
      a: callA?.status ?? null,
      b: callB?.status ?? null,
      errorA: callA?.error ?? null,
      errorB: callB?.error ?? null,
    },
  };
}

/**
 * Align stage rows deterministically by `[phase, label, occurrence]`.
 * @param {NormalizedCallRecord[]} callsA
 * @param {NormalizedCallRecord[]} callsB
 * @returns {StageDiffRow[]}
 */
function alignStages(callsA, callsB) {
  const keysInA = new Set(callsA.map((c) => stageKeyId(c.key)));
  /** @type {Map<string, { index: number, call: NormalizedCallRecord }>} */
  const indexInB = new Map();
  for (let i = 0; i < callsB.length; i += 1) {
    const call = callsB[i];
    if (call) indexInB.set(stageKeyId(call.key), { index: i, call });
  }
  /** @type {StageDiffRow[]} */
  const rows = [];
  /** @type {Set<string>} */
  const emittedB = new Set();
  let bCursor = 0;

  for (const callA of callsA) {
    const id = stageKeyId(callA.key);
    const matchB = indexInB.get(id);
    if (matchB !== undefined) {
      while (bCursor < matchB.index) {
        const candB = callsB[bCursor++];
        if (!candB) continue;
        const candId = stageKeyId(candB.key);
        if (!keysInA.has(candId) && !emittedB.has(candId)) {
          emittedB.add(candId);
          rows.push(buildStageRow("only-in-b", null, candB));
        }
      }
      emittedB.add(id);
      if (bCursor === matchB.index) bCursor += 1;
      rows.push(buildStageRow("matched", callA, matchB.call));
    } else {
      rows.push(buildStageRow("only-in-a", callA, null));
    }
  }
  for (const callB of callsB) {
    const id = stageKeyId(callB.key);
    if (!emittedB.has(id)) {
      emittedB.add(id);
      rows.push(buildStageRow("only-in-b", null, callB));
    }
  }
  return rows;
}

/**
 * Compare two loaded workflow runs and return a deterministic diff structure.
 * @param {WorkflowRunSnapshot} runA
 * @param {WorkflowRunSnapshot} runB
 * @returns {WorkflowRunDiff}
 */
export function compareWorkflowRuns(runA, runB) {
  /** @type {DiffDiagnostic[]} */
  const diagnostics = [
    ...runA.diagnostics.map((d) => ({ scope: /** @type {const} */ ("run-a"), ...d })),
    ...runB.diagnostics.map((d) => ({ scope: /** @type {const} */ ("run-b"), ...d })),
  ];
  const warn = (/** @type {string} */ code, /** @type {string} */ message) =>
    diagnostics.push({ scope: "compare", code, message });

  const workflowIdentityKnown = runA.workflowName !== null && runB.workflowName !== null;
  const workflowChanged = workflowIdentityKnown && runA.workflowName !== runB.workflowName;
  const scriptIdentityKnown = runA.scriptSha256 !== null && runB.scriptSha256 !== null;
  const scriptChanged = scriptIdentityKnown && runA.scriptSha256 !== runB.scriptSha256;

  if (!workflowIdentityKnown)
    warn("workflow-identity-missing", "Workflow name missing on one or both runs; workflow equivalence is unproven.");
  if (workflowChanged)
    warn(
      "workflow-changed",
      `Workflow changed: ${JSON.stringify(runA.workflowName)} vs ${JSON.stringify(runB.workflowName)}.`,
    );
  if (!scriptIdentityKnown)
    warn("script-identity-missing", "Script SHA-256 missing on one or both runs; structural equivalence is unproven.");
  if (scriptChanged)
    warn("script-changed", "Script SHA-256 differs; positional [phase, label, occurrence] alignment may be partial.");

  const stages = alignStages(runA.calls, runB.calls);
  const onlyInA = stages.filter((s) => s.matchStatus === "only-in-a").length;
  const onlyInB = stages.filter((s) => s.matchStatus === "only-in-b").length;
  if (onlyInA > 0 || onlyInB > 0)
    warn("unmatched-stages", `Unmatched stage rows: ${onlyInA} only in Run A, ${onlyInB} only in Run B.`);

  const unlabeled = stages.filter((s) => s.label === "").length;
  if (unlabeled > 0)
    warn("unlabeled-calls", `${unlabeled} stage row(s) have empty labels; aligned by phase occurrence order.`);

  const choiceFallbacks = stages.filter((s) => s.choiceFallback);
  if (choiceFallbacks.length > 0) {
    warn(
      "choice-fallback",
      `Choice fallback on ${choiceFallbacks.length} stage(s): ${choiceFallbacks.map((s) => formatStageKey(s.key)).join(", ")}.`,
    );
  }
  const modelFallbacks = stages.filter((s) => s.model.fallbackA !== null || s.model.fallbackB !== null);
  if (modelFallbacks.length > 0) {
    warn(
      "model-role-fallback",
      `Model role fallback on ${modelFallbacks.length} stage(s): ${modelFallbacks.map((s) => formatStageKey(s.key)).join(", ")}.`,
    );
  }

  const dispositionChanged = runA.status !== runB.status || !dispositionsEqual(runA.disposition, runB.disposition);
  /** @type {boolean | null} */
  let resultChanged = null;
  if (runA.result.present || runB.result.present) {
    if (runA.result.sha256 !== null || runB.result.sha256 !== null)
      resultChanged = runA.result.sha256 !== runB.result.sha256;
    else if (runA.result.present !== runB.result.present) resultChanged = true;
    else resultChanged = runA.result.error !== runB.result.error;
  }

  const pA = runA.primaryArtifact;
  const pB = runB.primaryArtifact;
  const primaryChanged =
    (pA !== null) !== (pB !== null) || (pA !== null && pB !== null && (pA.sha256 !== pB.sha256 || pA.name !== pB.name));

  return {
    identity: {
      runIdA: runA.runId,
      runIdB: runB.runId,
      workflowNameA: runA.workflowName,
      workflowNameB: runB.workflowName,
      workflowIdentityKnown,
      workflowChanged,
      scriptSha256A: runA.scriptSha256,
      scriptSha256B: runB.scriptSha256,
      scriptIdentityKnown,
      scriptChanged,
      statusA: runA.status,
      statusB: runB.status,
      statusChanged: runA.status !== runB.status,
      okA: runA.ok,
      okB: runB.ok,
      okChanged: runA.ok !== runB.ok,
      dispositionA: runA.disposition,
      dispositionB: runB.disposition,
    },
    totals: {
      elapsedMs: nullableDelta(runA.elapsedMs, runB.elapsedMs),
      tokens: {
        input: nullableDelta(runA.tokens?.input ?? null, runB.tokens?.input ?? null),
        output: nullableDelta(runA.tokens?.output ?? null, runB.tokens?.output ?? null),
        total: nullableDelta(runA.tokens?.total ?? null, runB.tokens?.total ?? null),
      },
      calls: exactDelta(runA.calls.length, runB.calls.length),
      replayedCalls: exactDelta(runA.replayedCalls, runB.replayedCalls),
      freshCalls: exactDelta(runA.freshCalls, runB.freshCalls),
    },
    stages,
    resultDiff: {
      dispositionChanged,
      statusA: runA.status,
      statusB: runB.status,
      dispositionA: runA.disposition,
      dispositionB: runB.disposition,
      presentA: runA.result.present,
      presentB: runB.result.present,
      resultChanged,
      summaryA: runA.result.summary,
      summaryB: runB.result.summary,
      sha256A: runA.result.sha256,
      sha256B: runB.result.sha256,
      excerptA: runA.result.excerpt,
      excerptB: runB.result.excerpt,
      decisionA: runA.result.decision,
      decisionB: runB.result.decision,
      decisionChanged: runA.result.decision !== runB.result.decision,
      errorA: runA.result.error,
      errorB: runB.result.error,
      errorChanged: runA.result.error !== runB.result.error,
      primaryArtifact: {
        presentA: pA !== null,
        presentB: pB !== null,
        nameA: pA?.name ?? null,
        nameB: pB?.name ?? null,
        sha256A: pA?.sha256 ?? null,
        sha256B: pB?.sha256 ?? null,
        verifiedA: pA?.verified ?? null,
        verifiedB: pB?.verified ?? null,
        changed: primaryChanged,
        excerptA: pA?.excerpt ?? null,
        excerptB: pB?.excerpt ?? null,
      },
    },
    diagnostics,
  };
}
