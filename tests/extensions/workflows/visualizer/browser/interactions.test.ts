import { afterEach, expect, it } from "vitest";
import { flattenGraph } from "../../../../../extensions/workflows/visualizer/graph.js";
import { projectWorkflowRun } from "../../../../../extensions/workflows/visualizer/index.js";
import { browser } from "../helpers/browser-harness.js";
import { assistant, conversation, jsonl, roots, runFixture } from "../fixtures.js";

afterEach(roots.cleanup);
const panelText = (get: Awaited<ReturnType<typeof browser>>["get"]) =>
  get("body")
    .all()
    .map((el) => el.textContent)
    .join("\n");

const reviewSource = `export const meta = {
  name: "ux-review",
  description: "Review workflow with parallel lanes and conditional routing",
  profile: "standard",
  phases: [
    { title: "prepare", detail: "Inspect changed files before fan-out" },
    { title: "review", detail: "Run independent review lenses concurrently" },
    { title: "decide", detail: "Merge findings into a single verdict" },
  ],
};
export default async function run(dsl, input) {
  dsl.phase("prepare");
  const scope = await dsl.agent(\`Scope changes for \${input}\`, { label: "scope", title: "Scope diff" });
  dsl.phase("review");
  const findings = await dsl.parallel([
    () => dsl.agent(\`Check boundaries using \${scope}\`, { label: "boundaries", title: "Boundaries review" }),
    () => dsl.agent(\`Check UX using \${scope}\`, { label: "ux", title: "UX review" }),
  ], { keys: ["boundaries", "ux"], concurrency: 2 });
  dsl.phase("decide");
  const gate = await dsl.agent(\`Judge \${findings}\`, { label: "judge", title: "Final judge", choice: ["ready", "revise"] });
  if (gate === "revise") {
    return dsl.agent(\`Summarize fixes from \${findings}\`, { label: "fixes", title: "Action items" });
  }
  return gate;
}`;

it("fills embedded built-in browser viewport height and lets users resize the inspector via drag, keyboard, double-click, and Wide toggle", async () => {
  const run = runFixture(reviewSource);
  const state = projectWorkflowRun(run.input);
  const {
    get,
    document,
    window: win,
  } = await browser(state, "offline", {
    embedded: true,
    innerHeight: 1080,
    innerWidth: 1400,
    workspaceTop: 112,
    workspaceWidth: 1400,
  });

  // Even inside an embedded iframe (window.self !== window.top), workspace fills the full viewport height (no bottom gap).
  expect(get("workspace").style.height).toBe("968px");

  // Open a card -> resizer becomes visible.
  const scopeCard = get("map").children.find((c) => c.dataset.kind === "agent")!;
  scopeCard.onclick!();
  expect(get("panel").hidden).toBe(false);
  expect(get("panel-resizer").hidden).toBe(false);

  // Drag resizer 120px to the left -> panel grows from 400px to 520px.
  const resizer = get("panel-resizer");
  resizer.dispatch("pointerdown", { button: 0, pointerId: 3, clientX: 900 });
  expect(resizer.dataset.dragging).toBe("true");
  expect(document.body.dataset.resizing).toBe("true");
  resizer.dispatch("pointermove", { pointerId: 3, clientX: 780 });
  expect(get("panel").style.flexBasis).toBe("520px");
  expect(get("panel").style.width).toBe("520px");
  resizer.dispatch("pointerup", { pointerId: 3, clientX: 780 });
  expect(resizer.dataset.dragging).toBeUndefined();
  expect(document.body.dataset.resizing).toBeUndefined();

  // Width persists across selecting another node.
  const otherCard = get("map").children.filter((c) => c.dataset.kind === "agent")[1]!;
  otherCard.onclick!();
  expect(get("panel").style.flexBasis).toBe("520px");

  // Keyboard resize (+32px) and clamp against workspace width.
  get("panel").clientWidth = 520;
  resizer.dispatch("keydown", { key: "ArrowLeft", preventDefault() {} });
  expect(get("panel").style.flexBasis).toBe("552px");

  // Toolbar Wide toggle switches to expanded mode and restores custom width when toggled off.
  get("panel-expand").onclick!();
  expect(get("panel").dataset.expanded).toBe("true");
  expect(get("panel").style.flexBasis).toBe("");
  get("panel-expand").onclick!();
  expect(get("panel").dataset.expanded).toBeUndefined();
  expect(get("panel").style.flexBasis).toBe("552px");

  // Double-click resets width to CSS default.
  resizer.dispatch("dblclick", {});
  expect(get("panel").style.flexBasis).toBe("");

  // Same-session resize from desktop (640px panel) -> 320px mobile clears inline width/flexBasis and hides resizer.
  resizer.dispatch("pointerdown", { button: 0, pointerId: 4, clientX: 900 });
  resizer.dispatch("pointermove", { pointerId: 4, clientX: 780 });
  resizer.dispatch("pointerup", { pointerId: 4, clientX: 780 });
  expect(get("panel").style.flexBasis).toBe("640px");
  get("workspace").clientWidth = 320;
  win.innerWidth = 320;
  win.innerHeight = 600;
  win.dispatch("resize");
  expect(get("workspace").style.height).toBe("488px");
  expect(get("panel-resizer").hidden).toBe(true);
  expect(get("panel").style.flexBasis).toBe("");
  expect(get("panel").style.width).toBe("");

  // Opening at 320px (panelWidth === null) then widening to 1200px reveals the resizer cleanly.
  const narrow = await browser(state, "offline", {
    embedded: true,
    innerHeight: 600,
    innerWidth: 320,
    workspaceTop: 112,
    workspaceWidth: 320,
  });
  narrow.get("map").children.find((c) => c.dataset.kind === "agent")!.onclick!();
  expect(narrow.get("panel-resizer").hidden).toBe(true);
  narrow.get("workspace").clientWidth = 1200;
  narrow.window.innerWidth = 1200;
  narrow.window.dispatch("resize");
  expect(narrow.get("panel-resizer").hidden).toBe(false);
});

