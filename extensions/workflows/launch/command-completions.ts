/**
 * extensions/workflows/launch/command-completions.ts — Argument completions for
 * `/workflows` and the retained flat `/workflow-stop` alias.
 *
 * The `/workflows` grammar is the source of truth: the flat aliases delegate
 * here and strip their own verb back off, so a token can never be completed
 * one way on one command and another way on the other.
 */

import type { CommandArgumentCompletion } from "../../_shared/host/pi-api.js";
import { listWorkflowRootRunIds, listWorkflowRunIds } from "../runtime/records/journal.js";
import {
  formatWorkflowCommandToken,
  parseWorkflowCommandToken,
  scanWorkflowRunOptionTokens,
  workflowRunOptionDescriptor,
  WORKFLOW_RUN_FORCE_FLAG,
  WORKFLOW_RUN_OPTION_DESCRIPTORS,
} from "../command/command-parser.js";
import { WORKFLOW_WORKSPACES_STORAGE_PREFIX } from "../runtime/workflow-run-layout.js";
import { listExampleNames } from "../operator/operator-ui.js";
import { listWorkflowCatalogTargets } from "../runtime/workflow-discovery.js";
import { workflowViewCompletions } from "../visualizer/index.js";

export function workflowArgumentCompletions(
  rawPrefix: string,
  projectRoot: string,
  workingDirectory = projectRoot,
  actionableRunIds?: readonly string[],
): CommandArgumentCompletion[] | null {
  const prefix = rawPrefix.replace(/^\s+/u, "");
  const rootCommands: CommandArgumentCompletion[] = [
    { value: "list ", label: "list", description: "Browse workflow catalog" },
    { value: "dashboard", label: "dashboard", description: "Open persisted run dashboard" },
    { value: "info ", label: "info", description: "Show one workflow" },
    { value: "status ", label: "status", description: "Inspect persisted run status" },
    { value: "result ", label: "result", description: "Read a finished run result" },
    { value: "run ", label: "run", description: "Start a workflow" },
    { value: "continue ", label: "continue", description: "Answer a workflow handoff" },
    { value: "stop ", label: "stop", description: "Stop a workflow explicitly" },
    { value: "doctor ", label: "doctor", description: "Check external workflow skill installations" },
  ];
  if (!prefix.includes(" ")) return matchingCompletions(rootCommands, prefix);
  if (prefix.startsWith("list ")) return null;
  if (prefix.startsWith("doctor ")) return workflowDoctorCompletions(prefix);
  if (prefix.startsWith("view ")) return workflowViewCompletions(prefix, projectRoot, workingDirectory);

  const runIds = (): string[] => listWorkflowRunIds(projectRoot).slice(0, 20);
  const rootRunIds = (): string[] => listWorkflowRootRunIds(projectRoot).slice(0, 20);
  const continuationRunIds = (): readonly string[] => actionableRunIds?.slice(0, 20) ?? runIds();
  const workflowNames = (): string[] => {
    try {
      return listWorkflowCatalogTargets(projectRoot, workingDirectory).map((target) => target.ref);
    } catch {
      return listExampleNames();
    }
  };
  if (prefix.startsWith("info ")) {
    return workflowNameCompletions("info", prefix.slice("info ".length), workflowNames());
  }
  if (prefix.startsWith("status ")) {
    return matchingCompletions(
      runIds().map((runId) => ({ value: `status ${runId}`, label: runId })),
      prefix,
    );
  }
  if (prefix.startsWith("result ")) {
    return matchingCompletions(
      [
        { value: "result last", label: "last", description: "Most recently started run" },
        ...runIds().map((runId) => ({ value: `result ${runId}`, label: runId })),
      ],
      prefix,
    );
  }
  if (prefix.startsWith("continue ")) {
    const completions = workflowContinueArgumentCompletions(prefix.slice("continue ".length), continuationRunIds());
    return (
      completions?.map((completion) => ({
        ...completion,
        value: `continue ${completion.value}`,
      })) ?? null
    );
  }
  if (prefix.startsWith("stop ")) {
    return matchingCompletions(
      [
        { value: "stop last", label: "last", description: "Most recently started run" },
        ...rootRunIds().map((runId) => ({ value: `stop ${runId}`, label: runId })),
      ],
      prefix,
    );
  }
  if (!prefix.startsWith("run ")) return null;

  const runTail = prefix.slice("run ".length);
  const parsedTarget = parseWorkflowCommandToken(runTail);
  if (parsedTarget === undefined) {
    return runTail === "" || runTail.startsWith('"') ? workflowNameCompletions("run", runTail, workflowNames()) : null;
  }
  if (parsedTarget.value.includes("/") && !workflowNames().includes(parsedTarget.value)) return null;
  const targetToken = formatWorkflowCommandToken(parsedTarget.value);
  const targetIsComplete = parsedTarget.rest !== "" || /\s$/u.test(runTail);
  if (!targetIsComplete) {
    return workflowNameCompletions("run", parsedTarget.value, workflowNames());
  }

  return workflowRunOptionCompletions(targetToken, parsedTarget.rest === "" ? " " : ` ${parsedTarget.rest}`, runIds());
}

