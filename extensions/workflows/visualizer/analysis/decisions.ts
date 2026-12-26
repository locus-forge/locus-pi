import { isWorkflowResultExplicitFailure } from "../../runtime/workflow-outcome.js";
import type { SgNode } from "@ast-grep/napi";
import { standardBindingOf, type StandardLexicalBinding } from "../../source/workflow-source-bindings.js";
import { staticObjectKey, unwrapParentheses } from "../../source/workflow-source-literals.js";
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
  // An enum cannot be treated as exhaustive after the result object escapes
  // to an unknown caller or is mutated via an alias.
  function readOnly(decl: SgNode): boolean {
    const name = decl.field("name");
    if (name?.kind() !== "identifier") return false;
    const refs = decl
      .getRoot()
      .root()
      .findAll({ rule: { kind: "identifier" } });
    return refs.every((ref) => {
      if (ref.text() !== name.text() || declaration(ref)?.id() !== decl.id()) return true;
      let access = ref;
      while (access.parent()?.kind() === "member_expression" && access.parent()?.field("object")?.id() === access.id())
        access = access.parent()!;
      const parent = access.parent();
      if (parent?.kind() === "variable_declarator" && parent.parent()?.children()[0]?.kind() === "const")
        return readOnly(parent);
      if (access === ref) return false;
      return [
        "binary_expression",
        "switch_statement",
        "parenthesized_expression",
        "template_substitution",
        "return_statement",
      ].includes(String(parent?.kind()));
    });
  }
  function subject(expr: SgNode | null | undefined, fields: string[] = []): DecisionSubject | undefined {
    const node = unwrap(expr);
    if (!node) return;
    if (node.kind() === "identifier") {
      const decl = declaration(node);
      if (decl?.parent()?.children()[0]?.kind() !== "const" || (fields.length && !readOnly(decl))) return;
      return subject(decl.field("value"), fields);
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
  return { subject, condition };
}

export function failedResult(result: SgNode, literal: (node: SgNode, keepExpression?: boolean) => unknown) {
  if (result.kind() !== "object") return isWorkflowResultExplicitFailure(literal(result));
  const keys = ["status", "ok", "partial"];
  let flags: Record<string, unknown> = {};
  // Later properties can override a failure signal. Preserve known fields
  // across literal spreads, and discard assumptions across unknown spreads.
  function apply(object: SgNode) {
    for (const item of object.children().filter((n) => n.isNamed() && n.kind() !== "comment")) {
      if (item.kind() === "spread_element") {
        const source = unwrap(item.children().find((n) => n.isNamed() && n.kind() !== "comment"));
        if (source?.kind() === "object") apply(source);
        else {
          const value = source && literal(source, false);
          if (value && typeof value === "object") {
            for (const key of keys) if (Object.hasOwn(value, key)) flags[key] = (value as Record<string, unknown>)[key];
          } else if (value === undefined) flags = {};
        }
        continue;
      }
      const shorthand = item.kind() === "shorthand_property_identifier";
      const key = shorthand ? item.text() : staticObjectKey(item.field("key"));
      if (key === undefined) {
        flags = {};
        continue;
      }
      const value = shorthand ? item : item.field("value");
      if (keys.includes(key)) flags[key] = value ? literal(value) : undefined;
    }
  }
  apply(result);
  return isWorkflowResultExplicitFailure(flags);
}