it("makes edges clickable with From/To jumps and static bindings, without raw prompts or results", async () => {
  const run = runFixture(reviewSource);
  const scopeAnswer = run.store.recordAgentEvidence({
    callId: "c-scope",
    name: "scope",
    text: "Changed 4 visualizer files: canvas.ts, document.ts, layout.ts, inspector.ts",
    replayed: false,
  });
  run.log("agent_start", { callId: "c-scope", label: "scope", slotKey: "scope" });
  run.end("c-scope", conversation("Scope prompt") + jsonl(assistant("a1", "u")), {
    label: "scope",
    slotKey: "scope",
    answerArtifact: scopeAnswer.answer,
  });
  run.log("group_start", {
    groupId: "g-par",
    groupKind: "parallel",
    groupTotal: 2,
    groupKeys: ["boundaries", "ux"],
    phase: "review",
  });
  run.log("agent_start", { callId: "c-bound", label: "boundaries", slotKey: "boundaries", groupId: "g-par" });
  run.live("c-bound", conversation("Check boundaries using Scope output"));
  const state = projectWorkflowRun(run.input);
  const { get } = await browser(state, "live", {
    transcriptItems: [{ kind: "user", text: "Check boundaries using Scope output" }],
    nextCursor: null,
  });

  // Running card has an orbiting .running-ring element and data-status="running".
  const boundariesCard = get("map").children.find(
    (c) => c.dataset.kind === "agent" && c.attrs["aria-label"] === "Boundaries review",
  )!;
  expect(boundariesCard.dataset.status).toBe("running");
  expect(boundariesCard.children.some((ch) => ch.attrs.class === "running-ring")).toBe(true);

  // Find the flow edge from Scope diff -> parallel review bar and click it.
  const scopeToParallel = state.runOverview!.edges.find((e) => e.transition === "sequence" && e.fromId && e.toId)!;
  const edgeGroup = get("map").children.find((c) => c.attrs["data-edge-id"] === scopeToParallel.id)!;
  edgeGroup.onclick!();

  expect(get("panel").hidden).toBe(false);
  expect(edgeGroup.attrs["aria-pressed"]).toBe("true");
  const edgePath = edgeGroup.children.find((c) => c.attrs.class?.startsWith("edge "))!;
  expect(edgePath.attrs["marker-end"]).toBe("url(#arrow-selected)");
  const bodyText = panelText(get);
  expect(get("heading").textContent).toContain("Scope diff");
  expect(bodyText).toContain("Next");
  expect(bodyText).not.toContain("Sequential flow");
  expect(bodyText).not.toContain("Branch / route");
  expect(bodyText).toContain("const scope");
  expect(bodyText).not.toContain("Changed 4 visualizer files");
  expect(edgeGroup.attrs["aria-label"]).toBe("Next step");

  // Click the parallel fork edge into Boundaries review -> compact label, human aria-label, no raw prompt dump or false findings var.
  const forkToBoundaries = state.runOverview!.edges.find(
    (e) => e.transition === "parallel-fork" && e.toId === boundariesCard.attrs["data-node-id"],
  )!;
  const forkGroup = get("map").children.find((c) => c.attrs["data-edge-id"] === forkToBoundaries.id)!;
  expect(forkGroup.attrs["aria-label"]).toBe("Parallel branch · boundaries");
  expect(forkGroup.attrs["aria-label"]).not.toContain("parallel-fork");
  forkGroup.onclick!();
  const forkText = panelText(get);
  expect(forkText).toContain("Parallel branch · boundaries");
  expect(forkText).not.toContain("const findings");
  expect(forkText).not.toContain("Check boundaries using Scope output");

  // A proved decision stays named in Run details and opens its receiver.
  const revision = state.runOverview!.edges.find((e) => e.transition === "choice" && e.label?.text === "revise")!;
  const group = get("map").children.find((c) => c.attrs["data-edge-id"] === revision.id)!;
  expect(group.attrs["aria-label"]).toBe("Decision · revise");
  group.onclick!();
  expect(panelText(get)).toContain("Decision · revise");
  expect(get("heading").textContent).toContain("Action items");

  // Re-open fork edge and click "To: Boundaries review" to jump directly to the Boundaries review agent card.
  forkGroup.onclick!();
  const toBtn = get("body")
    .all()
    .find((el) => el.tag === "button" && el.textContent.startsWith("To: Boundaries"))!;
  toBtn.onclick!();
  expect(boundariesCard.attrs["aria-pressed"]).toBe("true");
  expect(forkGroup.attrs["aria-pressed"]).toBe("false");

  // Clicking empty canvas clears edge selection cleanly.
  forkGroup.onclick!();
  expect(forkGroup.attrs["aria-pressed"]).toBe("true");
  get("canvas").dispatch("pointerdown", { button: 0, pointerId: 9, clientX: 10, clientY: 10, target: get("canvas") });
  get("canvas").dispatch("pointerup", { pointerId: 9, clientX: 11, clientY: 11, target: get("canvas") });
  expect(get("panel").hidden).toBe(true);
  expect(forkGroup.attrs["aria-pressed"]).toBe("false");
});

