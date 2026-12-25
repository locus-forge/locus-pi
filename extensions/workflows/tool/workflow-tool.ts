import { snapshotWorkflowInput, type WorkflowInputFields } from "../runtime/workflow-input.js";
import { immutableJSON } from "../runtime/structured-results/schema.js";
/**
 * Native workflow schema, interactive confirmation, command-launcher dispatch and terminal result.
 * Cards own tool-call hierarchy; command widgets and overlays remain in /workflows.
 */

import path from "node:path";
import { readFileSync } from "node:fs";
import {
  type ExtensionAPI,
  type ThemeLike,
  type ToolRenderContext,
  type ToolRenderResultOptions,
  type ToolResult,
  errorResult,
  getProjectRoot,
  getWorkingDirectory,
  isOneShotHostMode,
  registerToolWithErrorResults,
  textResult,
} from "../../_shared/host/pi-api.js";
import { prepareValidatedParams, validateParams } from "../../_shared/host/validation.js";
import { formatWorkflowFailureDiagnosticLines } from "../runtime/workflow-failure.js";
import { applyWorkflowJournalLineToAgentLiveStore } from "../runtime/workflow-live.js";
import { runWorkflowScript, type RunWorkflowScriptResult } from "../runtime/workflow-runner.js";
import {
  assertResolvedWorkflowTargetBinding,
  resolveWorkflowTarget,
  safeWorkflowSourceLocator,
  type ResolvedWorkflowTarget,
} from "../runtime/workflow-discovery.js";
import { sha256WorkflowBytes } from "../runtime/workflow-script-identity.js";
import type { WorkflowJournalLine } from "../runtime/workflow-runtime.js";
import {
  resolveNamedWorkflowWorkspacePath,
  resolveWorkflowWorkspaceDirectoryPath,
} from "../runtime/workflow-output.js";
import { readWorkflowResumeWorkspaceIdentity } from "../runtime/workflow-run-resume.js";
import {
  formatOperatorScriptIdentity,
  safeOperatorSourceRef,
  workflowResultDisposition,
  type OperatorScriptIdentityInput,
} from "../operator/operator-ui.js";
import { renderAgentLiveRowsText } from "../operator/progress-widget.js";
import {
  EmptyWorkflowToolCallComponent,
  renderWorkflowToolCard,
  snapshotWorkflowToolCardAgents,
  type WorkflowToolCardAgent,
  type WorkflowToolCardStatus,
} from "./workflow-tool-card.js";
import type { WorkflowCommandLauncher } from "../launch/workflow-command-launcher.js";
import { createWorkflowTranscript } from "../transcript/workflow-transcript.js";
import {
  readWorkflowRunTextFile,
  WORKFLOW_NESTED_RUN_STORAGE_PATTERN,
  WORKFLOW_RUN_GROUP_STORAGE_PATTERN,
  workflowRunOutputsDir,
} from "../runtime/workflow-run-layout.js";
import { removedWorkflowBudgetKeyMessage } from "../runtime/workflow-budget.js";
import { WorkflowParams } from "./workflow-tool-params.js";
import {
  confirmWorkflowLaunch,
  workflowConfirmationDetails,
  workflowInputJSON,
} from "./workflow-launch-confirmation.js";
import type { WorkflowViewerController } from "../visualizer/index.js";
export { workflowConfirmationDetails, WORKFLOW_LAUNCH_CONFIRM_TIMEOUT_MS } from "./workflow-launch-confirmation.js";

/** First removed budget option named by a raw tool argument object, if any. */
function removedWorkflowBudgetKeyName(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const budget = (params as { budget?: unknown }).budget;
  if (typeof budget !== "object" || budget === null || Array.isArray(budget)) return undefined;
  return Object.entries(budget as Record<string, unknown>).find(
    ([key, value]) => value !== undefined && removedWorkflowBudgetKeyMessage(key) !== undefined,
  )?.[0];
}

