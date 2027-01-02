import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

it("maps packaged namespaces in a clean project with agent-first collapsing, passive forks, arrowheads, and stable geometry", () => {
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

  // Plumbing wrappers collapse into the 8 real agent cards + style branch/exit + publish stage.
  const agentCards = scene.cards.filter((c) => c.kind === "agent");
  expect(agentCards).toHaveLength(8);
  expect(scene.cards.length).toBeLessThanOrEqual(12);
  expect(agentCards.some((c) => c.lines.join(" ") === "Boundaries" && c.subworkflow === "workflow · boundaries")).toBe(
    true,
  );
  expect(scene.bars).toHaveLength(0);
  expect(scene.edges.filter((e) => e.transition === "parallel-fork" && e.fromId === parallel.id)).toHaveLength(4);
  expect(scene.frames.filter((f) => f.kind === "workflow" && f.title === "workflow · style")).toHaveLength(1);
  expect(scene.cards.some((c) => c.kind === "return" && c.lines.join(" ").includes("style_criteria_unavailable"))).toBe(
    true,
  );
  expect(scene.cards.some((c) => c.kind === "phase" && c.lines.join(" ") === "publish")).toBe(true);
  expect(scene.edges.filter((e) => e.kind === "branch").map((e) => e.label?.text)).toEqual(["failed", "ready"]);

  // Horizontal parallel lanes share aligned tops across 4 distinct X columns and reunite via join edges.
  const laneHeads = parallel.lanes.map((lane) => {
    const first = lane[0]!;
    const frame = scene.frames.find((f) => f.nodeId === first.id);
    if (frame) return { x: frame.x, y: frame.y };
    const card = scene.cards.find((c) => c.id === first.id || c.wrapperId === first.id)!;
    return { x: card.x, y: card.y };
  });
  expect(new Set(laneHeads.map((h) => h.x)).size).toBe(4);
  expect(new Set(laneHeads.map((h) => h.y)).size).toBe(1);
  expect(scene.edges.some((e) => e.kind === "join")).toBe(true);
  expect(new Set(scene.cards.map((c) => c.id)).size).toBe(scene.cards.length);

  // SVG arrowheads, clickable edge wrappers, header-only frame markup, orbiting running ring, and resizer exist without bare path/vh rules.
  expect(html).toContain('<marker id="arrow"');
  expect(html).toContain('<marker id="arrow-selected"');
  expect(html).toContain('marker-end="url(#arrow');
  expect(html).toContain('class="edge-group"');
  expect(html).toContain('class="edge-hit"');
  expect(html).toContain('class="frame-caption"');
  expect(html).toContain('class="frame-head-hit"');
  expect(html).toContain('class="running-ring"');
  expect(html).toContain('id="panel-resizer"');
  expect(html).not.toMatch(/<g class="frame [^"]*" data-node-id=/u);
  expect(scene.edges.every((e) => Boolean(e.fromId && e.toId && e.transition))).toBe(true);
  const styleBlock = html.match(/<style>([\s\S]*?)<\/style>/u)![1]!;
  expect(styleBlock).toContain("@keyframes vis-orbit");
  expect(styleBlock).toMatch(/\.frame-box\{[^}]*pointer-events:none/u);
  expect(styleBlock).toMatch(/\.frame-head\{[^}]*cursor:pointer/u);
  expect(styleBlock).not.toMatch(/(?:^|[}\s])path\s*\{/u);
  expect(styleBlock).not.toMatch(/\b(?:html|body)\s*\{[^}]*(?:vh|dvh|height:\s*100%)/u);

  expect(() => preview(project, "task")).toThrow(/task\/draft.*task\/plan.*task\/plan-light/u);
  const plan = preview(project, "task/plan");
  expect(plan.graph.meta.phases.length).toBeGreaterThan(1);
  const planScene = embedded(plan.htmlPath).scene;
  expect(planScene.frames.some((f) => f.kind === "loop")).toBe(true);
  expect(planScene.edges.some((e) => e.kind === "feedback" && e.transition === "loop-continue" && !e.label)).toBe(true);
  expect(planScene.edges.some((e) => e.transition === "loop-exit" && !e.label)).toBe(true);
  expect(planScene.edges.some((e) => e.label?.text === "next iter" || e.label?.text === "exit loop")).toBe(false);

  const stageLoop = preview(project, "stage-loop");
  const loopScene = embedded(stageLoop.htmlPath).scene;
  expect(loopScene.frames.some((f) => f.kind === "loop")).toBe(true);
  expect(loopScene.edges.some((e) => e.kind === "feedback" && e.transition === "loop-next" && !e.label)).toBe(true);
  expect(loopScene.edges.some((e) => e.label?.text === "next iter" || e.label?.text === "exit loop")).toBe(false);
  expect(loopScene.edges.some((e) => e.transition === "parallel-fork")).toBe(true);
});

