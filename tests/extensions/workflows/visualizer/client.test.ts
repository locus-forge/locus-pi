import { chmodSync, writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { projectWorkflowRunWithExcerpts } from "../../../../extensions/workflows/visualizer/projection.js";
import { projectWorkflowRun } from "../../../../extensions/workflows/visualizer/index.js";
import { browser } from "./helpers/browser-harness.js";
import { assistant, conversation, hostile, jsonl, roots, runFixture, simple } from "./fixtures.js";

afterEach(roots.cleanup);
type DomGet = Awaited<ReturnType<typeof browser>>["get"];
const bodyAll = (get: DomGet) => get("body").all();
const hasText = (get: DomGet, text: string) => bodyAll(get).some((el) => el.textContent === text);

it("authenticates before state, then updates the selected card without resetting zoom or evaluating SSE or transcript content", async () => {
  const run = runFixture();
  const slotKey = "slot";
  for (const [i, logicalCallId] of ["one", "one", "two"].entries()) {
    const request = { callId: "call-" + i, logicalCallId, attempt: i === 1 ? 2 : 1, attempts: 2, slotKey };
    run.log("agent_start", request);
    if (i < 2) run.log("agent_end", { ...request, status: i === 0 ? "failed" : "completed" });
  }
  const state = projectWorkflowRun(run.input);
  const { get, fetch, events, close, history } = await browser(state, "live", {
    nextCursor: 1,
    nextItems: [{ kind: "assistant", text: "second page" }],
  });
  expect(fetch.mock.calls.map((c) => c[0])).toEqual(["./api/auth", "./api/state"]);
  expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST", body: JSON.stringify({ capability: "cap_test" }) });
  expect(history.replaceState).toHaveBeenCalledWith(null, "", "/runs/root/");
  // Start with the latest visit, then inspect an earlier physical retry.
  get("in").onclick!();
  const width = get("map").style.width;
  const visits = get("map").children.filter((c) => c.attrs["data-node-id"] === state.calls[0]!.nodeId);
  const card = visits[0]!;
  const find = (text: string) =>
    get("body")
      .all()
      .find((c) => c.textContent === text);
  visits[1]!.onclick!();
  await vi.waitFor(() => expect(find(hostile)).toBeDefined());
  expect(fetch.mock.calls.at(-2)![0]).toBe("./api/runs/root/calls/call-2/transcript?cursor=0&limit=40");
  expect(find("second page")).toBeDefined();
  expect(fetch.mock.calls.at(-1)![0]).toContain("cursor=1");
  find("iter 1")!.onclick!();
  expect(fetch.mock.calls.at(-1)![0]).toContain("/call-1/");
  find("attempt 1/2")!.onclick!();
  expect(fetch.mock.calls.at(-1)![0]).toContain("/call-0/");
  state.calls[0]!.attempts[0]!.error = hostile;
  state.runScene!.cards[1]!.status = "failed";
  state.runScene!.cards[1]!.statusLabel = "✕ failed";
  state.graph.meta.name = hostile;
  events.get("state")!({ data: JSON.stringify(state) });
  expect(get("map").children).toContain(card);
  expect(card.attrs["aria-pressed"]).toBe("true");
  expect(card.dataset.status).toBe("failed");
  expect(get("map").style.width).toBe(width);
  expect(get("name").textContent).toBe(hostile);
  expect(find(hostile)).toBeDefined();
  expect(
    get("body")
      .all()
      .some((c) => ["script", "img", "svg"].includes(c.tag)),
  ).toBe(false);
  events.get("terminal")!({ data: JSON.stringify(state) });
  expect(close).toHaveBeenCalledOnce();
});

it("supports pointer drag-to-pan without clearing selection, click-outside close, and panel scroll discipline", async () => {
  const twoAgents = `export default async function run({agent}) {
    await agent("first prompt", { label: "first", title: "First step" });
    return agent("second prompt", { label: "second", title: "Second step" });
  }`;
  const run = runFixture(twoAgents);
  run.log("agent_start", { callId: "c1", label: "first" });
  run.end("c1", conversation("resolved first") + jsonl(assistant("a1", "u")), { label: "first" });
  run.log("agent_start", { callId: "c2", label: "second" });
  const state = projectWorkflowRun(run.input);
  const { get, events } = await browser(state, "live");
  const canvas = get("canvas");
  const panel = get("panel");
  const cards = get("map").children.filter((c) => c.dataset.kind === "agent");
  expect(cards).toHaveLength(2);

  // Activity bar reports active agent and Focus active scrolls canvas on demand.
  expect(get("activityText").textContent).toContain("Now running");
  expect(get("activityText").textContent).toContain("Second step");
  expect(get("focus-active").hidden).toBe(false);
  get("focus-active").onclick!();
  expect(canvas.scrollTop).toBeGreaterThanOrEqual(0);

  // Select card 1, simulate user scrolling down inside inspector.
  cards[0]!.onclick!();
  expect(panel.hidden).toBe(false);
  panel.scrollTop = 240;

  // SSE update for the ALREADY-selected card preserves panel.scrollTop.
  events.get("state")!({ data: JSON.stringify(state) });
  expect(panel.scrollTop).toBe(240);

  // Dragging >= 5px on empty canvas pans scrollLeft/scrollTop WITHOUT clearing selection.
  canvas.scrollLeft = 100;
  canvas.scrollTop = 80;
  canvas.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 200, clientY: 200, target: get("map") });
  canvas.dispatch("pointermove", { pointerId: 1, clientX: 160, clientY: 170, target: get("map") });
  expect(canvas.dataset.dragging).toBe("true");
  expect(canvas.scrollLeft).toBe(140);
  expect(canvas.scrollTop).toBe(110);
  canvas.dispatch("pointerup", { pointerId: 1, clientX: 160, clientY: 170, target: get("map") });
  expect(canvas.dataset.dragging).toBeUndefined();
  expect(panel.hidden).toBe(false);
  expect(cards[0]!.attrs["aria-pressed"]).toBe("true");

  // Selecting a DIFFERENT card resets panel.scrollTop to 0 (no white void).
  panel.scrollTop = 310;
  cards[1]!.onclick!();
  expect(panel.scrollTop).toBe(0);
  expect(cards[1]!.attrs["aria-pressed"]).toBe("true");
  expect(cards[0]!.attrs["aria-pressed"]).toBe("false");

  // Clean click (< 5px) on empty canvas clears selection just like close/Escape.
  canvas.dispatch("pointerdown", { button: 0, pointerId: 2, clientX: 50, clientY: 50, target: canvas });
  canvas.dispatch("pointerup", { pointerId: 2, clientX: 52, clientY: 51, target: canvas });
  expect(panel.hidden).toBe(true);
  expect(cards[1]!.attrs["aria-pressed"]).toBe("false");
});

