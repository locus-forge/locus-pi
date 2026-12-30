import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getKeybindings,
  setKeybindings,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  type Component,
  type Editor,
  type TUI,
} from "@earendil-works/pi-tui";
import { createHarness } from "../../../test-harness.js";
import { SideChat, registerSideCommands } from "../../../../extensions/agents/side-chat/chat.js";
import { AgentScreen } from "../../../../extensions/agents/fleet/screens/agent-screen.js";
import { guardCommandCenterInput } from "../../../../extensions/agents/fleet/command-center/editor.js";
import { snapshotStatusLine } from "../../../../extensions/status-line/footer.js";
import { SIDE_CHAT_STATUS } from "../../../../extensions/_shared/agent-runtime/ui/status-line-render.js";

const original = getKeybindings();
beforeEach(() =>
  setKeybindings(
    new KeybindingsManager({
      ...TUI_KEYBINDINGS,
      "app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
    }),
  ),
);
afterEach(() => {
  vi.useRealTimers();
  setKeybindings(original);
});

function conversation() {
  return {
    history: [],
    messages: [] as string[],
    busy: false,
    error: undefined,
    prompt: vi.fn(async function (this: { messages: string[] }, text: string) {
      this.messages.push(text);
    }),
    cancel: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
}

function setup() {
  const h = createHarness();
  const ctx = Object.assign(h.ctx, { hasUI: true });
  const create = vi.fn(async () => conversation());
  let focused: Editor;
  const tui = {
    terminal: { rows: 24, columns: 140 },
    requestRender() {},
    setLayoutRoot() {},
    setFocus(component: Editor) {
      focused = component;
    },
  } as unknown as TUI & { setLayoutRoot(component: Component): void };
  const main = vi.fn(() => screen.suspend());
  const chat: SideChat = new SideChat(
    async (_ctx, ready) => {
      screen.showSide();
      ready();
    },
    () => {},
    create,
  );
  const screen: AgentScreen = new AgentScreen(tui, main, vi.fn(), undefined, undefined, chat);
  registerSideCommands(h.pi, () => chat);
  const invoke = async (text: string, name = "side") => h.commands.get(name)!.handler(text, ctx);
  const key = (data: string) => focused.handleInput(data);
  const submit = (text: string) => {
    focused.setText(text);
    key("\r");
  };
  return { h, ctx, create, chat, screen, main, invoke, key, submit, editor: () => focused };
}

it("runs one question in a single independent chat, supports aliases and restores the draft on return", async () => {
  const { h, ctx, chat, screen, create, invoke, submit, key, editor, main } = setup();
  await invoke("");
  expect(create).not.toHaveBeenCalled();
  await invoke("why?", "btw");
  const session = await create.mock.results[0]!.value;
  expect(session.prompt).toHaveBeenCalledExactlyOnceWith("why?");
  expect(
    snapshotStatusLine(ctx, {
      getGitBranch: () => null,
      getExtensionStatuses: () => h.statuses,
      getAvailableProviderCount: () => 1,
      onBranchChange: () => () => {},
    }).controls,
  ).toContain("F2 → Side chat · ready");
  const side = editor();
  key("\x1b");
  expect(main).not.toHaveBeenCalled();
  for (const name of ["side", "btw", "btv"]) submit("/" + name + " nested");
  expect(session.prompt).toHaveBeenCalledTimes(1);
  submit("follow-up");
  expect(session.prompt).toHaveBeenLastCalledWith("follow-up");
  side.setText("draft");
  key("\x1bOQ");
  expect(main).toHaveBeenCalledTimes(1);
  expect(session.dispose).not.toHaveBeenCalled();
  await invoke("", "btv");
  expect(editor()).toBe(side);
  expect(editor().getText()).toBe("draft");
  expect(create).toHaveBeenCalledTimes(1);
  expect(h.sentMessages).toEqual([]);
  expect(h.sentUserMessages).toEqual([]);
  submit("/close");
  expect(chat.session).toBeUndefined();
  expect(session.dispose).toHaveBeenCalledOnce();
  expect(h.statuses.has(SIDE_CHAT_STATUS)).toBe(false);
  screen.dispose();
});

it("returns from the menu to its origin, and can select main and side independently", async () => {
  const { screen, invoke, key, main, editor, submit } = setup();
  await invoke("first");
  const side = editor();
  key("\x1b[D");
  expect(editor()).not.toBe(side);
  key("\x1bOQ");
  expect(main).not.toHaveBeenCalled();
  key("\x1b");
  expect(editor()).toBe(side);
  submit("/ps");
  key("\x1b[A");
  key("\r");
  expect(main).toHaveBeenCalledOnce();
  vi.useFakeTimers();
  screen.list();
  expect(vi.getTimerCount()).toBe(1);
  editor().render(120);
  key("\x1b[B");
  key("\r");
  expect(editor()).toBe(side);
  expect(vi.getTimerCount()).toBe(0);
  screen.dispose();
});

it("protects streaming work until explicitly cancelled or closed", async () => {
  const { create, invoke, submit, key, chat, screen, editor } = setup();
  await invoke("first");
  const session = await create.mock.results[0]!.value;
  session.busy = true;
  submit("unfinished");
  expect(editor().getText()).toBe("unfinished");
  submit("/cancel");
  expect(session.cancel).toHaveBeenCalledOnce();
  submit("/close");
  key("\x1b");
  expect(chat.session).toBe(session);
  submit("/close");
  key("y");
  expect(session.dispose).toHaveBeenCalledOnce();
  screen.dispose();
});

it("requires a choice before replacing a chat and ignores async startup after shutdown", async () => {
  const { h, create, invoke, chat, screen } = setup();
  await invoke("first");
  const original = chat.session!;
  h.selectQueue.push("Cancel");
  await invoke("unwanted");
  expect(original.prompt).toHaveBeenCalledTimes(1);
  await invoke("continue");
  expect(original.prompt).toHaveBeenLastCalledWith("continue");
  h.selectQueue.push(String(h.selectCalls[0]!.options[1]));
  await invoke("replacement");
  expect(original.dispose).toHaveBeenCalledOnce();
  expect(chat.session).not.toBe(original);
  expect(chat.session!.prompt).toHaveBeenCalledExactlyOnceWith("replacement");
  chat.close();
  const pending = invoke("too late");
  chat.dispose();
  await pending;
  const abandoned = await create.mock.results.at(-1)!.value;
  expect(abandoned.dispose).toHaveBeenCalledOnce();
  expect(abandoned.prompt).not.toHaveBeenCalled();
  screen.dispose();
});

it("leaves F2 to completion, paste, configured keys and other extension shortcuts", () => {
  const open = vi.fn(),
    toggle = vi.fn(() => true);
  const editor = {
    handleInput: vi.fn(),
    getExpandedText: () => "draft",
    isShowingAutocomplete: vi.fn(() => false),
    onExtensionShortcut: vi.fn(() => false),
  };
  guardCommandCenterInput(editor, open, toggle);
  editor.isShowingAutocomplete.mockReturnValueOnce(true);
  editor.handleInput("\x1bOQ");
  editor.handleInput("\x1b[200~");
  editor.handleInput("\x1bOQ");
  editor.handleInput("\x1b[201~");
  editor.onExtensionShortcut.mockReturnValueOnce(true);
  editor.handleInput("\x1bOQ");
  getKeybindings().setUserBindings({ "tui.editor.cursorLeft": "f2" });
  editor.handleInput("\x1bOQ");
  expect(toggle).not.toHaveBeenCalled();
  getKeybindings().setUserBindings({});
  editor.handleInput("\x1b[12~");
  expect(toggle).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
});

it("does not send a question if the terminal cannot open, or if Pi is headless", async () => {
  const h = createHarness();
  const create = vi.fn(async () => conversation());
  const chat = new SideChat(
    async () => {
      throw new Error("no renderer");
    },
    () => {},
    create,
  );
  const headless = createHarness(undefined, { mode: "rpc" });
  await chat.open(headless.ctx, "not in RPC");
  expect(create).not.toHaveBeenCalled();
  await chat.open(Object.assign(h.ctx, { hasUI: true }), "no invisible requests");
  expect(h.notifications.join(" ")).toContain("no renderer");
  expect((await create.mock.results[0]!.value).prompt).not.toHaveBeenCalled();
  chat.dispose();
});