it("shows compact Parallel fork/join summary with stage detail, live status counts, and single-click branch navigation rows", async () => {
  const run = runFixture(reviewSource);
  run.log("group_start", {
    groupId: "g-par",
    groupKind: "parallel",
    groupTotal: 2,
    groupKeys: ["boundaries", "ux"],
    phase: "review",
  });
  run.log("agent_start", { callId: "c-bound", label: "boundaries", slotKey: "boundaries", groupId: "g-par" });
  run.end("c-bound", conversation("b") + jsonl(assistant("a1", "u")), {
    label: "boundaries",
    slotKey: "boundaries",
    groupId: "g-par",
  });
  run.log("agent_start", { callId: "c-ux", label: "ux", slotKey: "ux", groupId: "g-par" });
  const state = projectWorkflowRun(run.input);
  const { get } = await browser(state, "live", { nextCursor: null });

  // Clicking either the fork bar or the join bar opens the compact Parallel view without redundant concurrency or prose.
  const joinBar = get("map").children.find((c) => c.attrs.class === "bar-join")!;
  joinBar.onclick!();
  expect(get("panel").hidden).toBe(false);
  expect(get("heading").textContent).toBe("review · 2 parallel branches");
  const text = panelText(get);
  expect(text).toContain("Run independent review lenses concurrently");
  expect(text).toContain("2 branches · 1 running · 1 completed");
  expect(text).not.toContain("max 2");
  expect(text).not.toContain("join barrier");
  expect(text).toContain("Boundaries review");
  expect(text).toContain("UX review");

  // Each branch row itself is a compact button (no separate "Inspect" button) that jumps directly to that agent.
  const branchBtns = get("body")
    .all()
    .filter((el) => el.tag === "button" && el.className === "struct-item");
  expect(branchBtns).toHaveLength(2);
  expect(
    get("body")
      .all()
      .some((el) => el.tag === "button" && el.textContent === "Inspect"),
  ).toBe(false);
  branchBtns[1]!.onclick!();
  expect(get("heading").textContent).toBe("UX review");
});

