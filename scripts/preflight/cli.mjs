#!/usr/bin/env node
/**
 * CLI entrypoint and deterministic Markdown/JSON formatter for Static Workflow Pre-Flight Inspector.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeError, listAllPackagedWorkflows, readBoundedFile } from "./env-config.mjs";
import { runPreflight } from "./checks.mjs";

const USAGE = [
  "Usage: node scripts/preflight/cli.mjs (<target> | --all-packaged) [options]",
  "",
  "Options:",
  "  --project-root <dir>      Project root for saved workflows, model-roles, and .agents/agents",
  "  --cwd <dir>               Working directory within project root",
  "  --model-roles-home <dir>  Override user model-roles base directory",
  "  --user-home <dir>         Override user home directory",
  "  --input <text>            Legacy string workflow input",
  "  --input-json <json>       Typed JSON workflow input (mutually exclusive with --input)",
  "  --input-json-file <path>  File containing typed JSON workflow input",
  "  --no-children             Skip inspecting depth-1 saved child workflows",
  "  --no-operator             Refuse ask: true and awaitOperator() calls",
  "  --strict-warnings         Fail with exit code 1 when warnings are present",
  "  --json                    Emit deterministic JSON report",
  "  --markdown                Emit deterministic Markdown report (default)",
  "  --help                    Show this help message",
].join("\n");

/**
 * Sanitize a Markdown table cell or inline field: escape pipes, flatten line breaks, strip control/NUL chars.
 * @param {unknown} value
 */
export function sanitizeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\r\n?/gu, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "")
    .replace(/\n/gu, " ")
    .replace(/\|/gu, "&#124;")
    .trim();
}

/**
 * Parse CLI arguments strictly; throws with usage message on error.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  /** @type {{
   *   target?: string,
   *   allPackaged: boolean,
   *   projectRoot?: string,
   *   cwd?: string,
   *   modelRolesHome?: string,
   *   userHome?: string,
   *   input?: string,
   *   inputJsonRaw?: string,
   *   inputJsonFile?: string,
   *   noChildren: boolean,
   *   noOperator: boolean,
   *   strictWarnings: boolean,
   *   format?: "json" | "markdown",
   *   help: boolean,
   * }} */
  const parsed = { allPackaged: false, noChildren: false, noOperator: false, strictWarnings: false, help: false };
  const valueFlags = new Set([
    "--project-root",
    "--cwd",
    "--model-roles-home",
    "--user-home",
    "--input",
    "--input-json",
    "--input-json-file",
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--help" || token === "-h") {
      parsed.help = true;
      continue;
    }
    if (token === "--all-packaged") {
      parsed.allPackaged = true;
      continue;
    }
    if (token === "--no-children") {
      parsed.noChildren = true;
      continue;
    }
    if (token === "--no-operator") {
      parsed.noOperator = true;
      continue;
    }
    if (token === "--strict-warnings") {
      parsed.strictWarnings = true;
      continue;
    }
    if (token === "--json") {
      if (parsed.format === "markdown") throw new Error("--json and --markdown are mutually exclusive");
      parsed.format = "json";
      continue;
    }
    if (token === "--markdown") {
      if (parsed.format === "json") throw new Error("--json and --markdown are mutually exclusive");
      parsed.format = "markdown";
      continue;
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex > 0 && token.startsWith("--") ? token.slice(0, eqIndex) : token;
    if (valueFlags.has(flag)) {
      let val;
      if (eqIndex > 0) {
        val = token.slice(eqIndex + 1);
      } else {
        if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
        i += 1;
        val = argv[i] ?? "";
      }
      if (flag === "--project-root") parsed.projectRoot = val;
      else if (flag === "--cwd") parsed.cwd = val;
      else if (flag === "--model-roles-home") parsed.modelRolesHome = val;
      else if (flag === "--user-home") parsed.userHome = val;
      else if (flag === "--input") parsed.input = val;
      else if (flag === "--input-json") parsed.inputJsonRaw = val;
      else if (flag === "--input-json-file") parsed.inputJsonFile = val;
      continue;
    }
    if (token.startsWith("-")) throw new Error(`Unknown option: ${token}`);
    if (parsed.target !== undefined) throw new Error(`Unexpected extra positional argument: ${token}`);
    parsed.target = token;
  }

  if (parsed.help) return parsed;
  if (parsed.allPackaged && parsed.target !== undefined) {
    throw new Error("Cannot specify both a target workflow and --all-packaged");
  }
  if (!parsed.allPackaged && parsed.target === undefined) {
    throw new Error("Expected a workflow <target> or --all-packaged");
  }
  const inputModes = [
    parsed.input !== undefined,
    parsed.inputJsonRaw !== undefined,
    parsed.inputJsonFile !== undefined,
  ].filter(Boolean).length;
  if (inputModes > 1) {
    throw new Error("--input, --input-json, and --input-json-file are mutually exclusive");
  }
  return parsed;
}

