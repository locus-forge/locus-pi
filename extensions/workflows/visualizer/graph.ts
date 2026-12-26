import { readFileSync } from "node:fs";
import path from "node:path";
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { staticWorkflowMeta } from "../catalog/workflow-meta.js";
import { preflightWorkflowCommandTarget } from "../launch/launch-guard.js";
import {
  assertResolvedWorkflowTargetBinding,
  listWorkflowDefinitions,
  resolveOwnedWorkflowChild,
  WORKFLOW_ENTRY_SUFFIX,
  type ResolvedWorkflowTarget,
} from "../runtime/workflow-discovery.js";
import {
  ownedStandardDslCall,
  standardCallArguments,
  standardBindingOf,
  standardLexicalBindings,
} from "../source/workflow-source-bindings.js";
import {
  exportedMetaObject,
  staticObjectKey,
  staticStringValue,
  readWorkflowLiteralData,
  unwrapParentheses,
} from "../source/workflow-source-literals.js";
import {
  standardStructuredDeclarations,
  structuredLiteralValue,
  structuredRouteValues,
} from "../source/workflow-source-structured.js";
import type { WorkflowJSONSchema } from "../runtime/structured-results/schema.js";

import { failedResult, createDecisionReader, type Decision, type DecisionSubject } from "./analysis/decisions.js";
import { createIterationReader } from "./analysis/iterations.js";

export interface WorkflowGraph {
  meta: ReturnType<typeof staticWorkflowMeta> & { name: string; identityCoverage?: string };
  nodes: GraphNode[];
  warnings: string[];
}
export interface GraphNode {
  id: string;
  kind:
    | "phase"
    | "agent"
    | "parallel"
    | "pipeline"
    | "workflow"
    | "invokeWorkflow"
    | "awaitOperator"
    | "if"
    | "switch"
    | "loop"
    | "return"
    | "throw"
    | "break"
    | "continue"
    | "helpers"
    | "route"
    | "publishArtifact"
    | "publishPrimaryArtifact";
  title: string;
  line: number;
  endLine: number;
  lanes: GraphNode[][];
  label?: string;
  prompt?: string;
  child?: string;
  key?: string;
  badge?: string;
  options?: Record<string, unknown>;
  routes?: string[];
  decision?: Decision;
  // A leading lane of tests precedes the selectable arms. Its nodes have
  // explicit true/false destinations so a short circuit cannot rejoin early.
  guarded?: boolean;
  targets?: [string, string];
  subject?: DecisionSubject;
  caseValue?: string;
  caseKind?: "default" | "unmatched" | "case";
  failedResult?: boolean;
  status?: string;
  evidenceRunId?: string;
}

export function flattenGraph(nodes: GraphNode[]): GraphNode[] {
  return nodes.flatMap((node) => [node, ...node.lanes.flatMap(flattenGraph)]);
}

function named(node: SgNode) {
  return node.children().filter((n) => n.isNamed() && n.kind() !== "comment");
}
function property(obj: SgNode | undefined, key: string) {
  for (const item of obj?.children().reverse() ?? []) {
    if (item.kind() === "shorthand_property_identifier" && item.text() === key) return item;
    if (item.kind() === "spread_element") return;
    if (item.kind() !== "pair") continue;
    const k = staticObjectKey(item.field("key"));
    if (k === undefined) return;
    if (k === key) return item.field("value") ?? undefined;
  }
}
function schemaRoutes(schema: WorkflowJSONSchema, prefix = ""): string[] {
  const values = structuredRouteValues(schema);
  if (values) return values.map((v) => prefix + String(v));
  return Object.entries(schema.properties ?? {}).flatMap(([name, child]) =>
    schemaRoutes(child as WorkflowJSONSchema, prefix + name + " = "),
  );
}