it("marks Start without an inspector, drops empty JS ternaries, uses leading comments for readable titles, and aggregates multi-step parallel lane statuses", async () => {
  const source = `export const meta = {
    name: "looped-review",
    description: "Review with retry loop and comments",
    profile: "standard",
    phases: [{ title: "review", detail: "Check and iterate until ready" }],
  };
  export default async function run({ agent, parallel, phase }, input) {
    const focus = typeof input === "string" && input.trim() ? input.trim() : "default";
    phase("review");
    // Repeat review until accepted
    for (let round = 0; round < 2; round += 1) {
      await parallel([
        async () => {
          phase("lane-prep");
          await agent(\`Step 1 \${focus}\`, { label: "s1", title: "Prep step" });
          await agent("Step 2", { label: "s2", title: "Active step" });
        },
        () => {
          phase("lane-other");
          // Author note on returned agent survives trailing return folding
          return agent("Other lane", { label: "other", title: "Other lane" });
        },
      ]);
      const decision = await agent("Decide", { label: "decide", title: "Verdict", choice: ["accept", "revise"] });
      // Stop once changes are approved
      if (decision === "accept") break;
    }
    return { ok: true };
  }`;
  const run = runFixture(source);
  run.log("group_start", { groupId: "g-1", groupKind: "parallel", groupTotal: 2, phase: "review" });
  run.log("agent_start", { callId: "c1", label: "s1", slotKey: "s1", groupId: "g-1" });
  run.end("c1", conversation("p1") + jsonl(assistant("a1", "u")), { label: "s1", slotKey: "s1", groupId: "g-1" });
  run.log("agent_start", { callId: "c2", label: "s2", slotKey: "s2", groupId: "g-1" });
  run.log("agent_start", { callId: "c3", label: "other", slotKey: "other", groupId: "g-1" });
  run.end("c3", conversation("p3") + jsonl(assistant("a3", "u")), { label: "other", slotKey: "other", groupId: "g-1" });
  const state = projectWorkflowRun(run.input);

  // Pure JS ternary (`typeof input === "string"`) is dropped; Start entry + commented branch/loop titles appear.
  expect(state.scene.cards.some((c) => c.lines.join(" ").includes("typeof input"))).toBe(false);
  expect(state.scene.cards[0]!.kind).toBe("start");
  expect(state.scene.cards.some((c) => c.kind === "if")).toBe(false);
  expect(state.scene.edges.some((e) => e.label?.text === "accept")).toBe(true);
  expect(
    state.runOverview!.cards.some((c) => c.lines[0] === "Verdict" && c.detail === "Stop once changes are approved"),
  ).toBe(true);
  expect(
    state.runOverview!.frames.some((f) => f.kind === "loop" && f.title.includes("Repeat review until accepted")),
  ).toBe(true);

  const { get } = await browser(state, "live", { nextCursor: null });
  // Start is only a landmark. It has no inspector, focus stop, or inherited run failure.
  const startCard = get("map").children.find((c) => c.dataset.kind === "start")!;
  expect(startCard.onclick).toBeUndefined();
  expect(startCard.attrs.role).toBeUndefined();
  expect(startCard.attrs.tabindex).toBeUndefined();
  expect(get("panel").hidden).toBe(true);

  // Multi-step lane with Step 1 completed + Step 2 running reports running (not contaminated by phase status).
  const forkBar = get("map").children.find((c) => c.attrs.class === "bar bar-fork")!;
  forkBar.onclick!();
  const parText = panelText(get);
  expect(parText).toContain("1 running · 1 completed");

  // Author note above `return agent(...)` is preserved on the agent node even when trailing return is folded.
  const otherAgentNode = flattenGraph(state.graph.nodes).find((n) => n.label === "other");
  expect(otherAgentNode?.comment).toBe("Author note on returned agent survives trailing return folding");
  expect(state.scene.edges.some((e) => e.label?.text === "next iter" || e.label?.text === "exit loop")).toBe(false);
});