export interface WorkflowToolDependencies {
  commandLauncher: WorkflowCommandLauncher;
  /** Atomically resolve one catalog request id without letting unrelated calls consume it. */
  resolveCatalogLaunchSelection?: (request: {
    catalogSelectionId?: string;
    name?: string;
  }) =>
    | { status: "none" }
    | { status: "required" | "invalid"; message: string }
    | { status: "selected"; target: ResolvedWorkflowTarget; scriptSha256: string };
  /** Records a started run id so this session owns the questions that run publishes. */
  onRunStarted: (runId: string) => void;
  /** Records a settled run id so the session can prune its live rows later. */
  onRunCompleted: (runId: string) => void;
  /** Optional launch-scoped live HTML viewer controller. */
  viewer?: WorkflowViewerController;
}

export function registerWorkflowTool(pi: ExtensionAPI, deps: WorkflowToolDependencies): void {
  const { commandLauncher } = deps;
  registerToolWithErrorResults(pi, {
    name: "workflow",
    label: "workflow",
    description:
      `Run a reviewed trusted-file workflow script by saved name or project-relative path with an optional explicit shared budget, optional semantic text, ` +
      `Agents write user files at exact destinations in their prompts without changing cwd; native completion does not attest those files. ` +
      `optional exact text work units exposed through dsl.items(), an optional confined workflow workspace, and optional host-verified continuation artifacts. ` +
      `An optional force flag reclaims only a leaked lease whose matching run has complete terminal evidence; it never overwrites an active or unverifiable owner. ` +
      `Fresh workflows default to unique .locus-pi/workspaces/<generated-run-name> workspaces; runName selects .locus-pi/workspaces/<runName> for new names and ` +
      `reuses an existing legacy-only .locus-pi/plans/<runName>; resume repeats the original workspace. Root evidence is stored under ` +
      `${WORKFLOW_RUN_GROUP_STORAGE_PATTERN}{outputs,runtime}; saved children and resume attempts use ${WORKFLOW_NESTED_RUN_STORAGE_PATTERN}{outputs,runtime}. ` +
      `The saved JavaScript executes with full Node.js/module access in the Pi host process; it is not sandboxed, and interactive confirmation is consent rather than ` +
      `capability isolation. A canonical folder <name>/ may own <name>.workflow.mjs plus direct child entries addressable as <name>/<child>, or may be group-only ` +
      `with direct children and no runnable root; the nearest Project namespace wins as a whole, then User, then Package. Existing flat Project/User files remain ` +
      `standalone compatibility entries. The DSL orchestrates sub-agents; bare agent() starts a clean child, while an explicit agent name selects a project or ` +
      `user profile. agent() returns exact non-empty child text by default, one runtime-owned exact choice with choice, or immutable JSON with explicit schema; parallel/pipeline provide fail-closed grouping. A root may ` +
      `invoke one source-bound sibling with invokeWorkflow({ child }); child work shares cancellation, concurrency, physical-call budget, workspace, and durable ` +
      `item checkpoints. Legacy script strings normalize to name or path; arbitrary inline JavaScript is not supported. To AUTHOR a new workflow, use the ` +
      `packaged \`locus-pi-workflow-create\` skill: a raw request writes and reviews .locus-pi/workflows/<name>/<name>.design.md before writing exactly the ` +
      `design-declared entries in the same turn (a declared \`runnable root\` includes the root; \`group-only\` omits it); explicit design-only wording pauses ` +
      `before source, while \`Build design: <exact path>\` and \`Build approved design: <exact path>\` remain build-only forms. Create-only stops at checked source; authorized create-and-run hands it to locus-pi-workflow-run for execution and terminal evidence. ` +
      ` Known stages use a fixed graph or bounded work/review/correction loop; use adaptive slices when observations change the remaining work. Brief children with outcomes and exact handoffs. The authoring route is skills/locus-pi-workflow-create/SKILL.md → skills/locus-pi-workflow-create/references/dsl.md for API → skills/locus-pi-workflow-create/references/source-boundary.md for source rules; docs/workflows/index.md owns topical details.`,
    parameters: WorkflowParams,
    prepareArguments: (args) => {
      const input = typeof args === "object" && args !== null ? snapshotWorkflowInput(args as WorkflowInputFields) : {};
      return prepareValidatedParams(
        WorkflowParams,
        Object.hasOwn(input, "inputValue") ? { ...(args as object), ...input } : args,
      );
    },
    renderShell: "self",
    renderCall: () => new EmptyWorkflowToolCallComponent(),
    renderResult: renderWorkflowToolResultCard,
    async execute(_toolCallId, params, signal, update, ctx) {
      // BEFORE the schema, because the schema's closed key set would answer a removed
      // budget option with "unexpected property" — true, and useless. The runtime has
      // one named sentence per removed key saying what replaced it; a caller that
      // reaches this surface deserves the same sentence rather than a shape complaint.
      const removedBudgetKey = removedWorkflowBudgetKeyName(params);
      if (removedBudgetKey !== undefined) {
        return errorResult(`workflow: ${removedWorkflowBudgetKeyMessage(removedBudgetKey)!}`, { owner: "workflows" });
      }
      if (typeof params === "object" && params !== null && Object.prototype.hasOwnProperty.call(params, "outputDir")) {
        return errorResult(
          "workflow: outputDir was removed; assign exact file destinations in agent prompts; workspaceDir selects native runtime state only",
          { owner: "workflows" },
        );
      }
      try {
        if (typeof params === "object" && params !== null) {
          const input = snapshotWorkflowInput(params as WorkflowInputFields);
          if (Object.hasOwn(input, "inputValue")) params = { ...params, ...input };
        }
      } catch (error) {
        return errorResult(`workflow: ${error instanceof Error ? error.message : String(error)}`, {
          owner: "workflows",
        });
      }
      const valid = validateParams(WorkflowParams, params);
      if (!valid.ok) return valid.result;
      let launch: typeof valid.value;
      try {
        launch = immutableJSON(valid.value, { omitUndefinedObjectFields: true }) as typeof valid.value;
      } catch (error) {
        return errorResult(`workflow: launch arguments could not be detached: ${String(error)}`, {
          owner: "workflows",
        });
      }
      const targetFields = [launch.name, launch.scriptPath, launch.script].filter((v) => v !== undefined);
      if (targetFields.length !== 1)
        return errorResult("workflow: exactly one of name, scriptPath, or script is required", { owner: "workflows" });
      if (launch.recoverInterrupted === true && launch.resumeFromRunId === undefined)
        return errorResult("workflow: recoverInterrupted requires resumeFromRunId", { owner: "workflows" });
      if (launch.continuation !== undefined && launch.resumeFromRunId !== undefined) {
        return errorResult("workflow: continuation and resumeFromRunId are mutually exclusive", {
          owner: "workflows",
        });
      }
      if (launch.workspaceDir !== undefined && launch.runName !== undefined) {
        return errorResult("workflow: runName and workspaceDir are mutually exclusive", { owner: "workflows" });
      }
      const projectRoot = getProjectRoot(ctx);
      const workingDirectory = getWorkingDirectory(ctx);
      let expectedWorkspacePath: ReturnType<typeof resolveWorkflowWorkspaceDirectoryPath> | undefined;
      try {
        if (launch.workspaceDir !== undefined) {
          expectedWorkspacePath = resolveWorkflowWorkspaceDirectoryPath(
            projectRoot,
            launch.workspaceDir,
            workflowTargetLabel(launch),
            workingDirectory,
          );
        } else if (launch.resumeFromRunId !== undefined) {
          expectedWorkspacePath = resolveWorkflowWorkspaceDirectoryPath(
            projectRoot,
            readWorkflowResumeWorkspaceIdentity(projectRoot, launch.resumeFromRunId).relativePath,
            workflowTargetLabel(launch),
            workingDirectory,
          );
        } else if (launch.runName !== undefined) {
          expectedWorkspacePath = resolveWorkflowWorkspaceDirectoryPath(
            projectRoot,
            resolveNamedWorkflowWorkspacePath(projectRoot, launch.runName),
            workflowTargetLabel(launch),
            workingDirectory,
          );
        }
      } catch (error) {
        return errorResult(`workflow: ${error instanceof Error ? error.message : String(error)}`, {
          owner: "workflows",
        });
      }
      if (commandLauncher.currentLease(ctx) === undefined) {
        return errorResult("workflow: this extension session has already shut down", { owner: "workflows" });
      }
      const workflowName = workflowTargetLabel(launch);
      const launchInput = snapshotWorkflowInput(launch as WorkflowInputFields);
      const catalogLookup =
        deps.resolveCatalogLaunchSelection?.({
          ...(launch.catalogSelectionId === undefined ? {} : { catalogSelectionId: launch.catalogSelectionId }),
          ...(launch.name === undefined ? {} : { name: launch.name }),
        }) ??
        (launch.catalogSelectionId === undefined
          ? ({ status: "none" } as const)
          : ({ status: "invalid", message: "catalog selection is unavailable in this session" } as const));
      if (catalogLookup.status === "required" || catalogLookup.status === "invalid") {
        return errorResult(`workflow: ${catalogLookup.message}`, { owner: "workflows", workflowName });
      }
      const catalogSelection = catalogLookup.status === "selected" ? catalogLookup : undefined;
      let targetBinding: ResolvedWorkflowTarget | undefined;
      let expectedScriptSha256: string | undefined;
      let sourceLocator: string | undefined;
      if (catalogSelection !== undefined || !isOneShotHostMode(ctx)) {
        try {
          const request =
            launch.name !== undefined
              ? { name: launch.name }
              : launch.scriptPath !== undefined
                ? { scriptPath: launch.scriptPath }
                : { script: launch.script! };
          targetBinding =
            catalogSelection === undefined
              ? resolveWorkflowTarget(request, projectRoot, workingDirectory)
              : assertResolvedWorkflowTargetBinding(catalogSelection.target, request, projectRoot, workingDirectory);
          const currentSha256 = sha256WorkflowBytes(readFileSync(targetBinding.path));
          if (catalogSelection !== undefined && currentSha256 !== catalogSelection.scriptSha256) {
            throw new Error("workflow entry bytes changed after catalog selection");
          }
          expectedScriptSha256 = catalogSelection?.scriptSha256 ?? currentSha256;
          sourceLocator = safeWorkflowSourceLocator(targetBinding, projectRoot);
        } catch (error) {
          return errorResult(
            `workflow: source could not be bound before confirmation: ${error instanceof Error ? error.message : String(error)}`,
            { owner: "workflows", workflowName },
          );
        }
      }
      if (!isOneShotHostMode(ctx)) {
        const refused = await confirmWorkflowLaunch(
          ctx,
          signal,
          workflowName,
          workflowConfirmationDetails(
            {
              ...launch,
              ...launchInput,
              effectiveWorkspaceDir: expectedWorkspacePath?.relativePath,
              sourceLocator,
              scriptSha256: expectedScriptSha256,
            },
            projectRoot,
          ),
        );
        if (refused !== undefined) return refused;
      }
      if (signal.aborted) {
        return errorResult("workflow launch cancelled before execution: parent tool call was aborted", {
          owner: "workflows",
          workflowName,
          status: "cancelled",
          cancellationReason: "aborted",
          disposition: { status: "cancelled" },
        });
      }
      const transcript = createWorkflowTranscript(ctx, workflowName, "tool", launchInput);
      const taskTitle = workflowTaskTitle(launch.input);
      if (targetBinding === undefined) {
        try {
          targetBinding = resolveWorkflowTarget(
            launch.name !== undefined
              ? { name: launch.name }
              : launch.scriptPath !== undefined
                ? { scriptPath: launch.scriptPath }
                : { script: launch.script! },
            projectRoot,
            workingDirectory,
          );
        } catch {
          // Preserve the runner's durable failed-run evidence for resolution errors.
        }
      }
      let activeViewerUrl: string | undefined;
      const launched = commandLauncher.attach<RunWorkflowScriptResult>(ctx, signal, async (background) => {
        const runOptions = {
          pi,
          ctx,
          signal: background.signal,
          ...(launch.name !== undefined ? { name: launch.name } : {}),
          ...(launch.scriptPath !== undefined ? { scriptPath: launch.scriptPath } : {}),
          ...(launch.script !== undefined ? { script: launch.script } : {}),
          ...(targetBinding === undefined ? {} : { targetBinding }),
          ...(expectedScriptSha256 === undefined ? {} : { expectedScriptSha256 }),
          ...(!isOneShotHostMode(ctx) ? { expectedProjectRoot: projectRoot } : {}),
          ...(expectedWorkspacePath === undefined
            ? {}
            : { expectedWorkspaceAbsolutePath: expectedWorkspacePath.absolutePath }),
          ...launchInput,
          ...(launch.items !== undefined ? { items: launch.items } : {}),
          ...(launch.workspaceDir !== undefined ? { workspaceDir: launch.workspaceDir } : {}),
          ...(launch.runName !== undefined ? { runName: launch.runName } : {}),
          ...(launch.budget === undefined ? {} : { budget: launch.budget }),
          ...(launch.continuation !== undefined ? { continuation: launch.continuation } : {}),
          ...(launch.resumeFromRunId !== undefined ? { resumeFromRunId: launch.resumeFromRunId } : {}),
          ...(launch.recoverInterrupted === undefined ? {} : { recoverInterrupted: launch.recoverInterrupted }),
          ...(launch.force === true ? { force: true as const } : {}),
          ...((launch.noOperator ?? isOneShotHostMode(ctx)) ? { noOperator: true as const } : {}),
          onRunStart: ({ runId, runDir }: { runId: string; runDir: string }) => {
            background.setRunId(runId);
            deps.onRunStarted(runId);
            activeViewerUrl = deps.viewer?.liveUrl(runId);
            transcript.start(runId, runDir, activeViewerUrl);
            const startText =
              activeViewerUrl === undefined
                ? `workflow started\nrunDir: ${runDir}`
                : `workflow started\nLive view: ${activeViewerUrl}\nrunDir: ${runDir}`;
            update({
              content: [{ type: "text", text: startText }],
              details: {
                workflowName,
                status: "running",
                runId,
                runDir,
                agentRows: [],
                ...(activeViewerUrl === undefined ? {} : { viewerUrl: activeViewerUrl }),
                ...(taskTitle === undefined ? {} : { taskTitle }),
              },
            });
          },
          onEvent: (line: WorkflowJournalLine) => {
            applyWorkflowJournalLineToAgentLiveStore(line, getProjectRoot(ctx));
            transcript.event(line);
            const liveAgents = renderAgentLiveRowsText();
            const progressText =
              activeViewerUrl === undefined ? liveAgents : `Live view: ${activeViewerUrl}\n${liveAgents}`;
            update({
              content: [{ type: "text", text: progressText }],
              details: {
                workflowName,
                status: "running",
                runId: line.runId,
                lastEvent: line,
                liveAgents,
                agentRows: snapshotWorkflowToolCardAgents(line.runId),
                ...(activeViewerUrl === undefined ? {} : { viewerUrl: activeViewerUrl }),
                ...(taskTitle === undefined ? {} : { taskTitle }),
              },
            });
          },
        };
        return deps.viewer === undefined ? runWorkflowScript(runOptions) : deps.viewer.runScript(runOptions);
      });
      if (!launched.ok) {
        return errorResult("workflow: this extension session is stale; retry after Pi finishes reloading", {
          owner: "workflows",
        });
      }
      const settlement = await launched.run.terminal;
      if (settlement.status === "rejected") throw settlement.error;
      const res = settlement.value;
      const viewerHtmlPath = deps.viewer?.consumeSettledHtmlPath(res.runId);
      const transcriptCompletion = transcript.finish(res, viewerHtmlPath);
      const cardAgents = snapshotWorkflowToolCardAgents(res.runId);
      deps.onRunCompleted(res.runId);

      // Tool execution may still be inside Pi's streaming turn. Persist the
      // bounded lifecycle through this one native toolResult instead of an
      // out-of-band sendMessage that could schedule or corrupt a model turn.
      const summary = renderWorkflowToolResult(res, transcriptCompletion.digest, viewerHtmlPath);
      const transcriptDetails = {
        surface: "tool",
        eventKind: transcriptCompletion.eventKind,
        lineCount: transcriptCompletion.lineCount,
      };
      const disposition = workflowResultDisposition(res);
      const workflowCardDetails = {
        workflowName,
        status: disposition.status,
        summary: disposition.summary,
        agentRows: cardAgents,
        ...(taskTitle === undefined ? {} : { taskTitle }),
      };
      const terminalDetails = {
        ...workflowCardDetails,
        disposition: res.disposition,
        transcript: transcriptDetails,
        runId: res.runId,
        runDir: res.runDir,
        ...(viewerHtmlPath === undefined ? {} : { viewerHtmlPath }),
        ...(res.workspaceDir !== undefined ? { workspaceDir: res.workspaceDir } : {}),
        ...(res.workspacePhysicalIdentity !== undefined
          ? { workspacePhysicalIdentity: res.workspacePhysicalIdentity }
          : {}),
        ...(res.workspacePhysicalIdentitySchemaVersion !== undefined
          ? { workspacePhysicalIdentitySchemaVersion: res.workspacePhysicalIdentitySchemaVersion }
          : {}),
        ...(res.lineage !== undefined ? { lineage: res.lineage } : {}),
        ...(res.childRuns !== undefined ? { childRuns: res.childRuns } : {}),
        ...(res.resultTextPath !== undefined ? { resultTextPath: res.resultTextPath } : {}),
        ...(res.primaryOutputPath !== undefined ? { primaryOutputPath: res.primaryOutputPath } : {}),
        resultPath: res.resultPersistence.path,
        resultPersistence: res.resultPersistence,
        ...(res.artifactRefs !== undefined ? { artifactRefs: res.artifactRefs } : {}),
        ...(res.artifactRefsOmitted !== undefined ? { artifactRefsOmitted: res.artifactRefsOmitted } : {}),
        ...(res.resultDiagnostic !== undefined ? { resultDiagnostic: res.resultDiagnostic } : {}),
        journal: res.journal,
        target: operatorWorkflowTarget(res.target),
        ...(res.scriptIdentity !== undefined
          ? { scriptIdentity: operatorScriptIdentity(res.scriptIdentity, res.target?.ref) }
          : {}),
        ...(res.resumeFromRunId !== undefined
          ? {
              resumeFromRunId: res.resumeFromRunId,
              resumeSourceRunSummary: res.resumeSourceRunSummary ?? null,
            }
          : {}),
        ...(res.continuation !== undefined ? { continuation: res.continuation } : {}),
      };
      if (disposition.status === "completed" || disposition.status === "awaiting_operator") {
        return textResult(summary, {
          owner: "workflows",
          ...terminalDetails,
        });
      }
      return errorResult(summary, {
        owner: "workflows",
        ...terminalDetails,
        result: res.result,
        error: res.error,
      });
    },
  });
}

