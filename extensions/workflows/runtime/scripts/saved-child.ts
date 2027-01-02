import { snapshotWorkflowInput, prepareWorkflowTypedInput, type WorkflowInputValue } from "../dsl/input.js";
import { workflowSourceInputSchema } from "../../source/workflow-source-structured.js";
import { hasPriorCompletedTypedChild } from "./launch-binding.js";
import { workflowTargetIdentityKey } from "./saved-name.js";
/**
 * scripts/saved-child.ts — Saved-child owner for one root workflow run.
 *
 * One parent run may invoke saved workflows as children. This module owns that
 * whole lifecycle: what a child invocation is allowed to say, which source it
 * binds to, whether a completed child may be skipped from the root checkpoint
 * ledger, and the evidence and navigation lines the parent records for it.
 *
 * It does NOT own how a run is started. Recursion into the runner arrives as an
 * injected `LaunchSavedChildWorkflow` port, so the run-coordination handshake —
 * including the runner's private coordination symbol — stays with the runner and
 * the dependency keeps one direction: runner -> saved child.
 *
 * Invariants this module is the single place for:
 *   - exactly one saved-child level; a grandchild is refused, never queued;
 *   - the complete unique key list is validated before the first child starts;
 *   - the child inherits the root gate, budget, lease and deadline as the SAME
 *     shared execution state object — a child never opens a second one;
 *   - a checkpoint is committed only after a confirmed terminal success;
 *   - the child source is proven before and after execution.
 */
import { readFileSync, realpathSync } from "node:fs";

import type { WorkflowBudget } from "../dsl/budget.js";
import {
  packagedWorkflowPath,
  resolveOwnedWorkflowChild,
  resolveWorkflowTarget,
  type ResolvedWorkflowTarget,
} from "../workflow-discovery.js";
import type { WorkflowSharedExecutionState } from "../dsl/execution-state.js";
import type { WorkflowDisposition } from "../outcome/disposition.js";
import {
  assertWorkflowInput,
  snapshotWorkflowItems,
  type WorkflowSavedChildInvocation,
  type WorkflowSavedChildResult,
} from "../workflow-runtime.js";
import { sha256WorkflowBytes, type WorkflowScriptIdentity } from "./script-identity.js";
import type { WorkflowWorkspaceDirectory } from "../location-state/workspace.js";
import { assertWorkflowRootLease, type WorkflowRootLease } from "../workflow-output.js";
import {
  assertUniqueWorkflowItemKeys,
  assertWorkflowItemKey,
  commitWorkflowCompletedCheckpoint,
  readWorkflowCompletedCheckpoint,
  type WorkflowCheckpointIdentity,
} from "../location-state/workspace-state.js";

// ---------------------------------------------------------------------------
// Lineage and coordination
// ---------------------------------------------------------------------------

export interface WorkflowRunLineage {
  rootRunId: string;
  depth: 0 | 1;
  parentRunId?: string;
  parentItemKey?: string;
}

export interface WorkflowChildRunEvidence extends Omit<WorkflowSavedChildResult, "status"> {
  status: "running" | "completed" | "skipped" | "awaiting_operator" | "cancelled" | "failed";
  runDir?: string;
  childScriptSha256: string;
}

interface ExpectedWorkflowChildSource {
  canonicalPath: string;
  scriptSha256: string;
}

export interface WorkflowRunnerCoordination {
  rootRunId: string;
  storageRootRunId: string;
  depth: 0 | 1;
  parentRunId?: string;
  parentItemKey?: string;
  sharedExecution: WorkflowSharedExecutionState;
  lease: WorkflowRootLease;
  /** Launch lineage scopes every child completion to its root execution. */
  checkpointLineageId: string;
  workspace: WorkflowWorkspaceDirectory;
  ancestry: readonly { sourcePath: string; scriptSha256: string }[];
  budget: WorkflowBudget;
  /** Run-level no-operator mode. Lives on coordination so a saved child can
   *  neither drop nor weaken it: one run, one guarantee. */
  noOperator?: true;
  activeChildRuns?: Set<Promise<void>>;
  markUndrainedChild?: (reason: string) => void;
  expectedChildSource?: ExpectedWorkflowChildSource;
}

