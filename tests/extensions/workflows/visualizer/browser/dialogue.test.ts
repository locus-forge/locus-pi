import { afterEach, expect, it, vi } from "vitest";
import { projectWorkflowRun, readWorkflowTranscript } from "../../../../../extensions/workflows/visualizer/index.js";
import { browser } from "../helpers/browser-harness.js";
import { hostile, jsonl, roots, runFixture } from "../fixtures.js";

afterEach(roots.cleanup);

function richSessionJsonl(): string {
  const ts = "2026-12-26T13:15:00.000Z";
  return jsonl(
    { type: "session", version: 3, id: "s-rich", timestamp: ts, cwd: "/tmp" },
    { type: "model_change", id: "m1", parentId: null, timestamp: ts, provider: "openai-codex", modelId: "gpt-6.1-sol" },
    { type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: ts, thinkingLevel: "medium" },
    {
      type: "message",
      id: "u1",
      parentId: "t1",
      timestamp: ts,
      message: {
        role: "user",
        content:
          '<skill name="code-review" location="/tmp/SKILL.md">\nCheck **safety** first.\n</skill>\n\nInspect the visualizer diff',
      },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: ts,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Need to inspect layout.ts and run git diff." },
          {
            type: "toolCall",
            id: "tc-read",
            name: "read",
            arguments: { path: "/home/alice/repo/layout.ts", offset: 10, limit: 20 },
          },
          { type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "git diff --stat" } },
          { type: "toolCall", id: "tc-edit", name: "edit", arguments: { path: "canvas.ts" } },
          {
            type: "toolCall",
            id: "tc-ret",
            name: "workflow_return",
            arguments: { decision: "accept", note: "all clear" },
          },
        ],
      },
    },
    {
      type: "message",
      id: "r1",
      parentId: "a1",
      timestamp: ts,
      message: {
        role: "toolResult",
        toolCallId: "tc-read",
        toolName: "read",
        content: [{ type: "text", text: "line 10\nline 11\nline 12" }],
        isError: false,
      },
    },
    {
      type: "message",
      id: "r2",
      parentId: "r1",
      timestamp: ts,
      message: {
        role: "toolResult",
        toolCallId: "tc-bash",
        toolName: "bash",
        content: [{ type: "text", text: "fatal: bad revision" }],
        isError: true,
      },
    },
    {
      type: "message",
      id: "r3",
      parentId: "r2",
      timestamp: ts,
      message: {
        role: "toolResult",
        toolCallId: "tc-edit",
        toolName: "edit",
        content: [{ type: "text", text: "Applied edit" }],
        details: { diff: "@@ -1,2 +1,2 @@\n-oldLine()\n+newLine()\n keep()" },
        isError: false,
      },
    },
    {
      type: "message",
      id: "r4",
      parentId: "r3",
      timestamp: ts,
      message: {
        role: "toolResult",
        toolCallId: "tc-ret",
        toolName: "workflow_return",
        content: [{ type: "text", text: "recorded" }],
        isError: false,
      },
    },
    {
      type: "compaction",
      id: "c1",
      parentId: "r4",
      timestamp: ts,
      tokensBefore: 42000,
      summary: "Compacted earlier inspection turns.",
      firstKeptEntryId: "a2",
    },
    {
      type: "custom_message",
      id: "cm1",
      parentId: "c1",
      timestamp: ts,
      customType: "audit-note",
      content: "Hidden internal marker",
      display: false,
    },
    {
      type: "message",
      id: "a2",
      parentId: "cm1",
      timestamp: ts,
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: [
              "## Review verdict",
              "",
              "- **Safe** in `canvas.ts` and *clean* ~~old~~",
              "- See [Pi docs](https://pi.dev) and [bad](javascript:alert(1))",
              "",
              "> Verified all edge cases",
              "",
              "| Check | Status |",
              "| --- | --- |",
              "| XSS | Pass |",
              "",
              "```ts",
              "const ok = true;",
              "```",
              "### ",
              "```ts title=overview",
              "const more = 1;",
              "```",
              "",
              hostile,
            ].join("\n"),
          },
        ],
      },
    },
  );
}

