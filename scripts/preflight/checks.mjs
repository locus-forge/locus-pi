/**
 * Pure static workflow preflight engine.
 * Re-exports locus-json-subset-v1 schema utilities from ./schema.mjs.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import {
  describeError,
  evaluateModelRole,
  legacyNamespacedRoleToken,
  loadAgentCatalogSync,
  loadModelRolesStateSync,
  parseConcreteModelSelector,
  readConfinedFile,
  resolveWorkflowTargetInput,
} from "./env-config.mjs";
import { extractWorkflowAst } from "./extract-ast.mjs";
import { graphemeLength, normalizeLocusJsonSchema, validateLocusJsonValue } from "./schema.mjs";
import { inspectInvokeCalls, inspectPromptCalls, inspectWorkspaceRequirements } from "./workspace-checks.mjs";

export { graphemeLength, normalizeLocusJsonSchema, validateLocusJsonValue };

const TASK_PLAN_REFS = new Set(["task/plan", "task/plan-light"]);
const REMOVED_AGENT = new Set(
  "validate repair outputTransport handoffs output returnVia maxAnswerChars schemaMaxLength".split(" "),
);
const REMOVED_FUSION = new Set(["schema", "validate"]);
const META_SCAN_LIMIT_BYTES = 64 * 1024;
const q = JSON.stringify;

/** @typedef {import("./extract-ast.mjs").FieldVal} FieldVal */
/** @typedef {{ severity: "error" | "warning" | "info", code: string, message: string, file?: string, line?: number, column?: number }} PreflightDiagnostic */
/** @typedef {{ target: string, resolvedTarget?: import("./env-config.mjs").ResolvedTarget, projectRoot?: string, cwd?: string, userHome?: string, modelRolesHome?: string, env?: NodeJS.ProcessEnv, input?: string, hasInputValue?: boolean, inputValue?: unknown, inspectChildren?: boolean, strictWarnings?: boolean, noOperator?: boolean }} PreflightOptions */
/** @typedef {{ modelRoles: ReturnType<typeof loadModelRolesStateSync>, agentCatalog: ReturnType<typeof loadAgentCatalogSync>, emit: (sev: "error" | "warning" | "info", code: string, msg: string, file?: string, line?: number, col?: number) => void }} CheckCtx */
/** @typedef {{ kind: "concrete", provider: string, selector: string } | { kind: "inherit" } | { kind: "refused" } | { kind: "dynamic" }} TierOutcome */

