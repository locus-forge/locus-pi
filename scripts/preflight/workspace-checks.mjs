/**
 * External resource & child-graph preflight checks:
 * - Git workspace()/worktree preconditions and attempts > 1 retry refusal (worktree.ts, call.ts)
 * - promptFile() confinement & strict {{VAR}} matching (resources.ts)
 * - invokeWorkflow() child graph, keys, cycles (realpath + sha256), depth-1, typed input (saved-child.ts)
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  describeError,
  hasNullByte,
  readConfinedFile,
  resolveOwnedChildTarget,
  resolvePackagedWorkflowTarget,
  resolveSavedWorkflowTarget,
  resolveWorkflowTargetInput,
} from "./env-config.mjs";
import { validateLocusJsonValue } from "./schema.mjs";

/** @typedef {import("./extract-ast.mjs").FieldVal} FieldVal */
/** @typedef {import("./env-config.mjs").ResolvedTarget} ResolvedTarget */
/** @typedef {import("./env-config.mjs").PreflightEnvOptions} PreflightEnvOptions */
/** @typedef {(sev: "error" | "warning" | "info", code: string, msg: string, file?: string, line?: number) => void} EmitFn */

const WORKTREE_MODES = new Set(["worktree", "temporary-worktree"]);
const INVOKE_ALLOWED = new Set("child name scriptPath packageName input inputValue items key keys".split(" "));
const ITEM_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const PROMPT_VAR_RE = /\{\{([A-Z][A-Z0-9_]*)\}\}/g;
const q = JSON.stringify;

/** @param {string} cwd @param {string[]} args */
function runGit(cwd, args) {
  try {
    const out = execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out.trim() };
  } catch (e) {
    const stderr =
      typeof e === "object" && e !== null && "stderr" in e && typeof e.stderr === "string" ? e.stderr.trim() : "";
    return { ok: false, message: stderr || describeError(e) };
  }
}

/** @param {Record<string, FieldVal>} fields */
function resolvesToWorktree(fields) {
  if (
    fields.workspaceHandle !== undefined &&
    (fields.workspaceHandle.kind === "dynamic" || fields.workspaceHandle.value !== undefined)
  ) {
    return "workspaceHandle";
  }
  const wm = fields.workspaceMode;
  if (wm !== undefined && !(wm.kind === "literal" && wm.value === undefined)) {
    return wm.kind === "literal" && typeof wm.value === "string" && WORKTREE_MODES.has(wm.value) ? wm.value : undefined;
  }
  const sb = fields.sandbox;
  return sb?.kind === "literal" && sb.value === "workspace-write" ? "worktree (sandbox: workspace-write)" : undefined;
}

/**
 * Inspect workspace()/worktree preconditions and attempts > 1 retry conflicts.
 * @param {{ projectRoot: string, file: string, workspaceCalls: Array<{ line: number, label?: FieldVal, ref?: FieldVal }>, agentCalls: Array<{ line: number, fields: Record<string, FieldVal> }>, emit: EmitFn }} input
 */
