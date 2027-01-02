/**
 * Zero-execution AST extractor for workflow source files using @ast-grep/napi.
 * Never imports or evaluates user workflow JavaScript.
 */
import { Lang, parse } from "@ast-grep/napi";
import {
  callArgs,
  firstParam,
  memberKey,
  nonPunct,
  patternIds,
  staticKey,
  staticString,
  unwrapParens,
} from "./schema.mjs";

/** @typedef {import("@ast-grep/napi").SgNode} SgNode */
/** @typedef {{ kind: "literal", value: unknown } | { kind: "dynamic", expr: string }} FieldVal */
/** @typedef {{ ok: boolean, fields: Map<string, { val: FieldVal, node: SgNode }>, expr: string }} ObjInfo */
/** @typedef {{ line: number, fields: Record<string, FieldVal>, isDynamic: boolean, expr: string }} LegInfo */
/** @typedef {{ kind: "none" } | { kind: "dynamic", expr: string } | { kind: "keys", keys: string[], dynamicExpr: string }} PromptVars */
/** @typedef {{ name: string, isConst: boolean, dn?: SgNode, isTop: boolean, isTopStrict: boolean, end: number, bid: number }} Binding */
/** @typedef {{ steps: number, max: number, file: { steps: number, max: number } }} StepBudget */
/** @typedef {{ ok: true, value: unknown } | { ok: false, error: string }} SchemaSpec */
/** @typedef {{ parseErrors: Array<{ line: number, column: number, snippet: string }>, meta: ReturnType<typeof extractMeta>, agentCalls: Array<{ line: number, fields: Record<string, FieldVal>, schemaSpec?: SchemaSpec, dynamicExpr: string }>, fusionCalls: Array<{ line: number, mode?: FieldVal, fields: Record<string, FieldVal>, members?: { kind: "literal", items: LegInfo[] } | { kind: "dynamic", expr: string }, judge?: LegInfo, dynamicExpr: string }>, promptFileCalls: Array<{ line: number, path: FieldVal, vars: PromptVars }>, invokeWorkflowCalls: Array<{ line: number, isDynamicArg: boolean, expr: string, fields: Record<string, FieldVal>, dynamicSpread: string }>, workspaceCalls: Array<{ line: number, label?: FieldVal, ref?: FieldVal }>, awaitOperatorCalls: Array<{ line: number }> }} WorkflowAst */

const DSL_METHODS = new Set("agent fusion promptFile invokeWorkflow workflow workspace awaitOperator".split(" "));
const MISSING_DELIMS = new Set([")", "}", "]", "'", '"', "`"]);
const FN_KINDS = ["function_declaration", "function_expression", "arrow_function"];
const BLOCK_KINDS = ["statement_block", "switch_body", "for_statement", "for_in_statement"];

const lineOf = (/** @type {SgNode} */ n) => n.range().start.line + 1;
const toVals = (/** @type {ObjInfo["fields"]} */ m) => Object.fromEntries([...m].map(([k, v]) => [k, v.val]));
const toField = (/** @type {{ ok: true, value: unknown } | { ok: false, expr: string }} */ r) =>
  /** @type {FieldVal} */ (r.ok ? { kind: "literal", value: r.value } : { kind: "dynamic", expr: r.expr });
const isUndef = (/** @type {SgNode | null | undefined} */ n, /** @type {ReturnType<typeof buildLexicalIndex>} */ lex) =>
  Boolean(n && (n.kind() === "undefined" || (n.kind() === "identifier" && n.text() === "undefined")) && !lex.lookup(n));
const hitCap = (/** @type {StepBudget} */ b) => ++b.steps > b.max || ++b.file.steps > b.file.max;
const subBudget = (/** @type {{ steps: number, max: number }} */ file, max = 4000) => ({ steps: 0, max, file });

