import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFauxCore, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "../../../../extensions/_shared/host/pi-api.js";
import { createSideSession, type SideSession } from "../../../../extensions/agents/side-chat/session.js";

const sessions: SideSession[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const chat of sessions.splice(0)) chat.dispose();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "locus-side-test-"));
  dirs.push(cwd);
  vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
  const main = SessionManager.inMemory(cwd);
  const provider = fauxProvider({ tokensPerSecond: 100000 });
  const ctx = {
    cwd,
    sessionManager: main,
    model: provider.getModel(),
    modelRegistry: { getRegisteredNativeProvider: () => provider.provider },
    isIdle: () => true,
  } as unknown as ExtensionContext;
  const changed = vi.fn();
  return {
    ctx,
    main,
    provider,
    changed,
    ask: (content: string) => main.appendMessage({ role: "user", content, timestamp: Date.now() }),
    reply: (text: string) => main.appendMessage(fauxAssistantMessage(text)),
    start: async () => {
      const chat = await createSideSession(ctx, changed);
      sessions.push(chat);
      return chat;
    },
  };
}

it("keeps the full active path for the viewport and Pi's compacted context for the side model", async () => {
  const { main, provider, ask, reply, start, changed } = fixture();
  ask("old question");
  const fork = reply("old answer");
  ask("sibling");
  reply("sibling answer");
  main.branch(fork);
  const retained = ask("kept question");
  reply("latest answer");
  main.appendCompaction("earlier summary", retained, 1000);
  const before = structuredClone(main.getEntries());
  const calls: unknown[] = [];
  provider.setResponses(
    ["first", "second"].map((text) => (context) => {
      calls.push(context);
      return fauxAssistantMessage(text);
    }),
  );
  const side = await start();
  expect(side.history).toHaveLength(4);
  expect(JSON.stringify(side.history)).toContain("old answer");
  expect(JSON.stringify(side.history)).not.toContain("sibling");
  expect(side.messages).toEqual([]);
  const sending = side.prompt("/new is literal text");
  expect(side.busy).toBe(true);
  await sending;
  expect(side.error).toBeUndefined();
  expect(side.busy).toBe(false);
  expect(main.getEntries()).toEqual(before);
  ask("future main");
  await side.prompt("follow up");
  expect(calls).toHaveLength(2);
  const first = JSON.stringify(calls[0]);
  expect(first).toContain("earlier summary");
  expect(first).toContain("latest answer");
  expect(first).toContain("/new is literal text");
  expect(first).not.toMatch(/old question|sibling/);
  expect(JSON.stringify(calls[1])).not.toContain("future main");
  expect(JSON.stringify(calls[1])).toContain("first");
  expect(side.messages).toHaveLength(4);
  expect(changed).toHaveBeenCalled();
  side.dispose();
  expect(main.getEntries().slice(0, -1)).toEqual(before);
  await expect(side.prompt("late")).rejects.toThrow();
});

it("accepts the first question even with no saved main conversation", async () => {
  const { main, start, provider } = fixture();
  provider.setResponses([fauxAssistantMessage("ready")]);
  const side = await start();
  await side.prompt("empty");
  expect(side.history).toEqual([]);
  expect(main.getEntries()).toEqual([]);
  expect(side.messages).toMatchObject([{ role: "user" }, { role: "assistant" }]);
});

it("omits the in-flight request instead of copying a partial tool call", async () => {
  const { ctx, start, ask, reply, main } = fixture();
  ask("completed");
  reply("done");
  ask("pending");
  main.appendMessage(fauxAssistantMessage("waiting", { stopReason: "toolUse" }));
  ctx.isIdle = () => false;
  const side = await start();
  expect(side.history).toHaveLength(2);
  expect(JSON.stringify(side.history)).toContain("done");
  expect(main.getBranch()).toHaveLength(4);
});

it.each(["cancel", "dispose"] as const)("blocks requests if %s happens before Pi starts the model", async (action) => {
  const { provider, start, changed } = fixture();
  provider.setResponses([fauxAssistantMessage("only the next question may reach the provider")]);
  const side = await start();
  const pending = side.prompt("never deliver");
  await side[action]();
  const updates = changed.mock.calls.length;
  await pending;
  expect(provider.state.callCount).toBe(0);
  if (action === "dispose") expect(changed).toHaveBeenCalledTimes(updates);
  else {
    expect(side.busy).toBe(false);
    await side.prompt("next");
    expect(provider.state.callCount).toBe(1);
  }
});

it("refuses virtual routing before replacing the existing chat", async () => {
  const { ctx, start } = fixture();
  ctx.model = { ...ctx.model!, api: "pi-virtual" };
  await expect(start()).rejects.toThrow("concrete model");
});

it("uses the parent registry when credentials exist only for this Pi process", async () => {
  const { ctx, start } = fixture();
  const transport = createFauxCore({ provider: "process-only", tokensPerSecond: 100000 });
  transport.setResponses([fauxAssistantMessage("from the selected provider")]);
  const hasConfiguredAuth = vi.fn(() => true);
  const streamSimple = vi.fn(transport.streamSimple);
  Object.assign(ctx, { model: transport.getModel(), modelRegistry: { hasConfiguredAuth, streamSimple } });
  const chat = await start();
  await chat.prompt("use the parent provider");
  expect(hasConfiguredAuth).toHaveBeenCalledWith(ctx.model);
  expect(streamSimple).toHaveBeenCalledTimes(1);
  expect(chat.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});
