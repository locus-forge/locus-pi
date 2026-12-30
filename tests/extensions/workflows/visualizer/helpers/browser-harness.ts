import { runInNewContext } from "node:vm";
import { expect, vi } from "vitest";
import {
  renderLiveBootstrapDocument,
  renderWorkflowDocument,
  type ViewerState,
} from "../../../../../extensions/workflows/visualizer/index.js";
import { hostile } from "../fixtures.js";

// The inline program gets only the DOM operations and requests expected from this document.
export class MockElement {
  id?: string;
  parent: MockElement | undefined;
  children: MockElement[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners = new Map<string, Array<(e: unknown) => void>>();
  clientWidth = 360;
  clientHeight = 560;
  offsetTop = 0;
  scrollLeft = 0;
  scrollTop = 0;
  hidden = false;
  open = false;
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  type = "";
  placeholder = "";
  className = "";
  textContent = "";
  onclick?: () => void;
  onkeydown?: (e: unknown) => void;
  oninput?: () => void;
  ontoggle?: () => void;
  constructor(
    readonly tag: string,
    readonly doc?: { activeElement: MockElement; body: MockElement },
  ) {}
  getBoundingClientRect() {
    return { top: this.offsetTop, bottom: this.offsetTop + this.clientHeight };
  }
  focus() {
    if (this.doc) this.doc.activeElement = this;
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  #blurIfActive(subtree: MockElement) {
    if (this.doc && subtree.all().includes(this.doc.activeElement)) {
      this.doc.activeElement = this.doc.body;
    }
  }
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
  append(child: MockElement) {
    if (child.parent) {
      this.#blurIfActive(child);
      child.parent.children.splice(child.parent.children.indexOf(child), 1);
    }
    child.parent = this;
    this.children.push(child);
  }
  replaceChildren() {
    for (const child of this.children) {
      this.#blurIfActive(child);
      child.parent = undefined;
    }
    this.children = [];
  }
  remove() {
    if (!this.parent) return;
    this.#blurIfActive(this);
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = undefined;
  }
  all(): MockElement[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
}

export interface BrowserOptions {
  search?: string;
  transcriptItems?: Array<{ kind: string; text: string }>;
  transcriptRequest?: string;
  transcriptResult?: string;
  nextCursor?: number | null;
  nextItems?: Array<{ kind: string; text: string }>;
  failAfterTerminal?: boolean;
  embedded?: boolean;
  innerHeight?: number;
  innerWidth?: number;
  workspaceTop?: number;
  workspaceWidth?: number;
}

export async function browser(
  state: ViewerState,
  mode: "offline" | "live" | "denied" | "transcript-error",
  opts: BrowserOptions = {},
) {
  const html = mode === "offline" ? renderWorkflowDocument(state) : renderLiveBootstrapDocument();
  const docBody = new MockElement("body");
  const document = {
    body: docBody,
    activeElement: docBody,
    hasFocus: () => true,
    getElementById: (id: string): MockElement | undefined =>
      ids.get(id) ??
      ids
        .get("body")
        ?.all()
        .find((e) => e.id === id),
    addEventListener: vi.fn(),
    createElement: (tag: string) => new MockElement(tag, document),
    createElementNS: (_: string, tag: string) => new MockElement(tag, document),
  };
  const ids = new Map<string, MockElement>();
  for (const match of html.matchAll(/ id="([\w-]+)"/gu)) ids.set(match[1]!, new MockElement(match[1]!, document));
  const get = (id: string) => ids.get(id)!;
  if (get("panel")) {
    get("panel").hidden = true;
    get("panel").clientWidth = 400;
  }
  if (get("panel-resizer")) get("panel-resizer").hidden = true;
  if (get("workspace")) {
    get("workspace").offsetTop = opts.workspaceTop ?? 104;
    get("workspace").clientWidth = opts.workspaceWidth ?? 1200;
  }
  if (get("canvas") && get("map")) get("canvas").append(get("map"));
  if (mode === "offline") get("state").textContent = html.match(/type="application\/json">([^<]*)<\/script>/u)![1]!;
  const items = opts.transcriptItems ?? [{ kind: "tool result", text: hostile }];
  let serverClosed = false;
  const fetch = vi.fn(async (url: string, _options?: unknown) => {
    if (serverClosed) throw new Error("ECONNREFUSED");
    return {
      ok: mode === "denied" ? false : mode === "transcript-error" ? !url.includes("/transcript") : true,
      json: () =>
        url === "./api/state"
          ? state
          : {
              status: "ready",
              requestText: url.includes("cursor=0") ? opts.transcriptRequest : undefined,
              resultText: url.includes("cursor=0") ? opts.transcriptResult : undefined,
              items: url.includes("cursor=0") ? items : (opts.nextItems ?? []),
              nextCursor: url.includes("cursor=0") ? (opts.nextCursor ?? null) : null,
            },
    };
  });
  const events = new Map<string, (event: { data: string }) => void>();
  const close = vi.fn(() => {
    if (opts.failAfterTerminal) serverClosed = true;
  });
  class Stream {
    constructor(url: string) {
      expect(url).toBe("./events");
    }
    addEventListener(name: string, handler: (event: { data: string }) => void) {
      events.set(name, handler);
    }
    close = close;
  }
  const history = { replaceState: vi.fn() };
  const open = vi.fn();
  const winListeners = new Map<string, Array<() => void>>();
  const win = {
    self: null as unknown,
    top: null as unknown,
    innerHeight: opts.innerHeight ?? 900,
    innerWidth: opts.innerWidth ?? 1200,
    open,
    addEventListener: vi.fn((name: string, fn: () => void) => {
      winListeners.set(name, [...(winListeners.get(name) ?? []), fn]);
    }),
    dispatch(name: string) {
      for (const fn of winListeners.get(name) ?? []) fn();
    },
  };
  win.self = win;
  win.top = opts.embedded ? {} : win;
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
  return { get, fetch, events, close, history, open, document, window: win };
}