export function inspectWorkspaceRequirements({ projectRoot, file, workspaceCalls, agentCalls, emit }) {
  /** @type {number | undefined} */
  let firstLine = workspaceCalls[0]?.line;
  for (const call of agentCalls) {
    const wt = resolvesToWorktree(call.fields);
    if (wt && firstLine === undefined) firstLine = call.line;
    const att = call.fields.attempts;
    if (wt && att?.kind === "literal" && typeof att.value === "number" && att.value > 1) {
      emit(
        "error",
        "PF_WORKSPACE_RETRY_FORBIDDEN",
        `agent() attempts (${att.value}) > 1 is refused for ${wt} calls.`,
        file,
        call.line,
      );
    } else if (wt && att?.kind === "dynamic") {
      emit("info", "PF_DYNAMIC_UNVERIFIED", `agent() attempts dynamic (${att.expr}) on ${wt} call.`, file, call.line);
    }
  }
  if (firstLine === undefined) return;
  const top = runGit(projectRoot, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.out) {
    emit(
      "error",
      "PF_WORKSPACE_GIT_REQUIRED",
      `Workspace/worktree requires a Git repository at ${projectRoot}.`,
      file,
      firstLine,
    );
    return;
  }
  const repoRoot = top.out;
  const head = runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head.ok)
    emit(
      "error",
      "PF_WORKSPACE_HEAD_INVALID",
      `Git repository at ${repoRoot} has no resolvable HEAD commit.`,
      file,
      firstLine,
    );
  const ignored = runGit(repoRoot, ["check-ignore", "-q", ".locus-pi/"]);
  if (!ignored.ok) {
    emit(
      "error",
      "PF_WORKSPACE_LOCUS_PI_UNIGNORED",
      ".locus-pi/ is not gitignored; worktree safety check fails with 'original checkout changed'.",
      file,
      firstLine,
    );
  }
  for (const call of workspaceCalls) {
    if (!call.ref) {
      emit("error", "PF_WORKSPACE_REF_INVALID", "workspace() requires a non-empty Git ref.", file, call.line);
      continue;
    }
    if (call.ref.kind === "dynamic") {
      emit("info", "PF_DYNAMIC_UNVERIFIED", `workspace() ref is dynamic (${call.ref.expr}).`, file, call.line);
      continue;
    }
    const rawRef = typeof call.ref.value === "string" ? call.ref.value.trim() : "";
    if (!rawRef || rawRef.startsWith("-")) {
      emit("error", "PF_WORKSPACE_REF_INVALID", `workspace() ref is invalid: ${q(call.ref.value)}.`, file, call.line);
      continue;
    }
    if (!runGit(repoRoot, ["rev-parse", "--verify", `${rawRef}^{commit}`]).ok) {
      emit(
        "error",
        "PF_WORKSPACE_REF_INVALID",
        `workspace() ref ${q(rawRef)} does not resolve to a commit (${rawRef}^{commit}).`,
        file,
        call.line,
      );
    }
  }
}

/**
 * Inspect promptFile() path confinement, non-empty content, and strict {{VAR}} matching.
 * @param {ReturnType<import("./extract-ast.mjs").extractWorkflowAst>["promptFileCalls"]} calls
 * @param {string} file
 * @param {EmitFn} emit
 */
export function inspectPromptCalls(calls, file, emit) {
  const wfDir = path.dirname(file);
  for (const c of calls) {
    if (c.path.kind === "dynamic") {
      emit("info", "PF_DYNAMIC_UNVERIFIED", `promptFile() path dynamic (${c.path.expr}).`, file, c.line);
      continue;
    }
    const req = c.path.value;
    if (
      typeof req !== "string" ||
      !req.trim() ||
      hasNullByte(req) ||
      path.isAbsolute(req) ||
      !req.endsWith(".prompt.md")
    ) {
      emit("error", "PF_PROMPT_PATH_INVALID", `Invalid promptFile path: ${q(req)}`, file, c.line);
      continue;
    }
    const pr = readConfinedFile(req, wfDir);
    if (!pr.ok || !pr.text.trim()) {
      emit(
        "error",
        "PF_PROMPT_PATH_INVALID",
        !pr.ok ? `promptFile(${q(req)}): ${pr.message}` : `Empty promptFile(${q(req)}).`,
        file,
        c.line,
      );
      continue;
    }
    const refs = new Set([...pr.text.matchAll(PROMPT_VAR_RE)].map((m) => m[1] ?? ""));
    if (c.vars.kind === "dynamic")
      emit("info", "PF_DYNAMIC_UNVERIFIED", `promptFile(${q(req)}) vars dynamic.`, file, c.line);
    else {
      const keys = c.vars.kind === "keys" ? c.vars.keys : [];
      if (c.vars.kind === "keys" && c.vars.dynamicExpr)
        emit("info", "PF_DYNAMIC_UNVERIFIED", `promptFile(${q(req)}) vars has dynamic spread/key.`, file, c.line);
      else
        for (const v of refs)
          if (!keys.includes(v))
            emit("error", "PF_PROMPT_VAR_MISSING", `promptFile(${q(req)}) missing {{${v}}}.`, file, c.line);
      const unused = keys.filter((k) => !refs.has(k));
      if (unused.length)
        emit("error", "PF_PROMPT_VAR_UNUSED", `promptFile(${q(req)}) unused: ${unused.join(", ")}.`, file, c.line);
    }
  }
}

