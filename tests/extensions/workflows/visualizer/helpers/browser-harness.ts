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
  parent: MockElement | undefined;
  children: MockElement[] = [];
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
  selectionStart = 0;
  selectionEnd = 0;
  type = "";
  placeholder = "";
  className = "";
  textContent = "";
  onclick?: () => void;
  oninput?: () => void;
  ontoggle?: () => void;
  constructor(
    readonly tag: string,
    readonly doc?: { activeElement: MockElement; body: MockElement },
  ) {}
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
  nextCursor?: number | null;
  failAfterTerminal?: boolean;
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
    getElementById: (id: string) => ids.get(id)!,
    addEventListener: vi.fn(),
    createElement: (tag: string) => new MockElement(tag, document),
    createElementNS: (_: string, tag: string) => new MockElement(tag, document),
  };
  const ids = new Map<string, MockElement>();
  for (const match of html.matchAll(/ id="([\w-]+)"/gu)) ids.set(match[1]!, new MockElement(match[1]!, document));
  const get = (id: string) => ids.get(id)!;
  if (get("panel")) get("panel").hidden = true;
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
              items,
              nextCursor: opts.nextCursor !== undefined ? opts.nextCursor : url.includes("cursor=0") ? 1 : null,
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
  return { get, fetch, events, close, history, open, document };
}