export function extractWorkflowGraph(source: string, ref: string, depth: 0 | 1 = 0, prefix = "root"): WorkflowGraph {
  const root = parse(Lang.JavaScript, source).root();
  const exports = named(root).filter((n) => n.kind() === "export_statement");
  const metadata = exports.map(exportedMetaObject).find(Boolean);
  const coverage = staticStringValue(property(metadata, "identityCoverage"));
  const meta = {
    ...staticWorkflowMeta(source),
    name: staticStringValue(property(metadata, "name")) ?? ref,
    ...(coverage ? { identityCoverage: coverage } : {}),
  };
  const entry = exports.find((n) => n.children().some((c) => c.kind() === "default"));
  const fn =
    entry &&
    named(entry).find((n) =>
      ["function_declaration", "function_expression", "arrow_function"].includes(String(n.kind())),
    );
  const warnings: string[] = [];
  if (coverage === "entry-only") warnings.push("Partial import coverage · entry-only");
  if (!fn) warnings.push("No inline workflow entry found");
  const schemas = standardStructuredDeclarations(root, fn, {
    add(message) {
      warnings.push(message);
    },
  }).calls;
  const bindings = standardLexicalBindings(root, true);
  const declarations = root.findAll({ rule: { kind: "variable_declarator" } });
  const agents = new Map<number, GraphNode>();
  const lastRounds = new Map<number, number>();
  const decisions = createDecisionReader(bindings, declarations, agents, lastRounds);
  const iterations = createIterationReader(root, bindings, declarations);
  function literal(node: SgNode, keepExpression = true): unknown {
    try {
      const resolve = (identifier: SgNode) => {
        const id = standardBindingOf(identifier, bindings)?.bindingId;
        const declaration = declarations.find((d) => d.id() === id);
        return declaration?.parent()?.children()[0]?.text() === "const"
          ? (declaration.field("value") ?? undefined)
          : undefined;
      };
      return readWorkflowLiteralData(node.kind() === "shorthand_property_identifier" ? resolve(node) : node, resolve);
    } catch {
      return keepExpression ? node.text() : undefined;
    }
  }
  function make(n: SgNode, kind: GraphNode["kind"], title: string, lanes: GraphNode[][] = []): GraphNode {
    const { start, end } = n.range();
    return { id: `${prefix}-${start.index}-${kind}`, kind, title, line: start.line + 1, endLine: end.line + 1, lanes };
  }
  function call(n: SgNode): GraphNode | undefined {
    const kind = ownedStandardDslCall(root, n);
    if (
      !kind ||
      ![
        "phase",
        "agent",
        "parallel",
        "pipeline",
        "workflow",
        "invokeWorkflow",
        "awaitOperator",
        "publishArtifact",
        "publishPrimaryArtifact",
      ].includes(kind)
    )
      return;
    const args = standardCallArguments(n);
    const first = args[0];
    const obj = kind === "invokeWorkflow" ? first : args.at(-1)?.kind() === "object" ? args.at(-1) : undefined;
    const options: Record<string, unknown> = {};
    for (const key of [
      "modelRole",
      "requireModelRole",
      "model",
      "thinking",
      "choice",
      "schema",
      "attempts",
      "artifact",
      "keys",
      "concurrency",
      "key",
      "agent",
      "result",
    ]) {
      const value = property(obj, key);
      if (value) options[key] = literal(value);
    }
    const label = staticStringValue(property(obj, "label"));
    const title = property(obj, "title");
    const node = make(n, kind as GraphNode["kind"], staticStringValue(title) ?? title?.text() ?? label ?? kind);
    if (label !== undefined) node.label = label;
    if (Object.keys(options).length) node.options = options;
    if (kind === "agent") {
      agents.set(n.id(), node);
      node.prompt = first?.text() ?? "";
      const schema = schemas.get(n.id());
      if (schema) {
        options.schema = schema;
        node.routes = schemaRoutes(schema);
      }
      if (Array.isArray(options.choice)) {
        node.routes = options.choice.map(String);
        node.lanes = node.routes.map((route, i) => [{ ...make(n, "route", route), id: node.id + "-choice-" + i }]);
      }
    } else if (kind === "workflow") {
      node.lanes = [walk(first)];
    } else if (kind === "invokeWorkflow") {
      const child = staticStringValue(property(first, "child"));
      const key = staticStringValue(property(first, "key"));
      if (child) node.child = child;
      if (key) node.key = key;
      node.title = child ?? property(first, "child")?.text() ?? "Saved workflow";
      if (depth === 1) node.badge = "unsupported (depth > 1)";
      else if (!child) node.badge = "Dynamic child";
    } else if (kind === "parallel" || kind === "pipeline") {
      if (kind === "parallel" && first?.kind() !== "array") {
        const size = iterations.mappedSize(first);
        node.options = { ...options, mapped: true, ...(size !== undefined ? { count: size } : {}) };
      }
      if (kind === "pipeline") {
        const size = iterations.collectionSize(first);
        if (size !== undefined) node.options = { ...options, count: size };
      }
      const branches =
        kind === "pipeline" ? args.slice(1) : first?.kind() === "array" ? named(first) : first ? [first] : [];
      node.lanes = branches.map((branch, i) => {
        const lane = walk(branch);
        const key = Array.isArray(options.keys) ? options.keys[i] : undefined;
        if (key !== undefined || !lane.length) lane.unshift(make(branch, "route", String(key ?? branch.text())));
        return lane;
      });
    } else node.title = staticStringValue(first) ?? first?.text() ?? kind;
    return node;
  }
  function branch(n: SgNode, test: SgNode | null, yes: GraphNode[], no: GraphNode[]) {
    const step = make(
      n,
      "if",
      test?.text() ?? "Condition",
      [yes, no].map((steps, i) => [
        { ...make(n, "route", i ? "No" : "Yes"), id: prefix + "-" + n.range().start.index + "-arm-" + i },
        ...steps,
      ]),
    );
    if (n.kind() === "binary_expression") {
      step.id += "-" + n.range().end.index;
      step.lanes.forEach(([route], index) => (route!.id = step.id + "-arm-" + index));
    }
    const decision = decisions.condition(test);
    if (decision) step.decision = decision;
    return step;
  }
  function conditional(n: SgNode, test: SgNode | null, yes: GraphNode[], no: GraphNode[]): GraphNode[] {
    const expr = unwrapParentheses(test ?? undefined);
    if (!expr || !logical(expr) || decisions.condition(expr)) return [...walk(test), branch(n, test, yes, no)];
    const left = expr.field("left");
    if (!no.length && expr.field("operator")?.text() === "&&" && decisions.condition(left))
      return [branch(n, left, conditional(expr, expr.field("right"), yes, []), [])];
    const step = branch(n, test, yes, no);
    const checks: GraphNode[] = [];
    function collect(part: SgNode, t: string, f: string): string {
      const value = unwrapParentheses(part)!;
      if (logical(value) && !decisions.condition(value)) {
        const rhs = collect(value.field("right")!, t, f);
        return value.field("operator")?.text() === "&&"
          ? collect(value.field("left")!, rhs, f)
          : collect(value.field("left")!, t, rhs);
      }
      const check = make(value, "if", value.text(), [walk(value)]);
      check.id += "-test";
      check.targets = [t, f];
      const decision = decisions.condition(value);
      if (decision) check.decision = decision;
      checks.unshift(check);
      return check.id;
    }
    collect(expr, step.lanes[0]![0]!.id, step.lanes[1]![0]!.id);
    step.guarded = true;
    step.lanes.unshift(checks);
    return [step];
  }
  function logical(n: SgNode) {
    const op = n.field("operator")?.text();
    return n.kind() === "binary_expression" && (op === "&&" || op === "||");
  }
  function returned(n: SgNode, expr: SgNode | undefined): GraphNode[] {
    const result = unwrapParentheses(expr);
    if (result?.kind() === "ternary_expression") {
      const arm = (key: string) => {
        const value = result.field(key)!;
        return returned(value, value);
      };
      return conditional(result, result.field("condition"), arm("consequence"), arm("alternative"));
    }
    const steps = walk(result);
    const node = make(n, "return", steps.length ? "return" : n.text());
    if (result && failedResult(result, literal)) node.failedResult = true;
    return [...steps, node];
  }
  function walk(n: SgNode | null | undefined, breakTarget?: "switch" | "loop"): GraphNode[] {
    if (!n || n.kind() === "comment") return [];
    const kind = String(n.kind());
    if (kind === "call_expression") {
      const step = call(n);
      if (step) return [step];
    }
    if (kind === "binary_expression") {
      const op = n.field("operator")?.text();
      if (op === "&&" || op === "||") {
        const test = n.field("left");
        const right = walk(n.field("right"), breakTarget);
        return right.length
          ? conditional(n, test, op === "&&" ? right : [], op === "||" ? right : [])
          : walk(test, breakTarget);
      }
    }
    if (kind === "if_statement" || kind === "ternary_expression") {
      const test = n.field("condition");
      return conditional(n, test, walk(n.field("consequence"), breakTarget), walk(n.field("alternative"), breakTarget));
    }
    if (kind === "switch_statement") {
      const value = n.field("value");
      const before = walk(value, breakTarget);
      const subject = decisions.subject(value);
      const cases = n.field("body");
      const caseNodes = cases ? named(cases) : [];
      const checks: GraphNode[] = [];
      let known = true;
      const lanes = caseNodes.map((c) => {
        const expr = c.field("value");
        const route = make(c, "route", expr?.text() ?? "default");
        route.caseKind = expr ? "case" : "default";
        const label = structuredLiteralValue(expr ?? undefined);
        if (expr) {
          if (!label) known = false;
          else if (!subject || (subject.literals ?? subject.values).includes(label.value))
            route.caseValue = String(label.value);
          const test = make(c, "if", value?.text() + " === " + expr.text(), [walk(expr)]);
          test.targets = [route.id, ""];
          checks.push(test);
        }
        return [
          route,
          ...named(c)
            .filter((child) => child.id() !== expr?.id())
            .flatMap((child) => walk(child, "switch")),
        ];
      });
      if (!caseNodes.some((c) => c.kind() === "switch_default")) {
        const unmatched = make(n, "route", "no match");
        unmatched.caseKind = "unmatched";
        unmatched.id = `${prefix}-${n.range().start.index}-switch-unmatched`;
        lanes.push([unmatched]);
      }
      const step = make(n, "switch", value?.text() ?? "Switch", lanes);
      if (subject && known) step.subject = subject;
      if (checks.some((check) => check.lanes[0]!.length)) {
        const fallback = lanes.find(([r]) => r?.caseKind !== "case")![0]!;
        checks.forEach((check, i) => (check.targets![1] = checks[i + 1]?.id ?? fallback.id));
        step.guarded = true;
        step.lanes.unshift(checks);
      }
      return [...before, step];
    }
    if (["for_statement", "for_in_statement", "while_statement", "do_statement"].includes(kind)) {
      const body = n.field("body");
      const condition = n.field("condition");
      const collection = n.field("operator")?.text() === "of";
      const before = walk(kind === "for_in_statement" ? n.field("right") : n.field("initializer"), breakTarget);
      const counted = kind === "for_statement" ? iterations.countedLoop(n) : undefined;
      const bound = collection ? iterations.collectionSize(n.field("right")) : counted?.count;
      if (counted && counted.count) lastRounds.set(counted.binding, counted.last);
      const test = condition?.find({ rule: { kind: "call_expression" } });
      const steps = walk(body, "loop");
      const update = walk(n.field("increment"), "loop");
      const title = collection
        ? "for each " + n.field("left")?.text()
        : n
            .children()
            .filter((c) => c.id() !== body?.id())
            .map((c) => c.text())
            .join(" ");
      const repeat = make(n, "loop", test ? "condition before each pass" : title);
      const check = unwrapParentheses(condition ?? undefined);
      const forever =
        check?.kind() === "true" ||
        (kind === "for_statement" && (!condition || condition.kind() === "empty_statement"));
      repeat.options = {
        ...(bound !== undefined ? { bound } : {}),
        ...(collection ? { collection } : {}),
        ...(forever ? { forever } : {}),
        ...(check?.kind() === "false" && kind !== "do_statement" ? { bound: 0 } : {}),
      };
      if ((test || (before.length && condition && !forever && !counted)) && kind !== "do_statement") {
        const stop = make(n, "break", "exit loop");
        repeat.lanes = [conditional(n, condition, steps, [stop])];
      } else repeat.lanes = [[...steps, ...walk(condition, "loop")]];
      if (update.length) repeat.lanes.push(update);
      return [...before, repeat];
    }
    if (kind === "return_statement") return returned(n, named(n)[0]);
    if (["throw_statement", "break_statement", "continue_statement"].includes(kind)) {
      const exit = kind.split("_")[0] as GraphNode["kind"];
      const steps = named(n).flatMap((child) => walk(child, breakTarget));
      const node = make(n, exit, steps.length ? exit : n.text());
      if (exit === "break") {
        const labelId = named(n)
          .find((child) => child.kind() === "statement_identifier")
          ?.text();
        if (!labelId && breakTarget) node.options = { target: breakTarget };
      }
      return [...steps, node];
    }
    if (kind === "function_declaration") return [];
    if (kind === "function_expression" || kind === "arrow_function") {
      if (
        meta.profile === "dataflow-v1" &&
        !n.children().some((c) => c.kind() === "async") &&
        !n.findAll({ rule: { kind: "call_expression" } }).some((call) => ownedStandardDslCall(root, call))
      )
        return [];
      const body = unwrapParentheses(n.field("body") ?? undefined);
      if (body?.kind() === "ternary_expression" || body?.kind() === "object") return returned(body, body);
      return walk(body, undefined);
    }
    const children = named(n);
    if (meta.profile === "dataflow-v1" && kind === "statement_block") {
      const result: GraphNode[] = [];
      for (const c of children) {
        const steps = walk(c, breakTarget);
        if (steps.length) {
          result.push(...steps);
          continue;
        }
        const previous = result.at(-1);
        if (previous?.kind === "helpers") previous.endLine = c.range().end.line + 1;
        else result.push(make(c, "helpers", "Synchronous helpers"));
      }
      return result;
    }
    return children.flatMap((child) => walk(child, breakTarget));
  }
  const nodes = walk(fn?.field("body"));
  if (meta.profile === "dataflow-v1") {
    const helpers = named(root).filter((n) => n.kind() === "function_declaration");
    if (helpers.length) nodes.unshift(make(helpers[0]!, "helpers", `${helpers.length} helper declarations`));
  }
  return { meta, nodes, warnings };
}

