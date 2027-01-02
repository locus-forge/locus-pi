/**
 * Confined filesystem reads, saved-workflow namespace resolution,
 * persisted model-role loading (whole-file first-wins), and agent catalog discovery.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MODEL_ROLES,
  THINKING_LEVELS,
  evaluateModelRole,
  legacyNamespacedRoleToken,
  parseAgentFrontmatter,
  parseConcreteModelSelector,
  splitRoleSelector,
  validateRoleName,
} from "./schema.mjs";

export {
  DEFAULT_MODEL_ROLES,
  THINKING_LEVELS,
  evaluateModelRole,
  legacyNamespacedRoleToken,
  parseConcreteModelSelector,
  splitRoleSelector,
  validateRoleName,
};

export const MAX_INSPECT_BYTES = 512 * 1024;
export const WORKFLOW_ENTRY_SUFFIX = ".workflow.mjs";
export const PACKAGED_EXAMPLES_DIR = fileURLToPath(new URL("../../examples/workflows/", import.meta.url));

const SAVED_NAME_RE =
  /^(?=[\s\S]{1,200}$)(?!\s)(?![^/]*\s\/)(?![^/]*\/\s)(?![\s\S]*\s$)(?![\s\S]*\\)(?![\s\S]*[\u0000-\u001F\u007F-\u009F])(?!\.{1,2}(?:\/|$))(?![^/]+\/\.{1,2}$)(?![^/]*\.[mM][jJ][sS](?:\/|$))(?![^/]+\/[^/]*\.[mM][jJ][sS]$)[^/]+(?:\/[^/]+)?$/;
const q = JSON.stringify;

/** @typedef {{ kind: "name" | "scriptPath", ref: string, path: string, source: "project" | "personal" | "package", allowedRoot: string }} ResolvedTarget */
/** @typedef {{ projectRoot: string, cwd: string, userHome: string, modelRolesHome?: string }} PreflightEnvOptions */
/** @typedef {{ ok: true, text: string, bytes: Buffer, physicalPath: string } | { ok: false, reason: string, message: string, sizeBytes?: number }} ReadResult */

export const hasNullByte = (/** @type {string} */ v) => v.includes("\0");
export const describeError = (/** @type {unknown} */ e) => (e instanceof Error ? e.message : String(e));
const errCode = (/** @type {unknown} */ e) =>
  typeof e === "object" && e !== null && "code" in e ? String(e.code) : "";
const isObj = (/** @type {unknown} */ v) => typeof v === "object" && v !== null && !Array.isArray(v);
export const isWorkflowSavedName = (/** @type {unknown} */ v) =>
  typeof v === "string" && v.length <= 200 && SAVED_NAME_RE.test(v);