/**
 * The native toolResult owns one semantic completion: the bounded digest. Keep
 * artifact/persistence metadata around it, but do not repeat success/failure or
 * error text before the final workflow_end line.
 */
function renderWorkflowToolResult(res: RunWorkflowScriptResult, digest: string, viewerHtmlPath?: string): string {
  const disposition = workflowResultDisposition(res);
  const firstLine =
    disposition.status === "awaiting_operator"
      ? `workflow ${res.runId} · ${disposition.status} · ${disposition.summary}`
      : `workflow ${res.runId} · ${disposition.status}`;
  const lines = [firstLine, `runDir: ${res.runDir}`];
  if (viewerHtmlPath !== undefined) lines.push(`viewer: ${viewerHtmlPath}`);
  if (res.workspaceDir !== undefined) lines.push(`workspaceDir: ${res.workspaceDir}`);
  lines.push(`outputsDir: ${workflowRunOutputsDir(res.runDir)}`);

  if (res.resultTextPath !== undefined) lines.push(`result: ${res.resultTextPath}`);
  if (res.primaryOutputPath !== undefined) lines.push(`primary output: ${res.primaryOutputPath}`);
  if (res.scriptIdentity !== undefined) lines.push(formatOperatorScriptIdentity(res.scriptIdentity, res.target?.ref));
  if (!res.resultPersistence.ok) {
    lines.push(`persistence: ${res.resultPersistence.code}`);
  }
  if (res.failureDiagnostic !== undefined) {
    lines.push(...formatWorkflowFailureDiagnosticLines(res.failureDiagnostic, { repairRequest: true }));
  }
  if (res.artifactRefs !== undefined && res.artifactRefs.length > 0) {
    lines.push("artifactRefs:", ...res.artifactRefs.map((ref) => JSON.stringify(ref)));
    if (res.artifactRefsOmitted !== undefined) lines.push(`artifactRefsOmitted: ${res.artifactRefsOmitted}`);
  }
  lines.push("", digest);
  return lines.join("\n");
}