/** @param {SgNode} root @param {SgNode[]} fns @param {SgNode[]} decls */
function buildLexicalIndex(root, fns, decls) {
  /** @type {Map<number, Binding[]>} */
  const byScope = new Map();
  /** @param {number} sid @param {SgNode[]} ids @param {Omit<Binding, "name" | "bid">} m */
  function add(sid, ids, m) {
    const list = byScope.get(sid) ?? [];
    for (const id of ids) list.push({ name: id.text(), bid: id.id(), ...m });
    byScope.set(sid, list);
  }
  const owner = (/** @type {SgNode} */ n, /** @type {boolean} */ isVar) =>
    n.ancestors().find((a) => (isVar ? FN_KINDS : BLOCK_KINDS).includes(String(a.kind()))) ?? root;
  const plain = { isConst: false, isTop: false, isTopStrict: false, end: 0 };
  for (const fn of fns) {
    add(fn.id(), patternIds(fn.field("parameters") ?? fn.field("parameter")), plain);
    const nm = fn.field("name");
    if (!nm) continue;
    const sc = fn.kind() === "function_expression" ? fn : owner(fn, false);
    add(sc.id(), [nm], { isConst: false, isTop: sc.id() === root.id(), isTopStrict: false, end: 0, dn: fn });
  }
  for (const d of decls) {
    const [p, nm] = [d.parent(), d.field("name")];
    const sc = owner(d, p?.kind() === "variable_declaration");
    const par = p?.parent();
    const isTopStrict = sc.id() === root.id() && par?.id() === root.id();
    const isTop = isTopStrict || (sc.id() === root.id() && par?.kind() === "export_statement");
    const isConst =
      p?.kind() === "lexical_declaration" && p.children()[0]?.text() === "const" && nm?.kind() === "identifier";
    const rec = { isConst, isTop, isTopStrict, end: d.range().end.index, ...(isConst ? { dn: d } : {}) };
    add(sc.id(), patternIds(nm), rec);
  }
  for (const n of root.findAll({ rule: { any: [{ kind: "for_in_statement" }, { kind: "catch_clause" }] } }))
    add(n.id(), patternIds(n.field(n.kind() === "catch_clause" ? "parameter" : "left")), plain);
  const lookup = (/** @type {SgNode} */ n) => {
    for (const a of n.ancestors()) {
      const m = byScope.get(a.id())?.filter((b) => b.name === n.text());
      if (m?.length) return m.length === 1 ? m[0] : undefined;
    }
    return undefined;
  };
  const resolveConst = (/** @type {SgNode} */ n, /** @type {boolean} */ topOnly) => {
    const b = lookup(n);
    if (!b?.isConst || !b.dn || (topOnly && !b.isTop) || (!b.isTop && b.end > n.range().start.index)) return undefined;
    return unwrapParens(b.dn.field("value"));
  };
  return { lookup, resolveConst };
}

/** @param {SgNode | null | undefined} node @param {ReturnType<typeof buildLexicalIndex>} lex @param {"any" | "top" | "strict"} mode @param {Set<number>} seen @param {StepBudget} budget */
function resolveNode(node, lex, mode, seen, budget) {
  let cur = unwrapParens(node);
  const vis = new Set(seen);
  if (mode === "strict") return { node: cur, seen: vis, exhausted: hitCap(budget) };
  for (;;) {
    if (hitCap(budget)) return { node: undefined, seen: vis, exhausted: true };
    while (cur?.kind() === "call_expression") {
      const c = unwrapParens(cur.children().find((x) => x.kind() !== "arguments" && x.kind() !== "comment"));
      const obj = c?.kind() === "member_expression" ? c.field("object") : undefined;
      const args = callArgs(cur);
      const isObj = obj?.kind() === "identifier" && obj.text() === "Object" && !lex.lookup(obj);
      if (!isObj || c?.field("property")?.text() !== "freeze" || args.length !== 1) break;
      cur = unwrapParens(args[0]);
    }
    const isId =
      cur?.kind() === "identifier" || cur?.kind() === "shorthand_property_identifier" || cur?.kind() === "undefined";
    if (!cur || !isId || isUndef(cur, lex) || vis.has(cur.id())) return { node: cur, seen: vis, exhausted: false };
    const next = lex.resolveConst(cur, mode === "top");
    if (!next) return { node: cur, seen: vis, exhausted: false };
    vis.add(cur.id());
    cur = next;
  }
}