it("keeps displayable summaries, diffs, skills and compactions without opaque fields or settings", () => {
  const run = runFixture();
  run.log("agent_start", { callId: "c-rich", label: "review" });
  run.end("c-rich", richSessionJsonl(), { label: "review" });
  run.settle("completed");

  const page = readWorkflowTranscript({ ...run.input, evidenceRunId: "root", callId: "c-rich", limit: 100 });
  expect(page.status).toBe("ready");

  const user = page.items.find((i) => i.kind === "user");
  expect(user).toMatchObject({
    skillName: "code-review",
    skillBody: "Check **safety** first.",
    text: "Inspect the visualizer diff",
  });
  expect(page.items.some((i) => i.kind === "thinking" || i.kind.startsWith("event"))).toBe(false);
  expect(page.items[0]?.kind).toBe("user");
  expect(page.items.find((i) => i.kind === "compaction")?.toolSummary).toContain("42");

  const readCall = page.items.find((i) => i.toolCallId === "tc-read" && i.kind === "tool call · read");
  expect(readCall?.toolSummary).toBe("read ~/repo/layout.ts:10-29");
  expect(page.items.find((i) => i.toolCallId === "tc-bash" && i.kind === "tool call · bash")?.toolSummary).toBe(
    "$ git diff --stat",
  );
  expect(page.items.find((i) => i.toolCallId === "tc-bash" && i.kind === "tool result · bash")?.isError).toBe(true);
  expect(page.items.find((i) => i.toolCallId === "tc-edit" && i.kind === "tool result · edit")?.diff).toContain(
    "+newLine()",
  );
  expect(
    page.items.find((i) => i.toolCallId === "tc-ret" && i.kind === "tool call · workflow_return")?.toolSummary,
  ).toBe("workflow_return · decision=accept, note=all clear");
});

