import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { writeWorkflowRunSnapshotHtml } from "../../../../../extensions/workflows/visualizer/index.js";
import {
  projectWorkflowRunForServer,
  readWorkflowTranscript,
} from "../../../../../extensions/workflows/visualizer/projection.js";
import { assistant, conversation, embedded, hostile, jsonl, roots, runFixture } from "../fixtures.js";
import { browser, MockElement } from "../helpers/browser-harness.js";

afterEach(roots.cleanup);

const task = "Read the source and answer in full.\n\n---\n\n" + "資料 🚀 ".repeat(2200) + "\nEnd of request.";
const answer = "Answer begins. " + "Résumé of checks. ".repeat(1200) + "End of result.";
function review(request = task, result = answer) {
  const run = runFixture();
  const capsule =
    "Run the requested sub-agent task in this child session.\n\nPrompt capsule:\n" +
    JSON.stringify(
      {
        version: "locus.agent.prompt.v2",
        task: "## Workflow execution context\n\nInternal setup\n\n---\n\n" + request,
      },
      null,
      2,
    ) +
    "\n\nFinish normally.";
  const callId = "review";
  run.log("agent_start", { callId });
  const { answer: answerArtifact } = run.store.recordAgentEvidence({
    callId,
    name: "review",
    text: result,
    replayed: false,
  });
  const final = assistant("agent", "u");
  final.message.content[0]!.text = result;
  run.end(callId, conversation(capsule) + jsonl(final), { answerArtifact });
  run.settle();
  return run;
}

it("shows the entire request before the verified answer and keeps both complete in the saved dialogue", async () => {
  const run = review();
  const file = writeWorkflowRunSnapshotHtml(run.input);
  const state = embedded(file);
  const { get } = await browser(state, "offline");
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  const all = get("body").all();
  const request = all.find((e) => e.className === "request-text");
  expect(request?.textContent.length).toBe(task.length);
  expect(request?.textContent).toBe(task);
  const result = all.find((e) => e.textContent === answer);
  expect(result).toBeDefined();
  expect(all.indexOf(request!)).toBeLessThan(all.indexOf(result!));
  expect(all.find((e) => e.className === "prompt-text")?.textContent).toBe(task);
  expect(all.some((e) => e.textContent === "Preview truncated")).toBe(false);
  expect(get("call-navigation").hidden).toBe(false);
  get("jump-dialogue").onclick!();
  const opened = get("body")
    .all()
    .filter((e) => e.tag === "article");
  expect(opened.map((e) => e.all().find((b) => b.className === "tool-body")?.hidden)).toEqual([false, false]);
  const toggle = get("body")
    .all()
    .find((e) => e.textContent === "Plain text")!;
  toggle.onclick!();
  expect(
    get("body")
      .all()
      .find((e) => e.className === "answer-text")?.textContent,
  ).toBe(answer);
  get("close").onclick!();
  expect(get("call-navigation").hidden).toBe(true);
  expect(readFileSync(file, "utf8")).not.toContain("Internal setup");
});

it("retains both ends when the task alone is larger than the auxiliary activity budget", async () => {
  const large = hostile.repeat(2100) + "Complete request";
  const run = review(large);
  const file = writeWorkflowRunSnapshotHtml(run.input);
  const state = embedded(file);
  const a = state.calls[0]!.attempts[0]!;
  expect(a.requestText?.length).toBe(large.length);
  expect(a.requestText).toBe(large);
  expect(a.resultText).toBe(answer);
  expect(readFileSync(file, "utf8")).not.toContain("</script><script>globalThis.leaked");
  const { get } = await browser(state, "offline");
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  expect(
    get("body")
      .all()
      .find((e) => e.className === "prompt-text")?.textContent,
  ).toBe(large);
  expect(
    get("body")
      .all()
      .filter((e) => e.dataset.final === "true"),
  ).toHaveLength(1);
});