/** @param {SgNode | null | undefined} input @param {ReturnType<typeof buildLexicalIndex>} lex @param {"any" | "top" | "strict"} mode @param {Set<number>} seen @param {StepBudget} budget @param {boolean} [top] @returns {ObjInfo} */
function inspectObject(input, lex, mode, seen, budget, top = false) {
  /** @type {ObjInfo["fields"]} */
  const fields = new Map();
  if (hitCap(budget)) return { ok: false, fields, expr: "<expansion limit>" };
  const { node, seen: vis, exhausted } = resolveNode(input, lex, mode, seen, budget);
  if (exhausted) return { ok: false, fields, expr: "<expansion limit>" };
  if (!node || isUndef(node, lex)) return { ok: false, fields, expr: "" };
  if (node.kind() !== "object") return { ok: false, fields, expr: node.text().slice(0, 80) };
  let spreadExpr = "";
  for (const ch of nonPunct(node)) {
    if (!top && (budget.steps > budget.max || budget.file.steps > budget.file.max))
      return { ok: false, fields, expr: "<expansion limit>" };
    const b = top ? subBudget(budget.file) : budget;
    const k = memberKey(ch);
    if (k !== undefined && k !== "__proto__") {
      if (mode === "strict" && (ch.kind() !== "pair" || fields.has(k))) {
        spreadExpr = ch.text().slice(0, 60);
        continue;
      }
      const val = readLiteral(ch.kind() === "pair" ? ch.field("value") : ch, lex, mode, vis, b);
      fields.set(k, { val: toField(val), node: ch });
    } else if (mode !== "strict" && ch.kind() === "spread_element") {
      const arg = ch.children().find((c) => c.kind() !== "..." && c.kind() !== "comment");
      const sp = inspectObject(arg, lex, mode, vis, b, false);
      if (sp.ok) {
        for (const [sk, sv] of sp.fields) fields.set(sk, sv);
        if (sp.expr) spreadExpr = sp.expr;
      } else spreadExpr = ch.text().slice(0, 60);
    } else spreadExpr = ch.text().slice(0, 60);
  }
  return { ok: true, fields, expr: spreadExpr };
}

/** @param {SgNode | null | undefined} input @param {ReturnType<typeof buildLexicalIndex>} lex @param {"any" | "top" | "strict"} mode @param {Set<number>} seen @param {StepBudget} budget @returns {{ ok: true, value: unknown } | { ok: false, expr: string }} */
function readLiteral(input, lex, mode, seen, budget) {
  if (hitCap(budget)) return { ok: false, expr: "<expansion limit>" };
  const { node, seen: vis, exhausted } = resolveNode(input, lex, mode, seen, budget);
  if (exhausted) return { ok: false, expr: "<expansion limit>" };
  if (!node) return { ok: false, expr: "undefined" };
  if (isUndef(node, lex)) return mode === "strict" ? { ok: false, expr: "undefined" } : { ok: true, value: undefined };
  const k = String(node.kind());
  if (k === "identifier" || k === "shorthand_property_identifier") return { ok: false, expr: node.text() };
  const str = staticString(node);
  if (str !== undefined) return { ok: true, value: str };
  if (k === "true" || k === "false" || k === "null")
    return { ok: true, value: k === "true" ? true : k === "false" ? false : null };
  if (k === "number" || k === "unary_expression") {
    const op = k === "unary_expression" ? node.field("operator")?.text() : "+";
    const arg = k === "unary_expression" ? unwrapParens(node.field("argument")) : node;
    const num = (op === "+" || op === "-") && arg?.kind() === "number" ? Number(arg.text().replaceAll("_", "")) : NaN;
    return Number.isFinite(num) ? { ok: true, value: op === "-" ? -num : num } : { ok: false, expr: node.text() };
  }
  if (k === "array") {
    /** @type {unknown[]} */
    const arr = [];
    let gap = true;
    for (const ch of node.children()) {
      if (ch.kind() === "[" || ch.kind() === "]" || ch.kind() === "comment") continue;
      if (ch.kind() === ",") {
        if (gap) return { ok: false, expr: node.text() };
        gap = true;
        continue;
      }
      const el = readLiteral(ch, lex, mode, vis, budget);
      if (!el.ok) return el;
      (arr.push(el.value), (gap = false));
    }
    return { ok: true, value: arr };
  }
  if (k !== "object") return { ok: false, expr: node.text().slice(0, 80) };
  const obj = inspectObject(node, lex, mode, vis, budget);
  if (!obj.ok || obj.expr) return { ok: false, expr: obj.expr || node.text().slice(0, 80) };
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, entry] of obj.fields) {
    if (entry.val.kind !== "literal") return { ok: false, expr: entry.val.expr };
    out[key] = entry.val.value;
  }
  return { ok: true, value: out };
}