it("pairs tool calls, filters the summary without internal events, and renders safe DOM Markdown", async () => {
  const run = runFixture();
  const answer = run.store.recordAgentEvidence({
    callId: "c-rich",
    name: "review",
    text: "## Summary\n\n- **All good** in `dialogue.ts`",
    replayed: false,
  });
  run.log("agent_start", { callId: "c-rich", label: "review" });
  run.end("c-rich", richSessionJsonl(), { label: "review", answerArtifact: answer.answer });
  run.settle("completed");

  const page = readWorkflowTranscript({ ...run.input, evidenceRunId: "root", callId: "c-rich", limit: 100 });
  const state = projectWorkflowRun(run.input);
  const { get, events } = await browser(state, "live", {
    transcriptItems: page.items,
    nextCursor: null,
  });

  const card = get("map").children.find((c) => c.dataset.kind === "agent")!;
  card.onclick!();
  await vi.waitFor(() =>
    expect(
      get("body")
        .all()
        .some((el) => el.className.includes("tool-exec")),
    ).toBe(true),
  );

  const bodyAll = () => get("body").all();
  const articles = () => bodyAll().filter((el) => el.tag === "article");
  const findBtn = (label: string) => bodyAll().find((el) => el.tag === "button" && el.textContent === label);

  // Default filter hides low-level settings events (model/thinking/audit-note) and pairs 4 tool calls + results into 4 cards.
  const toolCards = articles().filter((a) => a.className.includes("tool-exec"));
  expect(toolCards).toHaveLength(4);
  expect(articles().some((a) => a.className === "msg-event")).toBe(false);
  expect(bodyAll().some((el) => el.textContent === "read ~/repo/layout.ts:10-29")).toBe(true);
  expect(bodyAll().some((el) => el.textContent === "$ git diff --stat")).toBe(true);
  expect(bodyAll().some((el) => el.textContent === "edit canvas.ts")).toBe(true);
  expect(bodyAll().some((el) => el.textContent === "workflow_return · decision=accept, note=all clear")).toBe(true);
  expect(toolCards.find((a) => a.dataset.toolStatus === "error")).toBeDefined();

  // Calls and results share one collapsed card.
  const firstToolBody = toolCards[0]!.all().find((el) => el.className === "tool-body")!;
  const firstToolTrigger = toolCards[0]!.all().find((el) => el.tag === "button")!;
  expect(firstToolBody.hidden).toBe(true);
  expect(firstToolTrigger.attrs["aria-expanded"]).toBe("false");

  // Edit tool card includes color-coded diff lines inside its collapsible body.
  expect(bodyAll().some((el) => el.className === "diff-added" && el.textContent === "+newLine()")).toBe(true);
  expect(bodyAll().some((el) => el.className === "diff-removed" && el.textContent === "-oldLine()")).toBe(true);

  // Expanding one tool card manually survives an SSE state update.
  firstToolTrigger.onclick!();
  expect(firstToolBody.hidden).toBe(false);
  expect(firstToolTrigger.attrs["aria-expanded"]).toBe("true");
  events.get("state")!({ data: JSON.stringify(state) });
  const reloadedFirstBody = articles()
    .filter((a) => a.className.includes("tool-exec"))[0]!
    .all()
    .find((el) => el.className === "tool-body")!;
  expect(reloadedFirstBody.hidden).toBe(false);

  expect(bodyAll().some((el) => el.textContent.startsWith("event ·"))).toBe(false);
  expect(bodyAll().some((el) => el.textContent === "Hidden internal marker")).toBe(false);
  expect(findBtn("Events")).toBeUndefined();
  expect(findBtn("Show thinking")).toBeUndefined();

  findBtn("Tools")!.onclick!();
  expect(articles().every((a) => a.className.includes("tool-exec"))).toBe(true);
  expect(articles()).toHaveLength(4);

  findBtn("Chat")!.onclick!();
  expect(articles().some((a) => a.className.includes("tool-exec"))).toBe(false);
  expect(articles().some((a) => a.className === "msg-user")).toBe(true);
  expect(articles().some((a) => a.className === "msg-assistant")).toBe(true);

  const sender = bodyAll().find((el) => el.tag === "select")!;
  sender.value = "User";
  sender.oninput!();
  expect(articles()).toHaveLength(1);
  expect(articles()[0]!.className).toBe("msg-user");

  sender.value = "Agent";
  sender.oninput!();
  expect(articles().every((a) => a.className === "msg-assistant")).toBe(true);
  findBtn("Thinking")!.onclick!();
  expect(articles()).toHaveLength(1);
  const summary = articles()[0]!;
  const summaryBody = summary.all().find((el) => el.className === "tool-body")!;
  expect(summaryBody.hidden).toBe(true);
  summary.all().find((el) => el.tag === "button")!.onclick!();
  expect(summaryBody.hidden).toBe(false);
  expect(summaryBody.all().some((el) => el.textContent.includes("Need to inspect layout.ts"))).toBe(true);
  findBtn("Result")!.onclick!();
  expect(articles()).toHaveLength(1);
  expect(articles()[0]!.dataset.final).toBe("true");
  sender.value = "all";
  sender.oninput!();
  findBtn("All")!.onclick!();
  expect(articles()).toHaveLength(9);
  expect(articles().every((a) => a.all().some((el) => el.attrs["aria-expanded"] !== undefined))).toBe(true);

  // Safe DOM Markdown rendered headings, lists, bold/italic/strike/code, blockquote, table, fenced code, safe links, and verbatim hostile text with zero href/script/img.
  expect(bodyAll().some((el) => el.tag === "h4" && el.textContent === "Review verdict")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "strong" && el.textContent === "Safe")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "code" && el.textContent === "canvas.ts")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "em" && el.textContent === "clean")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "s" && el.textContent === "old")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "blockquote" && el.textContent === "Verified all edge cases")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "table")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "code" && el.textContent === "const ok = true;")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "code" && el.textContent === "const more = 1;")).toBe(true);
  expect(bodyAll().some((el) => el.tag === "p" && el.textContent === "### ")).toBe(true);
  const safeLink = bodyAll().find((el) => el.className === "md-link" && el.textContent === "Pi docs")!;
  expect(safeLink.attrs.title).toBe("https://pi.dev");
  expect(safeLink.attrs.href).toBeUndefined();
  const unsafeLink = bodyAll().find((el) => el.className === "md-link" && el.textContent === "bad")!;
  expect(unsafeLink.attrs.title).toBeUndefined();
  expect(bodyAll().some((el) => el.textContent === hostile)).toBe(true);
  expect(bodyAll().some((el) => ["a", "script", "img", "svg"].includes(el.tag))).toBe(false);
});

