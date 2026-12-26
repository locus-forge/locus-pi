import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import {
  projectWorkflowRun,
  renderLiveBootstrapDocument,
  renderWorkflowDocument,
  type ViewerState,
} from "../../../../extensions/workflows/visualizer/index.js";
import { hostile, roots, runFixture } from "./fixtures.js";

afterEach(roots.cleanup);

// The inline program gets only the DOM operations and requests expected from this document.
class Element {
  parent: Element | undefined;
  children: Element[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  clientWidth = 360;
  textContent = "";
  onclick?: () => void;
  constructor(readonly tag: string) {}
  setAttribute(key: string, value: string) {
    if (/^on|href|src/iu.test(key)) throw Error("Unexpected executable attribute");
    this.attrs[key] = value;
  }
  set innerHTML(_value: string) {
    throw Error("Markup sink");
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
async function browser(state: ViewerState, mode: "offline" | "live" | "denied" | "transcript-error") {
  const html = mode === "offline" ? renderWorkflowDocument(state) : renderLiveBootstrapDocument();
  const ids = new Map<string, Element>();
  for (const match of html.matchAll(/ id="(\w+)"/gu)) ids.set(match[1]!, new Element(match[1]!));
  const get = (id: string) => ids.get(id)!;
  if (mode === "offline") get("state").textContent = html.match(/type="application\/json">([^<]*)<\/script>/u)![1]!;
  const fetch = vi.fn(async (url: string, _options?: unknown) => ({
    ok: mode === "denied" ? false : mode === "transcript-error" ? !url.includes("/transcript") : true,
    json: () =>
      url === "./api/state"
        ? state
        : {
            status: "ready",
            items: [{ kind: "tool result", text: hostile }],
            nextCursor: url.includes("cursor=0") ? 1 : null,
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
  const context = {
    document,
    fetch,
    history,
    EventSource: Stream,
    location: { hash: "#cap_test", pathname: "/runs/root/" },
    setInterval: vi.fn(),
  };
  await runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/u)![1]!, context);
  return { get, fetch, events, close, history };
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