/** @param {ResolvedTarget} parent @param {"child" | "name" | "scriptPath" | "packageName"} kind @param {string} val @param {PreflightEnvOptions} env */
function resolveChildRef(parent, kind, val, env) {
  if (kind === "child") return resolveOwnedChildTarget(parent, val, env);
  if (kind === "name") return resolveSavedWorkflowTarget(val, env);
  return kind === "scriptPath" ? resolveWorkflowTargetInput(val, env) : resolvePackagedWorkflowTarget(val);
}

/**
 * Inspect invokeWorkflow() descriptors, key sets, depth-1 limit, cycles (realpath + sha256), and child typed input.
 * @param {{
 *   target: ResolvedTarget,
 *   file: string,
 *   depth: number,
 *   nextAnc: Array<{ physicalPath: string, sha256: string }>,
 *   calls: ReturnType<import("./extract-ast.mjs").extractWorkflowAst>["invokeWorkflowCalls"],
 *   envOpts: PreflightEnvOptions,
 *   inspectChildren: boolean,
 *   inspectChild: (childTarget: ResolvedTarget, nextDepth: number, anc: Array<{ physicalPath: string, sha256: string }>) => { inputSchema?: Record<string, unknown>, inputSchemaError?: string } | undefined,
 *   emit: EmitFn,
 * }} input
 */
