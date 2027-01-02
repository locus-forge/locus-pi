/**
 * Pure contract validators (zero filesystem I/O):
 * - locus-json-subset-v1 schema normalizer and grapheme-aware value validator
 * - model-role and concrete provider/id[:thinking] selector grammar & evaluator
 */
const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SCHEMA_TYPES = new Set("null boolean string number integer array object".split(" "));
/** @type {Record<string, readonly string[]>} */
const BOUNDS = {
  string: ["minLength", "maxLength"],
  array: ["minItems", "maxItems"],
  number: ["minimum", "maximum"],
  integer: ["minimum", "maximum"],
};
export const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
export const DEFAULT_MODEL_ROLES = Object.freeze(
  "default smol slow plan summary agent vision designer commit task tier-s tier-a tier-b tier-c".split(" "),
);
const INVALID_ROLE_RE = /[\/\x00-\x1f\x7f]|:(?:off|minimal|low|medium|high|xhigh)$/;
const q = JSON.stringify;

/** @param {string} value */
export function graphemeLength(value) {
  let n = 0;
  for (const _ of GRAPHEME_SEG.segment(value)) n += 1;
  return n;
}

const isJsonPrimitive = (/** @type {unknown} */ v) =>
  v === null || typeof v === "boolean" || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

/** @param {unknown} v @returns {string} */
export function canonicalJson(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return q(v);
  if (typeof v === "number") return Number.isFinite(v) ? q(Object.is(v, -0) ? 0 : v) : "<non-json>";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (!isPlainObject(v)) return "<non-json>";
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${q(k)}:${canonicalJson(v[k])}`)
    .join(",")}}`;
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
export const isPlainObject = (v) =>
  typeof v === "object" &&
  v !== null &&
  !Array.isArray(v) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));

/** @param {unknown} schema @returns {Record<string, unknown>} */
export function normalizeLocusJsonSchema(schema) {
  /** @param {string} at @param {string} msg @returns {never} */
  const fail = (at, msg) => {
    throw new Error(`unsupported-schema at ${at}: ${msg}`);
  };
  /** @param {unknown} node @param {string} at */
  function check(node, at) {
    if (!isPlainObject(node)) return fail(at, "schema must be an object");
    const type = node.type;
    if (typeof type !== "string" || !SCHEMA_TYPES.has(type)) fail(at, "unsupported type");
    const bounds = BOUNDS[type] ?? [];
    const extra =
      type === "object" ? ["properties", "required", "additionalProperties"] : type === "array" ? ["items"] : [];
    const allowed = new Set(["type", "enum", "title", "description", "$schema", ...bounds, ...extra]);
    for (const k of Object.keys(node)) if (!allowed.has(k)) fail(`${at}.${k}`, "keyword not supported");
    for (const k of ["title", "description"]) {
      if (Object.hasOwn(node, k) && typeof node[k] !== "string") fail(`${at}.${k}`, "expected string");
    }
    if (Object.hasOwn(node, "$schema") && node.$schema !== "https://json-schema.org/draft/2020-12/schema") {
      fail(`${at}.$schema`, "unsupported schema URI");
    }
    for (const k of bounds) {
      if (!Object.hasOwn(node, k)) continue;
      const v = node[k];
      const intBound = k !== "minimum" && k !== "maximum";
      if (typeof v !== "number" || !Number.isFinite(v) || (intBound && (!Number.isSafeInteger(v) || v < 0))) {
        fail(`${at}.${k}`, "invalid bound");
      }
    }
    const [lo, hi] = bounds;
    if (lo && hi && typeof node[lo] === "number" && typeof node[hi] === "number" && node[lo] > node[hi]) {
      fail(at, "minimum exceeds maximum");
    }
    if (Object.hasOwn(node, "enum")) {
      const vals = node.enum;
      const bad =
        !Array.isArray(vals) ||
        vals.length === 0 ||
        vals.some((v) => !isJsonPrimitive(v)) ||
        new Set(vals.map(canonicalJson)).size !== vals.length;
      if (bad) fail(`${at}.enum`, "enum must contain distinct JSON primitives");
    }
    if (type === "array" && Object.hasOwn(node, "items")) check(node.items, `${at}.items`);
    if (type === "object") {
      const props = Object.hasOwn(node, "properties") ? node.properties : {};
      if (!isPlainObject(props)) fail(`${at}.properties`, "expected an object");
      for (const [k, child] of Object.entries(props)) check(child, `${at}.properties[${q(k)}]`);
      if (Object.hasOwn(node, "required")) {
        const req = node.required;
        if (
          !Array.isArray(req) ||
          req.some((k) => typeof k !== "string" || !Object.hasOwn(props, k)) ||
          new Set(req).size !== req.length
        ) {
          fail(`${at}.required`, "required must name distinct declared properties");
        }
      }
      if (Object.hasOwn(node, "additionalProperties") && typeof node.additionalProperties !== "boolean") {
        fail(`${at}.additionalProperties`, "expected boolean");
      }
    }
  }
  check(schema, "$");
  return /** @type {Record<string, unknown>} */ (schema);
}