it("renders a compact result, filters and Pi session in a sandbox or new tab for a ?call deep-link", async () => {
  const source = `export default async function run({agent}, input) { return agent(\`Template: \${input}\`, { label: "review", title: "Review change" }); }`;
  const run = runFixture(source);
  const answer = run.store.recordAgentEvidence({
    callId: "call-1",
    name: "review",
    text: "VERDICT: READY",
    replayed: false,
  });
  run.log("agent_start", { callId: "call-1", label: "review" });
  run.end("call-1", conversation("Resolved user prompt for PR #131") + jsonl(assistant("a1", "u")), {
    answerArtifact: answer.answer,
  });
  run.settle("completed");
  const state = projectWorkflowRun(run.input);

  const dialogueItems = [
    { kind: "user", text: "Resolved user prompt for PR #131" },
    { kind: "tool call · read_file", text: '{"path":"layout.ts"}' },
    { kind: "tool result · read_file", text: "file contents here" },
    { kind: "assistant", text: "Final narrative explanation" },
  ];
  const { get, open, events } = await browser(state, "live", {
    search: "?call=" + encodeURIComponent("root/call-1"),
    transcriptItems: dialogueItems,
    nextCursor: 4,
  });

  // ?call deep-link auto-opens the matching card in expanded mode.
  expect(get("panel").hidden).toBe(false);
  expect(get("panel").dataset.expanded).toBe("true");
  const findText = (text: string) =>
    get("body")
      .all()
      .find((el) => el.textContent === text);

  await vi.waitFor(() => expect(findText("file contents here")).toBeDefined());

  // Keep the task in the transcript, with just a short set of facts below it.
  expect(findText("Final result")).toBeDefined();
  expect(findText("VERDICT: READY")).toBeDefined();
  expect(findText("Sent prompt")).toBeUndefined();
  expect(findText("Resolved user prompt for PR #131")).toBeDefined();
  const details = bodyAll(get).find((el) => el.tag === "details")!;
  expect(details.open).toBe(false);
  expect(details.all()).toContain(findText("Details"));
  expect(details.all().some((el) => el.textContent.includes("Template:"))).toBe(false);
  expect(findText("More messages")).toBeUndefined();

  // The final value from the journal can differ from the assistant's narrative.
  findText("Chat")!.onclick!();
  expect(findText("file contents here")).toBeUndefined();
  expect(findText("Final narrative explanation")).toBeDefined();
  expect(
    get("body")
      .all()
      .filter((el) => el.tag === "article"),
  ).toHaveLength(3);

  const sender = bodyAll(get).find((el) => el.tag === "select")!;
  sender.value = "User";
  sender.oninput!();
  expect(findText("Final narrative explanation")).toBeUndefined();
  expect(
    get("body")
      .all()
      .filter((el) => el.tag === "article"),
  ).toHaveLength(1);

  // Instant search filters loaded messages.
  sender.value = "all";
  sender.oninput!();
  findText("All")!.onclick!();
  const searchInput = get("body")
    .all()
    .find((el) => el.tag === "input")!;
  searchInput.value = "layout.ts";
  searchInput.oninput!();
  expect(
    get("body")
      .all()
      .filter((el) => el.tag === "article"),
  ).toHaveLength(1);
  expect(findText('{"path":"layout.ts"}')).toBeDefined();

  const route = "./api/runs/root/calls/call-1/pi.html";
  const frame = () => bodyAll(get).find((el) => el.tag === "iframe");
  expect(frame()).toBeUndefined();
  findText("Open in new tab")!.onclick!();
  expect(open).toHaveBeenCalledWith(route, "_blank", "noopener,noreferrer");
  findText("View in Pi")!.onclick!();
  const firstFrame = frame()!;
  expect(firstFrame.attrs.sandbox).toBe("allow-scripts");
  expect(firstFrame).toMatchObject({ src: route });
  events.get("state")!({ data: JSON.stringify(state) });
  expect(frame()).toBe(firstFrame);
  findText("Back to overview")!.onclick!();
  expect(frame()).toBeUndefined();
  expect(searchInput.value).toBe("layout.ts");
  findText("View in Pi")!.onclick!();
  events.get("terminal")!({ data: JSON.stringify({ ...state, excerpts: [] }) });
  expect(frame()).toBeUndefined();
  expect(findText("View in Pi")).toBeUndefined();
  expect(findText("Open in new tab")).toBeUndefined();
});