/** Resolve literal JSON data or ONE unshadowed top-level literal const (workflow-source-structured.ts:81-101).
 * @param {SgNode | null | undefined} input @param {ReturnType<typeof buildLexicalIndex>} lex @param {StepBudget} budget @param {string} label @returns {SchemaSpec} */
function readSchemaSpec(input, lex, budget, label) {
  let target = unwrapParens(input);
  if (target?.kind() === "identifier") {
    const b = lex.lookup(target);
    if (!b?.isConst || !b.isTopStrict || !b.dn)
      return { ok: false, error: `${label} must be literal JSON or one unshadowed top-level literal const` };
    target = unwrapParens(b.dn.field("value"));
  }
  const lit = readLiteral(target, lex, "strict", new Set(), budget);
  return lit.ok
    ? { ok: true, value: lit.value }
    : { ok: false, error: `${label} must be literal JSON or one top-level literal const (${lit.expr})` };
}

/** @param {SgNode} root @param {SgNode[]} fns @param {SgNode[]} decls @param {SgNode[]} calls @param {ReturnType<typeof buildLexicalIndex>} lex */
function buildDslMatcher(root, fns, decls, calls, lex) {
  /** @type {Set<number>} */
  const receivers = new Set();
  /** @type {Map<number, string>} */
  const methods = new Map();
  const addDestr = (/** @type {SgNode} */ pat) => {
    for (const ch of nonPunct(pat)) {
      if (ch.kind() === "shorthand_property_identifier_pattern" && DSL_METHODS.has(ch.text()))
        methods.set(ch.id(), ch.text());
      else if (ch.kind() === "pair_pattern") {
        const k = staticKey(ch.field("key"));
        const rawV = ch.field("value");
        const v = rawV?.kind() === "assignment_pattern" ? rawV.field("left") : rawV;
        if (k && DSL_METHODS.has(k) && v?.kind() === "identifier") methods.set(v.id(), k);
      }
    }
  };
  const regFn = (/** @type {SgNode | undefined} */ fn) => {
    if (!fn || !FN_KINDS.includes(String(fn.kind()))) return;
    const first = firstParam(fn);
    if (first?.kind() === "identifier") receivers.add(first.id());
    else if (first?.kind() === "object_pattern") addDestr(first);
  };
  for (const fn of fns) {
    const first = firstParam(fn);
    if (first?.kind() === "identifier" && first.text() === "dsl") regFn(fn);
  }
  for (const s of root.children()) {
    if (s.kind() !== "export_statement" || !/^export\s+default\b/u.test(s.text())) continue;
    const expr = s.children().find((c) => FN_KINDS.includes(String(c.kind())) || c.kind() === "identifier");
    const dn = expr?.kind() === "identifier" ? lex.lookup(expr)?.dn : expr;
    regFn(dn ? (FN_KINDS.includes(String(dn.kind())) ? dn : unwrapParens(dn.field("value"))) : undefined);
  }
  const matchDsl = (/** @type {SgNode} */ call) => {
    const c = unwrapParens(call.children().find((x) => x.kind() !== "arguments" && x.kind() !== "comment"));
    if (c?.kind() === "identifier") return methods.get(lex.lookup(c)?.bid ?? -1);
    if (c?.kind() !== "member_expression") return undefined;
    const [obj, prop] = [unwrapParens(c.field("object")), c.field("property")?.text()];
    const ref = obj?.kind() === "identifier" ? lex.lookup(obj) : undefined;
    return ref && prop && DSL_METHODS.has(prop) && receivers.has(ref.bid) ? prop : undefined;
  };
  for (let prev = -1; prev !== receivers.size + methods.size;) {
    prev = receivers.size + methods.size;
    for (const d of decls) {
      const [val, nm] = [unwrapParens(d.field("value")), d.field("name")];
      const bid = val?.kind() === "identifier" ? (lex.lookup(val)?.bid ?? -1) : -1;
      if (nm?.kind() === "object_pattern" && receivers.has(bid)) addDestr(nm);
    }
    for (const c of calls) if (matchDsl(c) === "workflow") regFn(unwrapParens(callArgs(c)[0]));
  }
  return matchDsl;
}