/** @param {CheckCtx} ctx @param {Record<string, FieldVal>} f @param {string} file @param {number} line @param {string} orig */
function checkTier(ctx, f, file, line, orig) {
  const { emit, modelRoles, agentCatalog } = ctx;
  /** @param {string} tok @param {boolean} req @param {string} rf @param {number} rl @param {string} ro @returns {TierOutcome} */
  const evalRole = (tok, req, rf, rl, ro) => {
    const res = evaluateModelRole(modelRoles, tok, req, ro);
    if (res.ok) return { kind: "concrete", provider: res.provider, selector: res.selector };
    emit(res.severity, res.code, res.message, rf, rl);
    return { kind: res.kind };
  };
  /** @typedef {ReturnType<CheckCtx["agentCatalog"]["definitions"]["get"]>} AgentDef */
  /** @param {TierOutcome} tier @param {AgentDef} ag */
  const ret = (tier, ag) => ({ tier, agentDef: ag });
  const refuse = (
    /** @type {string} */ code,
    /** @type {string} */ msg,
    /** @type {AgentDef} */ ag,
    rf = file,
    rl = line,
  ) => (emit("error", code, msg, rf, rl), ret({ kind: "refused" }, ag));
  const dyn = (/** @type {string} */ k) =>
    f[k]?.kind === "dynamic"
      ? (emit("info", "PF_DYNAMIC_UNVERIFIED", `${orig} ${k} dynamic.`, file, line), true)
      : false;
  const [dA, dM, dR, dReq] = [dyn("agent"), dyn("model"), dyn("modelRole"), dyn("requireModelRole")];
  const isSet = (/** @type {string} */ k) =>
    f[k] !== undefined && !(f[k].kind === "literal" && f[k].value === undefined);
  const strict = f.requireModelRole?.kind === "literal" && f.requireModelRole.value === true;
  const [hasM, hasR] = [isSet("model"), isSet("modelRole")];
  /** @type {AgentDef} */
  let agentDef;
  if (!dA && f.agent?.kind === "literal" && f.agent.value !== undefined) {
    const name = typeof f.agent.value === "string" ? f.agent.value.trim() : "";
    agentDef = name ? agentCatalog.definitions.get(name) : undefined;
    if (!agentDef) emit("error", "PF_AGENT_NOT_FOUND", `${orig}: agent ${q(name)} not found.`, file, line);
  }
  if (strict && !hasR)
    return refuse("PF_MODEL_OPTION_CONFLICT", `${orig}: requireModelRole needs modelRole.`, agentDef);
  if (strict && hasM)
    return refuse("PF_MODEL_OPTION_CONFLICT", `${orig}: requireModelRole conflicts with model.`, agentDef);
  if (hasM) {
    if (dM) return ret({ kind: "dynamic" }, agentDef);
    const raw = f.model?.kind === "literal" ? f.model.value : undefined;
    if (typeof raw === "string" && raw.trim().startsWith("pi/"))
      return refuse(
        "PF_MODEL_SELECTOR_INVALID",
        `${orig} model ${q(raw)} uses removed "pi/" prefix; use modelRole: ${q(raw.trim().slice(3))}.`,
        agentDef,
      );
    const p = typeof raw === "string" ? parseConcreteModelSelector(raw) : undefined;
    return p
      ? ret({ kind: "concrete", provider: p.provider, selector: p.model }, agentDef)
      : refuse("PF_MODEL_SELECTOR_INVALID", `${orig} model ${q(raw)} invalid.`, agentDef);
  }
  if (hasR) {
    if (dR) return ret({ kind: "dynamic" }, agentDef);
    const raw = f.modelRole?.kind === "literal" ? f.modelRole.value : undefined;
    return typeof raw === "string"
      ? ret(evalRole(raw, strict && !dReq, file, line, `${orig} modelRole`), agentDef)
      : refuse("PF_MODEL_OPTION_CONFLICT", `${orig}: modelRole must be string.`, agentDef);
  }
  if (!agentDef) return ret({ kind: "inherit" }, agentDef);
  const first = agentDef.model[0];
  if (first) {
    const leg = legacyNamespacedRoleToken(modelRoles, first);
    const agOrig = `agent ${q(agentDef.name)} frontmatter model`;
    if (leg !== undefined) {
      emit(
        "warning",
        "PF_LEGACY_PI_ROLE",
        `Agent ${q(agentDef.name)} uses legacy ${q(first)}; write ${q(leg)}.`,
        agentDef.filePath,
        1,
      );
      return ret(evalRole(leg, false, agentDef.filePath, 1, agOrig), agentDef);
    }
    if (first.includes("/")) {
      const p = parseConcreteModelSelector(first);
      return p && !first.trim().startsWith("pi/")
        ? ret({ kind: "concrete", provider: p.provider, selector: p.model }, agentDef)
        : refuse("PF_MODEL_SELECTOR_INVALID", `${agOrig} ${q(first)} invalid.`, agentDef, agentDef.filePath, 1);
    }
    return ret(evalRole(first, false, agentDef.filePath, 1, agOrig), agentDef);
  }
  const defAgent = modelRoles.effective.get("agent");
  if (defAgent?.malformed)
    return refuse(
      "PF_ROLE_MALFORMED_ASSIGNMENT",
      `Default role "agent" malformed (${q(defAgent.malformed.value)}).`,
      agentDef,
    );
  return defAgent?.assignment
    ? ret({ kind: "concrete", provider: defAgent.assignment.provider, selector: defAgent.assignment.model }, agentDef)
    : ret({ kind: "inherit" }, agentDef);
}