/** Human-only transcript card. The model still receives the bounded `content` digest. */
function renderWorkflowToolResultCard(
  result: ToolResult,
  options: ToolRenderResultOptions,
  theme: ThemeLike,
  context: ToolRenderContext,
) {
  const details = (result.details ?? {}) as Record<string, unknown>;
  const workflowName =
    typeof details.workflowName === "string" ? details.workflowName : workflowTargetLabel(renderContextArgs(context));
  const taskTitle =
    typeof details.taskTitle === "string" ? details.taskTitle : workflowTaskTitle(renderContextInput(context));
  const inputJSON = workflowInputJSON(renderContextRecord(context));
  const status = workflowToolCardStatus(details.status, options.isPartial, context.isError || result.isError === true);
  const technicalLines: string[] = [];
  if (options.expanded) {
    if (typeof details.runId === "string") technicalLines.push(`run: ${details.runId}`);
    if (typeof details.outputDir === "string") technicalLines.push(`legacy native outputs: ${details.outputDir}`);
    if (typeof details.primaryOutputPath === "string")
      technicalLines.push(`primary output: ${details.primaryOutputPath}`);
    if (typeof details.resultTextPath === "string") technicalLines.push(`workflow result: ${details.resultTextPath}`);
    if (typeof details.viewerHtmlPath === "string") technicalLines.push(`viewer: ${details.viewerHtmlPath}`);
  }
  const viewerUrl =
    typeof details.viewerUrl === "string" && details.viewerUrl.trim() !== "" ? details.viewerUrl : undefined;
  if (
    typeof details.summary === "string" &&
    status !== "running" &&
    status !== "completed" &&
    details.summary.trim() !== ""
  ) {
    technicalLines.push(`reason: ${details.summary}`);
  }
  const persistedResult = readPersistedWorkflowResult(details);
  if (persistedResult?.kind === "technical") technicalLines.push(persistedResult.text);
  if (persistedResult === undefined && details.workflowName === undefined) {
    const firstText = result.content.find((part) => part.type === "text");
    if (firstText?.type === "text")
      technicalLines.push(...firstText.text.split(/\r?\n/u).filter((line) => line !== ""));
  }
  return renderWorkflowToolCard(
    {
      workflowName,
      status,
      ...(viewerUrl === undefined ? {} : { viewerUrl }),
      ...(taskTitle === undefined ? {} : { taskTitle }),
      ...(inputJSON === undefined ? {} : { inputJSON }),
      agents: readWorkflowToolCardAgents(details.agentRows),
      technicalLines,
      ...(persistedResult?.kind === "model" ? { modelText: persistedResult.text } : {}),
    },
    options,
    theme,
    context,
  );
}