/** @param {SgNode} root @param {ReturnType<typeof buildLexicalIndex>} lex @param {string} source @param {{ steps: number, max: number }} fileBudget */
function extractMeta(root, lex, source, fileBudget) {
  /** @type {{ found: boolean, name?: string, profile?: string, endByte: number, line?: number, inputSchema: { present: boolean, value?: unknown, error?: string, line?: number }, removedFields: Array<{ field: string, line: number }> }} */
  const meta = { found: false, endByte: 0, inputSchema: { present: false }, removedFields: [] };
  let schemaDecls = 0;
  for (const s of root.children()) {
    if (s.kind() !== "export_statement") continue;
    const decl = s.children().find((c) => c.kind() === "lexical_declaration");
    const v = decl?.children().find((c) => c.kind() === "variable_declarator" && c.field("name")?.text() === "meta");
    const obj = unwrapParens(v?.field("value"));
    if (obj?.kind() !== "object") continue;
    meta.found = true;
    meta.line = lineOf(s);
    meta.endByte = Math.max(meta.endByte, Buffer.byteLength(source.slice(0, s.range().end.index), "utf8"));
    const members = nonPunct(obj);
    for (const m of members) {
      const k = memberKey(m);
      if (k === "outputDir") meta.removedFields.push({ field: "outputDir", line: lineOf(m) });
      if (m.kind() === "pair" && (k === "name" || k === "profile")) {
        const lit = readLiteral(m.field("value"), lex, "top", new Set(), subBudget(fileBudget));
        if (lit.ok && typeof lit.value === "string") meta[k] = lit.value;
      }
    }
    const pairs = members.filter((m) => m.kind() === "pair" && staticKey(m.field("key")) === "inputSchema");
    const hasShort = members.some((m) => m.kind() === "shorthand_property_identifier" && m.text() === "inputSchema");
    if (!pairs.length && !hasShort) continue;
    schemaDecls += 1;
    const line = lineOf(pairs[0] ?? obj);
    if (pairs.length !== 1 || members.some((m) => m.kind() !== "pair")) {
      meta.inputSchema = { present: true, error: "meta.inputSchema requires one explicit static declaration", line };
    } else {
      const spec = readSchemaSpec(pairs[0]?.field("value"), lex, subBudget(fileBudget), "meta.inputSchema");
      meta.inputSchema = { present: true, ...(spec.ok ? { value: spec.value } : { error: spec.error }), line };
    }
  }
  if (schemaDecls > 1) {
    const ln = meta.inputSchema.line !== undefined ? { line: meta.inputSchema.line } : {};
    meta.inputSchema = { present: true, error: "meta.inputSchema requires one declaration", ...ln };
  }
  return meta;
}