/**
 * Format a single preflight report as deterministic Markdown.
 * @param {ReturnType<typeof runPreflight>} report
 */
export function formatReportMarkdown(report) {
  const status = report.ok ? "READY" : "FAILED";
  const roles = report.environment.modelRoles;
  const agents = report.environment.agentCatalog;
  const lines = [
    `# Workflow Preflight: ${sanitizeMarkdownCell(report.target.ref)}`,
    "",
    `- Status: **${status}**`,
    `- Target: \`${sanitizeMarkdownCell(report.target.ref)}\` (${sanitizeMarkdownCell(report.target.source)} / ${sanitizeMarkdownCell(report.target.kind)})`,
    `- Counts: ${report.counts.errors} error(s), ${report.counts.warnings} warning(s), ${report.counts.info} info`,
    `- Model roles config: \`${sanitizeMarkdownCell(roles.path)}\` (${sanitizeMarkdownCell(roles.source)}, ${roles.exists ? "present" : "missing"}; assigned: ${roles.assignedRoles.length > 0 ? roles.assignedRoles.map(sanitizeMarkdownCell).join(", ") : "none"})`,
    `- Agent catalog: ${agents.count} profile(s) (${agents.names.length > 0 ? agents.names.map(sanitizeMarkdownCell).join(", ") : "none"})`,
    `- Inspected files: ${report.inspectedFiles.length}`,
    "",
  ];
  if (report.diagnostics.length > 0) {
    lines.push("| Severity | Code | Location | Message |", "| --- | --- | --- | --- |");
    for (const d of report.diagnostics) {
      const locText = d.file ? `${d.file}${d.line !== undefined ? `:${d.line}` : ""}` : "-";
      lines.push(
        `| ${sanitizeMarkdownCell(d.severity)} | ${sanitizeMarkdownCell(d.code)} | ${sanitizeMarkdownCell(locText)} | ${sanitizeMarkdownCell(d.message)} |`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Format a batch --all-packaged preflight report as deterministic Markdown.
 * @param {{ ok: boolean, summary: { total: number, ready: number, failed: number, errors: number, warnings: number, info: number }, reports: ReturnType<typeof runPreflight>[] }} batch
 */
export function formatBatchMarkdown(batch) {
  const lines = [
    "# Workflow Preflight: All Packaged Workflows",
    "",
    `- Status: **${batch.ok ? "READY" : "FAILED"}**`,
    `- Summary: ${batch.summary.ready}/${batch.summary.total} ready, ${batch.summary.failed} failed (${batch.summary.errors} error(s), ${batch.summary.warnings} warning(s), ${batch.summary.info} info)`,
    "",
    "| Workflow | Status | Errors | Warnings | Info |",
    "| --- | --- | ---: | ---: | ---: |",
  ];
  for (const r of batch.reports) {
    lines.push(
      `| ${sanitizeMarkdownCell(r.target.ref)} | ${r.ok ? "READY" : "FAILED"} | ${r.counts.errors} | ${r.counts.warnings} | ${r.counts.info} |`,
    );
  }
  lines.push("");
  const nonInfo = batch.reports.flatMap((r) =>
    r.diagnostics.filter((d) => d.severity !== "info").map((d) => ({ workflow: r.target.ref, diag: d })),
  );
  if (nonInfo.length > 0) {
    lines.push(
      "## Findings",
      "",
      "| Workflow | Severity | Code | Location | Message |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const { workflow, diag } of nonInfo) {
      const locText = diag.file ? `${diag.file}${diag.line !== undefined ? `:${diag.line}` : ""}` : "-";
      lines.push(
        `| ${sanitizeMarkdownCell(workflow)} | ${sanitizeMarkdownCell(diag.severity)} | ${sanitizeMarkdownCell(diag.code)} | ${sanitizeMarkdownCell(locText)} | ${sanitizeMarkdownCell(diag.message)} |`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

/** @param {string[]} argv */
export function executeCli(argv) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    return { exitCode: 2, stdout: "", stderr: `Error: ${describeError(error)}\n\n${USAGE}\n` };
  }
  if (args.help) return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };

  let hasInputValue = false;
  /** @type {unknown} */
  let inputValue;
  if (args.inputJsonRaw !== undefined) {
    try {
      inputValue = JSON.parse(args.inputJsonRaw);
      hasInputValue = true;
    } catch (error) {
      return { exitCode: 2, stdout: "", stderr: `Invalid --input-json syntax: ${describeError(error)}\n` };
    }
  } else if (args.inputJsonFile !== undefined) {
    const read = readBoundedFile(path.resolve(args.cwd ?? process.cwd(), args.inputJsonFile));
    if (!read.ok) return { exitCode: 2, stdout: "", stderr: `Cannot read --input-json-file: ${read.message}\n` };
    try {
      inputValue = JSON.parse(read.text);
      hasInputValue = true;
    } catch (error) {
      return { exitCode: 2, stdout: "", stderr: `Invalid JSON in --input-json-file: ${describeError(error)}\n` };
    }
  }

  const baseOptions = {
    ...(args.projectRoot !== undefined ? { projectRoot: args.projectRoot } : {}),
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    ...(args.modelRolesHome !== undefined ? { modelRolesHome: args.modelRolesHome } : {}),
    ...(args.userHome !== undefined ? { userHome: args.userHome } : {}),
    ...(args.input !== undefined ? { input: args.input } : {}),
    ...(hasInputValue ? { hasInputValue: true, inputValue } : {}),
    inspectChildren: !args.noChildren,
    noOperator: args.noOperator,
    strictWarnings: args.strictWarnings,
  };
  const useJson = args.format === "json";

  if (args.allPackaged) {
    const targets = listAllPackagedWorkflows();
    const reports = targets.map((t) => runPreflight({ ...baseOptions, target: t.ref, resolvedTarget: t }));
    const summary = {
      total: reports.length,
      ready: reports.filter((r) => r.ok).length,
      failed: reports.filter((r) => !r.ok).length,
      errors: reports.reduce((acc, r) => acc + r.counts.errors, 0),
      warnings: reports.reduce((acc, r) => acc + r.counts.warnings, 0),
      info: reports.reduce((acc, r) => acc + r.counts.info, 0),
    };
    const batch = {
      ok: summary.failed === 0,
      mode: "all-packaged",
      strictWarnings: args.strictWarnings,
      environment: reports[0]?.environment ?? null,
      summary,
      reports,
    };
    return {
      exitCode: batch.ok ? 0 : 1,
      stdout: useJson ? `${JSON.stringify(batch, null, 2)}\n` : formatBatchMarkdown(batch),
      stderr: "",
    };
  }

  const report = runPreflight({ ...baseOptions, target: args.target ?? "" });
  return {
    exitCode: report.ok ? 0 : 1,
    stdout: useJson ? `${JSON.stringify(report, null, 2)}\n` : formatReportMarkdown(report),
    stderr: "",
  };
}

const isMain =
  process.argv[1] !== undefined && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  const result = executeCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
