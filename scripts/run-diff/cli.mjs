#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareWorkflowRuns } from "./compare.mjs";
import { readWorkflowRun } from "./read-run.mjs";

/**
 * @typedef {import("./compare.mjs").WorkflowRunDiff} WorkflowRunDiff
 * @typedef {import("./compare.mjs").StageDiffRow} StageDiffRow
 * @typedef {import("./compare.mjs").NullableNumericDelta} NullableNumericDelta
 */

export const CLI_USAGE = "Usage: node scripts/run-diff/cli.mjs <runDirA> <runDirB> [--json | --markdown]";

/**
 * @param {readonly string[]} argv
 * @returns {{ ok: true, help: true } | { ok: true, help: false, runDirA: string, runDirB: string, format: "markdown" | "json" } | { ok: false, message: string }}
 */
export function parseCliArgs(argv) {
  /** @type {string[]} */
  const positionals = [];
  /** @type {"markdown" | "json" | null} */
  let format = null;

  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") return { ok: true, help: true };
    if (arg === "--json" || arg === "--markdown") {
      const next = arg === "--json" ? "json" : "markdown";
      if (format !== null && format !== next) {
        return { ok: false, message: "Cannot pass both --json and --markdown." };
      }
      format = next;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, message: `Unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  if (positionals.length !== 2) {
    return {
      ok: false,
      message: `Expected exactly two run directories (<runDirA> <runDirB>), received ${positionals.length}.`,
    };
  }

  return {
    ok: true,
    help: false,
    runDirA: positionals[0] ?? "",
    runDirB: positionals[1] ?? "",
    format: format ?? "markdown",
  };
}

/** @param {string} value @returns {string} */
function sanitizeLine(value) {
  return value.replace(/\r\n|\r|\n/gu, " ");
}

/** @param {string} value @returns {string} */
function escapeCell(value) {
  return sanitizeLine(value).replace(/\|/gu, "&#124;");
}

/** @param {string | null} sha @returns {string} */
function shortSha(sha) {
  return sha === null ? "n/a" : sha.slice(0, 12);
}

/** @param {number | null} value @param {string} suffix @returns {string} */
function fmtNum(value, suffix = "") {
  return value === null ? "n/a" : `${value}${suffix}`;
}

/** @param {number | null} delta @param {string} suffix @returns {string} */
function fmtSigned(delta, suffix = "") {
  if (delta === null) return "n/a";
  if (delta > 0) return `+${delta}${suffix}`;
  return `${delta}${suffix}`;
}

/** @param {NullableNumericDelta} d @param {string} suffix @returns {[string, string, string]} */
function fmtNullableDeltaRow(d, suffix = "") {
  return [fmtNum(d.a, suffix), fmtNum(d.b, suffix), fmtSigned(d.delta, suffix)];
}

/** @param {boolean | null} value @returns {string} */
function fmtBool(value) {
  return value === null ? "n/a" : value ? "true" : "false";
}

/** @param {boolean | null} value @returns {string} */
function fmtReplay(value) {
  return value === null ? "unknown" : value ? "replayed" : "fresh";
}

/** @param {StageDiffRow} stage @returns {string} */
function formatStageTitle(stage) {
  const label = stage.label === "" ? "<unlabeled>" : stage.label;
  return stage.phase === "" ? `${label} #${stage.occurrence}` : `${stage.phase} / ${label} #${stage.occurrence}`;
}

/** @param {StageDiffRow} stage @returns {string} */
function formatModelCell(stage) {
  const fmtOne = (/** @type {string | null} */ m, /** @type {boolean | null} */ rep, /** @type {boolean} */ present) =>
    m ?? (!present ? "—" : rep === true ? "replayed" : "unknown");
  const a = fmtOne(stage.model.a, stage.replay.a, stage.callA !== null);
  const b = fmtOne(stage.model.b, stage.replay.b, stage.callB !== null);
  const tags = [];
  if (stage.modelChanged) tags.push("changed");
  if (stage.model.fallbackA !== null || stage.model.fallbackB !== null) tags.push("role-fallback");
  const base = stage.matchStatus === "only-in-a" ? a : stage.matchStatus === "only-in-b" ? b : `${a} -> ${b}`;
  return tags.length > 0 ? `${base} [${tags.join(", ")}]` : base;
}

/** @param {StageDiffRow} stage @returns {string} */
function formatChoiceCell(stage) {
  const fmtOne = (/** @type {string | null} */ value, /** @type {"validated" | "fallback" | null} */ source) => {
    if (value === null) return "—";
    return source === null ? value : `${value} (${source})`;
  };
  const a = fmtOne(stage.choice.valueA, stage.choice.sourceA);
  const b = fmtOne(stage.choice.valueB, stage.choice.sourceB);
  if (a === "—" && b === "—") return "—";
  const tags = [];
  if (stage.choiceChanged) tags.push("changed");
  if (stage.choiceFallback) tags.push("fallback");
  const base = stage.matchStatus === "only-in-a" ? a : stage.matchStatus === "only-in-b" ? b : `${a} -> ${b}`;
  return tags.length > 0 ? `${base} [${tags.join(", ")}]` : base;
}

/** @param {StageDiffRow} stage @returns {string} */
function formatReplayCell(stage) {
  if (stage.matchStatus === "only-in-a") return fmtReplay(stage.replay.a);
  if (stage.matchStatus === "only-in-b") return fmtReplay(stage.replay.b);
  const base = `${fmtReplay(stage.replay.a)} -> ${fmtReplay(stage.replay.b)}`;
  return stage.replayChanged ? `${base} [changed]` : base;
}

/** @param {StageDiffRow} stage @returns {string} */
function formatStatusCell(stage) {
  if (stage.matchStatus === "only-in-a") return stage.status.a ?? "—";
  if (stage.matchStatus === "only-in-b") return stage.status.b ?? "—";
  const base = `${stage.status.a ?? "—"} -> ${stage.status.b ?? "—"}`;
  return stage.statusChanged ? `${base} [changed]` : base;
}

/** @param {StageDiffRow} stage @returns {string} */
function formatTokenDeltaCell(stage) {
  if (stage.tokenDelta === null) return "n/a";
  return `${fmtSigned(stage.tokenDelta.total)} (in ${fmtSigned(stage.tokenDelta.input)} / out ${fmtSigned(stage.tokenDelta.output)})`;
}

/**
 * Render a deterministic Markdown report for a workflow run comparison.
 * @param {WorkflowRunDiff} diff
 * @returns {string}
 */
export function formatMarkdownDiff(diff) {
  const { identity, totals, stages, resultDiff, diagnostics } = diff;
  const [elapsedA, elapsedB, elapsedDelta] = fmtNullableDeltaRow(totals.elapsedMs, " ms");
  const [tokInA, tokInB, tokInDelta] = fmtNullableDeltaRow(totals.tokens.input);
  const [tokOutA, tokOutB, tokOutDelta] = fmtNullableDeltaRow(totals.tokens.output);
  const [tokTotA, tokTotB, tokTotDelta] = fmtNullableDeltaRow(totals.tokens.total);

  const workflowNote = !identity.workflowIdentityKnown ? "unknown" : identity.workflowChanged ? "changed" : "same";
  const scriptNote = !identity.scriptIdentityKnown ? "unknown" : identity.scriptChanged ? "changed" : "same";

  const lines = [
    "# Workflow Run Diff",
    "",
    "## Summary",
    "",
    "| Field | Run A | Run B | Delta / State |",
    "| --- | --- | --- | --- |",
    `| Run ID | ${escapeCell(identity.runIdA)} | ${escapeCell(identity.runIdB)} | — |`,
    `| Workflow | ${escapeCell(identity.workflowNameA ?? "n/a")} | ${escapeCell(identity.workflowNameB ?? "n/a")} | ${workflowNote} |`,
    `| Script SHA-256 | ${escapeCell(shortSha(identity.scriptSha256A))} | ${escapeCell(shortSha(identity.scriptSha256B))} | ${scriptNote} |`,
    `| Status | ${escapeCell(identity.statusA)} | ${escapeCell(identity.statusB)} | ${identity.statusChanged ? "changed" : "same"} |`,
    `| OK | ${fmtBool(identity.okA)} | ${fmtBool(identity.okB)} | ${identity.okChanged ? "changed" : "same"} |`,
    `| Elapsed | ${elapsedA} | ${elapsedB} | ${elapsedDelta} |`,
    `| Calls | ${totals.calls.a} | ${totals.calls.b} | ${fmtSigned(totals.calls.delta)} |`,
    `| Replayed Calls | ${totals.replayedCalls.a} | ${totals.replayedCalls.b} | ${fmtSigned(totals.replayedCalls.delta)} |`,
    `| Fresh Calls | ${totals.freshCalls.a} | ${totals.freshCalls.b} | ${fmtSigned(totals.freshCalls.delta)} |`,
    `| Tokens (total) | ${tokTotA} | ${tokTotB} | ${tokTotDelta} |`,
    `| Tokens (in / out) | ${tokInA} / ${tokOutA} | ${tokInB} / ${tokOutB} | ${tokInDelta} / ${tokOutDelta} |`,
    "",
    "## Stages",
    "",
  ];

  if (stages.length === 0) {
    lines.push("No agent call records found in either run.");
  } else {
    lines.push(
      "| Stage | Match | Model (A -> B) | Choice (A -> B) | Replay (A -> B) | Status (A -> B) | Elapsed Delta | Token Delta |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const stage of stages) {
      lines.push(
        `| ${escapeCell(formatStageTitle(stage))} | ${stage.matchStatus} | ${escapeCell(formatModelCell(stage))} | ${escapeCell(formatChoiceCell(stage))} | ${escapeCell(formatReplayCell(stage))} | ${escapeCell(formatStatusCell(stage))} | ${fmtSigned(stage.elapsedDeltaMs, " ms")} | ${escapeCell(formatTokenDeltaCell(stage))} |`,
      );
    }
  }

  const primary = resultDiff.primaryArtifact;
  lines.push(
    "",
    "## Result & Primary Artifact",
    "",
    "| Surface | Run A | Run B | State |",
    "| --- | --- | --- | --- |",
    `| Disposition | ${escapeCell(resultDiff.statusA)} | ${escapeCell(resultDiff.statusB)} | ${resultDiff.dispositionChanged ? "changed" : "same"} |`,
    `| Result Digest | ${escapeCell(shortSha(resultDiff.sha256A))} | ${escapeCell(shortSha(resultDiff.sha256B))} | ${resultDiff.resultChanged === null ? "unavailable" : resultDiff.resultChanged ? "changed" : "same"} |`,
    `| Result Summary | ${escapeCell(resultDiff.summaryA ?? "n/a")} | ${escapeCell(resultDiff.summaryB ?? "n/a")} | ${resultDiff.errorChanged ? "error-changed" : resultDiff.decisionChanged ? "decision-changed" : "—"} |`,
    `| Primary Artifact | ${escapeCell(primary.presentA ? `${primary.nameA ?? "primary"} (${shortSha(primary.sha256A)}${primary.verifiedA ? "" : ", unverified"})` : "none")} | ${escapeCell(primary.presentB ? `${primary.nameB ?? "primary"} (${shortSha(primary.sha256B)}${primary.verifiedB ? "" : ", unverified"})` : "none")} | ${primary.changed ? "changed" : primary.presentA ? "same" : "none"} |`,
  );

  lines.push("", "## Diagnostics", "");
  if (diagnostics.length === 0) {
    lines.push("- None.");
  } else {
    for (const diag of diagnostics) {
      const loc = diag.file ? ` (${sanitizeLine(diag.file)}${diag.lineNumber ? `:${diag.lineNumber}` : ""})` : "";
      lines.push(`- [${sanitizeLine(diag.scope)}][${sanitizeLine(diag.code)}]${loc}: ${sanitizeLine(diag.message)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Execute the CLI with injected streams so callers and tests can run it in-process or via subprocess.
 * @param {readonly string[]} argv
 * @param {{ stdout?: (text: string) => void, stderr?: (text: string) => void }} [io]
 * @returns {number}
 */
export function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    stderr(`${parsed.message}\n${CLI_USAGE}\n`);
    return 2;
  }
  if (parsed.help) {
    stdout(`${CLI_USAGE}\n`);
    return 0;
  }
  try {
    const runA = readWorkflowRun(parsed.runDirA);
    const runB = readWorkflowRun(parsed.runDirB);
    const diff = compareWorkflowRuns(runA, runB);
    stdout(parsed.format === "json" ? `${JSON.stringify(diff, null, 2)}\n` : formatMarkdownDiff(diff));
    return 0;
  } catch (error) {
    stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
