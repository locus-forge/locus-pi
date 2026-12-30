import type { SgNode } from "@ast-grep/napi";
import { staticObjectKey } from "../../source/workflow-source-literals.js";
import { structuredRouteValues } from "../../source/workflow-source-structured.js";
import type { WorkflowJSONSchema } from "../../runtime/structured-results/schema.js";
export function named(node: SgNode) {
  return node.children().filter((n) => n.isNamed() && n.kind() !== "comment");
}
export function property(obj: SgNode | undefined, key: string) {
  for (const item of obj?.children().reverse() ?? []) {
    if (item.kind() === "shorthand_property_identifier" && item.text() === key) return item;
    if (item.kind() === "spread_element") return;
    if (item.kind() !== "pair") continue;
    const k = staticObjectKey(item.field("key"));
    if (k === undefined) return;
    if (k === key) return item.field("value") ?? undefined;
  }
}
export function schemaRoutes(schema: WorkflowJSONSchema, prefix = ""): string[] {
  const values = structuredRouteValues(schema);
  if (values) return values.map((v) => prefix + String(v));
  return Object.entries(schema.properties ?? {}).flatMap(([name, child]) =>
    schemaRoutes(child as WorkflowJSONSchema, prefix + name + " = "),
  );
}

function cleanCommentText(raw: string): string {
  return raw
    .replace(/^\/\*\*?|\*\/$/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*(?:\/\/|\*)\s?/u, "").trim())
    .filter((line) => line && !/^(?:eslint-|prettier-|@?ts-)/iu.test(line))
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}
export function extractLeadingComment(node: SgNode): string | undefined {
  let stmt: SgNode = node;
  while (stmt) {
    const parent: SgNode | null = stmt.parent();
    if (!parent) break;
    const pk = String(parent.kind());
    if (
      pk === "await_expression" ||
      pk === "parenthesized_expression" ||
      pk === "variable_declarator" ||
      pk === "assignment_expression" ||
      pk === "lexical_declaration" ||
      pk === "variable_declaration" ||
      pk === "expression_statement" ||
      pk === "return_statement"
    ) {
      stmt = parent;
      continue;
    }
    break;
  }
  const parts: string[] = [];
  let expectedLine = stmt.range().start.line;
  let cur: SgNode | null = stmt.prev();
  while (cur && cur.kind() === "comment") {
    const endLine = cur.range().end.line;
    if (expectedLine - endLine > 1) break;
    const cleaned = cleanCommentText(cur.text());
    if (cleaned) parts.unshift(cleaned);
    expectedLine = cur.range().start.line;
    cur = cur.prev();
  }
  const joined = parts.join(" ").trim();
  return joined ? joined.slice(0, 160) : undefined;
}

export function extractOutputVar(callNode: SgNode): string | undefined {
  let cur: SgNode | null = callNode;
  while (cur) {
    const parent: SgNode | null = cur.parent();
    if (!parent) return undefined;
    const pk = String(parent.kind());
    if (pk === "await_expression" || pk === "parenthesized_expression") {
      cur = parent;
      continue;
    }
    if (pk === "variable_declarator" && parent.field("value")?.id() === cur.id()) {
      const name = parent.field("name")?.text().replace(/\s+/gu, " ").trim();
      return name ? name.slice(0, 60) : undefined;
    }
    if (pk === "assignment_expression" && parent.field("right")?.id() === cur.id()) {
      const left = parent.field("left")?.text().replace(/\s+/gu, " ").trim();
      return left ? left.slice(0, 60) : undefined;
    }
    return undefined;
  }
  return undefined;
}
export function extractInputRefs(expr: SgNode | undefined): string[] | undefined {
  if (!expr) return undefined;
  const refs: string[] = [];
  const push = (raw: string | undefined) => {
    const text = raw?.replace(/\s+/gu, " ").trim();
    if (!text || text.length > 56 || refs.includes(text)) return;
    refs.push(text);
  };
  const kind = String(expr.kind());
  if (kind === "template_string") {
    for (const sub of expr.findAll({ rule: { kind: "template_substitution" } })) {
      const inner = sub
        .text()
        .replace(/^\$\{|\}$/gu, "")
        .trim();
      push(inner);
      if (refs.length >= 8) break;
    }
  } else if (kind === "identifier" || kind === "member_expression") {
    push(expr.text());
  } else if (kind === "object") {
    for (const child of named(expr)) {
      if (child.kind() === "pair") {
        const key = staticObjectKey(child.field("key"));
        const val = child.field("value")?.text().replace(/\s+/gu, " ").trim();
        push(key && val && val !== key ? `${key}: ${val}` : (key ?? val));
      } else if (child.kind() === "shorthand_property_identifier") {
        push(child.text());
      }
      if (refs.length >= 8) break;
    }
  }
  return refs.length ? refs : undefined;
}

export function loopHeader(loop: SgNode, body: SgNode | null) {
  return loop
    .children()
    .filter((c) => c.id() !== body?.id())
    .map((c) => c.text())
    .join(" ");
}
