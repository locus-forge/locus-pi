import { createHash } from "node:crypto";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import {
  callCallee,
  ownedStandardDslCall,
  standardBindingOf,
  standardCallArguments,
  standardLexicalBindings,
} from "../../source/workflow-source-bindings.js";
import { staticObjectKey, staticStringValue, unwrapParentheses } from "../../source/workflow-source-literals.js";
import { workflowArrayMethodProof } from "../../source/workflow-source-structured.js";
import { assessStructuredReplayClosure } from "./source-coverage.js";

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isAgentCall(call: SgNode): boolean {
  const callee = unwrapParentheses(callCallee(call));
  return (callee?.field("property") ?? callee)?.text() === "agent";
}

/** Only direct owners establish that a callback runs in its declaration statement. */
function immediateCallback(root: SgNode, callback: SgNode, provenArrayMethod: (member: SgNode) => boolean): boolean {
  const parent = callback.parent();
  const list = parent?.kind() === "array" ? parent : undefined;
  const args = list ? list.parent() : parent;
  const call = args?.parent();
  if (args?.kind() !== "arguments" || call?.kind() !== "call_expression") return false;
  const method = ownedStandardDslCall(root, call);
  const values = standardCallArguments(call);
  if (list) return method === "parallel" && values[0]?.id() === list.id();
  if (method === "pipeline") return values.slice(1).some((value) => value.id() === callback.id());
  if (values[0]?.id() !== callback.id()) return false;
  const callee = unwrapParentheses(callCallee(call));
  return (
    method === "workflow" ||
    method === "parallel" ||
    (callee?.kind() === "member_expression" && callee.field("property")?.text() === "map" && provenArrayMethod(callee))
  );
}

const deferredContainers: ReadonlySet<string> = new Set([
  "function_declaration",
  "generator_function",
  "generator_function_declaration",
  "method_definition",
  "static_block",
  "class_static_block",
  "class",
  "class_declaration",
]);

// Closure coverage rejects all assignments, including computed member writes.
// Also exclude reflective writes by name even when the owner is shadowed.
function mayReplaceMethod(call: SgNode): boolean {
  const callee = unwrapParentheses(callCallee(call));
  if (callee?.kind() !== "member_expression" && callee?.kind() !== "subscript_expression") return false;
  const owner = unwrapParentheses(callee.field("object") ?? undefined)?.text();
  const method = staticObjectKey(callee.field("property")) ?? staticStringValue(callee.field("index"));
  return (
    (owner === "Object" && (method === "assign" || method === "defineProperty")) ||
    (owner === "Reflect" && (method === "set" || method === "defineProperty"))
  );
}

function children(node: SgNode): SgNode[] {
  return node.children().filter((child) => child.kind() !== "comment");
}

/** Only literal, unique labels can associate a runtime request with one lexical site. */
function agentLabel(call: SgNode): string | undefined {
  const options = unwrapParentheses(standardCallArguments(call)[1]);
  if (options?.kind() !== "object") return;
  const labels = [];
  for (const child of children(options)) {
    if (["{", "}", ","].includes(String(child.kind()))) continue;
    if (child.kind() === "shorthand_property_identifier" && child.text() !== "label") continue;
    const key = staticObjectKey(child.field("key"));
    if (key === undefined) return;
    if (key === "label") labels.push(staticStringValue(unwrapParentheses(child.field("value") ?? undefined)));
  }
  return labels.length === 1 && labels[0]?.trim() ? labels[0] : undefined;
}

/**
 * Fold entry statements in execution order. A compound statement is one conservative
 * unit: its branches, callbacks and loop bodies may execute in a different order
 * from their source positions. Never claim a partial prefix inside that unit.
 */
