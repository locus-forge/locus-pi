import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFauxCore, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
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

it("drops an active mid-tool-cycle user steer without leaving an orphaned toolUse call", async () => {
  const { ctx, start, ask, reply, main, provider } = fixture();
  ask("completed");
  reply("done");
  ask("run tool");
  main.appendMessage(
    fauxAssistantMessage([fauxToolCall("bash", { command: "ls" }, { id: "tc-1" })], { stopReason: "toolUse" }),
  );
  ask("steering message mid-tool-cycle");
  ctx.isIdle = () => false;

  const contexts: unknown[] = [];
  provider.setResponses([
    (context) => {
      contexts.push(context);
      return fauxAssistantMessage("side answer");
    },
  ]);

  const side = await start();
  expect(side.history).toHaveLength(2);
  expect(JSON.stringify(side.history)).toContain("done");
  expect(JSON.stringify(side.history)).not.toContain("tc-1");
  expect(JSON.stringify(side.history)).not.toContain("steering message");

  await side.prompt("quick question");
  expect(side.error).toBeUndefined();
  expect(contexts).toHaveLength(1);
  expect(JSON.stringify(contexts[0])).not.toContain("tc-1");
  expect(side.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});

it("slices back past trailing toolResult and multi-step toolUse cycles with steering", async () => {
  const { ctx, start, ask, reply, main } = fixture();
  ask("completed");
  reply("done");
  ask("multi step");
  main.appendMessage(
    fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" }, { id: "tc-1" })], { stopReason: "toolUse" }),
  );
  main.appendMessage({
    role: "toolResult",
    toolCallId: "tc-1",
    toolName: "read",
    content: [{ type: "text", text: "contents" }],
    isError: false,
    timestamp: Date.now(),
  });
  ctx.isIdle = () => false;

  const afterToolResult = await start();
  expect(afterToolResult.history).toHaveLength(2);
  expect(JSON.stringify(afterToolResult.history)).not.toContain("tc-1");

  main.appendMessage(
    fauxAssistantMessage([fauxToolCall("edit", { path: "a.ts" }, { id: "tc-2" })], { stopReason: "toolUse" }),
  );
  ask("another steer");
  const afterSecondSteer = await start();
  expect(afterSecondSteer.history).toHaveLength(2);
  expect(JSON.stringify(afterSecondSteer.history)).not.toContain("tc-2");
});

it("skips incomplete assistant stopReasons and returns empty history when no completed turn exists", async () => {
  const { ctx, start, ask, main, provider } = fixture();
  ctx.isIdle = () => false;
  ask("first in-flight");
  main.appendMessage(
    fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" }, { id: "tc-first" })], { stopReason: "toolUse" }),
  );
  ask("steer on first turn");

  const empty = await start();
  expect(empty.history).toEqual([]);
  provider.setResponses([fauxAssistantMessage("ok")]);
  await empty.prompt("still works");
  expect(empty.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });

  // Once a completed length-stopped turn exists, incomplete trailing assistant turns are skipped.
  main.appendMessage(fauxAssistantMessage("truncated answer", { stopReason: "length" }));
  ask("next question");
  for (const stopReason of [undefined, "pending", "error", "aborted", "deferred"] as const) {
    const partial = fauxAssistantMessage("partial");
    (partial as { stopReason?: unknown }).stopReason = stopReason;
    main.appendMessage(partial);
  }
  const sliced = await start();
  expect(sliced.history.at(-1)).toMatchObject({ role: "assistant", stopReason: "length" });
  expect(JSON.stringify(sliced.history)).not.toContain("partial");
});

it("handles message_update and message_end safely when messages is empty", async () => {
  const { start, changed } = fixture();
  const listeners: Array<(event: unknown) => void> = [];
  const subscribeSpy = vi.spyOn(AgentSession.prototype, "subscribe").mockImplementation(function (
    this: AgentSession,
    listener: Parameters<AgentSession["subscribe"]>[0],
  ) {
    listeners.push(listener as (event: unknown) => void);
    return () => {};
  });
  try {
    const side = await start();
    expect(listeners).toHaveLength(1);
    const updateMsg = fauxAssistantMessage("streaming", { stopReason: "pending" });
    listeners[0]!({ type: "message_update", message: updateMsg });
    expect(side.messages).toHaveLength(1);
    expect(side.messages[0]).toBe(updateMsg);
    expect("-1" in side.messages).toBe(false);

    const endMsg = fauxAssistantMessage("failed", { stopReason: "error", errorMessage: "boom" });
    listeners[0]!({ type: "message_end", message: endMsg });
    expect(side.messages).toHaveLength(1);
    expect(side.messages[0]).toBe(endMsg);
    expect(side.error).toBe("boom");
    expect(changed).toHaveBeenCalledTimes(2);

    // Direct message_end with empty messages array
    const second = await start();
    const directEnd = fauxAssistantMessage("done");
    listeners[1]!({ type: "message_end", message: directEnd });
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0]).toBe(directEnd);
    expect("-1" in second.messages).toBe(false);

    // Role mismatch on message_update without a preceding message_start pushes instead of overwriting
    const third = await start();
    const userMsg = { role: "user", content: "hello", timestamp: Date.now() };
    const assistantUpdate = fauxAssistantMessage("reply", { stopReason: "pending" });
    listeners[2]!({ type: "message_start", message: userMsg });
    listeners[2]!({ type: "message_update", message: assistantUpdate });
    expect(third.messages).toEqual([userMsg, assistantUpdate]);
  } finally {
    subscribeSpy.mockRestore();
  }
});

it("preserves compaction and context_edit before an in-flight turn while excluding mid-turn compaction", async () => {
  const { ctx, start, ask, reply, main, provider } = fixture();
  ask("old pre-compaction question");
  reply("old pre-compaction answer");
  const keptUserId = ask("kept question");
  const keptReplyId = reply("original kept answer");
  main.appendCompaction("compacted prior history", keptUserId, 1000);
  main.appendContextEdit(keptReplyId, { content: [{ type: "text", text: "edited kept answer" }] });

  const inflightUserId = ask("in-flight prompt");
  main.appendMessage(
    fauxAssistantMessage([fauxToolCall("bash", { command: "ls" }, { id: "tc-inflight" })], { stopReason: "toolUse" }),
  );
  main.appendCompaction("mid-turn compaction should be excluded", inflightUserId, 2000);
  ctx.isIdle = () => false;

  const contexts: unknown[] = [];
  provider.setResponses([
    (context) => {
      contexts.push(context);
      return fauxAssistantMessage("side answer");
    },
  ]);

  const side = await start();
  await side.prompt("side check");

  expect(contexts).toHaveLength(1);
  const serialized = JSON.stringify(contexts[0]);
  expect(serialized).toContain("compacted prior history");
  expect(serialized).not.toContain("old pre-compaction");
  expect(serialized).toContain("edited kept answer");
  expect(serialized).not.toContain("original kept answer");
  expect(serialized).not.toContain("in-flight prompt");
  expect(serialized).not.toContain("tc-inflight");
  expect(serialized).not.toContain("mid-turn compaction should be excluded");
});