it("makes no requests offline and fetches no evidence on denied authentication", async () => {
  const run = runFixture();
  const state = projectWorkflowRun(run.input);
  const offline = await browser(state, "offline");
  expect(offline.get("map").children.length).toBeGreaterThan(1);
  expect(offline.fetch).not.toHaveBeenCalled();
  const denied = await browser(state, "denied");
  expect(denied.fetch.mock.calls.map((c) => c[0])).toEqual(["./api/auth"]);
  expect(denied.events.size).toBe(0);
});

it("replaces previous transcript error placeholders instead of stacking duplicates across failed refreshes", async () => {
  const choiceSource = `export default async function run({agent}) { return agent("decide", { label: "gate", choice: ["accept", "revise"] }); }`;
  const run = runFixture(choiceSource);
  run.log("agent_start", { callId: "live-call", label: "gate", slotKey: "slot" });
  const liveState = projectWorkflowRun(run.input);
  const { get, fetch, events } = await browser(liveState, "transcript-error");
  const card = get("map").children.find((c) => c.attrs["data-node-id"] === liveState.calls[0]!.nodeId)!;
  const unavailableCount = () =>
    get("body")
      .all()
      .filter((c) => c.tag === "p" && c.textContent === "Transcript unavailable").length;
  card.onclick!();
  await vi.waitFor(() => expect(unavailableCount()).toBe(1));
  events.get("state")!({ data: JSON.stringify(liveState) });
  await vi.waitFor(() => expect(fetch.mock.calls.filter((c) => c[0].includes("/transcript"))).toHaveLength(2));
  expect(unavailableCount()).toBe(1);
  run.log("agent_end", { callId: "live-call", label: "gate", slotKey: "slot", status: "completed" });
  run.log("log", {
    source: "runtime",
    message: "[workflow:choice]",
    callId: "live-call",
    label: "gate",
    choiceDecision: { value: "revise", source: "validated", returnVia: "tool", attempts: 1 },
  });
  const decidedState = projectWorkflowRun(run.input);
  events.get("state")!({ data: JSON.stringify(decidedState) });
  const bodyElements = get("body").all();
  expect(bodyElements.some((c) => c.tag === "h3" && c.textContent === "Final result")).toBe(true);
  expect(bodyElements.some((c) => c.tag === "strong" && c.textContent === "revise")).toBe(true);
});