it("allows free left-pan inside Loop, Pipeline, and multi-step Subworkflow frames while restricting selection to header strips", async () => {
  const multiChild = `export default async function run({agent}) {
    await agent("Sub A", { label: "sub-a", title: "Sub step A" });
    return agent("Sub B", { label: "sub-b", title: "Sub step B" });
  }`;
  const allFrames = `export const meta = { name: "all-frames", profile: "standard" };
  export default async function run(dsl) {
    for (let i = 0; i < 2; i += 1) await dsl.agent("In loop", { label: "in-loop", title: "Loop step" });
    await dsl.pipeline(["a", "b"],
      (x) => dsl.agent(x, { label: "p1", title: "Pipe stage 1" }),
      (y) => dsl.agent(y, { label: "p2", title: "Pipe stage 2" }),
    );
    await dsl.invokeWorkflow({ key: "sub", child: "multi" });
  }`;
  const root = runFixture(allFrames);
  const child = runFixture(multiChild, "child-multi", root.input.projectRoot, {
    storageRootRunId: root.input.runId,
    kind: "child",
  });
  root.log("log", {
    source: "runtime",
    message: `[workflow:child-start] key="sub" runId=${child.input.runId} childScriptSha256=${child.scriptIdentity.scriptSha256}`,
  });
  const { get } = await browser(projectWorkflowRun(root.input), "offline");
  const canvas = get("canvas");
  const frameEls = get("map").children.filter((el) => el.attrs.class?.startsWith("frame frame-"));
  expect(frameEls.map((f) => f.dataset.kind).sort()).toEqual(["loop", "pipeline", "workflow"]);

  for (const frameEl of frameEls) {
    const box = frameEl.children.find((ch) => ch.attrs.class === "frame-box")!;
    const head = frameEl.children.find((ch) => ch.attrs.class === "frame-head")!;
    const hit = head.children.find((ch) => ch.attrs.class === "frame-head-hit")!;
    expect(frameEl.attrs["data-node-id"]).toBeUndefined();
    expect(frameEl.onclick).toBeUndefined();
    expect(head.attrs["data-node-id"]).toBeTruthy();
    expect(hit.attrs.height).toBe("32");

    // Left-drag inside frame-box pans freely without selecting the frame.
    canvas.scrollLeft = 60;
    canvas.scrollTop = 40;
    canvas.dispatch("pointerdown", { button: 0, pointerId: 11, clientX: 200, clientY: 200, target: box });
    canvas.dispatch("pointermove", { pointerId: 11, clientX: 150, clientY: 165, target: box });
    expect(canvas.dataset.dragging).toBe("true");
    expect([canvas.scrollLeft, canvas.scrollTop]).toEqual([110, 75]);
    canvas.dispatch("pointerup", { pointerId: 11, clientX: 150, clientY: 165, target: box });
    expect(canvas.dataset.dragging).toBeUndefined();
    expect(get("panel").hidden).toBe(true);

    // Header selects the frame (click + keyboard Enter) with step jump rows; left-click on frame-box closes panel.
    head.onclick!();
    expect(head.attrs["aria-pressed"]).toBe("true");
    expect(
      get("body")
        .all()
        .some((el) => el.tag === "button" && el.className === "struct-item"),
    ).toBe(true);
    canvas.dispatch("pointerdown", { button: 0, pointerId: 12, clientX: 100, clientY: 100, target: box });
    canvas.dispatch("pointerup", { pointerId: 12, clientX: 101, clientY: 101, target: box });
    expect(get("panel").hidden).toBe(true);

    let keyPrevented = false;
    head.onkeydown!({ key: "Enter", preventDefault: () => (keyPrevented = true) });
    expect(keyPrevented).toBe(true);
    expect(head.attrs["aria-pressed"]).toBe("true");
    get("close").onclick!();

    // Left-drag starting on frame-head does not pan (header is interactive).
    canvas.scrollLeft = 50;
    canvas.dispatch("pointerdown", { button: 0, pointerId: 13, clientX: 200, clientY: 200, target: hit });
    canvas.dispatch("pointermove", { pointerId: 13, clientX: 140, clientY: 140, target: hit });
    expect(canvas.dataset.dragging).toBeUndefined();
    expect(canvas.scrollLeft).toBe(50);
  }
});

