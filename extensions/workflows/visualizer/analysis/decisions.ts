import { isWorkflowResultExplicitFailure } from "../../runtime/outcome/disposition.js";
import type { SgNode } from "@ast-grep/napi";
import {
  ownedStandardDslCall,
  standardBindingOf,
  standardCallArguments,
  type StandardLexicalBinding,
} from "../../source/workflow-source-bindings.js";
import {
  parentOutsideParentheses,
  readWorkflowLiteralData,
  staticObjectKey,
  unwrapParentheses,
} from "../../source/workflow-source-literals.js";
import type { WorkflowJSONSchema } from "../../runtime/structured-results/schema.js";
import { structuredRequiredField, structuredLiteralValue } from "../../source/workflow-source-structured.js";
import type { GraphNode } from "../graph.js";

export interface DecisionSubject {
  agentId: string;
  values: string[];
  literals?: unknown[];
  field?: string;
}
export type Decision = { subject: DecisionSubject; yes: string[] } | { round: true; labels: [string, string] };
const unwrap = (expr: SgNode | null | undefined) => unwrapParentheses(expr ?? undefined);

// Reusing the same list as a DSL option does not expose it to an arbitrary caller.
function isReadOnlyOption(ref: SgNode) {
  const pair = parentOutsideParentheses(ref);
  const shorthand = ref.kind() === "shorthand_property_identifier";
  if (!shorthand && pair?.kind() !== "pair") return false;
  const key = shorthand ? ref.text() : staticObjectKey(pair?.field("key"));
  const obj = shorthand ? pair : pair?.parent();
  const call = obj?.parent()?.parent();
  if (obj?.kind() !== "object" || call?.kind() !== "call_expression") return false;
  const method = ownedStandardDslCall(ref.getRoot().root(), call);
  const args = standardCallArguments(call);
  if (method === "invokeWorkflow") return key === "keys" && args[0]?.id() === obj.id();
  return method === "agent" && (key === "choice" || key === "schema") && args[1]?.id() === obj.id();
}

export function createDecisionReader(
  bindings: StandardLexicalBinding[],
  declarations: SgNode[],
  agents: Map<number, GraphNode>,
  lastRounds: Map<number, number>,
) {
  function declaration(ref: SgNode) {
    const b = standardBindingOf(ref, bindings);
    if (!b || b.activationIndex > ref.range().start.index) return;
    const decl = declarations.find((d) => d.id() === b.bindingId);
    return decl?.field("name")?.kind() === "identifier" ? decl : undefined;
  }
  // A const binding does not freeze its value. Only trust a container at
  // the inspected use if no other reference (including aliases) can change it.
  let references: SgNode[] | undefined;
  function readOnly(decl: SgNode, use?: number): boolean {
    const name = decl.field("name");
    if (name?.kind() !== "identifier") return false;
    references ??= decl
      .getRoot()
      .root()
      .findAll({
        rule: { any: [{ kind: "identifier" }, { kind: "shorthand_property_identifier" }] },
      });
    return references.every((ref) => {
      if (ref.id() === use || ref.text() !== name.text() || declaration(ref)?.id() !== decl.id()) return true;
      if (isReadOnlyOption(ref)) return true;
      let access = ref;
      let parent = access.parent();
      while (
        parent?.kind() === "parenthesized_expression" ||
        (parent?.kind() === "member_expression" && parent.field("object")?.id() === access.id())
      ) {
        access = parent;
        parent = access.parent();
      }
      if (parent?.kind() === "variable_declarator" && parent.parent()?.children()[0]?.kind() === "const")
        return readOnly(parent, use);
      // Copying a literal result into another object cannot write its top-level flags.
      // Parentheses alone do not turn the container into a field read.
      if (unwrap(access)?.id() === ref.id())
        return use !== undefined && parent?.kind() === "spread_element" && parent.parent()?.kind() === "object";
      return ["binary_expression", "switch_statement", "template_substitution", "return_statement"].includes(
        String(parent?.kind()),
      );
    });
  }
  function literal(node: SgNode, keepExpression = true): unknown {
    function resolve(ref: SgNode) {
      const decl = declaration(ref);
      if (decl?.parent()?.children()[0]?.kind() !== "const") return;
      const init = unwrap(decl.field("value"));
      if ((init?.kind() === "array" || init?.kind() === "object") && !readOnly(decl, node.id())) return;
      return init;
    }
    try {
      return readWorkflowLiteralData(node.kind() === "shorthand_property_identifier" ? resolve(node) : node, resolve);
    } catch {
      return keepExpression ? node.text() : undefined;
    }
  }
  function subject(expr: SgNode | null | undefined, fields: string[] = []): DecisionSubject | undefined {
    const node = unwrap(expr);
    if (!node) return;
    if (node.kind() === "identifier") {
      const decl = declaration(node);
      if (decl?.parent()?.children()[0]?.kind() !== "const") return;
      const route = subject(decl.field("value"), fields);
      if (fields.length && route?.field && !readOnly(decl)) return;
      return route;
    }
    if (node.kind() === "member_expression") {
      const key = node.field("property");
      if (key?.kind() === "property_identifier") return subject(node.field("object"), [key.text(), ...fields]);
      return;
    }
    if (node.kind() !== "await_expression") return;
    const call = unwrap(node.children().find((n) => n.isNamed() && n.kind() !== "comment"));
    const agent = call && agents.get(call.id());
    if (!agent) return;
    // A frozen decision record exposes the same route as a plain choice, even when forwarded whole.
    if (agent.options?.result === "decision") {
      if (fields.length !== 1 || fields[0] !== "decision") return;
      fields = [];
    }
    let schema = agent.options?.schema as WorkflowJSONSchema | undefined;
    for (const key of fields) {
      if (!schema) return;
      schema = structuredRequiredField(schema, key);
    }
    const literals = fields.length ? schema?.enum : (agent.options?.choice ?? schema?.enum);
    if (!Array.isArray(literals) || !literals.length) return;
    const values = literals.map(String);
    if (new Set(values).size !== values.length) return;
    return {
      agentId: agent.id,
      values,
      ...(literals.every((v) => typeof v === "string") ? {} : { literals }),
      ...(fields.length ? { field: JSON.stringify(fields) } : {}),
    };
  }
  function condition(expr: SgNode | null | undefined): Decision | undefined {
    const test = unwrap(expr);
    if (test?.kind() !== "binary_expression") return;
    const op = test.field("operator")?.text();
    let left = unwrap(test.field("left")),
      right = unwrap(test.field("right"));
    if (op === "||" || op === "&&") {
      const a = condition(left),
        b = condition(right);
      if (
        a &&
        b &&
        "subject" in a &&
        "subject" in b &&
        a.subject.agentId === b.subject.agentId &&
        a.subject.field === b.subject.field
      ) {
        const yes = a.subject.values.filter((v) =>
          op === "||" ? a.yes.includes(v) || b.yes.includes(v) : a.yes.includes(v) && b.yes.includes(v),
        );
        return { subject: a.subject, yes };
      }
      return;
    }
    if (op !== "===" && op !== "!==") return;
    if (
      left &&
      ["string", "template_string", "number", "true", "false", "null", "unary_expression"].includes(String(left.kind()))
    )
      [left, right] = [right, left];
    if (!left || !right) return;
    if (left.kind() === "identifier" && right.kind() === "number") {
      const decl = declaration(left);
      if (decl && lastRounds.get(decl.id()) === Number(right.text()))
        return {
          round: true,
          labels: op === "===" ? ["limit reached", "another round"] : ["another round", "limit reached"],
        };
    }
    const key = subject(left);
    const match = structuredLiteralValue(right);
    if (!match || !key || !(key.literals ?? key.values).includes(match.value)) return;
    return { subject: key, yes: key.values.filter((v) => (v === String(match.value)) === (op === "===")) };
  }
  return { subject, condition, literal };
}