// ---------------------------------------------------------------------------
// Injected recursive launcher
// ---------------------------------------------------------------------------

/**
 * What this owner needs back from a finished child run. The runner's
 * `RunWorkflowScriptResult` satisfies it structurally, so the injected closure
 * needs no adapter and this module needs no import of the runner.
 */
export interface SavedChildRunOutcome {
  runId: string;
  runDir: string;
  ok: boolean;
  disposition?: WorkflowDisposition;
  error?: string;
  scriptIdentity?: WorkflowScriptIdentity;
}

/** The validated, source-bound launch this owner asks the runner to perform. */
export interface SavedChildLaunchRequest {
  /** Exactly one selector, taken from the already-resolved child target. */
  name?: string;
  scriptPath?: string;
  /** Absent only for the legacy exact-Package selector, which re-resolves. */
  targetBinding?: ResolvedWorkflowTarget;
  input?: string;
  inputValue?: WorkflowInputValue;
  items: readonly string[];
  onRunStart: (run: { runId: string; runDir: string }) => void;
  /** Inherited root coordination for the child. The runner attaches it under
   *  its own private symbol; this module never names that symbol. */
  coordination: WorkflowRunnerCoordination;
}

/** Recursion port: run one saved child and report its terminal evidence. */
export type LaunchSavedChildWorkflow = (request: SavedChildLaunchRequest) => Promise<SavedChildRunOutcome>;

// ---------------------------------------------------------------------------
// Lifecycle evidence
// ---------------------------------------------------------------------------

interface SavedChildLifecycleOwner {
  recordSkipped(checkpoint: { childRunId: string }): WorkflowSavedChildResult;
  recordStarted(run: { runId: string; runDir: string }): void;
  recordTerminal(
    child: SavedChildRunOutcome,
    overrideStatus?: WorkflowChildRunEvidence["status"],
  ): WorkflowChildRunEvidence;
  recordThrownFailure(): void;
}

function savedChildResult(evidence: WorkflowChildRunEvidence): WorkflowSavedChildResult {
  if (evidence.status !== "completed" && evidence.status !== "skipped") {
    throw new Error(`saved child result cannot expose non-success status ${evidence.status}`);
  }
  return {
    status: evidence.status,
    key: evidence.key,
    workspaceDir: evidence.workspaceDir,
    ...(evidence.runId === undefined ? {} : { runId: evidence.runId }),
    ...(evidence.sourceRunId === undefined ? {} : { sourceRunId: evidence.sourceRunId }),
  };
}

/** One parent-owned source of truth for saved-child evidence and navigation lines. */
function createSavedChildLifecycleOwner(input: {
  key: string;
  workspaceDir: string;
  childScriptSha256: string;
  childRuns: WorkflowChildRunEvidence[];
  record: (message: string) => void;
}): SavedChildLifecycleOwner {
  let evidenceIndex: number | undefined;
  let startedEvidence: WorkflowChildRunEvidence | undefined;

  return {
    recordSkipped(checkpoint) {
      const evidence: WorkflowChildRunEvidence = {
        status: "skipped",
        key: input.key,
        workspaceDir: input.workspaceDir,
        sourceRunId: checkpoint.childRunId,
        childScriptSha256: input.childScriptSha256,
      };
      input.childRuns.push(evidence);
      input.record(
        `[workflow:child-skip] key=${JSON.stringify(input.key)} sourceRunId=${checkpoint.childRunId} ` +
          `childScriptSha256=${input.childScriptSha256}`,
      );
      return savedChildResult(evidence);
    },

    recordStarted(run) {
      const evidence: WorkflowChildRunEvidence = {
        status: "running",
        key: input.key,
        workspaceDir: input.workspaceDir,
        runId: run.runId,
        runDir: run.runDir,
        childScriptSha256: input.childScriptSha256,
      };
      startedEvidence = evidence;
      evidenceIndex = input.childRuns.push(evidence) - 1;
      input.record(
        `[workflow:child-start] key=${JSON.stringify(input.key)} runId=${run.runId} ` +
          `childScriptSha256=${input.childScriptSha256}`,
      );
    },

    recordTerminal(child, overrideStatus) {
      const status = overrideStatus ?? child.disposition?.status ?? (child.ok ? "completed" : "failed");
      const evidence: WorkflowChildRunEvidence = {
        status,
        key: input.key,
        workspaceDir: input.workspaceDir,
        runId: child.runId,
        runDir: child.runDir,
        childScriptSha256: input.childScriptSha256,
      };
      if (evidenceIndex === undefined) evidenceIndex = input.childRuns.push(evidence) - 1;
      else input.childRuns[evidenceIndex] = evidence;
      input.record(`[workflow:child-end] key=${JSON.stringify(input.key)} runId=${child.runId} status=${status}`);
      return evidence;
    },

    recordThrownFailure() {
      if (evidenceIndex === undefined || startedEvidence === undefined) return;
      const evidence: WorkflowChildRunEvidence = { ...startedEvidence, status: "failed" };
      input.childRuns[evidenceIndex] = evidence;
      input.record(`[workflow:child-end] key=${JSON.stringify(input.key)} runId=${evidence.runId} status=failed`);
    },
  };
}