export function computeWorkflowDataflowPrefixIdentities(source: string): ReadonlyMap<string, string> | undefined {
  try {
    const root = parse(Lang.JavaScript, source).root();
    if (root.find({ rule: { kind: "ERROR" } }) || !assessStructuredReplayClosure(root)) return;
    const bindings = standardLexicalBindings(root, true);
    const declarations = new Map<number, SgNode>();
    const names = new Set<string>();
    let entry: SgNode | undefined;
    let meta: SgNode | undefined;
    for (const statement of children(root)) {
      const exported = statement.kind() === "export_statement";
      const parts = children(statement);
      const node = exported ? parts.find((child) => child.isNamed()) : statement;
      if (!node || node.kind() === "empty_statement") continue;
      if (exported && parts.some((child) => child.kind() === "default")) {
        if (entry) return;
        entry = node;
        continue;
      }
      const fn = node.kind() === "function_declaration";
      if (!fn && (node.kind() !== "lexical_declaration" || children(node)[0]?.text() !== "const")) return;
      for (const declaration of fn
        ? [node]
        : children(node).filter((child) => child.kind() === "variable_declarator")) {
        const name = declaration.field("name");
        if (name?.kind() !== "identifier" || names.has(name.text())) return;
        names.add(name.text());
        if (exported && name.text() === "meta") meta = declaration;
        const value = declaration.field("value");
        // Eager module calls could change shared state before the first entry statement.
        if (
          value &&
          value.kind() !== "arrow_function" &&
          value.kind() !== "function_expression" &&
          value.find({ rule: { any: [{ kind: "call_expression" }, { kind: "new_expression" }] } })
        )
          return;
        declarations.set(declaration.id(), declaration);
      }
    }
    const body = entry?.field("body");
    if (!entry || !body || body.kind() !== "statement_block") return;
    // Local function declarations are hoisted, even across a call written before them.
    for (const local of body.findAll({ rule: { kind: "function_declaration" } })) {
      declarations.set(local.id(), local);
    }

    const memo = new Map<number, string>();
    const visiting = new Set<number>();
    function dependency(node: SgNode): string {
      const cached = memo.get(node.id());
      if (cached) return cached;
      if (visiting.has(node.id())) throw new Error("Cyclic workflow helper dependency");
      visiting.add(node.id());
      const digest = hash(serialize(node));
      visiting.delete(node.id());
      memo.set(node.id(), digest);
      return digest;
    }
    // Keep grammar tokens and literal fragments, including whitespace inside strings.
    function serialize(node: SgNode): unknown {
      const parts = children(node);
      if (parts.length) return [node.kind(), ...parts.map(serialize)];
      const kind = node.kind();
      if (
        (kind === "identifier" || kind === "shorthand_property_identifier") &&
        node.parent()?.field("name")?.id() !== node.id()
      ) {
        const binding = standardBindingOf(node, bindings);
        const definition = binding && declarations.get(binding.bindingId);
        if (definition) return [kind, node.text(), dependency(definition)];
      }
      return [kind, node.text()];
    }
    for (const declaration of declarations.values()) dependency(declaration);
    const schema = meta
      ?.field("value")
      ?.children()
      .find((node) => staticObjectKey(node.field("key")) === "inputSchema");
    const inputSchemaHash = schema && hash(serialize(schema));
    let prefix = hash([
      inputSchemaHash,
      children(entry)
        .filter((child) => child.id() !== body.id())
        .map(serialize),
    ]);
    const provenArrayMethod = workflowArrayMethodProof(root, entry, bindings);
    const identities = new Map<string, string>();
    for (const statement of children(body)) {
      if (!statement.isNamed() || statement.kind() === "function_declaration") continue;
      const prior = prefix;
      prefix = hash([prior, serialize(statement)]);
      for (const call of statement.findAll({ rule: { kind: "call_expression" } })) {
        if (!isAgentCall(call)) continue;
        if (ownedStandardDslCall(root, call) !== "agent") return;
        // A stored callback may run after later statements. Its declaration position
        // cannot prove the execution prefix. Inline group callbacks share their group.
        for (const ancestor of call.ancestors()) {
          if (deferredContainers.has(String(ancestor.kind()))) return;
          if (ancestor.id() === statement.id()) break;
          if (
            ["function_expression", "arrow_function"].includes(String(ancestor.kind())) &&
            !immediateCallback(root, ancestor, provenArrayMethod)
          )
            return;
        }
        const label = agentLabel(call);
        if (!label || identities.has(label)) return;
        identities.set(label, hash([prefix, serialize(call)]));
      }
    }
    // A local function or parameter default can hide a call outside the statement walk.
    const calls = root.findAll({ rule: { kind: "call_expression" } });
    if (calls.some(mayReplaceMethod)) return;
    return calls.filter(isAgentCall).length === identities.size ? identities : undefined;
  } catch {
    // Analysis failure prevents edited replay, never fresh execution.
    return undefined;
  }
}