function readPersistedWorkflowResult(
  details: Record<string, unknown>,
): { kind: "model" | "technical"; text: string } | undefined {
  if (typeof details.runDir !== "string" || typeof details.resultTextPath !== "string") return undefined;
  const runDir = path.resolve(details.runDir);
  const outputDir = workflowRunOutputsDir(runDir);
  if (
    details.outputDir !== undefined &&
    (typeof details.outputDir !== "string" || path.resolve(details.outputDir) !== outputDir)
  ) {
    return { kind: "technical", text: "full workflow result unavailable: invalid output path" };
  }
  const resultPath = path.resolve(details.resultTextPath);
  if (resultPath !== path.join(outputDir, "workflow-result.md")) {
    return { kind: "technical", text: "full workflow result unavailable: invalid result path" };
  }
  try {
    return { kind: "model", text: readWorkflowRunTextFile(runDir, resultPath).replace(/\n$/u, "") };
  } catch {
    return { kind: "technical", text: "full workflow result unavailable: result file cannot be read" };
  }
}

function renderContextArgs(context: ToolRenderContext): { name?: string; scriptPath?: string; script?: string } {
  if (context.args === null || typeof context.args !== "object") return {};
  const args = context.args as Record<string, unknown>;
  return {
    ...(typeof args.name === "string" ? { name: args.name } : {}),
    ...(typeof args.scriptPath === "string" ? { scriptPath: args.scriptPath } : {}),
    ...(typeof args.script === "string" ? { script: args.script } : {}),
  };
}