// ---------------------------------------------------------------------------
// Execution owner
// ---------------------------------------------------------------------------

export interface SavedChildExecutionOwnerOptions {
  projectRoot: string;
  workingDirectory: string;
  parentRunId: string;
  parentTarget: ResolvedWorkflowTarget;
  parentScriptSha256: string;
  sourceRunId?: string | undefined;
  coordination: WorkflowRunnerCoordination;
  childRuns: WorkflowChildRunEvidence[];
  /** Recursion stays injected so this module never imports the runner. */
  launchChild: LaunchSavedChildWorkflow;
  record: (message: string) => void;
}

interface ValidatedSavedChildInvocation {
  key: string;
  items: readonly string[];
}

interface ResolvedSavedChildSource {
  target: ResolvedWorkflowTarget;
  path: string;
  scriptSha256: string;
}

/** Owns validation, checkpoint reuse, and recursive execution for one root run. */
export class SavedChildExecutionOwner {
  readonly invoke = async (input: WorkflowSavedChildInvocation): Promise<WorkflowSavedChildResult> => {
    const active = this.options.coordination.activeChildRuns;
    const invocation = this.executeInvocation(input);
    if (active !== undefined) {
      const tracked = invocation.then(
        () => undefined,
        () => undefined,
      );
      active.add(tracked);
      void tracked.finally(() => active.delete(tracked));
    }
    return invocation;
  };
  closeAdmission(): void {
    this.admissionClosed = true;
  }
  private async executeInvocation(input: WorkflowSavedChildInvocation): Promise<WorkflowSavedChildResult> {
    if (this.admissionClosed) throw new Error("workflow run is closing; cannot start a saved child workflow");
    const inputSnapshot = snapshotWorkflowInput(input);
    input = { ...input, ...inputSnapshot };
    const validated = this.validateInvocation(input);
    const source = this.resolveSource(input);
    const bytes = readFileSync(source.path);
    if (sha256WorkflowBytes(bytes) !== source.scriptSha256)
      throw new Error("saved child source changed during input admission");
    const typedInput = await prepareWorkflowTypedInput(input, workflowSourceInputSchema(bytes.toString("utf8")));
    if (this.admissionClosed) throw new Error("workflow run is closing; cannot start a saved child workflow");
    if (sha256WorkflowBytes(readFileSync(source.path)) !== source.scriptSha256)
      throw new Error("saved child source changed during input admission");
    const checkpointIdentity = {
      parentScriptSha256: this.options.parentScriptSha256,
      childScriptSha256: source.scriptSha256,
      workspaceIdentity: this.options.coordination.workspace.identity,
      itemKey: validated.key,
      rootLineageId: this.options.coordination.checkpointLineageId,
      targetKey: workflowTargetIdentityKey(source.target, {
        projectRoot: this.options.projectRoot,
        resolvedPath: source.path,
      }),
      ...(input.input === undefined ? {} : { input: input.input }),
      ...(typedInput === undefined ? {} : { typedInput: typedInput.identity }),
      items: validated.items,
    };
    const lifecycle = createSavedChildLifecycleOwner({
      key: validated.key,
      workspaceDir: this.options.coordination.workspace.absolutePath,
      childScriptSha256: source.scriptSha256,
      childRuns: this.options.childRuns,
      record: this.options.record,
    });
    const skipped = this.reuseCheckpoint(checkpointIdentity, lifecycle);
    if (skipped !== undefined) return skipped;
    const child = await this.runChild(input, validated, source, lifecycle);
    if ((child.disposition?.status ?? (child.ok ? "completed" : "failed")) === "completed") {
      try {
        this.verifySourceAfterRun(source, child);
      } catch (error) {
        lifecycle.recordTerminal(child, "failed");
        throw error;
      }
    }
    const evidence = lifecycle.recordTerminal(child);
    if (evidence.status !== "completed") {
      throw new Error(
        `saved child workflow ${JSON.stringify(source.target.ref)} ${evidence.status}: ${child.error ?? "no terminal detail"}`,
      );
    }
    commitWorkflowCompletedCheckpoint(this.options.coordination.lease, {
      ...checkpointIdentity,
      childRunId: child.runId,
    });
    return savedChildResult(evidence);
  }