/** @param {string} root @param {string} candidate */
export function isPathWithinRoot(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** @param {string} filePath @param {string | undefined} root @param {number} maxBytes @returns {ReadResult} */
function readFileSafe(filePath, root, maxBytes) {
  /** @param {string} reason @param {string} message @param {number} [sizeBytes] */
  const fail = (reason, message, sizeBytes) => ({
    ok: /** @type {const} */ (false),
    reason,
    message,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  });
  if (hasNullByte(filePath) || (root !== undefined && hasNullByte(root))) return fail("null-byte", "Path has NUL byte");
  const lexRoot = root === undefined ? undefined : path.resolve(root);
  const target = lexRoot === undefined ? filePath : path.resolve(lexRoot, filePath);
  if (lexRoot !== undefined && !isPathWithinRoot(lexRoot, target))
    return fail("lexical-escape", `Escapes root: ${filePath}`);
  let physicalPath;
  try {
    const physRoot = lexRoot === undefined ? undefined : realpathSync(lexRoot);
    lstatSync(target);
    physicalPath = realpathSync(target);
    if (physRoot !== undefined && !isPathWithinRoot(physRoot, physicalPath))
      return fail("symlink-escape", `Symlink escapes root: ${filePath}`);
  } catch (e) {
    return errCode(e) === "ENOENT" ? fail("missing", `Missing: ${filePath}`) : fail("unreadable", describeError(e));
  }
  let fd;
  try {
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const nonBlock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
    fd = openSync(physicalPath, constants.O_RDONLY | noFollow | nonBlock);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return fail("not-regular-file", `Not a regular file: ${filePath}`);
    if (stat.size > maxBytes)
      return fail("too-large", `Exceeds ${maxBytes} bytes (${stat.size}): ${filePath}`, stat.size);
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, maxBytes + 1));
    let total = 0;
    for (let n = 1; total < buf.length && n > 0; total += n) n = readSync(fd, buf, total, buf.length - total, total);
    if (total > maxBytes) return fail("too-large", `Exceeds ${maxBytes} bytes: ${filePath}`, total);
    const bytes = buf.subarray(0, total);
    return { ok: true, text: bytes.toString("utf8"), bytes, physicalPath };
  } catch (e) {
    return fail("unreadable", `Cannot read ${filePath}: ${describeError(e)}`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export const readBoundedFile = (/** @type {string} */ p, maxBytes = MAX_INSPECT_BYTES) =>
  readFileSafe(p, undefined, maxBytes);
export const readConfinedFile = (/** @type {string} */ p, /** @type {string} */ r, maxBytes = MAX_INSPECT_BYTES) =>
  readFileSafe(p, r, maxBytes);

/** @param {string} p */
function entryKind(p) {
  try {
    const leaf = lstatSync(p, { throwIfNoEntry: false });
    if (!leaf) return "missing";
    const s = leaf.isSymbolicLink() ? lstatSync(realpathSync(p)) : leaf;
    return s.isFile() ? "regular-file" : s.isDirectory() ? "directory" : "invalid";
  } catch {
    return "invalid";
  }
}

/** @param {string} cand @param {string} root @param {string} label */
function assertConfined(cand, root, label) {
  const [lexRoot, resolved] = [path.resolve(root), path.resolve(cand)];
  if (!isPathWithinRoot(lexRoot, resolved)) throw new Error(`${label} escapes ${lexRoot}`);
  if (entryKind(resolved) !== "missing" && !isPathWithinRoot(realpathSync(lexRoot), realpathSync(resolved)))
    throw new Error(`${label} escapes ${lexRoot} via symlink`);
  return resolved;
}

/** @param {PreflightEnvOptions} env */
function searchDirs(env) {
  /** @type {Array<{ dir: string, source: "project" | "personal" | "package", root: string }>} */
  const dirs = [];
  const [root, cwd] = [path.resolve(env.projectRoot), path.resolve(env.cwd)];
  for (let cur = isPathWithinRoot(root, cwd) ? cwd : root; ; cur = path.dirname(cur)) {
    dirs.push({ dir: path.join(cur, ".locus-pi", "workflows"), source: "project", root });
    const parent = path.dirname(cur);
    if (cur === root || parent === cur || !isPathWithinRoot(root, parent)) break;
  }
  const personal = path.join(path.resolve(env.userHome), ".locus-pi", "workflows");
  dirs.push({ dir: personal, source: "personal", root: personal });
  dirs.push({ dir: PACKAGED_EXAMPLES_DIR, source: "package", root: PACKAGED_EXAMPLES_DIR });
  return dirs;
}

/** @param {{ dir: string, source: "project" | "personal" | "package", root: string }} s @param {string} rootName @param {string} userHome @returns {ResolvedTarget[] | null} */
function readNamespace(s, rootName, userHome) {
  const [flatPath, folderPath] = [path.join(s.dir, `${rootName}${WORKFLOW_ENTRY_SUFFIX}`), path.join(s.dir, rootName)];
  const [flat, folder] = [entryKind(flatPath), entryKind(folderPath)];
  if (flat === "missing" && folder === "missing") return null;
  if (flat !== "missing" && folder !== "missing") throw new Error(`Ambiguous namespace: ${rootName}`);
  /** @param {string} ref @param {string} file @returns {ResolvedTarget} */
  const mk = (ref, file) => ({
    kind: "name",
    ref,
    path: assertConfined(file, s.root, ref),
    source: s.source,
    allowedRoot: s.root,
  });
  if (s.source === "personal") assertConfined(s.dir, userHome, "Personal workflow root");
  if (flat !== "missing") {
    if (s.source === "package") throw new Error(`Package workflow requires folder: ${rootName}`);
    if (flat !== "regular-file") throw new Error(`Not a regular file: ${flatPath}`);
    return [mk(rootName, flatPath)];
  }
  if (folder !== "directory") throw new Error(`Not a directory: ${folderPath}`);
  const safeFolder = assertConfined(folderPath, s.root, rootName);
  const rootPath = path.join(safeFolder, `${rootName}${WORKFLOW_ENTRY_SUFFIX}`);
  const rState = entryKind(rootPath);
  if (rState !== "missing" && rState !== "regular-file") throw new Error(`Root entry not a file: ${rootPath}`);
  const targets = rState === "regular-file" ? [mk(rootName, rootPath)] : [];
  for (const e of readdirSync(safeFolder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.name.endsWith(WORKFLOW_ENTRY_SUFFIX)) continue;
    const child = e.name.slice(0, -WORKFLOW_ENTRY_SUFFIX.length);
    if (child === rootName) continue;
    if (!isWorkflowSavedName(child) || child.includes("/")) throw new Error(`Invalid child entry: ${e.name}`);
    const cPath = path.join(safeFolder, e.name);
    if (entryKind(cPath) !== "regular-file") throw new Error(`Child not a file: ${cPath}`);
    targets.push(mk(`${rootName}/${child}`, cPath));
  }
  if (!targets.length) throw new Error(`Empty workflow namespace: ${safeFolder}`);
  return targets;
}

/** @param {string} name @param {PreflightEnvOptions} env @returns {ResolvedTarget} */
export function resolveSavedWorkflowTarget(name, env) {
  if (!isWorkflowSavedName(name)) throw new Error(`Invalid saved workflow name: ${q(name)}`);
  const [rootRef, childRef] = name.split("/");
  for (const s of searchDirs(env)) {
    const st = entryKind(s.dir);
    if (st === "missing") continue;
    if (st !== "directory") throw new Error(`Search path not a directory: ${s.dir}`);
    assertConfined(s.dir, s.source === "personal" ? env.userHome : s.root, s.dir);
    const targets = readNamespace(s, rootRef ?? "", env.userHome);
    if (!targets) continue;
    const match = targets.find((t) => t.ref === name);
    if (match) return match;
    throw new Error(childRef ? `Child ${q(childRef)} not found in ${q(rootRef)}` : `Group-only namespace: ${name}`);
  }
  throw new Error(`Workflow not found: ${name}`);
}

/** Resolve a strictly project-confined scriptPath target (never falls back to saved/packaged names).
 * @param {string} raw @param {PreflightEnvOptions} env @returns {ResolvedTarget} */
export function resolveScriptPathTarget(raw, env) {
  if (hasNullByte(raw) || !raw.trim()) throw new Error(`Invalid scriptPath: ${q(raw)}`);
  const root = path.resolve(env.projectRoot);
  return {
    kind: "scriptPath",
    ref: raw,
    path: assertConfined(path.resolve(root, raw), root, raw),
    source: "project",
    allowedRoot: root,
  };
}

/** @param {string} raw @param {PreflightEnvOptions} env @returns {ResolvedTarget} */
export function resolveWorkflowTargetInput(raw, env) {
  if (hasNullByte(raw)) throw new Error("Workflow target contains a NUL byte");
  const scriptLike = /\.mjs$/iu.test(raw) || /^[./\\]|\\/.test(raw) || raw.split("/").length > 2;
  if (!scriptLike && isWorkflowSavedName(raw)) return resolveSavedWorkflowTarget(raw, env);
  return resolveScriptPathTarget(raw, env);
}

/** @param {ResolvedTarget} parent @param {string} child @param {PreflightEnvOptions} env @returns {ResolvedTarget} */
export function resolveOwnedChildTarget(parent, child, env) {
  if (!isWorkflowSavedName(child) || child.includes("/")) throw new Error(`Invalid child name: ${q(child)}`);
  if (parent.kind !== "name" || parent.ref.includes("/")) throw new Error("invokeWorkflow child needs a saved root");
  const nsDir = path.dirname(parent.path);
  if (
    path.basename(nsDir) !== parent.ref ||
    path.resolve(nsDir, `${parent.ref}${WORKFLOW_ENTRY_SUFFIX}`) !== path.resolve(parent.path)
  )
    throw new Error(`invokeWorkflow child requires folder-owned root: ${q(parent.ref)}`);
  if (parent.source === "package") return resolvePackagedWorkflowTarget(`${parent.ref}/${child}`);
  const s = { dir: path.dirname(nsDir), source: parent.source, root: parent.allowedRoot };
  const match = readNamespace(s, parent.ref, env.userHome)?.find((t) => t.ref === `${parent.ref}/${child}`);
  if (!match || path.resolve(path.dirname(match.path)) !== path.resolve(nsDir))
    throw new Error(`Child ${q(child)} not found in ${q(parent.ref)}`);
  return match;
}

/** @returns {ResolvedTarget[]} */
export function listAllPackagedWorkflows() {
  const s = { dir: PACKAGED_EXAMPLES_DIR, source: /** @type {const} */ ("package"), root: PACKAGED_EXAMPLES_DIR };
  return readdirSync(PACKAGED_EXAMPLES_DIR, { withFileTypes: true })
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && isWorkflowSavedName(e.name) && !e.name.includes("/"))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .flatMap((r) => readNamespace(s, r, PACKAGED_EXAMPLES_DIR) ?? []);
}

/** @param {string} name @returns {ResolvedTarget} */
export function resolvePackagedWorkflowTarget(name) {
  if (!isWorkflowSavedName(name)) throw new Error(`Invalid package workflow name: ${q(name)}`);
  const found = listAllPackagedWorkflows().find((t) => t.ref === name);
  if (!found) throw new Error(`Packaged workflow not found: ${name}`);
  return found;
}

/** Whole-file first-wins precedence (NOT merged): project `.pi/model-roles/config.json` else PI_MODEL_ROLES_HOME / user config.
 * @param {{ projectRoot: string, userHome?: string, modelRolesHome?: string, env?: NodeJS.ProcessEnv }} opts */
export function loadModelRolesStateSync(opts) {
  const home = opts.userHome ?? homedir();
  const env = opts.env ?? process.env;
  const projPath = path.resolve(opts.projectRoot, ".pi", "model-roles", "config.json");
  const userBase = opts.modelRolesHome ?? (env.PI_MODEL_ROLES_HOME?.trim() || path.join(home, ".pi", "agent"));
  const userPath = path.resolve(userBase, "model-roles", "config.json");
  const present = (/** @type {string} */ p) => {
    try {
      return (lstatSync(p), true);
    } catch (e) {
      return errCode(e) !== "ENOENT";
    }
  };
  const hasProj = present(projPath);
  const [selectedPath, source] = hasProj
    ? [projPath, /** @type {const} */ ("project")]
    : [userPath, /** @type {const} */ ("user")];
  const exists = hasProj || present(userPath);
  /** @type {Record<string, unknown>} */
  let config = {};
  /** @type {string | undefined} */
  let configError;
  if (exists) {
    const read = readBoundedFile(selectedPath);
    if (!read.ok) configError = `Cannot read model-roles config ${selectedPath}: ${read.message}`;
    else {
      try {
        const p = JSON.parse(read.text);
        if (!isObj(p) || (p.version !== undefined && p.version !== 1)) throw new Error("Expected version 1 object");
        if (p.roles !== undefined) {
          if (!isObj(p.roles)) throw new Error("roles must be an object");
          for (const [r, v] of Object.entries(p.roles)) {
            validateRoleName(r);
            const ok =
              v === null ||
              typeof v === "string" ||
              (isObj(v) &&
                typeof v.model === "string" &&
                (v.thinking === undefined || (typeof v.thinking === "string" && THINKING_LEVELS.has(v.thinking))));
            if (!ok) throw new Error(`Invalid assignment for ${q(r)}`);
          }
        }
        if (p.cycleOrder !== undefined) {
          if (!Array.isArray(p.cycleOrder) || !p.cycleOrder.every((/** @type {unknown} */ x) => typeof x === "string"))
            throw new Error("Invalid cycleOrder");
          p.cycleOrder.forEach(validateRoleName);
        }
        config = p;
      } catch (e) {
        configError = `Invalid model-roles config ${selectedPath}: ${describeError(e)}`;
      }
    }
  }
  const rolesObj = /** @type {Record<string, unknown>} */ (config.roles ?? {});
  const cycle = Array.isArray(config.cycleOrder) ? config.cycleOrder : ["smol", "default", "slow"];
  /** @type {Map<string, { role: string, source: "project" | "user" | "unset", assignment?: { provider: string, model: string, thinking?: string }, malformed?: { value: string } }>} */
  const effective = new Map();
  for (const role of new Set([...DEFAULT_MODEL_ROLES, ...Object.keys(rolesObj), ...cycle])) {
    const val = Object.hasOwn(rolesObj, role) ? rolesObj[role] : undefined;
    if (val === undefined || val === null) effective.set(role, { role, source: "unset" });
    else {
      const o = /** @type {{ model: string, thinking?: string }} */ (val);
      const raw = typeof val === "string" ? val : `${o.model}${o.thinking ? `:${o.thinking}` : ""}`;
      const p = parseConcreteModelSelector(raw);
      const entry = p
        ? {
            role,
            source,
            assignment: { provider: p.provider, model: p.model, ...(p.thinking ? { thinking: p.thinking } : {}) },
          }
        : { role, source: /** @type {const} */ ("unset"), malformed: { value: raw } };
      effective.set(role, entry);
    }
  }
  return { path: selectedPath, source, exists, configError, effective };
}

/** Discover `.agents/agents/*.md` (nearest upward ancestor, then `<userHome>/.agents/agents`; `.pi/agents/` NOT scanned).
 * @param {string} projectRoot @param {string} [userHome] */
export function loadAgentCatalogSync(projectRoot, userHome = homedir()) {
  /** @type {Array<{ dir: string, source: "project" | "user" }>} */
  const searchedDirs = [];
  for (let cur = path.resolve(projectRoot); ; cur = path.dirname(cur)) {
    const cand = path.join(cur, ".agents", "agents");
    if (entryKind(cand) === "directory") {
      searchedDirs.push({ dir: cand, source: "project" });
      break;
    }
    if (path.dirname(cur) === cur) break;
  }
  const userDir = userHome ? path.join(path.resolve(userHome), ".agents", "agents") : "";
  if (userDir && entryKind(userDir) === "directory") searchedDirs.push({ dir: userDir, source: "user" });
  /** @type {Map<string, { name: string, description: string, model: string[], readOnly: boolean, evidenceMode: string, source: "project" | "user", filePath: string }>} */
  const definitions = new Map();
  /** @type {Array<{ filePath: string, message: string }>} */
  const diagnostics = [];
  for (const { dir, source } of searchedDirs) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      diagnostics.push({ filePath: dir, message: describeError(e) });
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;
      const filePath = path.join(dir, entry.name);
      const read = readBoundedFile(filePath);
      if (!read.ok) {
        diagnostics.push({ filePath, message: read.message });
        continue;
      }
      const parsed = parseAgentFrontmatter(read.text, source, filePath);
      diagnostics.push(...parsed.diagnostics);
      if (parsed.definition && !definitions.has(parsed.definition.name))
        definitions.set(parsed.definition.name, parsed.definition);
    }
  }
  return { definitions, searchedDirs, diagnostics };
}
