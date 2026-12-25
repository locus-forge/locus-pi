import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { extractWorkflowGraph, flattenGraph } from "../../../../extensions/workflows/visualizer/graph.js";
import { layoutWorkflowGraph } from "../../../../extensions/workflows/visualizer/layout.js";
import {
  renderWorkflowSourcePreview,
  renderLiveBootstrapDocument,
} from "../../../../extensions/workflows/visualizer/index.js";
import {
  workflowRootDir,
  workflowSourcePreviewHtmlPath,
  WORKFLOW_SAVED_SOURCE_RELATIVE_ROOT,
} from "../../../../extensions/workflows/runtime/workflow-run-layout.js";
import { embedded, hostile, roots, simple } from "./fixtures.js";

afterEach(() => {
  vi.unstubAllEnvs();
  roots.cleanup();
});
function save(root: string, folder: string, name: string, source: string) {
  const dir = path.join(root, WORKFLOW_SAVED_SOURCE_RELATIVE_ROOT, folder);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + ".workflow.mjs");
  writeFileSync(file, source);
  return path.relative(root, file);
}
function preview(projectRoot: string, target: string) {
  return renderWorkflowSourcePreview({ projectRoot, target });
}

it("maps packaged namespaces in a clean project, with horizontal lanes and stable geometry", () => {
  const project = roots.temporaryRoot();
  const { htmlPath, url, graph } = preview(project, "post-code-review");
  expect(url).toMatch(/^file:/);
  expect(htmlPath).toContain(path.join("previews", "workflows", "post-code-review-"));
  const nodes = flattenGraph(graph.nodes);
  expect(nodes.filter((n) => n.kind === "invokeWorkflow" && n.lanes.length)).toHaveLength(7);
  const parallel = nodes.find((n) => n.kind === "parallel")!;
  expect(parallel.lanes).toHaveLength(4);
  const scene = embedded(htmlPath).scene;
  const html = readFileSync(htmlPath, "utf8");
  expect(html).toContain('data-node-id="' + scene.cards[0]!.id + '"');
  expect(html).toContain('data-edge-id="' + scene.edges[0]!.id + '"');
  expect(scene).toEqual(layoutWorkflowGraph(graph.nodes));
  const lanes = parallel.lanes.map((l) => scene.cards.find((c) => c.id === l[0]!.id)!);
  expect(new Set(lanes.map((c) => c.x)).size).toBe(4);
  expect(new Set(lanes.map((c) => c.y)).size).toBe(1);
  expect(scene.edges.some((e) => e.kind === "join")).toBe(true);
  expect(new Set(scene.cards.map((c) => c.id)).size).toBe(scene.cards.length);
  expect(() => preview(project, "task")).toThrow(/task\/draft.*task\/plan.*task\/plan-light/u);
  const plan = preview(project, "task/plan");
  expect(plan.graph.meta.phases.length).toBeGreaterThan(1);
  expect(embedded(plan.htmlPath).scene.edges.some((e) => e.kind === "feedback")).toBe(true);
});
it("uses project and personal saved names, accepts only confined project source paths", () => {
  const project = roots.temporaryRoot(),
    home = roots.temporaryRoot();
  vi.stubEnv("HOME", home);
  const name = "evaluator-optimizer";
  const source = readFileSync(`extensions/workflows/references/examples/starters/${name}.workflow.mjs`, "utf8");
  save(home, "mine", "mine", simple);
  expect(preview(project, "mine").graph.meta.name).toBe("mine");
  const file = save(project, name, name, source);
  for (const target of [name, file]) {
    const graph = preview(project, target).graph;
    expect(graph.nodes[0]?.options?.bound).toBe(2);
    const review = flattenGraph(graph.nodes).find((n) => n.label === "review");
    expect(review?.routes).toEqual(["accept", "revise", "blocked"]);
    expect(review?.lanes).toHaveLength(3);
    expect(review?.prompt).toContain("${work}");
  }
  expect(readdirSync(path.dirname(path.join(project, file)))).toEqual([name + ".workflow.mjs"]);
  for (const target of ["../escape.workflow.mjs", path.join(project, file), "bad.js"])
    expect(() => preview(project, target)).toThrow();
  symlinkSync(home, path.join(project, "escape"));
  expect(() => preview(project, "escape/out.workflow.mjs")).toThrow();
});
it("expands exactly one child and leaves deeper calls unsupported", () => {
  const project = roots.temporaryRoot();
  const invoke = (name: string) =>
    `export default async function run({invokeWorkflow}) {return invokeWorkflow({child:"${name}",key:"k"})}`;
  save(project, "family", "family", invoke("first"));
  save(project, "family", "first", invoke("second"));
  save(project, "family", "second", simple);
  const nodes = flattenGraph(preview(project, "family").graph.nodes);
  expect(nodes.find((n) => n.child === "second")?.badge).toBe("unsupported (depth > 1)");
  expect(nodes.some((n) => n.kind === "agent")).toBe(false);
});
it("separates dataflow helpers, stages, schema routes, choices and operator exits", () => {
  const graph = extractWorkflowGraph(
    `export const meta={name:"dispatch",profile:"dataflow-v1"};
 function helper(x){ return x.trim() }
 const schema={type:"object",properties:{route:{type:"string",enum:["one","two"]}},required:["route"],additionalProperties:false};
 export default async function run(dsl, input) {
 const prepared=helper(input); const ready=prepared.trim();
 dsl.phase("review");
 const r=await dsl.agent(prepared,{label:"route",title:"Route",modelRole:"review",requireModelRole:true,thinking:"high",attempts:2,artifact:"a.md",schema:schema});
 switch(r.route){case "one":return dsl.awaitOperator("stop");default:throw Error("x")}
 while(input){ await dsl.parallel([()=>dsl.agent(input,{model:"a/b"}),()=>dsl.agent("b")],{keys:["a","b"],concurrency:2}); }
 await dsl.pipeline([1,2],()=>dsl.agent("stage one"),()=>dsl.agent("stage two"))
 }`,
    "test",
  );
  const nodes = flattenGraph(graph.nodes);
  expect(nodes.filter((n) => n.kind === "helpers")).toHaveLength(2);
  expect(nodes.filter((n) => n.kind === "return")).toHaveLength(1);
  expect(nodes.find((n) => n.label === "route")).toMatchObject({
    options: { modelRole: "review", requireModelRole: true, thinking: "high", attempts: 2, artifact: "a.md" },
    routes: ["route = one", "route = two"],
  });
  expect(nodes.find((n) => n.kind === "parallel")?.options).toEqual({ keys: ["a", "b"], concurrency: 2 });
  expect(nodes.find((n) => n.kind === "pipeline")?.lanes).toHaveLength(2);
  expect(nodes.map((n) => n.kind)).toEqual(expect.arrayContaining(["switch", "loop", "awaitOperator", "throw"]));
});
it("keeps imports inert, marks partial coverage, escapes script boundaries and never fetches remote assets", () => {
  const project = roots.temporaryRoot();
  const named = readFileSync("extensions/workflows/references/examples/named-review/named-review.workflow.mjs", "utf8");
  const partial = extractWorkflowGraph(named, "named-review");
  expect(partial.warnings.join(" ")).toContain("Partial import coverage");
  expect(flattenGraph(partial.nodes).some((n) => n.kind === "agent")).toBe(false);
  const marker = path.join(project, "ran");
  const effect = `import fs from "node:fs";fs.writeFileSync(${JSON.stringify(marker)},"ran");`;
  writeFileSync(path.join(project, "side.mjs"), effect);
  const data = JSON.stringify(hostile);
  writeFileSync(
    path.join(project, "unsafe.workflow.mjs"),
    `import "./side.mjs";${effect} export default async function run({agent}) { return agent(${data},{label:${data},title:${data},model:${data}}) }`,
  );
  const { htmlPath } = preview(project, "unsafe.workflow.mjs");
  expect(existsSync(marker)).toBe(false);
  const html = readFileSync(htmlPath, "utf8");
  expect(embedded(htmlPath).graph.nodes[0]?.label).toBe(hostile);
  expect(html).not.toMatch(/<img|<svg onload|<\/script><script>|innerHTML|[\u2028\u2029]/u);
  for (const code of ["003c", "003e", "0026", "2028", "2029"]) expect(html).toContain("\\u" + code);
  const bootstrap = renderLiveBootstrapDocument();
  expect(bootstrap).not.toMatch(/id="state"|globalThis.leaked|unsafe\.workflow|\.innerHTML/u);
  // Optional local checker is outside the npm and CI contracts.
  let skill: string;
  try {
    skill = execFileSync("locus", ["skill-path", "html"], { encoding: "utf8", stdio: "pipe" }).trim();
  } catch {
    return;
  }
  const checker = path.join(skill, "scripts/check-html-refs.mjs");
  if (existsSync(checker))
    expect(execFileSync(process.execPath, [checker, htmlPath], { encoding: "utf8" })).toContain("0 remote assets");
});
it("refuses unsafe preview components and symlink ancestors before creating any output", () => {
  const project = roots.temporaryRoot(),
    outside = roots.temporaryRoot();
  for (const id of ["../bad", ".", "a/b", "-x"]) expect(() => workflowSourcePreviewHtmlPath(project, id)).toThrow();
  symlinkSync(outside, workflowRootDir(project));
  expect(() => workflowSourcePreviewHtmlPath(project, "allowed")).toThrow();
  expect(readdirSync(outside)).toEqual([]);
});