export function sourceGraph(projectRoot: string, ref: string, workingDirectory = projectRoot): WorkflowGraph {
  const result = preflightWorkflowCommandTarget(ref, projectRoot, workingDirectory);
  if (result.status === "group-only") {
    const group = listWorkflowDefinitions(projectRoot, workingDirectory).find((d) => d.rootRef === ref);
    throw new Error(
      `${ref} is a group. Choose a runnable workflow: ${group?.children
        .map((c) => c.ref)
        .sort()
        .join(", ")}`,
    );
  }
  if (result.status !== "resolved") throw new Error(`Workflow not found or outside project: ${ref}`);
  function read(target: ResolvedWorkflowTarget, depth: 0 | 1, prefix: string) {
    if (target.kind === "scriptPath" && (path.isAbsolute(target.ref) || !target.ref.endsWith(WORKFLOW_ENTRY_SUFFIX)))
      throw new Error("Expected a project-relative .workflow.mjs path");
    assertResolvedWorkflowTargetBinding(
      target,
      target.kind === "name" ? { name: target.ref } : { scriptPath: target.ref },
      projectRoot,
      workingDirectory,
    );
    return extractWorkflowGraph(readFileSync(target.path, "utf8"), target.ref, depth, prefix);
  }
  const graph = read(result.target, 0, "root");
  for (const node of flattenGraph(graph.nodes)) {
    if (!node.child || node.badge) continue;
    try {
      const child = read(
        resolveOwnedWorkflowChild(result.target, node.child, projectRoot, workingDirectory),
        1,
        node.id,
      );
      node.lanes = [child.nodes];
      if (child.warnings.length) node.badge = child.warnings.join(" · ");
    } catch {
      node.badge = "unavailable";
    }
  }
  return graph;
}