it("loads large texts only for the inspected attempt on the authenticated server", async () => {
  const run = review();
  const { state } = projectWorkflowRunForServer(run.input);
  const a = state.calls[0]!.attempts[0]!;
  expect(a.requestText).toBeUndefined();
  expect(a.resultText).toBeUndefined();
  const input = { ...run.input, evidenceRunId: "root", callId: "review" };
  const first = readWorkflowTranscript({ ...input, limit: 1 });
  expect(first.items[0]?.text).toBe(task);
  expect(first).toMatchObject({ resultText: answer });
  expect(readWorkflowTranscript({ ...input, cursor: 1 })).not.toHaveProperty("resultText");
  expect(readWorkflowTranscript({ ...input, callId: "wrong" })).not.toHaveProperty("resultText");
  expect(readWorkflowTranscript({ ...input, evidenceRunId: "other" })).not.toHaveProperty("resultText");
  const { get } = await browser(state, "live", { transcriptItems: first.items, transcriptResult: answer });
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  await expect
    .poll(
      () =>
        get("body")
          .all()
          .find((e) => e.className === "request-text")?.textContent.length,
    )
    .toBe(task.length);
  expect(
    get("body")
      .all()
      .some((e) => e.textContent === answer),
  ).toBe(true);
});

it("shows the selected retry's request and answer even when no auxiliary activity fits", async () => {
  const run = runFixture();
  for (const [i, logicalCallId] of ["first", "first", "next"].entries()) {
    const callId = "call-" + i;
    const request = { callId, logicalCallId, attempt: i === 1 ? 2 : 1, attempts: 2, slotKey: "review" };
    const text = answer.repeat(6) + callId;
    const { answer: answerArtifact } = run.store.recordAgentEvidence({ callId, name: "review", text, replayed: false });
    run.log("agent_start", request);
    run.end(callId, conversation(task + callId), { ...request, answerArtifact });
  }
  run.settle();
  const state = embedded(writeWorkflowRunSnapshotHtml(run.input));
  expect(state.excerpts).toEqual([]);
  const { get } = await browser(state, "offline");
  const body = () => get("body").all();
  const show = (i: number) => {
    expect(body().find((e) => e.className === "request-text")?.textContent).toBe(task + "call-" + i);
    expect(body().find((e) => e.className === "prompt-text")?.textContent).toBe(task + "call-" + i);
    expect(
      body()
        .find((e) => e.className === "result-box md-body")
        ?.all()
        .some((e) => e.textContent === answer.repeat(6) + "call-" + i),
    ).toBe(true);
  };
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  show(1);
  body().find((e) => e.textContent === "attempt 1/2")!.onclick!();
  show(0);
  body().find((e) => e.textContent === "iter 2")!.onclick!();
  show(2);
});