export function inspectInvokeCalls({
  target,
  file,
  depth,
  nextAnc,
  calls,
  envOpts,
  inspectChildren,
  inspectChild,
  emit,
}) {
  /** @param {string} code @param {string} msg @param {number} line */
  const fErr = (code, msg, line) => emit("error", code, msg, file, line);
  /** @param {string} msg @param {number} line */
  const fDyn = (msg, line) => emit("info", "PF_DYNAMIC_UNVERIFIED", msg, file, line);
  /** @type {string[] | undefined} */
  let declaredKeys;
  const usedKeys = new Set();

  for (const inv of calls) {
    if (depth >= 1) fErr("PF_CHILD_DEPTH_EXCEEDED", "Saved child cannot invoke workflow (depth > 1).", inv.line);
    if (inv.isDynamicArg) {
      fDyn(`invokeWorkflow() arg dynamic (${inv.expr}).`, inv.line);
      continue;
    }
    if (inv.dynamicSpread) fDyn(`invokeWorkflow() dynamic spread (${inv.dynamicSpread}).`, inv.line);
    for (const unk of Object.keys(inv.fields))
      if (!INVOKE_ALLOWED.has(unk)) fErr("PF_CHILD_INVALID_INVOCATION", `Unknown field ${q(unk)}.`, inv.line);
    const hasInput = Object.hasOwn(inv.fields, "input");
    const hasInputValue = Object.hasOwn(inv.fields, "inputValue");
    if (hasInput && hasInputValue) fErr("PF_CHILD_INPUT_MISMATCH", "input and inputValue conflict.", inv.line);
    const f = inv.fields;
    /** @type {Array<["child" | "name" | "scriptPath" | "packageName", FieldVal | undefined]>} */
    const rawPairs = [
      ["child", f.child],
      ["name", f.name],
      ["scriptPath", f.scriptPath],
      ["packageName", f.packageName],
    ];
    const tPairs = /** @type {Array<["child" | "name" | "scriptPath" | "packageName", FieldVal]>} */ (
      rawPairs.filter(([, v]) => v !== undefined && !(v.kind === "literal" && v.value === undefined))
    );
    if (!inv.dynamicSpread && tPairs.length !== 1)
      fErr("PF_CHILD_INVALID_INVOCATION", "Needs 1 target selector.", inv.line);

    /** @type {string[] | undefined} */
    let callKeys;
    if (f.keys === undefined) {
      if (!inv.dynamicSpread) fErr("PF_CHILD_INVALID_INVOCATION", "keys required.", inv.line);
    } else if (f.keys.kind === "dynamic") fDyn(`invokeWorkflow keys dynamic (${f.keys.expr}).`, inv.line);
    else if (!Array.isArray(f.keys.value)) fErr("PF_CHILD_INVALID_INVOCATION", "keys must be array.", inv.line);
    else {
      const seen = new Set();
      /** @type {string[]} */
      const list = [];
      for (const it of f.keys.value) {
        if (typeof it !== "string" || !ITEM_KEY_RE.test(it))
          fErr("PF_CHILD_KEY_INVALID", `Invalid key ${q(it)}.`, inv.line);
        else if (seen.has(it)) fErr("PF_CHILD_KEY_DUPLICATE", `Duplicate key ${q(it)}.`, inv.line);
        else (seen.add(it), list.push(it));
      }
      if (list.length === f.keys.value.length) {
        callKeys = list;
        if (!declaredKeys) declaredKeys = list;
        else if (q(declaredKeys) !== q(list))
          fErr("PF_CHILD_INVALID_INVOCATION", "keys mismatch across calls.", inv.line);
      }
    }
    if (f.key === undefined) {
      if (!inv.dynamicSpread) fErr("PF_CHILD_KEY_INVALID", "key required.", inv.line);
    } else if (f.key.kind === "dynamic") fDyn(`invokeWorkflow key dynamic (${f.key.expr}).`, inv.line);
    else if (typeof f.key.value !== "string" || !ITEM_KEY_RE.test(f.key.value))
      fErr("PF_CHILD_KEY_INVALID", `Invalid key ${q(f.key.value)}.`, inv.line);
    else {
      if (callKeys && !callKeys.includes(f.key.value))
        fErr("PF_CHILD_KEY_UNDECLARED", `Key ${q(f.key.value)} not in keys.`, inv.line);
      if (usedKeys.has(f.key.value)) fErr("PF_CHILD_KEY_DUPLICATE", `Duplicate key ${q(f.key.value)}.`, inv.line);
      usedKeys.add(f.key.value);
    }

    const [kindName, fv] = tPairs.length === 1 ? (tPairs[0] ?? []) : [];
    if (!kindName || !fv) continue;
    if (fv.kind === "dynamic") {
      fDyn(`invokeWorkflow ${kindName} dynamic (${fv.expr}).`, inv.line);
      continue;
    }
    if (typeof fv.value !== "string") {
      fErr("PF_CHILD_TARGET_INVALID", `invokeWorkflow ${kindName} must be string.`, inv.line);
      continue;
    }
    let childTarget;
    try {
      childTarget = resolveChildRef(target, kindName, fv.value, envOpts);
    } catch (e) {
      fErr("PF_CHILD_TARGET_NOT_FOUND", describeError(e), inv.line);
      continue;
    }
    const cr = readConfinedFile(childTarget.path, childTarget.allowedRoot);
    if (!cr.ok) {
      fErr("PF_CHILD_TARGET_NOT_FOUND", cr.message, inv.line);
      continue;
    }
    const childSha = createHash("sha256").update(cr.bytes).digest("hex");
    if (nextAnc.some((a) => a.physicalPath === cr.physicalPath || a.sha256 === childSha)) {
      fErr("PF_CHILD_CYCLE", `Cycle detected invoking ${q(childTarget.ref)}.`, inv.line);
      continue;
    }
    if (depth >= 1 || !inspectChildren) continue;
    const childInfo = inspectChild(childTarget, depth + 1, nextAnc);
    if (!childInfo) continue;
    if (childInfo.inputSchema) {
      if (hasInput || !hasInputValue)
        fErr("PF_CHILD_INPUT_MISMATCH", `Typed child ${q(childTarget.ref)} requires inputValue.`, inv.line);
      else if (f.inputValue?.kind === "dynamic") fDyn(`Child ${q(childTarget.ref)} inputValue dynamic.`, inv.line);
      else if (f.inputValue?.kind === "literal") {
        for (const e of validateLocusJsonValue(childInfo.inputSchema, f.inputValue.value)) {
          fErr("PF_CHILD_INPUT_MISMATCH", `Child ${q(childTarget.ref)}: ${e}`, inv.line);
        }
      }
    } else if (!childInfo.inputSchemaError && hasInputValue) {
      fErr("PF_CHILD_INPUT_MISMATCH", `Untyped child ${q(childTarget.ref)} rejects inputValue.`, inv.line);
    }
  }
}
