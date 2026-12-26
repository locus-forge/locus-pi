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
} from "../source/workflow-source-literals.js";
import { standardStructuredDeclarations, structuredRouteValues } from "../source/workflow-source-structured.js";
import type { WorkflowJSONSchema } from "../runtime/structured-results/schema.js";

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
  const pair = obj?.children().find((n) => n.kind() === "pair" && staticObjectKey(n.field("key")) === key);
  return (
    pair?.field("value") ??
    obj?.children().find((n) => n.kind() === "shorthand_property_identifier" && n.text() === key)
  );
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
  const bindings = standardLexicalBindings(root);
  const declarations = root.findAll({ rule: { kind: "variable_declarator" } });
  function literal(node: SgNode): unknown {
    try {
      return readWorkflowLiteralData(node, (identifier) => {
        const id = standardBindingOf(identifier, bindings)?.bindingId;
        const declaration = declarations.find((d) => d.id() === id);
        return declaration?.parent()?.children()[0]?.text() === "const"
          ? (declaration.field("value") ?? undefined)
          : undefined;
      });
    } catch {
      return node.text();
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
    } else if (kind === "invokeWorkflow") {
      const child = staticStringValue(property(first, "child"));
      const key = staticStringValue(property(first, "key"));
      if (child) node.child = child;
      if (key) node.key = key;
      node.title = child ?? property(first, "child")?.text() ?? "Saved workflow";
      if (depth === 1) node.badge = "unsupported (depth > 1)";
      else if (!child) node.badge = "Dynamic child";
    } else if (kind === "parallel" || kind === "pipeline") {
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
  function walk(n: SgNode | null | undefined, breakTarget?: "switch" | "loop"): GraphNode[] {
    if (!n || n.kind() === "comment") return [];
    const kind = String(n.kind());
    if (kind === "call_expression") {
      const step = call(n);
      if (step) return [step];
    }
    if (kind === "if_statement" || kind === "ternary_expression") {
      const test = n.field("condition");
      const branches = ["consequence", "alternative"].map((field, i) => {
        const body = n.field(field);
        const route = make(body ?? n, "route", i === 0 ? "Yes" : "No");
        return [route, ...walk(body, breakTarget)];
      });
      return [...walk(test, breakTarget), make(n, "if", test?.text() ?? "Condition", branches)];
    }
    if (kind === "switch_statement") {
      const value = n.field("value");
      const cases = n.field("body");
      const caseNodes = cases ? named(cases) : [];
      const lanes = caseNodes.map((c) => [
        make(c, "route", c.field("value")?.text() ?? "default"),
        ...named(c).flatMap((child) => walk(child, "switch")),
      ]);
      if (!caseNodes.some((c) => c.kind() === "switch_default")) {
        const unmatched = make(n, "route", "no match");
        unmatched.id = `${prefix}-${n.range().start.index}-switch-unmatched`;
        lanes.push([unmatched]);
      }
      return [...walk(value, breakTarget), make(n, "switch", value?.text() ?? "Switch", lanes)];
    }
    if (["for_statement", "for_in_statement", "while_statement", "do_statement"].includes(kind)) {
      const body = n.field("body");
      const condition = n.field("condition");
      const title =
        kind === "do_statement"
          ? `do … while ${condition?.text()}`
          : n
              .children()
              .filter((c) => c.id() !== body?.id())
              .map((c) => c.text())
              .join(" ");
      const loop = make(n, "loop", title, [[...walk(condition, "loop"), ...walk(body, "loop")]]);
      const bound = (condition?.kind() === "parenthesized_expression" ? named(condition)[0] : condition)?.field(
        "right",
      );
      if (bound?.kind() === "number") loop.options = { bound: literal(bound) };
      return [loop];
    }
    if (["return_statement", "throw_statement", "break_statement", "continue_statement"].includes(kind)) {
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
      return walk(n.field("body"), undefined);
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