/** @param {string} source */
export function extractWorkflowAst(source) {
  const root = parse(Lang.JavaScript, source).root();
  const parseErrors = root
    .findAll({ rule: { kind: "ERROR" } })
    .map((e) => ({ line: lineOf(e), column: e.range().start.column + 1, snippet: e.text().slice(0, 80) }));
  for (const st = parseErrors.length ? [] : [root]; st.length;) {
    const cur = st.pop();
    if (cur?.isLeaf() && cur.text() === "" && MISSING_DELIMS.has(String(cur.kind())))
      parseErrors.push({ line: lineOf(cur), column: cur.range().start.column + 1, snippet: `missing ${cur.kind()}` });
    if (cur) for (const ch of cur.children()) st.push(ch);
  }
  const fns = FN_KINDS.flatMap((kind) => root.findAll({ rule: { kind } }));
  const decls = root.findAll({ rule: { kind: "variable_declarator" } });
  const calls = root.findAll({ rule: { kind: "call_expression" } });
  const lex = buildLexicalIndex(root, fns, decls);
  const matchDsl = buildDslMatcher(root, fns, decls, calls, lex);
  const fb = { steps: 0, max: 200_000 };
  const sub = () => subBudget(fb);
  /** @type {WorkflowAst} */
  const out = {
    parseErrors,
    meta: extractMeta(root, lex, source, fb),
    agentCalls: [],
    fusionCalls: [],
    promptFileCalls: [],
    invokeWorkflowCalls: [],
    workspaceCalls: [],
    awaitOperatorCalls: [],
  };
  const readObj = (/** @type {SgNode | null | undefined} */ n) => inspectObject(n, lex, "any", new Set(), sub(), true);
  const readLeg = (/** @type {SgNode | null | undefined} */ n, /** @type {number} */ line) => {
    const o = readObj(n);
    const [fields, expr] = [o.ok ? toVals(o.fields) : {}, o.expr || "undefined"];
    return { line: n ? lineOf(n) : line, fields, isDynamic: !o.ok || Boolean(o.expr), expr };
  };
  const litField = (/** @type {SgNode | undefined} */ n) => toField(readLiteral(n, lex, "any", new Set(), sub()));
  for (const call of calls) {
    const method = matchDsl(call);
    if (!method || method === "workflow") continue;
    const [args, line] = [callArgs(call), lineOf(call)];
    if (method === "agent") {
      const o = readObj(args[1]);
      const sc = o.fields.get("schema");
      const hasSc = sc && !(sc.val.kind === "literal" && sc.val.value === undefined);
      const spec = hasSc
        ? sc.node.kind() === "pair"
          ? readSchemaSpec(sc.node.field("value"), lex, sub(), "agent schema")
          : { ok: /** @type {const} */ (false), error: "agent schema requires an explicit static schema property" }
        : undefined;
      const fields = toVals(o.fields);
      out.agentCalls.push({ line, fields, ...(spec ? { schemaSpec: spec } : {}), dynamicExpr: o.expr });
    } else if (method === "fusion") {
      const o = readObj(args[1]);
      const [mE, jE, mode] = [o.fields.get("members"), o.fields.get("judge"), o.fields.get("mode")?.val];
      let members;
      if (mE) {
        const { node: arr } = resolveNode(mE.node.field("value") ?? mE.node, lex, "any", new Set(), sub());
        const elems = arr?.kind() === "array" ? nonPunct(arr) : undefined;
        const okLit = elems && !elems.some((el) => el.kind() === "spread_element");
        const expr = arr && elems ? arr.text().slice(0, 80) : mE.val.kind === "dynamic" ? mE.val.expr : "members";
        members = okLit
          ? { kind: /** @type {const} */ ("literal"), items: elems.map((el) => readLeg(el, line)) }
          : { kind: /** @type {const} */ ("dynamic"), expr };
      }
      const judge = jE ? readLeg(jE.node.field("value") ?? jE.node, line) : undefined;
      const opt = { ...(mode ? { mode } : {}), ...(members ? { members } : {}), ...(judge ? { judge } : {}) };
      out.fusionCalls.push({ line, fields: toVals(o.fields), ...opt, dynamicExpr: o.expr });
    } else if (method === "promptFile") {
      const v = args[1] ? readObj(args[1]) : undefined;
      /** @type {PromptVars} */
      let vars = { kind: "none" };
      if (v?.ok) vars = { kind: "keys", keys: [...v.fields.keys()], dynamicExpr: v.expr };
      else if (v?.expr) vars = { kind: "dynamic", expr: v.expr };
      out.promptFileCalls.push({ line, path: litField(args[0]), vars });
    } else if (method === "invokeWorkflow") {
      const o = readObj(args[0]);
      const [fields, expr, dynamicSpread] = [toVals(o.fields), o.expr || "undefined", o.ok ? o.expr : ""];
      out.invokeWorkflowCalls.push({ line, isDynamicArg: !o.ok, expr, fields, dynamicSpread });
    } else if (method === "workspace") {
      const [label, ref] = [args[0] ? { label: litField(args[0]) } : {}, args[1] ? { ref: litField(args[1]) } : {}];
      out.workspaceCalls.push({ line, ...label, ...ref });
    } else if (method === "awaitOperator") out.awaitOperatorCalls.push({ line });
  }
  return out;
}
