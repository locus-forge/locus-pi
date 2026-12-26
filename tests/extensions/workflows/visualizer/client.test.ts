import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import {
  projectWorkflowRun,
  renderLiveBootstrapDocument,
  renderWorkflowDocument,
  type ViewerState,
} from "../../../../extensions/workflows/visualizer/index.js";
import { assistant, conversation, hostile, jsonl, roots, runFixture } from "./fixtures.js";

afterEach(roots.cleanup);

// The inline program gets only the DOM operations and requests expected from this document.
class Element {
  parent: Element | undefined;
  children: Element[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners = new Map<string, Array<(e: unknown) => void>>();
  clientWidth = 360;
  clientHeight = 560;
  scrollLeft = 0;
  scrollTop = 0;
  hidden = false;
  open = false;
  value = "";
  type = "";
  placeholder = "";
  className = "";
  textContent = "";
  onclick?: () => void;
  oninput?: () => void;
  ontoggle?: () => void;
  constructor(readonly tag: string) {}
  setAttribute(key: string, value: string) {
    if (/^on|href|src/iu.test(key)) throw Error("Unexpected executable attribute");
    this.attrs[key] = value;
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  set innerHTML(_value: string) {
    throw Error("Markup sink");
  }
  addEventListener(name: string, fn: (e: unknown) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  dispatch(name: string, event: unknown) {
    for (const fn of this.listeners.get(name) ?? []) fn(event);
  }
  append(child: Element) {
    child.parent?.children.splice(child.parent.children.indexOf(child), 1);
    child.parent = this;
    this.children.push(child);
  }
  replaceChildren() {
    for (const child of this.children) child.parent = undefined;
    this.children = [];
  }
  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = undefined;
  }
  all(): Element[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
}

interface BrowserOptions {
  search?: string;
  transcriptItems?: Array<{ kind: string; text: string }>;
  nextCursor?: number | null;
}

async function browser(
  state: ViewerState,
  mode: "offline" | "live" | "denied" | "transcript-error",
  opts: BrowserOptions = {},
) {
  const html = mode === "offline" ? renderWorkflowDocument(state) : renderLiveBootstrapDocument();
  const ids = new Map<string, Element>();
  for (const match of html.matchAll(/ id="([\w-]+)"/gu)) ids.set(match[1]!, new Element(match[1]!));
  const get = (id: string) => ids.get(id)!;
  if (get("panel")) get("panel").hidden = true;
  if (get("canvas") && get("map")) get("canvas").append(get("map"));
  if (mode === "offline") get("state").textContent = html.match(/type="application\/json">([^<]*)<\/script>/u)![1]!;
  const items = opts.transcriptItems ?? [{ kind: "tool result", text: hostile }];
  const fetch = vi.fn(async (url: string, _options?: unknown) => ({
    ok: mode === "denied" ? false : mode === "transcript-error" ? !url.includes("/transcript") : true,
    json: () =>
      url === "./api/state"
        ? state
        : {
            status: "ready",
            items,
            nextCursor: opts.nextCursor !== undefined ? opts.nextCursor : url.includes("cursor=0") ? 1 : null,
          },
  }));
  const events = new Map<string, (event: { data: string }) => void>();
  const close = vi.fn();
  class Stream {
    constructor(url: string) {
      expect(url).toBe("./events");
    }
    addEventListener(name: string, handler: (event: { data: string }) => void) {
      events.set(name, handler);
    }
    close = close;
  }
  const document = {
    getElementById: get,
    addEventListener: vi.fn(),
    createElement: (tag: string) => new Element(tag),
    createElementNS: (_: string, tag: string) => new Element(tag),
  };
  const history = { replaceState: vi.fn() };
  const open = vi.fn();
  const win = {
    self: null as unknown,
    top: null as unknown,
    innerHeight: 900,
    open,
    addEventListener: vi.fn(),
  };
  win.self = win;
  win.top = win;
  const context = {
    document,
    window: win,
    fetch,
    history,
    URLSearchParams,
    EventSource: Stream,
    location: { hash: "#cap_test", pathname: "/runs/root/", search: opts.search ?? "" },
    setInterval: vi.fn(),
  };
  await runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/u)![1]!, context);
  return { get, fetch, events, close, history, open };
}

it("authenticates before state, then updates the selected card without resetting zoom or evaluating SSE or transcript content", async () => {
  const run = runFixture();
  const slotKey = "slot";
  for (const [i, logicalCallId] of ["one", "one", "two"].entries()) {
    const request = { callId: "call-" + i, logicalCallId, attempt: i === 1 ? 2 : 1, attempts: 2, slotKey };
    run.log("agent_start", request);
    if (i < 2) run.log("agent_end", { ...request, status: i === 0 ? "failed" : "completed" });
  }
  const state = projectWorkflowRun(run.input);
  const { get, fetch, events, close, history } = await browser(state, "live");
  expect(fetch.mock.calls.map((c) => c[0])).toEqual(["./api/auth", "./api/state"]);
  expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST", body: JSON.stringify({ capability: "cap_test" }) });
  expect(history.replaceState).toHaveBeenCalledWith(null, "", "/runs/root/");
  get("in").onclick!();
  const width = get("map").style.width;
  const card = get("map").children.find((c) => c.attrs["data-node-id"] === state.calls[0]!.nodeId)!;
  const find = (text: string) =>
    get("body")
      .all()
      .find((c) => c.textContent === text);
  card.onclick!();
  await vi.waitFor(() => expect(find(hostile)).toBeDefined());
  expect(fetch.mock.calls.at(-1)![0]).toBe("./api/runs/root/calls/call-2/transcript?cursor=0&limit=40");
  find("More messages")!.onclick!();
  expect(fetch.mock.calls.at(-1)![0]).toContain("cursor=1");
  find("iter 1")!.onclick!();
  expect(fetch.mock.calls.at(-1)![0]).toContain("/call-1/");
  find("attempt 1/2")!.onclick!();
  expect(fetch.mock.calls.at(-1)![0]).toContain("/call-0/");
  state.calls[0]!.attempts[0]!.error = hostile;
  state.graph.nodes[0]!.status = "failed";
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

it("renders Final result, Sent prompt vs Prompt template, dialogue filter chips + search, Expand, Open in new tab, and ?call deep-link", async () => {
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
  const { get, open } = await browser(state, "live", {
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

  // Final result and Sent prompt are top-level; Prompt template sits inside <details>.
  expect(findText("Final result")).toBeDefined();
  expect(findText("VERDICT: READY")).toBeDefined();
  expect(findText("Sent prompt")).toBeDefined();
  expect(findText("Resolved user prompt for PR #131")).toBeDefined();
  const details = get("body")
    .all()
    .find((el) => el.tag === "details")!;
  expect(details.all().some((el) => el.textContent === "Prompt template")).toBe(true);
  expect(details.all().some((el) => el.textContent.includes("Template:"))).toBe(true);

  // Unloaded pages note is shown when nextCursor != null.
  expect(
    get("body")
      .all()
      .some((el) => el.textContent.includes("Unloaded pages remain")),
  ).toBe(true);

  // Filter chips: All -> Chat (hides tools) -> Prompts (user only).
  findText("Chat")!.onclick!();
  expect(findText("file contents here")).toBeUndefined();
  expect(findText("Final narrative explanation")).toBeDefined();
  expect(
    get("body")
      .all()
      .filter((el) => el.tag === "article"),
  ).toHaveLength(2);

  findText("Prompts")!.onclick!();
  expect(findText("Final narrative explanation")).toBeUndefined();
  expect(
    get("body")
      .all()
      .filter((el) => el.tag === "article"),
  ).toHaveLength(1);

  // Instant search filters loaded messages.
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

  // Collapse / Expand toggle and Open in new tab action (no href attribute!).
  findText("Collapse")!.onclick!();
  expect(get("panel").dataset.expanded).toBeUndefined();
  findText("Open in new tab")!.onclick!();
  expect(open).toHaveBeenCalledWith("./?call=root%2Fcall-1", "_blank", "noopener");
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
  expect(bodyElements.some((c) => c.tag === "h3" && c.textContent === "Decision")).toBe(true);
  expect(bodyElements.some((c) => c.tag === "pre" && c.textContent.includes('"value": "revise"'))).toBe(true);
});