/** @param {Record<string, unknown>} schema @param {unknown} value @returns {string[]} */
export function validateLocusJsonValue(schema, value) {
  /** @type {string[]} */
  const errors = [];
  /** @param {number} n @param {unknown} lo @param {unknown} hi @param {string} lbl @param {string} at */
  const range = (n, lo, hi, lbl, at) => {
    if (typeof lo === "number" && n < lo) errors.push(`${at}: ${lbl} ${n} < ${lo}`);
    if (typeof hi === "number" && n > hi) errors.push(`${at}: ${lbl} ${n} > ${hi}`);
  };
  /** @param {unknown} v @param {string} at */
  function checkJsonData(v, at) {
    if (isJsonPrimitive(v)) return;
    if (Array.isArray(v)) return void v.forEach((el, i) => checkJsonData(el, `${at}/${i}`));
    if (isPlainObject(v)) return void Object.entries(v).forEach(([k, c]) => checkJsonData(c, `${at}/${k}`));
    errors.push(`${at || "$"}: must be valid JSON (got ${v === undefined ? "undefined" : typeof v})`);
  }
  /** @param {Record<string, unknown>} node @param {unknown} val @param {string} at */
  function visit(node, val, at) {
    const [type, p] = [String(node.type), at || "$"];
    if (type === "null" && val !== null) return void errors.push(`${p}: must be null`);
    if (type === "boolean" && typeof val !== "boolean") return void errors.push(`${p}: must be boolean`);
    if (type === "string") {
      if (typeof val !== "string") return void errors.push(`${p}: must be string`);
      range(graphemeLength(val), node.minLength, node.maxLength, "grapheme length", p);
    } else if (type === "number" || type === "integer") {
      if (typeof val !== "number" || !Number.isFinite(val) || (type === "integer" && !Number.isInteger(val))) {
        return void errors.push(`${p}: must be ${type}`);
      }
      range(val, node.minimum, node.maximum, "value", p);
    } else if (type === "array") {
      if (!Array.isArray(val)) return void errors.push(`${p}: must be array`);
      range(val.length, node.minItems, node.maxItems, "array length", p);
      if (isPlainObject(node.items)) {
        val.forEach((el, i) => visit(/** @type {Record<string, unknown>} */ (node.items), el, `${at}/${i}`));
      } else val.forEach((el, i) => checkJsonData(el, `${at}/${i}`));
    } else if (type === "object") {
      if (!isPlainObject(val)) return void errors.push(`${p}: must be object`);
      const props = isPlainObject(node.properties) ? node.properties : {};
      for (const rk of Array.isArray(node.required) ? node.required : []) {
        if (!Object.hasOwn(val, rk)) errors.push(`${p}: missing required ${q(rk)}`);
      }
      for (const [k, child] of Object.entries(val)) {
        if (Object.hasOwn(props, k) && isPlainObject(props[k])) {
          visit(/** @type {Record<string, unknown>} */ (props[k]), child, `${at}/${k}`);
        } else if (node.additionalProperties === false) {
          errors.push(`${at}/${k}: additional property ${q(k)} is not allowed`);
        } else checkJsonData(child, `${at}/${k}`);
      }
    }
    if (Array.isArray(node.enum) && !node.enum.some((a) => canonicalJson(a) === canonicalJson(val))) {
      errors.push(`${p}: must match enum`);
    }
  }
  visit(schema, value, "");
  return errors;
}

/** @param {string} role */
export function validateRoleName(role) {
  if (!role || role !== role.trim() || INVALID_ROLE_RE.test(role)) throw new Error(`Invalid role name: ${q(role)}`);
}

/** @param {string} token */
export function splitRoleSelector(token) {
  const t = token.trim();
  const c = t.lastIndexOf(":");
  const s = c > 0 ? t.slice(c + 1) : "";
  return s && THINKING_LEVELS.has(s) ? { role: t.slice(0, c), thinking: s } : { role: t, thinking: undefined };
}