it("lays pipeline stages out vertically in sequence inside a Pipeline frame, unlike horizontal parallel lanes", () => {
  const graph = extractWorkflowGraph(
    `export const meta = { name: "pipe-vs-par", profile: "standard" };
     export default async function run(dsl) {
       await dsl.pipeline(["a", "b"],
         (item) => dsl.agent(item, { label: "draft", title: "Draft stage" }),
         (draft) => dsl.agent(draft, { label: "polish", title: "Polish stage" }),
         (finalDraft) => dsl.agent(finalDraft, { label: "verify", title: "Verify stage" }),
       );
       await dsl.parallel([
         () => dsl.agent("left", { label: "left", title: "Left lane" }),
         () => dsl.agent("right", { label: "right", title: "Right lane" }),
       ]);
     }`,
    "pipe-vs-par",
  );
  const scene = layoutWorkflowGraph(graph.nodes);
  expect(scene.frames.some((f) => f.kind === "pipeline")).toBe(true);
  const draft = scene.cards.find((c) => c.lines.join(" ") === "Draft stage")!;
  const polish = scene.cards.find((c) => c.lines.join(" ") === "Polish stage")!;
  const verify = scene.cards.find((c) => c.lines.join(" ") === "Verify stage")!;
  expect(draft.x).toBe(polish.x);
  expect(polish.x).toBe(verify.x);
  expect(draft.y).toBeLessThan(polish.y);
  expect(polish.y).toBeLessThan(verify.y);
  expect(scene.edges.filter((e) => e.transition === "pipeline-stage" && !e.label)).toHaveLength(2);
  expect(scene.edges.some((e) => /^stage \d+$/u.test(e.label?.text ?? ""))).toBe(false);

  const left = scene.cards.find((c) => c.lines.join(" ") === "Left lane")!;
  const right = scene.cards.find((c) => c.lines.join(" ") === "Right lane")!;
  expect(left.x).not.toBe(right.x);
  expect(left.y).toBe(right.y);

  // Parallel concurrency suffix appears only when concurrency < lane count (no redundant "3 parallel branches · ×3").
  const concGraph = extractWorkflowGraph(
    `export default async function run(dsl) {
      dsl.phase("review");
      await dsl.parallel([() => dsl.agent("a"), () => dsl.agent("b"), () => dsl.agent("c")], { concurrency: 3 });
      dsl.phase("capped");
      await dsl.parallel([() => dsl.agent("d"), () => dsl.agent("e"), () => dsl.agent("f")], { concurrency: 2 });
    }`,
    "conc-test",
  );
  const forkLabels = layoutWorkflowGraph(concGraph.nodes, "run")
    .bars.filter((b) => b.role === "fork")
    .map((b) => b.label);
  expect(forkLabels).toEqual(["review · 3 parallel branches", "capped · 3 parallel branches · ×2"]);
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
  // Both values of the required enum exit before the loop and pipeline.
  const scene = layoutWorkflowGraph(graph.nodes);
  expect(scene.cards.some((c) => c.kind === "helpers")).toBe(false);
  expect(scene.edges.some((e) => e.label?.text === "one")).toBe(true);
  expect(scene.edges.some((e) => e.label?.text === "two")).toBe(true);
  expect(scene.frames).toHaveLength(0);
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

it("scopes switch break to switch continuation, preserves loop break as exit loop, and connects missing-default switch fallthrough", () => {
  // 1) switch where both cases end with break -> both join and connect to subsequent agent (no BREAK/exit loop).
  const g1 = extractWorkflowGraph(
    `export default async function run({agent}, mode) {
      switch (mode) {
        case "a": await agent("A", { label: "a", title: "Case A" }); break;
        case "b": await agent("B", { label: "b", title: "Case B" }); break;
      }
      return agent("After", { label: "after", title: "After switch" });
    }`,
    "switch-breaks",
  );
  const s1 = layoutWorkflowGraph(g1.nodes);
  const sw1 = s1.cards.find((c) => c.kind === "switch")!;
  const a1 = s1.cards.find((c) => c.lines.join(" ") === "Case A")!;
  const b1 = s1.cards.find((c) => c.lines.join(" ") === "Case B")!;
  const after1 = s1.cards.find((c) => c.lines.join(" ") === "After switch")!;
  expect(s1.cards.some((c) => c.kind === "break")).toBe(false);
  expect(s1.edges.some((e) => e.transition === "loop-exit")).toBe(false);
  expect(s1.edges.some((e) => e.kind === "branch" && e.target === a1.id && e.label?.text === "a")).toBe(true);
  expect(s1.edges.some((e) => e.kind === "branch" && e.target === b1.id && e.label?.text === "b")).toBe(true);
  expect(s1.edges.some((e) => e.kind === "branch" && e.label?.text === "no match")).toBe(true);
  expect(s1.edges.some((e) => e.kind === "join" && e.target === a1.id)).toBe(true);
  expect(s1.edges.some((e) => e.kind === "join" && e.target === b1.id)).toBe(true);
  expect(s1.edges.some((e) => e.kind === "flow" && e.id.startsWith(sw1.id) && e.target === after1.id)).toBe(true);

  // 2) switch inside while loop: switch case break continues to next agent INSIDE loop; if break routes to exit loop.
  const g2 = extractWorkflowGraph(
    `export default async function run({agent}, input) {
      let i = 0;
      while (i < 3) {
        switch (input) {
          case "x": await agent("X", { label: "x", title: "Switch X" }); break;
          default: await agent("D", { label: "d", title: "Switch Default" }); break;
        }
        await agent("Inside", { label: "inside", title: "Inside loop next" });
        if (i > 1) break;
        i += 1;
      }
      return agent("Outside", { label: "outside", title: "After loop" });
    }`,
    "switch-in-loop",
  );
  const s2 = layoutWorkflowGraph(g2.nodes);
  const sw2 = s2.cards.find((c) => c.kind === "switch")!;
  const x2 = s2.cards.find((c) => c.lines.join(" ") === "Switch X")!;
  const inside2 = s2.cards.find((c) => c.lines.join(" ") === "Inside loop next")!;
  const outside2 = s2.cards.find((c) => c.lines.join(" ") === "After loop")!;
  expect(s2.cards.filter((c) => c.kind === "break")).toHaveLength(1);
  expect(s2.edges.some((e) => e.kind === "join" && e.target === x2.id)).toBe(true);
  expect(s2.edges.some((e) => e.kind === "flow" && e.id.startsWith(sw2.id) && e.target === inside2.id)).toBe(true);
  expect(s2.edges.filter((e) => e.transition === "loop-exit" && !e.label)).toHaveLength(1);
  expect(s2.edges.some((e) => e.label?.text === "exit loop" || e.label?.text === "next iter")).toBe(false);
  expect(s2.edges.some((e) => e.kind === "flow" && e.target === outside2.id)).toBe(true);

  // 3) switch without default whose only case returns -> unmatched fallthrough edge connects switch to next agent.
  const g3 = extractWorkflowGraph(
    `export default async function run({agent}, mode) {
      switch (mode) {
        case "abort": return await agent("Abort", { label: "abort", title: "Abort step" });
      }
      return agent("Continue", { label: "cont", title: "Continue step" });
    }`,
    "switch-no-default",
  );
  const s3 = layoutWorkflowGraph(g3.nodes);
  const sw3 = s3.cards.find((c) => c.kind === "switch")!;
  const abort3 = s3.cards.find((c) => c.lines.join(" ") === "Abort step")!;
  const cont3 = s3.cards.find((c) => c.lines.join(" ") === "Continue step")!;
  expect(s3.edges.some((e) => e.kind === "branch" && e.target === abort3.id && e.label?.text === "abort")).toBe(true);
  expect(s3.edges.some((e) => e.kind === "join" && e.target === abort3.id)).toBe(false);
  expect(s3.edges.some((e) => e.kind === "branch" && e.label?.text === "no match")).toBe(true);
  expect(s3.edges.some((e) => e.kind === "flow" && e.id.startsWith(sw3.id) && e.target === cont3.id)).toBe(true);

  // 4) Nested conditional break inside switch (if (x.ready) break; throw ...; default: return;) connects exit switch -> switch join -> after without linking throw or return.
  const g4 = extractWorkflowGraph(
    `export default async function run(dsl, x) {
      switch (x) {
        case 1:
          if (x.ready) break;
          throw Error("stop");
        default:
          return;
      }
      await dsl.agent("after", { label: "after" });
    }`,
    "switch-nested-break",
  );
  const s4 = layoutWorkflowGraph(g4.nodes);
  const sw4 = s4.cards.find((c) => c.kind === "switch")!;
  const exitSw4 = s4.cards.find((c) => c.kind === "break" && c.lines.join(" ") === "exit switch")!;
  const throw4 = s4.cards.find((c) => c.kind === "throw")!;
  const ret4 = s4.cards.find((c) => c.kind === "return")!;
  const after4 = s4.cards.find((c) => c.kind === "agent" && c.lines.join(" ") === "after")!;
  const exitEdge = s4.edges.find((e) => e.kind === "join" && e.target === exitSw4.id);
  const afterEdge = s4.edges.find((e) => e.kind === "flow" && e.id.startsWith(sw4.id) && e.target === after4.id);
  expect(exitEdge).toBeDefined();
  expect(afterEdge).toBeDefined();
  const exitEnd = /H(-?\d+)V(-?\d+)$/u.exec(exitEdge!.path);
  const afterStart = /^M(-?\d+)\s+(-?\d+)V/u.exec(afterEdge!.path);
  expect(exitEnd).not.toBeNull();
  expect(afterStart).not.toBeNull();
  expect([exitEnd![1], exitEnd![2]]).toEqual([afterStart![1], afterStart![2]]);
  expect(s4.edges.some((e) => (e.kind === "join" && e.target === throw4.id) || e.id.startsWith(throw4.id + "-"))).toBe(
    false,
  );
  expect(s4.edges.some((e) => (e.kind === "join" && e.target === ret4.id) || e.id.startsWith(ret4.id + "-"))).toBe(
    false,
  );
});

it("reuses deterministic source preview paths idempotently and prunes older previews safely", () => {
  const project = roots.temporaryRoot();
  const outside = roots.temporaryRoot();
  const outsideSentinel = path.join(outside, "keep.txt");
  writeFileSync(outsideSentinel, "do-not-delete");

  const makeSource = (label: string) =>
    `export const meta = { name: "demo", profile: "standard" }; export default async function run({ agent }) { return agent(${JSON.stringify(label)}, { label: ${JSON.stringify(label)} }); }`;
  const demoPath = save(project, "demo", "demo", makeSource("v1"));
  const siblingPath = save(
    project,
    "demo-extra",
    "demo-extra",
    `export const meta = { name: "demo-extra", profile: "standard" }; export default async function run({ agent }) { return agent("sib", { label: "sib" }); }`,
  );

  // Identical source reuses the exact same deterministic 12-hex hash path without EEXIST and writes mode 0o600.
  const first = preview(project, demoPath);
  const repeat = preview(project, demoPath);
  expect(repeat.htmlPath).toBe(first.htmlPath);
  expect(repeat.url).toBe(first.url);
  expect(path.basename(path.dirname(first.htmlPath))).toMatch(/^demo-[0-9a-f]{12}$/u);
  expect(statSync(first.htmlPath).mode & 0o777).toBe(0o600);

  const previewsRoot = path.dirname(path.dirname(first.htmlPath));
  const sibling = preview(project, siblingPath);
  // Plant a symlink matching demo-<12hex> pointing outside; pruning must never follow or remove its target.
  const symlinkPreview = path.join(previewsRoot, "demo-deadbeefcafe");
  symlinkSync(outside, symlinkPreview);

  // Render 4 more distinct revisions with explicit increasing mtimes so pruning keeps strictly the latest 3.
  const createdDirs: string[] = [path.dirname(first.htmlPath)];
  utimesSync(createdDirs[0]!, 1_700_000_001, 1_700_000_001);
  for (let version = 2; version <= 5; version += 1) {
    writeFileSync(path.join(project, demoPath), makeSource(`v${version}`));
    const rendered = preview(project, demoPath);
    const dir = path.dirname(rendered.htmlPath);
    const stamp = 1_700_000_000 + version;
    utimesSync(dir, stamp, stamp);
    createdDirs.push(dir);
  }

  expect(existsSync(createdDirs[0]!)).toBe(false);
  expect(existsSync(createdDirs[1]!)).toBe(false);
  expect(existsSync(createdDirs[2]!)).toBe(true);
  expect(existsSync(createdDirs[3]!)).toBe(true);
  expect(existsSync(createdDirs[4]!)).toBe(true);
  // Prefix-overlapping sibling workflow preview and external symlink target remain untouched.
  expect(existsSync(sibling.htmlPath)).toBe(true);
  expect(readFileSync(outsideSentinel, "utf8")).toBe("do-not-delete");

  // Re-previewing an existing retained version reuses it without creating extra directories.
  writeFileSync(path.join(project, demoPath), makeSource("v3"));
  const reused = preview(project, demoPath);
  expect(path.dirname(reused.htmlPath)).toBe(createdDirs[2]);
  const demoDirs = readdirSync(previewsRoot).filter(
    (name) => /^demo-[0-9a-f]{12}$/u.test(name) && name !== "demo-deadbeefcafe",
  );
  expect(demoDirs).toHaveLength(3);

  // A pre-existing symlink at the target index.html is refused before writing.
  const hostileTarget = path.join(outside, "hijack.html");
  writeFileSync(hostileTarget, "original");
  writeFileSync(path.join(project, demoPath), makeSource("v6"));
  const v6 = preview(project, demoPath);
  const v6Index = v6.htmlPath;
  unlinkSync(v6Index);
  symlinkSync(hostileTarget, v6Index);
  expect(() => preview(project, demoPath)).toThrow(/Unsafe preview file/u);
  expect(readFileSync(hostileTarget, "utf8")).toBe("original");
});