it("preserves dialogue search focus, caret selection, filter, scroll, and zoom across SSE updates and keeps dialogue readable after terminal shutdown", async () => {
  const twoStep = `export default async function run({agent}) {
    await agent("first", { label: "first", title: "Step 1" });
    return agent("second", { label: "second", title: "Step 2" });
  }`;
  const run = runFixture(twoStep);
  run.log("agent_start", { callId: "c1", label: "first", slotKey: "s1" });
  run.end("c1", conversation("step one prompt") + jsonl(assistant("a1", "u")), { label: "first", slotKey: "s1" });
  run.log("agent_start", { callId: "c2", label: "second", slotKey: "s2" });
  run.live("c2", conversation("live alpha prompt") + jsonl(assistant("a2", "u")));
  const liveState = projectWorkflowRun(run.input);
  const { get, events, document } = await browser(liveState, "live", {
    failAfterTerminal: true,
    transcriptItems: [
      { kind: "user", text: "live alpha prompt" },
      { kind: "tool call · read", text: "alpha tool" },
      { kind: "assistant", text: "alpha answer" },
    ],
    nextCursor: null,
  });

  get("in").onclick!();
  const zoomedWidth = get("map").style.width;
  const secondCard = get("map").children.filter((c) => c.dataset.kind === "agent")[1]!;
  secondCard.onclick!();
  await vi.waitFor(() => expect(hasText(get, "alpha answer")).toBe(true));
  // Activate Chat filter, focus search input, type query, position caret [2, 4], scroll panel.
  bodyAll(get).find((el) => el.textContent === "Chat")!.onclick!();
  const searchInput = bodyAll(get).find((el) => el.tag === "input")!;
  searchInput.focus();
  searchInput.value = "alpha";
  searchInput.setSelectionRange(2, 4);
  searchInput.oninput!();
  get("panel").scrollTop = 180;

  // Fire SSE state update: searchInput must NEVER be detached/blurred; state stays intact.
  events.get("state")!({ data: JSON.stringify(liveState) });
  expect(document.activeElement).toBe(searchInput);
  expect(bodyAll(get)).toContain(searchInput);
  expect(searchInput.selectionStart).toBe(2);
  expect(searchInput.selectionEnd).toBe(4);
  expect(searchInput.value).toBe("alpha");
  expect(bodyAll(get).find((el) => el.textContent === "Chat")!.attrs["aria-pressed"]).toBe("true");
  expect(get("panel").scrollTop).toBe(180);
  expect(get("map").style.width).toBe(zoomedWidth);

  // Now finalize with embedded excerpts; live server closes (fetch throws ECONNREFUSED).
  run.end("c2", conversation("settled alpha prompt") + jsonl(assistant("a2", "u")), { label: "second", slotKey: "s2" });
  run.settle("completed");
  const terminalState = projectWorkflowRunWithExcerpts(run.input).state;
  events.get("terminal")!({ data: JSON.stringify(terminalState) });
  expect(get("notice").textContent).toContain("/workflows view root");
  expect(hasText(get, "Transcript unavailable")).toBe(false);
  // Clicking the other card AFTER server shutdown renders embedded excerpt instead of Transcript unavailable.
  const firstCard = get("map").children.filter((c) => c.dataset.kind === "agent")[0]!;
  firstCard.onclick!();
  expect(hasText(get, "step one prompt")).toBe(true);
  expect(hasText(get, "Transcript unavailable")).toBe(false);
});