export function resultFacts(
  result: SgNode,
  literal: (node: SgNode, keepExpression?: boolean) => unknown,
): Pick<GraphNode, "failedResult" | "returnInfo"> {
  const keys = ["status", "ok", "partial", "reason", "summary"];
  let fields: Record<string, unknown> = {};
  let expressions: Record<string, string> = {};
  // A dynamic expression is useful as a label but cannot prove a failure.
  function set(key: string, value: unknown, source?: SgNode) {
    fields[key] = value;
    if (value === undefined && source) expressions[key] = source.text();
    else delete expressions[key];
  }
  function clear() {
    fields = {};
    expressions = {};
  }
  function resultKey(item: SgNode) {
    if (item.kind() === "shorthand_property_identifier") return item.text();
    const key = item.field("key");
    if (key?.kind() !== "computed_property_name") return staticObjectKey(key);
    const expression = key.children().find((n) => n.isNamed() && n.kind() !== "comment");
    const value = expression && literal(expression, false);
    return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
  }
  // Later properties override earlier ones. An unknown spread or computed
  // property invalidates both the classification and its display labels.
  function apply(object: SgNode) {
    if (object.kind() !== "object") {
      const value = literal(object, false);
      if (value === undefined) clear();
      else if (value && typeof value === "object") {
        for (const key of keys) if (Object.hasOwn(value, key)) set(key, (value as Record<string, unknown>)[key]);
      }
      return;
    }
    for (const item of object.children().filter((n) => n.isNamed() && n.kind() !== "comment")) {
      if (item.kind() === "spread_element") {
        const source = unwrap(item.children().find((n) => n.isNamed() && n.kind() !== "comment"));
        if (source) apply(source);
        else clear();
        continue;
      }
      const shorthand = item.kind() === "shorthand_property_identifier";
      const key = resultKey(item);
      if (key === undefined) {
        clear();
        continue;
      }
      const value = shorthand ? item : item.field("value");
      if (keys.includes(key)) set(key, value ? literal(value, false) : undefined, value ?? undefined);
    }
  }
  apply(result);
  const status = typeof fields.status === "string" ? fields.status : expressions.status;
  const summary = typeof fields.summary === "string" ? fields.summary : undefined;
  const reason = (typeof fields.reason === "string" ? fields.reason : expressions.reason) || summary;
  const info = {
    ...(typeof fields.ok === "boolean" ? { ok: fields.ok } : {}),
    ...(status ? { status } : {}),
    ...(reason ? { reason } : expressions.summary ? { summaryRef: expressions.summary } : {}),
  };
  return {
    ...(isWorkflowResultExplicitFailure(fields) ? { failedResult: true } : {}),
    ...(Object.keys(info).length ? { returnInfo: info } : {}),
  };
}