function workflowDoctorCompletions(prefix: string): CommandArgumentCompletion[] | null {
  const tokens = prefix.trimEnd().split(/\s+/u);
  const endsWithSpace = /\s$/u.test(prefix);
  const [, verb = ""] = tokens;
  const actions = ["check", "install", "remove", "recovery"];
  if (tokens.length === 1 || (tokens.length === 2 && !endsWithSpace && !verb.startsWith("--"))) {
    return matchingCompletions(
      actions.map((action) => ({ value: `doctor ${action}${action === "recovery" ? "" : " "}`, label: action })),
      prefix,
    );
  }
  if (verb === "recovery" || (!actions.includes(verb) && !verb.startsWith("--"))) return null;

  const options = { "--host": ["codex", "claude", "all"], "--scope": ["user", "project"] };
  const completed = tokens.slice(verb.startsWith("--") ? 1 : 2);
  const partial = endsWithSpace ? "" : (completed.pop() ?? "");
  const before = partial ? prefix.slice(0, -partial.length) : prefix;
  const seen = new Set<string>();
  let values: string[] | undefined;
  for (const [index, token] of completed.entries()) {
    if (index % 2 === 0) {
      if (!Object.hasOwn(options, token) || seen.has(token)) return null;
      seen.add(token);
      values = options[token as keyof typeof options];
    } else {
      if (!values?.includes(token)) return null;
      values = undefined;
    }
  }
  const matches = (values ?? Object.keys(options).filter((flag) => !seen.has(flag)))
    .filter((value) => value.startsWith(partial))
    .map((value) => ({ value: `${before}${value} `, label: value }));
  return matches.length ? matches : null;
}

function workflowRunOptionCompletions(
  target: string,
  rawTail: string,
  runIds: readonly string[],
): CommandArgumentCompletion[] | null {
  const endsWithSpace = /\s$/u.test(rawTail);
  const scanned = scanWorkflowRunOptionTokens(rawTail);
  if (scanned === undefined) return null;
  const tokens = scanned.tokens;
  const completed: string[] = [];
  const commandPrefix = `run ${target}`;

  const optionCompletions = (partial = ""): CommandArgumentCompletion[] => {
    const stem = `${commandPrefix}${completed.length === 0 ? "" : ` ${completed.join(" ")}`} `;
    const hasWorkspaceDir = completed.includes("--workspace-dir");
    const hasRunName = completed.includes("--run-name");
    return [
      ...WORKFLOW_RUN_OPTION_DESCRIPTORS.filter(
        (descriptor) =>
          !(descriptor.field === "runName" && hasWorkspaceDir) && !(descriptor.field === "workspaceDir" && hasRunName),
      ).map((descriptor) => ({
        value: `${stem}${descriptor.name} `,
        label: descriptor.name,
        description:
          descriptor.field === "workspaceDir"
            ? "Select a workflow workspace path"
            : descriptor.field === "runName"
              ? `Use ${WORKFLOW_WORKSPACES_STORAGE_PREFIX}<name> for this workflow`
              : "Resume from a prior run",
      })),
      ...(completed.includes(WORKFLOW_RUN_FORCE_FLAG)
        ? []
        : [
            {
              value: `${stem}${WORKFLOW_RUN_FORCE_FLAG} `,
              label: WORKFLOW_RUN_FORCE_FLAG,
              description: "Reclaim a leaked lease only after terminal evidence proves the prior run settled",
            },
          ]),
      {
        value: `${stem}--input-json `,
        label: "--input-json",
        description: "Pass one complete JSON value as the remaining tail",
      },
      {
        value: `${stem}-- `,
        label: "--",
        description: "Pass the remaining text unchanged as semantic input",
      },
    ].filter((completion) => completion.label.startsWith(partial));
  };

  for (let index = 0; index < tokens.length;) {
    const token = tokens[index] ?? "";
    if (token === "--" || token === "--input-json") {
      // End-of-options switches the rest to opaque semantic input. Never offer
      // option completions once that boundary has been crossed.
      return null;
    }
    if (token === WORKFLOW_RUN_FORCE_FLAG) {
      completed.push(token);
      index += 1;
      continue;
    }
    const descriptor = workflowRunOptionDescriptor(token);
    if (descriptor === undefined) {
      return index === tokens.length - 1 && !endsWithSpace && token.startsWith("-") ? optionCompletions(token) : null;
    }
    const value = tokens[index + 1];
    if (value === undefined) {
      if (descriptor?.field === "workspaceDir" || descriptor?.field === "runName") return null;
      const resumePrefix = `${commandPrefix}${completed.length === 0 ? "" : ` ${completed.join(" ")}`} --resume `;
      return matchingCompletions(
        runIds.map((runId) => ({ value: `${resumePrefix}${runId}`, label: runId })),
        resumePrefix,
      );
    }
    if (value.startsWith("--")) return null;
    if (descriptor.field === "resumeFromRunId" && index + 1 === tokens.length - 1 && !endsWithSpace) {
      const resumePrefix = `${commandPrefix}${completed.length === 0 ? "" : ` ${completed.join(" ")}`} --resume `;
      return matchingCompletions(
        runIds.map((runId) => ({ value: `${resumePrefix}${runId}`, label: runId })),
        `${resumePrefix}${value}`,
      );
    }

    completed.push(token, formatWorkflowCommandToken(value));
    index += 2;
  }

  return endsWithSpace ? optionCompletions() : null;
}