/** @param {CheckCtx} ctx @param {ReturnType<typeof extractWorkflowAst>["fusionCalls"]} calls @param {string} file */
function checkFusionCalls(ctx, calls, file) {
  const fErr = (/** @type {string} */ c, /** @type {string} */ m, /** @type {number} */ l) =>
    ctx.emit("error", c, m, file, l);
  const fDyn = (/** @type {string} */ m, /** @type {number} */ l) =>
    ctx.emit("info", "PF_DYNAMIC_UNVERIFIED", m, file, l);
  for (const c of calls) {
    if (c.dynamicExpr) fDyn(`fusion() options dynamic (${c.dynamicExpr}).`, c.line);
    for (const r of Object.keys(c.fields))
      if (REMOVED_FUSION.has(r)) fErr("PF_AGENT_REMOVED_OPTION", `fusion() ${q(r)} removed.`, c.line);
    const toolFree = c.mode?.kind === "literal" && c.mode.value === "tool-free";
    const seenSel = new Set();
    /** @param {{ line: number, fields: Record<string, FieldVal>, isDynamic: boolean, expr?: string }} leg @param {string} orig @param {boolean} isJ */
    const checkLeg = (leg, orig, isJ) => {
      if (leg.isDynamic) fDyn(`${orig} dynamic (${leg.expr}).`, leg.line);
      else {
        const isDef = (/** @type {FieldVal | undefined} */ x) =>
          x !== undefined && !(x.kind === "literal" && x.value === undefined);
        const [mF, rF] = [leg.fields.model, leg.fields.modelRole];
        if (isDef(mF) === isDef(rF)) fErr("PF_MODEL_OPTION_CONFLICT", `${orig} needs model or modelRole.`, leg.line);
        const sel =
          mF?.kind === "literal" && typeof mF.value === "string"
            ? `model:${mF.value.trim()}`
            : rF?.kind === "literal" && typeof rF.value === "string"
              ? `modelRole:${rF.value.trim()}`
              : "";
        if (sel && seenSel.has(sel)) fErr("PF_MODEL_OPTION_CONFLICT", `${orig} duplicates ${q(sel)}.`, leg.line);
        if (sel && !isJ) seenSel.add(sel);
      }
      const { agentDef } = checkTier(ctx, leg.fields, file, leg.line, orig);
      if (agentDef && toolFree && agentDef.evidenceMode === "require")
        fErr(
          "PF_FUSION_EVIDENCE_CONFLICT",
          `${orig} agent ${q(agentDef.name)} requires evidence in tool-free mode.`,
          leg.line,
        );
      else if (agentDef && !toolFree && agentDef.readOnly)
        ctx.emit(
          "warning",
          "PF_AGENT_READONLY_IGNORED",
          `${orig} agent ${q(agentDef.name)} readOnly ignored.`,
          file,
          leg.line,
        );
    };
    if (c.members?.kind === "dynamic") fDyn(`fusion() members dynamic (${c.members.expr}).`, c.line);
    else if (c.members?.kind === "literal") {
      if (c.members.items.length < 2) fErr("PF_MODEL_OPTION_CONFLICT", "fusion() needs >= 2 members.", c.line);
      c.members.items.forEach((m, i) => checkLeg(m, `fusion() members[${i}]`, false));
    }
    if (c.judge) checkLeg(c.judge, "fusion() judge", true);
  }
}

/** Run static read-only preflight inspection for a workflow target (and depth-1 saved children).
 * @param {PreflightOptions} options */