/** @param {string} selector */
export function parseConcreteModelSelector(selector) {
  const t = selector.trim();
  if (!t.includes("/")) return undefined;
  const c = t.lastIndexOf(":");
  const s = c > -1 ? t.slice(c + 1) : "";
  const thinking = s && THINKING_LEVELS.has(s) ? s : undefined;
  const part = thinking ? t.slice(0, c) : t;
  const slash = part.indexOf("/");
  if (slash <= 0 || slash === part.length - 1) return undefined;
  const [provider, id] = [part.slice(0, slash).trim(), part.slice(slash + 1).trim()];
  return provider && id ? { provider, id, model: `${provider}/${id}`, thinking } : undefined;
}

/**
 * Evaluate a declared role token against loaded model-roles state.
 * @param {{ path: string, effective: Map<string, { assignment?: { provider: string, model: string }, malformed?: { value: string } }> }} roles
 * @param {string} token
 * @param {boolean} req
 * @param {string} origin
 * @returns {{ ok: true, provider: string, selector: string } | { ok: false, kind: "inherit" | "refused", severity: "error" | "warning", code: string, message: string }}
 */
export function evaluateModelRole(roles, token, req, origin) {
  /** @param {"inherit" | "refused"} kind @param {"error" | "warning"} severity @param {string} code @param {string} message */
  const bad = (kind, severity, code, message) => ({ ok: /** @type {const} */ (false), kind, severity, code, message });
  if (token.includes("/")) {
    const hint = token.startsWith("pi/") ? ` Write bare ${q(token.slice(3))}.` : "";
    return bad("refused", "error", "PF_MODEL_OPTION_CONFLICT", `${origin} ${q(token)} is not a role name.${hint}`);
  }
  const { role } = splitRoleSelector(token);
  try {
    validateRoleName(role);
  } catch (e) {
    return bad(
      "refused",
      "error",
      "PF_MODEL_OPTION_CONFLICT",
      `${origin}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const eff = roles.effective.get(role);
  if (eff?.malformed) {
    return bad(
      "refused",
      "error",
      "PF_ROLE_MALFORMED_ASSIGNMENT",
      `${origin} ${q(token)} malformed (${q(eff.malformed.value)}).`,
    );
  }
  if (!eff?.assignment) {
    const msg = `${origin} ${q(token)} is ${req ? "required but " : ""}unassigned in ${roles.path}.`;
    return bad(
      req ? "refused" : "inherit",
      req ? "error" : "warning",
      req ? "PF_ROLE_REQUIRED_UNASSIGNED" : "PF_ROLE_OPTIONAL_UNASSIGNED",
      msg,
    );
  }
  return { ok: true, provider: eff.assignment.provider, selector: eff.assignment.model };
}

/** @param {{ effective: Map<string, unknown> }} roles @param {string} sel */
export function legacyNamespacedRoleToken(roles, sel) {
  const t = sel.trim();
  const tok = t.startsWith("pi/") ? t.slice(3).trim() : "";
  return tok && !tok.includes("/") && roles.effective.has(splitRoleSelector(tok).role) ? tok : undefined;
}

const MUTATING_TOOLS = new Set(["bash", "edit", "write", "ast_edit", "resolve"]);

/**
 * Parse `.agents/agents/*.md` YAML frontmatter without external dependencies.
 * @param {string} content
 * @param {"project" | "user"} source
 * @param {string} filePath
 */
export function parseAgentFrontmatter(content, source, filePath) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!m) return { definition: undefined, diagnostics: [{ filePath, message: "missing frontmatter" }] };
  const unq = (/** @type {string} */ s) => (/^["'].*["']$/.test(s) && s[0] === s.at(-1) ? s.slice(1, -1) : s).trim();
  const splitList = (/** @type {string} */ raw) =>
    raw
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(unq)
      .filter(Boolean);
  let [name, description, evidenceMode, sec] = ["", "", "none", ""];
  /** @type {boolean | undefined} */
  let explicitRo;
  /** @type {string[]} */
  const model = [];
  /** @type {string[]} */
  const tools = [];
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (line.length > line.trimStart().length) {
      if (t.startsWith("-") && (sec === "model" || sec === "tools")) {
        const it = unq(t.slice(1).trim());
        if (it) (sec === "model" ? model : tools).push(it);
      } else if (sec === "evidence" && t.startsWith("mode:")) evidenceMode = unq(t.slice(5).trim());
      continue;
    }
    sec = "";
    const kv = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(t);
    if (!kv) continue;
    const [k, raw] = [kv[1], (kv[2] ?? "").trim()];
    if (k === "name") name = unq(raw);
    else if (k === "description") description = unq(raw);
    else if (k === "readOnly" && (raw === "true" || raw === "false")) explicitRo = raw === "true";
    else if (k === "evidence") {
      if (!raw) sec = "evidence";
      else {
        const em = /mode:\s*["']?([A-Za-z0-9_-]+)["']?/.exec(raw);
        if (em?.[1]) evidenceMode = em[1];
      }
    } else if (k === "model") raw ? model.push(...splitList(raw)) : (sec = "model");
    else if (k === "tools" || k === "allowedTools") raw ? tools.push(...splitList(raw)) : (sec = "tools");
  }
  const diagnostics = [
    ...(!name ? [{ filePath, message: "frontmatter.name is required" }] : []),
    ...(!description ? [{ filePath, message: "frontmatter.description is required" }] : []),
  ];
  const readOnly = explicitRo ?? (tools.length > 0 && !tools.some((t) => MUTATING_TOOLS.has(t)));
  return name && description
    ? { definition: { name, description, model, readOnly, evidenceMode, source, filePath }, diagnostics }
    : { definition: undefined, diagnostics };
}

/** @type {Record<string, string>} */
const JS_ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" };

/** Decode a single JavaScript string/identifier escape sequence (e.g. `\n`, `\u{1F600}`, `\x41`).
 * @param {string} seq */
export function decodeJsEscape(seq) {
  const b = seq.slice(1);
  if (JS_ESCAPES[b] !== undefined) return JS_ESCAPES[b];
  const u = /^u\{([0-9a-f]+)\}$/iu.exec(b)?.[1];
  if (u !== undefined) return String.fromCodePoint(Number.parseInt(u, 16));
  const hx = /^(?:u([0-9a-f]{4})|x([0-9a-f]{2}))$/iu.exec(b);
  if (hx) return String.fromCharCode(Number.parseInt(hx[1] ?? hx[2] ?? "0", 16));
  return /^[\n\r\u2028\u2029]+$/.test(b) ? "" : b;
}

/** @typedef {import("@ast-grep/napi").SgNode} SgNode */
const AST_PUNCT = new Set(["{", "}", "[", "]", "(", ")", ",", "comment"]);
const NESTED_PAT = new Set(["formal_parameters", "array_pattern", "object_pattern", "rest_pattern"]);
export const nonPunct = (/** @type {SgNode} */ n) => n.children().filter((c) => !AST_PUNCT.has(String(c.kind())));
export const callArgs = (/** @type {SgNode} */ c) => {
  const a = c.children().find((x) => x.kind() === "arguments");
  return a ? nonPunct(a) : [];
};
export const firstParam = (/** @type {SgNode} */ fn) => {
  const p = fn.field("parameters") ?? fn.field("parameter");
  const raw = !p ? undefined : p.kind() === "formal_parameters" ? nonPunct(p)[0] : p;
  return raw?.kind() === "assignment_pattern" ? (raw.field("left") ?? undefined) : raw;
};

/** @param {SgNode | null | undefined} node */
export function unwrapParens(node) {
  let cur = node ?? undefined;
  while (cur?.kind() === "parenthesized_expression") cur = nonPunct(cur)[0];
  return cur;
}

/** @param {SgNode | null | undefined} n */
export function staticString(n) {
  if (!n || (n.kind() !== "string" && n.kind() !== "template_string")) return undefined;
  let out = "";
  for (const ch of n.children()) {
    const ck = ch.kind();
    if (ck === "string_fragment")
      out += n.kind() === "template_string" ? ch.text().replace(/\r\n?/gu, "\n") : ch.text();
    else if (ck === "escape_sequence") out += decodeJsEscape(ch.text());
    else if (ck === "template_substitution") return undefined;
  }
  return out;
}

/** @param {SgNode | null | undefined} n */
export function staticKey(n) {
  if (!n || n.kind() === "computed_property_name") return undefined;
  if (n.kind() === "string") return staticString(n);
  if (n.kind() === "number") {
    const v = Number(n.text().replaceAll("_", ""));
    return Number.isFinite(v) ? String(v) : undefined;
  }
  return n.text().replace(/\\u(?:\{[0-9a-f]+\}|[0-9a-f]{4})/giu, decodeJsEscape);
}

/** @param {SgNode} m */
export const memberKey = (m) =>
  m.kind() === "pair" ? staticKey(m.field("key")) : m.kind() === "shorthand_property_identifier" ? m.text() : undefined;

/** @param {SgNode | null | undefined} pat @returns {SgNode[]} */
export function patternIds(pat) {
  if (!pat) return [];
  const k = String(pat.kind());
  if (k === "identifier" || k === "shorthand_property_identifier_pattern" || k === "undefined") return [pat];
  if (k === "assignment_pattern" || k === "object_assignment_pattern") return patternIds(pat.field("left"));
  if (k === "pair_pattern") return patternIds(pat.field("value"));
  return NESTED_PAT.has(k) ? pat.children().flatMap(patternIds) : [];
}
