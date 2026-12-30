import type { SgNode } from "@ast-grep/napi";
import {
  ownedStandardDslCall,
  standardBindingOf,
  standardCallArguments,
  type StandardLexicalBinding,
} from "../../source/workflow-source-bindings.js";
import { unwrapParentheses } from "../../source/workflow-source-literals.js";
import { named } from "./annotations.js";

/** A visit counts a pass only for a directly awaited call in the entry's
 * own loop. A branch, callback, enclosing loop or earlier continue can
 * run that call zero or more times per pass. */
export function directRoundCalls(loop: SgNode, entry: SgNode | undefined): number[] {
  const body = loop.field("body");
  if (loop.parent()?.id() !== entry?.field("body")?.id() || body?.kind() !== "statement_block") return [];
  const calls: number[] = [];
  for (const statement of named(body)) {
    if (statement.find({ rule: { kind: "continue_statement" } })) break;
    const [first] = named(statement);
    const expression =
      statement.kind() === "expression_statement"
        ? first
        : statement.kind() === "lexical_declaration"
          ? first?.field("value")
          : undefined;
    if (expression?.kind() !== "await_expression") continue;
    const call = named(expression)[0];
    if (call?.kind() === "call_expression") calls.push(call.id());
  }
  return calls;
}

/** Read only fixed bounds. A const binding alone does not freeze an array. */
export function createIterationReader(root: SgNode, bindings: StandardLexicalBinding[], declarations: SgNode[]) {
  const references = root.findAll({ rule: { kind: "identifier" } });
  function binding(node: SgNode) {
    const match = standardBindingOf(node, bindings);
    return match && match.activationIndex <= node.range().start.index ? match.bindingId : undefined;
  }
  function initializer(node: SgNode) {
    const id = binding(node);
    const decl = declarations.find((d) => d.id() === id);
    if (decl?.parent()?.children()[0]?.kind() !== "const" || decl.field("name")?.kind() !== "identifier") return;
    return decl.field("value");
  }
  function integer(expr: SgNode | null | undefined): number | undefined {
    const node = unwrapParentheses(expr ?? undefined);
    if (!node) return;
    if (node.kind() === "identifier") return integer(initializer(node));
    if (node.kind() === "number") return Number(node.text().replaceAll("_", ""));
    if (node.kind() === "unary_expression" && node.field("operator")?.text() === "-") {
      const n = integer(node.field("argument"));
      if (n !== undefined) return -n;
    }
  }
  function countedLoop(loop: SgNode) {
    const init = loop.field("initializer");
    const decls = init?.children().filter((n) => n.kind() === "variable_declarator");
    const decl = decls?.[0];
    const test = unwrapParentheses(loop.field("condition") ?? undefined);
    const update = loop.field("increment");
    const body = loop.field("body");
    if (
      init?.children()[0]?.kind() !== "let" ||
      decls?.length !== 1 ||
      !decl ||
      decl.field("name")?.kind() !== "identifier" ||
      !test ||
      !update ||
      !body
    )
      return;
    const counter = (node: SgNode | null) => node?.kind() === "identifier" && binding(node) === decl.id();
    if (!counter(test.field("left")) || !counter(update.field("argument") ?? update.field("left"))) return;
    const op = test.field("operator")?.text();
    const stepOp = update.field("operator")?.text();
    const start = integer(decl.field("value")),
      stop = integer(test.field("right"));
    const stride = stepOp === "++" || stepOp === "--" ? 1 : integer(update.field("right"));
    if (
      start === undefined ||
      stop === undefined ||
      stride === undefined ||
      ![start, stop, stride].every(Number.isSafeInteger)
    )
      return;
    if (!op || !["<", "<=", ">", ">="].includes(op) || !stepOp || !["++", "--", "+=", "-="].includes(stepOp)) return;
    const step = stepOp.startsWith("-") ? -stride : stride;
    if (step === 0 || step > 0 !== op.startsWith("<")) return;
    const writes = body.findAll({
      rule: {
        any: ["assignment_expression", "augmented_assignment_expression", "update_expression", "for_in_statement"].map(
          (kind) => ({ kind }),
        ),
      },
    });
    for (const write of writes) {
      const target = write.field("left") ?? write.field("argument");
      if (
        !target ||
        counter(target) ||
        target.findAll({ rule: { kind: "identifier" } }).some(counter) ||
        target
          .findAll({ rule: { kind: "shorthand_property_identifier_pattern" } })
          .some((n) => n.text() === decl.field("name")!.text())
      )
        return;
    }
    const distance = (stop - start) * Math.sign(step) + (op.endsWith("=") ? 1 : 0);
    const count = Math.max(0, Math.ceil(distance / Math.abs(step)));
    if (!Number.isSafeInteger(distance) || !Number.isSafeInteger(start + count * step)) return;
    return { binding: decl.id(), last: start + (count - 1) * step, count };
  }
  function collectionSize(expr: SgNode | null | undefined): number | undefined {
    const node = unwrapParentheses(expr ?? undefined);
    if (!node) return;
    if (node.kind() === "array") {
      const items = node.children().filter((n) => n.isNamed() && n.kind() !== "comment");
      if (items.some((n) => n.kind() === "spread_element")) return;
      const tokens = node.children().filter((n) => n.kind() !== "comment");
      if (tokens.some((n, i) => n.kind() === "," && ["[", ","].includes(String(tokens[i - 1]?.kind())))) return;
      return items.length;
    }
    if (node.kind() === "identifier") {
      const value = initializer(node);
      if (!value) return;
      // Unknown calls or aliases can change the length even without reassigning the binding.
      if (
        references.some(
          (ref) =>
            ref.text() === node.text() &&
            ref.id() !== node.id() &&
            ref.range().start.index >= value.range().end.index &&
            binding(ref) === binding(node),
        )
      )
        return;
      return collectionSize(value);
    }
    if (node.kind() === "await_expression") {
      const call = unwrapParentheses(node.children().find((n) => n.isNamed() && n.kind() !== "comment"));
      if (call?.kind() === "call_expression" && ownedStandardDslCall(root, call) === "parallel") {
        const first = standardCallArguments(call)[0];
        return collectionSize(first) ?? mappedSize(first);
      }
    }
  }
  function mappedSize(expr: SgNode | null | undefined): number | undefined {
    const call = unwrapParentheses(expr ?? undefined);
    const callee = call?.field("function");
    if (
      call?.kind() === "call_expression" &&
      callee?.kind() === "member_expression" &&
      callee.field("property")?.text() === "map"
    )
      return collectionSize(callee.field("object"));
  }
  return { countedLoop, collectionSize, mappedSize };
}