function renderContextRecord(context: ToolRenderContext): Record<string, unknown> {
  return context.args !== null && typeof context.args === "object" ? (context.args as Record<string, unknown>) : {};
}

function renderContextInput(context: ToolRenderContext): string | undefined {
  if (context.args === null || typeof context.args !== "object") return undefined;
  const input = (context.args as Record<string, unknown>).input;
  return typeof input === "string" ? input : undefined;
}

const WORKFLOW_TASK_TITLE_MAX_CHARS = 96;

/** First line of the workflow's semantic input, clamped to one card-friendly title. */
function workflowTaskTitle(input: string | undefined): string | undefined {
  const firstLine = (input ?? "").split(/\r?\n/u, 1)[0]?.trim() ?? "";
  if (firstLine === "") return undefined;
  if (firstLine.length <= WORKFLOW_TASK_TITLE_MAX_CHARS) return firstLine;
  return `${firstLine.slice(0, WORKFLOW_TASK_TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

function workflowToolCardStatus(value: unknown, isPartial: boolean, isError: boolean): WorkflowToolCardStatus {
  if (isPartial) return "running";
  if (
    value === "completed" ||
    value === "awaiting_operator" ||
    value === "cancelled" ||
    value === "failed" ||
    value === "unknown"
  ) {
    return value;
  }
  return isError ? "failed" : "completed";
}

function readWorkflowToolCardAgents(value: unknown): WorkflowToolCardAgent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (entry === null || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    if (
      typeof row.name !== "string" ||
      typeof row.work !== "string" ||
      (row.status !== "queued" &&
        row.status !== "working" &&
        row.status !== "done" &&
        row.status !== "cancelled" &&
        row.status !== "error")
    ) {
      return [];
    }
    return [
      {
        name: row.name,
        work: row.work,
        status: row.status,
        ...(typeof row.startedAt === "number" ? { startedAt: row.startedAt } : {}),
        ...(typeof row.elapsedMs === "number" ? { elapsedMs: row.elapsedMs } : {}),
        ...(typeof row.answer === "string" && row.answer !== "" ? { answer: row.answer } : {}),
      },
    ];
  });
}

function operatorScriptIdentity(
  identity: OperatorScriptIdentityInput,
  sourceRef?: string,
): {
  sourceRef: string;
  snapshot: string;
  scriptSha256: string;
  identityCoverage: string;
  executionSource: string;
  nodeVersion: string;
  builtinImportCount: number | null;
  unboundDependencyCount: number | null;
} {
  return {
    sourceRef: safeOperatorSourceRef(sourceRef),
    snapshot: path.basename(identity.snapshotPath),
    scriptSha256: identity.scriptSha256,
    identityCoverage: identity.identityCoverage ?? "entry-only-legacy",
    executionSource: identity.executionSource ?? "source",
    nodeVersion: identity.nodeVersion ?? "unknown",
    builtinImportCount:
      (identity.identityCoverage ?? "entry-only-legacy") === "entry-only-legacy"
        ? null
        : (identity.builtinImports?.length ?? 0),
    unboundDependencyCount:
      (identity.identityCoverage ?? "entry-only-legacy") === "entry-only-legacy"
        ? null
        : (identity.unboundDependencies?.length ?? null),
  };
}

function operatorWorkflowTarget(target: ResolvedWorkflowTarget | undefined): {
  kind: ResolvedWorkflowTarget["kind"];
  ref: string;
  source: ResolvedWorkflowTarget["source"];
} | null {
  if (target === undefined) return null;
  return {
    kind: target.kind,
    ref: safeOperatorSourceRef(target.ref),
    source: target.source,
  };
}

function workflowTargetLabel(value: { name?: string; scriptPath?: string; script?: string }): string {
  return value.name ?? value.scriptPath ?? value.script ?? "unknown";
}