export function workflowFlatCommandCompletions(
  command: WorkflowCompletionCommand,
  rawPrefix: string,
  projectRoot: string,
  workingDirectory = projectRoot,
  actionableRunIds?: readonly string[],
): CommandArgumentCompletion[] | null {
  if (command === "list") return null;
  if (command === "continue") {
    return workflowContinueArgumentCompletions(rawPrefix, actionableRunIds ?? listWorkflowRunIds(projectRoot));
  }

  const prefix = rawPrefix.replace(/^\s+/u, "");
  const delegated = workflowArgumentCompletions(
    prefix === "" ? `${command} ` : `${command} ${prefix}`,
    projectRoot,
    workingDirectory,
  );
  if (delegated === null) return null;
  const verbPrefix = `${command} `;
  return delegated.map((completion) => ({
    ...completion,
    value: completion.value.startsWith(verbPrefix) ? completion.value.slice(verbPrefix.length) : completion.value,
  }));
}

type WorkflowCompletionCommand = "run" | "stop" | "list" | "info" | "status" | "result" | "continue";

function workflowContinueArgumentCompletions(
  rawPrefix: string,
  actionableRunIds: readonly string[],
): CommandArgumentCompletion[] | null {
  const prefix = rawPrefix.replace(/^\s+/u, "");
  const firstSpace = prefix.search(/\s/u);
  const runIdPrefix = firstSpace < 0 ? prefix : prefix.slice(0, firstSpace);
  const runIds = actionableRunIds.slice(0, 20);
  if (firstSpace < 0) {
    return matchingCompletions(
      runIds.map((runId) => ({ value: runId, label: runId })),
      runIdPrefix,
    );
  }
  if (!runIds.includes(runIdPrefix)) return [];
  const tail = prefix.slice(firstSpace);
  const options = [
    { value: `${runIdPrefix} --answer `, label: "--answer", description: "Supply one explicit noninteractive answer" },
    { value: `${runIdPrefix} --decline`, label: "--decline", description: "Decline all questions and continue" },
  ].filter(({ value }) => value.startsWith(runIdPrefix + tail));
  return options.length ? options : null;
}

function matchingCompletions(completions: CommandArgumentCompletion[], prefix: string): CommandArgumentCompletion[] {
  const normalizedPrefix = prefix.toLowerCase();
  return completions.filter((item) => item.value.toLowerCase().startsWith(normalizedPrefix));
}

function workflowNameCompletions(
  command: "info" | "run",
  rawNamePrefix: string,
  names: readonly string[],
): CommandArgumentCompletion[] {
  const parsedPrefix = parseWorkflowCommandToken(rawNamePrefix);
  const labelPrefix =
    parsedPrefix !== undefined && parsedPrefix.rest === ""
      ? parsedPrefix.value
      : rawNamePrefix.startsWith('"')
        ? rawNamePrefix.slice(1)
        : rawNamePrefix;
  const normalizedPrefix = labelPrefix.toLowerCase();
  return names
    .filter((name) => name.toLowerCase().startsWith(normalizedPrefix))
    .map((name) => ({ value: `${command} ${formatWorkflowCommandToken(name)}`, label: name }));
}