  private declaredKeys: readonly string[] | undefined;
  private readonly invokedKeys = new Set<string>();
  private admissionClosed = false;

  constructor(private readonly options: SavedChildExecutionOwnerOptions) {}

  private resolveSource(input: WorkflowSavedChildInvocation): ResolvedSavedChildSource {
    const target: ResolvedWorkflowTarget =
      input.child !== undefined
        ? resolveOwnedWorkflowChild(
            this.options.parentTarget,
            input.child,
            this.options.projectRoot,
            this.options.workingDirectory,
          )
        : input.packageName === undefined
          ? resolveWorkflowTarget(
              {
                ...(input.name === undefined ? {} : { name: input.name }),
                ...(input.scriptPath === undefined ? {} : { scriptPath: input.scriptPath }),
              },
              this.options.projectRoot,
              this.options.workingDirectory,
            )
          : {
              kind: "name",
              ref: input.packageName,
              path: packagedWorkflowPath(input.packageName),
              source: "package",
            };
    const sourcePath = realpathSync(target.path);
    const scriptSha256 = sha256WorkflowBytes(readFileSync(sourcePath));
    if (
      this.options.coordination.ancestry.some(
        (ancestor) => ancestor.sourcePath === sourcePath || ancestor.scriptSha256 === scriptSha256,
      )
    ) {
      throw new Error(`saved workflow cycle detected for ${JSON.stringify(target.ref)}`);
    }
    return { target, path: sourcePath, scriptSha256 };
  }

  private reuseCheckpoint(
    identity: WorkflowCheckpointIdentity & { targetKey: string },
    lifecycle: SavedChildLifecycleOwner,
  ): WorkflowSavedChildResult | undefined {
    const checkpoint = readWorkflowCompletedCheckpoint(this.options.coordination.lease, identity);
    if (checkpoint === undefined) {
      if (
        hasPriorCompletedTypedChild({
          ...identity,
          projectRoot: this.options.projectRoot,
          sourceRunId: this.options.sourceRunId,
        })
      )
        throw new Error("typed child completed checkpoint is missing or was downgraded");
      return undefined;
    }
    assertWorkflowRootLease(this.options.coordination.lease);
    return lifecycle.recordSkipped(checkpoint);
  }