it("pans with right-drag and middle-drag over cards and edges while preserving ordinary right-click contextmenu and resetting on cancel", async () => {
  const { get } = await browser(projectWorkflowRun(runFixture(reviewSource).input), "offline");
  const canvas = get("canvas");
  const card = get("map").children.find((c) => c.dataset.kind === "agent")!;
  const edgePath = get("map")
    .children.find((c) => c.attrs["data-edge-id"])!
    .children.find((c) => c.attrs.class?.startsWith("edge "))!;
  const dispatchContext = () => {
    let prevented = false;
    canvas.dispatch("contextmenu", { preventDefault: () => (prevented = true) });
    return prevented;
  };
  card.onclick!();
  expect(get("panel").hidden).toBe(false);

  // Right-drag over an agent card pans and suppresses trailing contextmenu without closing selection.
  canvas.scrollLeft = 80;
  canvas.scrollTop = 90;
  canvas.dispatch("pointerdown", { button: 2, pointerId: 20, clientX: 300, clientY: 300, target: card });
  canvas.dispatch("pointermove", { pointerId: 20, clientX: 240, clientY: 250, target: card });
  expect(canvas.dataset.dragging).toBe("true");
  expect([canvas.scrollLeft, canvas.scrollTop]).toEqual([140, 140]);
  canvas.dispatch("pointerup", { pointerId: 20, clientX: 240, clientY: 250, target: card });
  expect(canvas.dataset.dragging).toBeUndefined();
  expect(get("panel").hidden).toBe(false);
  expect(dispatchContext()).toBe(true);

  // Ordinary right-click without movement over an edge preserves contextmenu and keeps selection open.
  canvas.dispatch("pointerdown", { button: 2, pointerId: 21, clientX: 120, clientY: 120, target: edgePath });
  canvas.dispatch("pointermove", { pointerId: 21, clientX: 122, clientY: 121, target: edgePath });
  canvas.dispatch("pointerup", { pointerId: 21, clientX: 122, clientY: 121, target: edgePath });
  expect(dispatchContext()).toBe(false);
  expect(get("panel").hidden).toBe(false);

  // A host may deliver the native menu event on press, before any movement.
  const before = canvas.scrollTop;
  canvas.dispatch("pointerdown", { button: 2, pointerId: 27, clientX: 200, clientY: 200, target: card });
  expect(dispatchContext()).toBe(false);
  canvas.dispatch("pointermove", { pointerId: 27, buttons: 2, clientX: 200, clientY: 170, target: card });
  expect(canvas.scrollTop).toBe(before + 30);
  canvas.dispatch("pointerup", { pointerId: 27, clientX: 200, clientY: 170, target: card });

  // Right-drag over an edge cancelled mid-drag resets both dragging and contextmenu suppression.
  canvas.dispatch("pointerdown", { button: 2, pointerId: 22, clientX: 200, clientY: 200, target: edgePath });
  canvas.dispatch("pointermove", { pointerId: 22, clientX: 160, clientY: 160, target: edgePath });
  expect(canvas.dataset.dragging).toBe("true");
  canvas.dispatch("pointercancel", { pointerId: 22 });
  expect(canvas.dataset.dragging).toBeUndefined();
  expect(dispatchContext()).toBe(false);

  // Contextmenu fired mid-drag is suppressed without poisoning a later ordinary right-click.
  canvas.dispatch("pointerdown", { button: 2, pointerId: 23, clientX: 200, clientY: 200, target: card });
  canvas.dispatch("pointermove", { pointerId: 23, clientX: 170, clientY: 170, target: card });
  expect(dispatchContext()).toBe(true);
  canvas.dispatch("pointerup", { pointerId: 23, clientX: 170, clientY: 170, target: card });
  expect(dispatchContext()).toBe(false);

  // Middle-drag over a card and an edge pans (preventing native autoscroll) and keeps selection intact.
  for (const [pid, target] of [
    [24, card],
    [25, edgePath],
  ] as const) {
    let prevented = false;
    canvas.scrollLeft = 40;
    canvas.scrollTop = 30;
    canvas.dispatch("pointerdown", {
      button: 1,
      pointerId: pid,
      clientX: 250,
      clientY: 220,
      target,
      preventDefault: () => (prevented = true),
    });
    expect(prevented).toBe(true);
    canvas.dispatch("pointermove", { pointerId: pid, clientX: 200, clientY: 190, target });
    expect([canvas.dataset.dragging, canvas.scrollLeft, canvas.scrollTop]).toEqual(["true", 90, 60]);
    canvas.dispatch("pointerup", { pointerId: pid, clientX: 200, clientY: 190, target });
    expect(canvas.dataset.dragging).toBeUndefined();
    expect(get("panel").hidden).toBe(false);
  }
  canvas.dispatch("pointerdown", { button: 1, pointerId: 26, clientX: 10, clientY: 10, target: canvas });
  canvas.dispatch("pointerup", { pointerId: 26, clientX: 10, clientY: 10, target: canvas });
  expect(get("panel").hidden).toBe(false);
});