it("remaps pre-start invokeWorkflow selection on SSE expansion and displays skipped/failed child disposition in card and inspector", async () => {
  const parentSource = `export default async function run(dsl) {
    await dsl.invokeWorkflow({ key: "sub", child: "boundaries" });
  }`;
  const root = runFixture(parentSource);
  const { projectRoot, runId } = root.input;
  const loc = { storageRootRunId: runId, kind: "child" } as const;
  const initialState = projectWorkflowRun(root.input);
  const { get, events } = await browser(initialState, "live", { nextCursor: null });

  // Select unstarted invokeWorkflow card before [workflow:child-start].
  const wrapperCard = get("map").children.find((c) => c.dataset.kind === "invokeWorkflow")!;
  wrapperCard.onclick!();
  expect(get("panel").hidden).toBe(false);

  // Child starts and collapses into inner agent card -> selection remaps automatically!
  const child = runFixture(simple, "child-live", projectRoot, loc);
  root.log("log", {
    source: "runtime",
    message: `[workflow:child-start] key="sub" runId=${child.input.runId} childScriptSha256=${child.scriptIdentity.scriptSha256}`,
  });
  child.log("agent_start", { callId: "c1", slotKey: "s" });
  child.live("c1", conversation("child live turn"));
  events.get("state")!({ data: JSON.stringify(projectWorkflowRun(root.input)) });
  const collapsedCard = get("map").children.find((c) => c.dataset.kind === "agent")!;
  expect(collapsedCard.attrs["aria-pressed"]).toBe("true");
  expect(collapsedCard.dataset.status).toBe("running");
  expect(hasText(get, "Child workflow: boundaries · running")).toBe(true);

  // Inner agent finishes, but enclosing child fails -> red failed status + explicit Child workflow line!
  child.end("c1", conversation("inner done") + jsonl(assistant("a1", "u")), { slotKey: "s" });
  child.settle("failed");
  events.get("state")!({ data: JSON.stringify(projectWorkflowRun(root.input)) });
  expect(collapsedCard.dataset.status).toBe("failed");
  expect(hasText(get, "Child workflow: boundaries · failed")).toBe(true);

  // Skipped child via --resume shows skipped status + reused prior run note while keeping recorded attempt inspectable.
  const resumeRoot = runFixture(parentSource, "resume-root", projectRoot, { storageRootRunId: runId, kind: "attempt" });
  const prior = runFixture(simple, "prior-child", projectRoot, loc);
  prior.log("agent_start", { callId: "c1", slotKey: "s" });
  prior.end("c1", conversation("prior turn"), { slotKey: "s" });
  prior.settle("completed");
  resumeRoot.log("log", {
    source: "runtime",
    message: `[workflow:child-skip] key="sub" sourceRunId=${prior.input.runId} childScriptSha256=${prior.scriptIdentity.scriptSha256}`,
  });
  const skippedDom = await browser(projectWorkflowRunWithExcerpts(resumeRoot.input).state, "offline");
  const skippedCard = skippedDom.get("map").children.find((c) => c.dataset.kind === "agent")!;
  expect(skippedCard.dataset.status).toBe("skipped");
  skippedCard.onclick!();
  expect(hasText(skippedDom.get, "Child workflow: boundaries · skipped (reused prior run)")).toBe(true);
  expect(hasText(skippedDom.get, "prior turn")).toBe(true);

  // Tampered child transitions to unavailable card cleanly.
  chmodSync(child.scriptIdentity.snapshotPath, 0o600);
  writeFileSync(child.scriptIdentity.snapshotPath, "tampered");
  events.get("state")!({ data: JSON.stringify(projectWorkflowRun(root.input)) });
  const unavailableCard = get("map").children.find((c) => c.dataset.kind === "invokeWorkflow")!;
  expect(unavailableCard.dataset.status).toBe("unavailable");
  expect(unavailableCard.attrs["aria-pressed"]).toBe("true");
});