  private async runChild(
    input: WorkflowSavedChildInvocation,
    validated: ValidatedSavedChildInvocation,
    source: ResolvedSavedChildSource,
    lifecycle: SavedChildLifecycleOwner,
  ): Promise<SavedChildRunOutcome> {
    const childCoordination: WorkflowRunnerCoordination = {
      rootRunId: this.options.coordination.rootRunId,
      storageRootRunId: this.options.coordination.storageRootRunId,
      depth: 1,
      parentRunId: this.options.parentRunId,
      parentItemKey: validated.key,
      sharedExecution: this.options.coordination.sharedExecution,
      lease: this.options.coordination.lease,
      checkpointLineageId: this.options.coordination.checkpointLineageId,
      workspace: this.options.coordination.workspace,
      ancestry: [...this.options.coordination.ancestry, { sourcePath: source.path, scriptSha256: source.scriptSha256 }],
      budget: this.options.coordination.budget,
      ...(this.options.coordination.noOperator === undefined
        ? {}
        : { noOperator: this.options.coordination.noOperator }),
      ...(this.options.coordination.markUndrainedChild === undefined
        ? {}
        : { markUndrainedChild: this.options.coordination.markUndrainedChild }),
      expectedChildSource: { canonicalPath: source.path, scriptSha256: source.scriptSha256 },
    };
    try {
      return await this.options.launchChild({
        ...(source.target.kind === "name" ? { name: source.target.ref } : { scriptPath: source.target.ref }),
        // packageName is the legacy exact-Package selector. Let the child
        // source snapshot reject a newly introduced project shadow with the
        // established source-change error instead of rebinding it.
        ...(input.packageName === undefined ? { targetBinding: source.target } : {}),
        ...snapshotWorkflowInput(input),
        items: validated.items,
        onRunStart: lifecycle.recordStarted,
        coordination: childCoordination,
      });
    } catch (error) {
      lifecycle.recordThrownFailure();
      throw error;
    }
  }

  private verifySourceAfterRun(source: ResolvedSavedChildSource, child: SavedChildRunOutcome): void {
    const sourcePath = realpathSync(source.target.path);
    const scriptSha256 = sha256WorkflowBytes(readFileSync(sourcePath));
    if (
      child.scriptIdentity?.scriptSha256 !== source.scriptSha256 ||
      sourcePath !== source.path ||
      scriptSha256 !== source.scriptSha256
    ) {
      throw new Error(`saved child workflow source changed during execution: ${JSON.stringify(source.target.ref)}`);
    }
  }

  private validateInvocation(input: WorkflowSavedChildInvocation): ValidatedSavedChildInvocation {
    if (this.options.coordination.depth >= 1) {
      // Not a size or budget policy, and not a claim that deeper nesting is wrong:
      // one shared scheduler, journal and budget ledger for nested saved runs is an
      // open decision, and until it exists a second level would run outside the
      // accounting this level is held to. The guard stays until that ledger lands.
      throw new Error(
        "saved child workflows may not invoke another saved workflow yet: nested saved runs stay closed " +
          "until one shared scheduler, journal and explicit budget ledger covers them (pending decision)",
      );
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new Error("invokeWorkflow requires one closed invocation object");
    }
    const allowed = new Set("child name scriptPath packageName input inputValue items key keys".split(" "));
    const unknown = Object.keys(input).find((key) => !allowed.has(key));
    if (unknown !== undefined) throw new Error(`invokeWorkflow has no field ${JSON.stringify(unknown)}`);
    const targetCount = [input.child, input.name, input.scriptPath, input.packageName].filter(
      (value) => value !== undefined,
    ).length;
    if (targetCount !== 1) {
      throw new Error("invokeWorkflow requires exactly one of child, name, scriptPath, or packageName");
    }
    assertWorkflowInput(input.input, "saved child input");
    const items = snapshotWorkflowItems(input.items);
    if (!Array.isArray(input.keys)) throw new Error("invokeWorkflow keys must be an array");
    const keys = assertUniqueWorkflowItemKeys(input.keys);
    if (this.declaredKeys === undefined) this.declaredKeys = keys;
    else if (JSON.stringify(keys) !== JSON.stringify(this.declaredKeys)) {
      throw new Error("invokeWorkflow keys must remain the same complete list for one parent run");
    }
    const key = assertWorkflowItemKey(input.key);
    if (!keys.includes(key)) throw new Error(`invokeWorkflow key is not present in keys: ${JSON.stringify(key)}`);
    if (this.invokedKeys.has(key)) {
      throw new Error(`invokeWorkflow key was already used in this parent run: ${JSON.stringify(key)}`);
    }
    this.invokedKeys.add(key);
    return { key, items };
  }
}