export function runPreflight(options) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const cwd = path.resolve(options.cwd ?? projectRoot);
  const userHome = path.resolve(options.userHome ?? homedir());
  const envOpts = {
    projectRoot,
    cwd,
    userHome,
    ...(options.modelRolesHome ? { modelRolesHome: options.modelRolesHome } : {}),
  };
  const inspectChildren = options.inspectChildren !== false;
  const strictWarnings = options.strictWarnings === true;
  const noOperator = options.noOperator === true;
  const modelRoles = loadModelRolesStateSync({
    projectRoot,
    ...(options.userHome !== undefined ? { userHome } : {}),
    ...(options.modelRolesHome !== undefined ? { modelRolesHome: options.modelRolesHome } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  const agentCatalog = loadAgentCatalogSync(projectRoot, userHome);
  /** @type {PreflightDiagnostic[]} */
  const diagnostics = [];
  /** @type {string[]} */
  const inspectedFiles = [];
  const inspectedSet = new Set();

  /** @param {"error" | "warning" | "info"} severity @param {string} code @param {string} message @param {string} [file] @param {number} [line] @param {number} [column] */
  const emit = (severity, code, message, file, line, column) => {
    const locFields = {
      ...(file !== undefined ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    };
    diagnostics.push({ severity, code, message, ...locFields });
  };
  const ctx = { modelRoles, agentCatalog, emit };
  if (modelRoles.configError) emit("error", "PF_MODEL_ROLES_CONFIG_ERROR", modelRoles.configError, modelRoles.path);
  for (const d of agentCatalog.diagnostics) emit("warning", "PF_AGENT_CATALOG_DIAGNOSTIC", d.message, d.filePath);

  /** @type {import("./env-config.mjs").ResolvedTarget | undefined} */
  let rootTarget = options.resolvedTarget;
  if (!rootTarget) {
    try {
      rootTarget = resolveWorkflowTargetInput(options.target, envOpts);
    } catch (e) {
      emit("error", "PF_TARGET_NOT_FOUND", describeError(e));
    }
  }

  /** @param {import("./env-config.mjs").ResolvedTarget} target @param {number} depth @param {Array<{ physicalPath: string, sha256: string }>} ancestry */
  function inspectWorkflow(target, depth, ancestry) {
    const read = readConfinedFile(target.path, target.allowedRoot);
    if (!read.ok) {
      if (read.reason === "too-large")
        emit(
          "warning",
          "PF_SOURCE_EXCEEDS_512K",
          `Source exceeds 512 KiB (${read.sizeBytes ?? ">512 KiB"}).`,
          target.path,
        );
      else emit("error", "PF_TARGET_INVALID", read.message, target.path);
      return undefined;
    }
    const file = read.physicalPath;
    const fErr = (/** @type {string} */ c, /** @type {string} */ m, l = 0, col = 0) =>
      emit("error", c, m, file, l || undefined, col || undefined);
    const fWarn = (/** @type {string} */ c, /** @type {string} */ m, l = 0) =>
      emit("warning", c, m, file, l || undefined);
    const fDyn = (/** @type {string} */ m, l = 0) => emit("info", "PF_DYNAMIC_UNVERIFIED", m, file, l || undefined);
    if (!inspectedSet.has(file)) (inspectedSet.add(file), inspectedFiles.push(file));
    const nextAnc = [
      ...ancestry,
      { physicalPath: file, sha256: createHash("sha256").update(read.bytes).digest("hex") },
    ];
    const ast = extractWorkflowAst(read.text);

    for (const pe of ast.parseErrors) fErr("PF_PARSE_ERROR", `Syntax error near ${q(pe.snippet)}`, pe.line, pe.column);
    for (const rm of ast.meta.removedFields) fErr("PF_META_REMOVED_FIELD", `meta.${rm.field} removed.`, rm.line);
    if (ast.meta.found && ast.meta.endByte > META_SCAN_LIMIT_BYTES)
      fWarn("PF_META_PAST_64K", `export const meta ends past 64 KiB (${ast.meta.endByte} bytes).`, ast.meta.line);

    /** @type {Record<string, unknown> | undefined} */
    let inputSchema;
    /** @type {string | undefined} */
    let inputSchemaError;
    if (ast.meta.inputSchema.present) {
      try {
        if (ast.meta.inputSchema.error) throw new Error(ast.meta.inputSchema.error);
        inputSchema = normalizeLocusJsonSchema(ast.meta.inputSchema.value);
      } catch (e) {
        inputSchemaError = describeError(e);
        fErr("PF_INPUT_SCHEMA_INVALID", inputSchemaError, ast.meta.inputSchema.line);
      }
    }
    if (depth === 0) {
      const [hasL, hasT] = [options.input !== undefined, options.hasInputValue === true];
      if (hasL && hasT) fErr("PF_INPUT_CONFLICT", "--input and --input-json conflict.");
      else if (inputSchema) {
        if (hasL) fErr("PF_INPUT_CONFLICT", "Use --input-json for typed workflow.");
        else if (hasT)
          for (const e of validateLocusJsonValue(inputSchema, options.inputValue)) fErr("PF_INPUT_SCHEMA_MISMATCH", e);
        else emit("info", "PF_INPUT_UNSUPPLIED", "Pass --input-json to verify meta.inputSchema.", file);
      } else if (!inputSchemaError) {
        if (hasT) fErr("PF_INPUT_CONFLICT", "--input-json requires meta.inputSchema.");
        if (target.source === "package" && target.kind === "name" && TASK_PLAN_REFS.has(target.ref)) {
          if (hasL && options.input?.trim() === "")
            fErr("PF_TASK_PLAN_INPUT_REQUIRED", `${target.ref} needs non-empty --input.`);
          else if (!hasL)
            emit("info", "PF_INPUT_UNSUPPLIED", `${target.ref} requires non-empty --input at launch.`, file);
        }
      }
    }
    if (noOperator)
      for (const a of ast.awaitOperatorCalls)
        fErr("PF_NO_OPERATOR_FORBIDDEN", "awaitOperator() forbidden under --no-operator.", a.line);

    for (const c of ast.agentCalls) {
      if (c.dynamicExpr) fDyn(`agent() options dynamic (${c.dynamicExpr}).`, c.line);
      for (const r of Object.keys(c.fields))
        if (REMOVED_AGENT.has(r)) fErr("PF_AGENT_REMOVED_OPTION", `agent() ${q(r)} removed.`, c.line);
      const isSet = (/** @type {string} */ k) =>
        c.fields[k] !== undefined && !(c.fields[k].kind === "literal" && c.fields[k].value === undefined);
      for (const ig of ["tools", "readOnly"])
        if (isSet(ig)) fWarn("PF_AGENT_OPTION_IGNORED", `agent() ${q(ig)} ignored; children receive ["*"].`, c.line);
      if (noOperator && c.fields.ask?.kind === "literal" && c.fields.ask.value === true)
        fErr("PF_NO_OPERATOR_FORBIDDEN", "agent({ ask: true }) forbidden under --no-operator.", c.line);
      else if (noOperator && c.fields.ask?.kind === "dynamic")
        fDyn(`agent() ask dynamic (${c.fields.ask.expr}).`, c.line);
      const { tier, agentDef } = checkTier(ctx, c.fields, file, c.line, "agent()");
      if (agentDef?.readOnly)
        fWarn("PF_AGENT_READONLY_IGNORED", `Agent ${q(agentDef.name)} readOnly ignored; children get ["*"].`, c.line);
      if (isSet("schema")) {
        if (c.schemaSpec && !c.schemaSpec.ok) fErr("PF_AGENT_SCHEMA_INVALID", c.schemaSpec.error, c.line);
        else if (c.schemaSpec?.ok) {
          try {
            normalizeLocusJsonSchema(c.schemaSpec.value);
          } catch (e) {
            fErr("PF_AGENT_SCHEMA_INVALID", describeError(e), c.line);
          }
        }
        const need = 'needs "openai-codex"';
        if (tier.kind === "concrete" && tier.provider !== "openai-codex")
          fErr("PF_SCHEMA_PROVIDER_UNSUPPORTED", `agent({ schema }) -> ${q(tier.selector)}; ${need}.`, c.line);
        else if (tier.kind === "inherit")
          fWarn(
            "PF_SCHEMA_PROVIDER_INHERITED",
            `agent({ schema }) inherits model; runtime ${need} (openai-codex-responses).`,
            c.line,
          );
      }
    }
    checkFusionCalls(ctx, ast.fusionCalls, file);
    inspectPromptCalls(ast.promptFileCalls, file, emit);
    const { workspaceCalls, agentCalls, invokeWorkflowCalls: calls } = ast;
    inspectWorkspaceRequirements({ projectRoot, file, workspaceCalls, agentCalls, emit });
    inspectInvokeCalls({
      target,
      file,
      depth,
      nextAnc,
      calls,
      envOpts,
      inspectChildren,
      inspectChild: inspectWorkflow,
      emit,
    });
    return { ...(inputSchema ? { inputSchema } : {}), ...(inputSchemaError ? { inputSchemaError } : {}) };
  }

  if (rootTarget) inspectWorkflow(rootTarget, 0, []);
  emit(
    "info",
    "PF_MODEL_REGISTRY_RUNTIME_ONLY",
    "Live provider auth and Pi model registry availability are verified at runtime.",
  );
  const countBy = (/** @type {"error" | "warning" | "info"} */ s) => diagnostics.filter((d) => d.severity === s).length;
  const counts = { errors: countBy("error"), warnings: countBy("warning"), info: countBy("info") };
  const assignedRoles = [...modelRoles.effective.values()]
    .filter((e) => e.assignment)
    .map((e) => e.role)
    .sort((a, b) => a.localeCompare(b));
  const targetInfo = rootTarget
    ? { ref: rootTarget.ref, kind: rootTarget.kind, source: rootTarget.source, path: rootTarget.path }
    : { ref: options.target, kind: "unknown", source: "unknown", path: null };
  const catalogNames = [...agentCatalog.definitions.keys()].sort((a, b) => a.localeCompare(b));
  const roleInfo = { source: modelRoles.source, path: modelRoles.path, exists: modelRoles.exists, assignedRoles };
  const agentInfo = {
    searchedDirs: agentCatalog.searchedDirs,
    count: agentCatalog.definitions.size,
    names: catalogNames,
  };
  return {
    ok: counts.errors === 0 && (!strictWarnings || counts.warnings === 0),
    target: targetInfo,
    inspectedFiles,
    environment: { projectRoot, cwd, userHome, modelRoles: roleInfo, agentCatalog: agentInfo },
    counts,
    diagnostics,
  };
}