it("clears cached unverified live dialogue on terminal settlement when settled evidence is tampered, failed without transcript, or budget-omitted", async () => {
  const openLiveDrawer = async (runId: string, liveText: string) => {
    const run = runFixture(simple, runId);
    run.log("agent_start", { callId: "c1", slotKey: "s1" });
    run.live("c1", conversation(liveText));
    const dom = await browser(projectWorkflowRun(run.input), "live", {
      failAfterTerminal: true,
      transcriptItems: [{ kind: "user", text: liveText }],
      nextCursor: null,
    });
    dom.get("map").children.find((c) => c.dataset.kind === "agent")!.onclick!();
    await vi.waitFor(() => expect(hasText(dom.get, liveText)).toBe(true));
    const searchInput = bodyAll(dom.get).find((el) => el.tag === "input")!;
    searchInput.focus();
    return { run, dom, searchInput };
  };

  // (a) Tampered settled transcriptArtifact -> telemetry.status === "unavailable", excerpts: []
  const tampered = await openLiveDrawer("tampered-term", "live unverified tampered");
  const settledFile = tampered.run.end("c1", conversation("settled") + jsonl(assistant("a1", "u")), { slotKey: "s1" });
  chmodSync(settledFile, 0o600);
  writeFileSync(settledFile, "corrupted transcript bytes");
  tampered.run.settle("completed");
  const tamperedTerminal = projectWorkflowRunWithExcerpts(tampered.run.input).state;
  expect(tamperedTerminal.excerpts).toEqual([]);
  tampered.dom.events.get("terminal")!({ data: JSON.stringify(tamperedTerminal) });
  expect(bodyAll(tampered.dom.get).filter((el) => el.tag === "article")).toHaveLength(0);
  expect(hasText(tampered.dom.get, "live unverified tampered")).toBe(false);
  expect(bodyAll(tampered.dom.get).some((el) => el.tag === "p" && el.textContent === "unavailable")).toBe(true);
  expect(tampered.dom.get("notice").textContent).not.toContain("showing embedded dialogue");
  expect(bodyAll(tampered.dom.get)).toContain(tampered.searchInput);
  expect(tampered.dom.document.activeElement).toBe(tampered.searchInput);

  // (b) Call-scoped terminal error without transcriptArtifact -> unavailable, prior live messages removed
  const errored = await openLiveDrawer("error-term", "live unverified pre-error");
  errored.run.log("error", { callId: "c1", message: "child execution failed" });
  errored.run.settle("failed");
  const errorTerminal = projectWorkflowRunWithExcerpts(errored.run.input).state;
  expect(errorTerminal.excerpts).toEqual([]);
  errored.dom.events.get("terminal")!({ data: JSON.stringify(errorTerminal) });
  expect(bodyAll(errored.dom.get).filter((el) => el.tag === "article")).toHaveLength(0);
  expect(hasText(errored.dom.get, "live unverified pre-error")).toBe(false);
  expect(bodyAll(errored.dom.get).some((el) => el.tag === "p" && el.textContent === "unavailable")).toBe(true);
  expect(errored.dom.get("notice").textContent).not.toContain("showing embedded dialogue");
  expect(bodyAll(errored.dom.get)).toContain(errored.searchInput);

  // (c) Ready settled telemetry with excerpt omitted by snapshot budget -> budget notice, prior live messages removed
  const omitted = await openLiveDrawer("budget-term", "live unverified pre-budget");
  omitted.run.end("c1", conversation("settled") + jsonl(assistant("a1", "u")), { slotKey: "s1" });
  omitted.run.settle("completed");
  const budgetTerminal = projectWorkflowRunWithExcerpts(omitted.run.input).state;
  budgetTerminal.excerpts = [];
  budgetTerminal.truncated = true;
  omitted.dom.events.get("terminal")!({ data: JSON.stringify(budgetTerminal) });
  expect(hasText(omitted.dom.get, "live unverified pre-budget")).toBe(false);
  expect(hasText(omitted.dom.get, "settled")).toBe(true);
  expect(hasText(omitted.dom.get, "For additional activity, use /workflows view budget-term")).toBe(true);
  expect(bodyAll(omitted.dom.get)).toContain(omitted.searchInput);
});