it("ignores a late live page once a verified terminal snapshot has replaced it", async () => {
  const run = runFixture();
  const callId = "agent";
  run.log("agent_start", { callId });
  run.live(callId, conversation(task));
  const { state } = projectWorkflowRunForServer(run.input);
  const { get, events } = await browser(state, "live", {
    transcriptItems: [{ kind: "user", text: "old live request" }],
    transcriptResult: "old output",
  });
  run.end(callId, conversation("settled request") + jsonl(assistant("a", "u")));
  run.settle();
  const snapshot = embedded(writeWorkflowRunSnapshotHtml(run.input));
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  events.get("terminal")!({ data: JSON.stringify(snapshot) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const body = get("body").all();
  expect(body.find((e) => e.className === "request-text")?.textContent).toBe("settled request");
  expect(body.some((e) => e.textContent.startsWith("old "))).toBe(false);
});

it.each(["wrapped", "literal"])("keeps a full %s skill block as the actual task", async (kind) => {
  const request = '<skill name="review" location="SKILL.md">\n' + "abc".repeat(100000) + " end of skill\n</skill>";
  const run = kind === "wrapped" ? review(request) : runFixture();
  if (kind === "literal") {
    run.log("agent_start", { callId: "review" });
    run.end("review", conversation(request));
    run.settle();
  }
  const a = embedded(writeWorkflowRunSnapshotHtml(run.input)).calls[0]!.attempts[0]!;
  expect(a.requestText?.length).toBe(request.length);
  expect(a.requestText).toBe(request);
  const { state } = projectWorkflowRunForServer(run.input);
  const first = readWorkflowTranscript({ ...run.input, evidenceRunId: "root", callId: "review" });
  const { get } = await browser(state, "live", {
    transcriptItems: first.items,
    ...(first.requestText === undefined ? {} : { transcriptRequest: first.requestText }),
  });
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  await expect
    .poll(
      () =>
        get("body")
          .all()
          .find((e) => e.className === "request-text")?.textContent.length,
    )
    .toBe(request.length);
  expect(
    get("body")
      .all()
      .find((e) => e.className === "prompt-text")?.textContent,
  ).toBe(request);
});

it("selects the deciding attempt even from an earlier retry on that same card", async () => {
  const run = runFixture();
  for (const attempt of [1, 2]) {
    const fields = { callId: "call-" + attempt, logicalCallId: "judge", attempt, attempts: 2, slotKey: "judge" };
    run.log("agent_start", fields);
    run.end(fields.callId, conversation("Request " + attempt), {
      ...fields,
      status: attempt === 1 ? "failed" : "completed",
    });
  }
  run.log("log", {
    source: "runtime",
    message: "[workflow:choice]",
    callId: "call-2",
    choiceDecision: { value: "revise", source: "validated", returnVia: "tool", attempts: 1 },
  });
  run.settle("failed");
  const state = embedded(writeWorkflowRunSnapshotHtml(run.input));
  state.returnedFailure = { kind: "ok-false", decision: "revise" };
  const { get } = await browser(state, "offline");
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  const body = () => get("body").all();
  body().find((e) => e.textContent === "attempt 1/2")!.onclick!();
  expect(body().find((e) => e.className === "request-text")?.textContent).toBe("Request 1");
  get("focus-decision").onclick!();
  expect(body().find((e) => e.className === "request-text")?.textContent).toBe("Request 2");
  expect(body().find((e) => e.textContent === "attempt 2/2")?.attrs["aria-pressed"]).toBe("true");
});

it.each(["answer", "request", "scroll"])("honors the last navigation during deferred loading (%s)", async (last) => {
  const run = review(task, "route");
  const { state } = projectWorkflowRunForServer(run.input);
  state.returnedFailure = { kind: "ok-false", decision: "revise" };
  state.calls[0]!.attempts[0]!.choiceDecision = {
    value: "revise",
    source: "validated",
    returnVia: "tool",
    attempts: 1,
  };
  const { get, document } = await browser(state, "live", { transcriptItems: [{ kind: "user", text: task }] });
  get("focus-decision").onclick!();
  if (last === "request") get("jump-request").onclick!();
  if (last === "scroll") get("panel").scrollTop = 63;
  await expect
    .poll(
      () =>
        get("body")
          .all()
          .find((e) => e.className === "request-text")?.textContent.length,
    )
    .toBe(task.length);
  expect(document.getElementById("section-answer")).toBeDefined();
  if (last === "answer") expect(document.activeElement).toBe(document.getElementById("section-answer"));
  if (last === "request") expect(get("panel").scrollTop).toBe(0);
  if (last === "scroll") expect(get("panel").scrollTop).toBe(63);
});

it.each(["answer", "request", "scroll"])(
  "keeps the chosen place when the terminal event wins the race (%s)",
  async (last) => {
    const run = review();
    const { state } = projectWorkflowRunForServer(run.input);
    const { get, events, document } = await browser(state, "live", {
      transcriptItems: [{ kind: "user", text: "stale" }],
    });
    const panel = get("panel");
    const geometry = vi.spyOn(MockElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: MockElement,
    ) {
      const loading = !get("body")
        .all()
        .some((e) => e.className === "request-text");
      const top = this.id === "section-answer" ? (loading ? 100 : 4200) - panel.scrollTop : 0;
      return { top, bottom: top + 80 };
    });
    try {
      get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
      get("jump-answer").onclick!();
      if (last === "request") get("jump-request").onclick!();
      if (last === "scroll") panel.scrollTop = 42;
      const snapshot = embedded(writeWorkflowRunSnapshotHtml(run.input));
      events.get("terminal")!({ data: JSON.stringify(snapshot) });
      expect(panel.scrollTop).toBe(last === "answer" ? 4108 : last === "request" ? 0 : 42);
      if (last !== "scroll") expect(document.activeElement.id).toBe("section-" + last);
    } finally {
      geometry.mockRestore();
    }
  },
);