it("keeps long user prompts folded across updates and reopens the original text, including prompt capsules", async () => {
  const run = runFixture();
  run.log("agent_start", { callId: "c1", label: "review" });
  run.end("c1", richSessionJsonl(), { label: "review" });
  const state = projectWorkflowRun(run.input);
  const capsule = 'Run a task.\n\nPrompt capsule:\n{"task":"inspect"}';
  const long = "Check this. ".repeat(100);
  const { get, events } = await browser(state, "live", {
    transcriptItems: [capsule, long, "Short request"].map((text) => ({ kind: "user", text })),
    nextCursor: null,
  });
  get("map").children.find((el) => el.dataset.kind === "agent")!.onclick!();
  const users = () =>
    get("body")
      .all()
      .filter((el) => el.className === "msg-user");
  await vi.waitFor(() => expect(users()).toHaveLength(3));
  const folded = (i: number) =>
    users()
      [i]!.all()
      .find((el) => el.className === "tool-body")!;
  const toggle = () =>
    users()[0]!
      .all()
      .find((el) => el.tag === "button")!.onclick!();
  expect(folded(0).hidden).toBe(true);
  expect(folded(1).hidden).toBe(true);
  expect(folded(2).hidden).toBe(true);
  users()[2]!
    .all()
    .find((el) => el.tag === "button")!.onclick!();
  expect(folded(2).hidden).toBe(false);
  expect(
    users()[2]!
      .all()
      .some((el) => el.textContent === "Short request"),
  ).toBe(true);
  toggle();
  expect(folded(0).hidden).toBe(false);
  expect(
    folded(0)
      .all()
      .some((el) => el.textContent === capsule),
  ).toBe(true);
  events.get("state")!({ data: JSON.stringify(state) });
  expect(folded(0).hidden).toBe(false);
  toggle();
  expect(folded(0).hidden).toBe(true);
});

it("distinguishes source preview from a branch not reached in a run and never exposes internal slot names", async () => {
  const run = runFixture();
  const state = projectWorkflowRun(run.input);
  const source = { ...state, status: "Source preview" };
  delete source.runId;
  for (const preview of [true, false]) {
    const { get } = await browser(preview ? source : state, "offline");
    const card = get("map").children.find((el) => el.dataset.kind === "agent")!;
    card.onclick!();
    const expected = preview ? "Prompt template" : "Not reached in this run";
    expect(
      get("body")
        .all()
        .some((el) => el.textContent === expected),
    ).toBe(true);
    expect(card.all().some((el) => el.textContent === "Not reached")).toBe(!preview);
  }
  for (const id of ["1", "2"]) {
    const data = { callId: "c" + id, slotKey: "review\u001flabel\u001eparallel-" + id + "\u001f1", label: "review" };
    run.log("agent_start", data);
    run.end(data.callId, richSessionJsonl(), data);
  }
  run.settle("completed");
  const { get, open } = await browser(projectWorkflowRun(run.input), "live");
  get("map")
    .children.filter((el) => el.dataset.kind === "agent")
    .at(-1)!.onclick!();
  const find = (text: string) =>
    get("body")
      .all()
      .find((el) => el.textContent === text)!;
  expect(
    get("body")
      .all()
      .every((el) => !/[\u001e\u001f]|parallel-/u.test(el.textContent)),
  ).toBe(true);
  expect(find("iter 2").attrs["aria-pressed"]).toBe("true");
  find("iter 1").onclick!();
  find("Open in new tab").onclick!();
  expect(open.mock.calls[0]![0]).toBe("./api/runs/root/calls/c1/pi.html");
});

it("offers Pi only while an agent has readable, server-backed session evidence", async () => {
  const run = runFixture();
  run.log("agent_start", { callId: "c1", label: "review" });
  const { get, events } = await browser(projectWorkflowRun(run.input), "live");
  const button = (label: string) =>
    get("body")
      .all()
      .find((el) => el.textContent === label);
  get("map").children.find((el) => el.dataset.kind === "agent")!.onclick!();
  expect(button("View in Pi")).toBeUndefined();
  expect(button("Open in new tab")).toBeUndefined();
  run.live("c1", richSessionJsonl());
  const ready = projectWorkflowRun(run.input);
  events.get("state")!({ data: JSON.stringify(ready) });
  button("View in Pi")!.onclick!();
  const iframe = () =>
    get("body")
      .all()
      .find((el) => el.tag === "iframe");
  expect(iframe()).toMatchObject({ src: "./api/runs/root/calls/c1/pi.html" });
  expect(iframe()!.attrs.referrerpolicy).toBe("no-referrer");
  expect(iframe()!.attrs.sandbox).toBe("allow-scripts");
  run.log("agent_end", { callId: "c1", label: "review", status: "failed" });
  events.get("state")!({ data: JSON.stringify(projectWorkflowRun(run.input)) });
  expect(iframe()).toBeUndefined();
  expect(button("Open in new tab")).toBeUndefined();

  const snapshot = await browser(ready, "offline");
  snapshot.get("map").children.find((el) => el.dataset.kind === "agent")!.onclick!();
  expect(
    snapshot
      .get("body")
      .all()
      .some((el) => el.textContent === "View in Pi" || el.tag === "iframe"),
  ).toBe(false);
  expect(snapshot.fetch).not.toHaveBeenCalled();
});
