import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { writeWorkflowRunSnapshotHtml } from "../../../../../extensions/workflows/visualizer/index.js";
import {
  projectWorkflowRunForServer,
  readWorkflowTranscript,
} from "../../../../../extensions/workflows/visualizer/projection.js";
import { conversation, embedded, hostile, roots, runFixture } from "../fixtures.js";
import { browser } from "../helpers/browser-harness.js";

afterEach(roots.cleanup);

const source = `export default async function run({agent}) {
  return agent("Review", {label:"review",choice:["accept","revise"]});
}`;
const large = "First line\n" + hostile.repeat(2600) + "\nFinal line 🚀";
function decisionRun(reason: string, withRetry = false) {
  const run = runFixture(source);
  const retries = withRetry ? { logicalCallId: "review", attempts: 2, slotKey: "review" } : {};
  if (withRetry) {
    const prior = { callId: "previous", ...retries, attempt: 1 };
    run.log("agent_start", prior);
    run.end("previous", conversation("Prior request"), { ...prior, status: "failed" });
  }
  const callId = "chosen";
  const identity = { callId, ...retries, ...(withRetry ? { attempt: 2 } : {}) };
  run.log("agent_start", identity);
  const text = JSON.stringify({ value: "revise", reason });
  const { answer } = run.store.recordAgentEvidence({ callId, name: "review", text, replayed: false });
  run.end(callId, conversation("Final request"), { ...identity, answerArtifact: answer });
  run.log("log", {
    source: "runtime",
    message: "[workflow:choice]",
    callId,
    choiceDecision: { source: "validated", returnVia: "tool", value: "revise", agentReason: reason },
  });
  run.settle();
  return run;
}

it("keeps the selected explanation intact as inert text in portable HTML after the activity budget is spent", async () => {
  const run = decisionRun(large, true);
  const file = writeWorkflowRunSnapshotHtml(run.input);
  expect(readFileSync(file, "utf8")).not.toContain("</script><script>globalThis.leaked");
  const state = embedded(file);
  expect(state.excerpts).toEqual([]);
  const { get } = await browser(state, "offline");
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  const content = () => get("body").all();
  const reason = content().find((e) => e.className === "choice-reason")!;
  expect(reason.textContent).toBe(large);
  expect(reason.style.whiteSpace).toBe("break-spaces");
  expect(reason.children).toEqual([]);
  expect(reason.parent?.all().some((e) => e.tag === "strong" && e.textContent === "revise")).toBe(true);
  expect(content().indexOf(reason)).toBeGreaterThan(content().findIndex((e) => e.textContent === "Final result"));
  expect(content().indexOf(reason)).toBeLessThan(content().findIndex((e) => e.textContent === "Dialogue"));
  content().find((e) => e.textContent === "attempt 1/2")!.onclick!();
  expect(content().some((e) => e.className === "choice-reason")).toBe(false);
  content().find((e) => e.textContent === "attempt 2/2")!.onclick!();
  expect(content().find((e) => e.className === "choice-reason")?.textContent).toBe(large);
});

it("keeps long reasons off live updates and retrieves the verified result only for the current attempt", async () => {
  const run = decisionRun(large, true);
  const { state } = projectWorkflowRunForServer(run.input);
  expect(JSON.stringify(state)).not.toContain("First line");
  const a = state.calls[0]!.attempts[1]!;
  expect(a).toMatchObject({
    resultDeferred: true,
    choiceReasonDeferred: true,
    choiceDecision: { value: "revise", source: "validated" },
  });
  expect(a.choiceDecision).not.toHaveProperty("agentReason");
  const query = { ...run.input, evidenceRunId: "root", callId: "chosen" };
  const page = readWorkflowTranscript(query);
  expect(page.resultText).toBe(JSON.stringify({ value: "revise", reason: large }));
  expect(readWorkflowTranscript({ ...query, cursor: 1 })).not.toHaveProperty("resultText");
  expect(readWorkflowTranscript({ ...query, callId: "previous" })).not.toHaveProperty("resultText");
  const { get, fetch } = await browser(state, "live", {
    transcriptItems: page.items,
    transcriptResult: page.resultText!,
  });
  const content = () => get("body").all();
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  expect(content().some((e) => e.textContent === "Loading reason…")).toBe(true);
  content().find((e) => e.textContent === "attempt 1/2")!.onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(content().some((e) => e.className === "choice-reason")).toBe(false);
  content().find((e) => e.textContent === "attempt 2/2")!.onclick!();
  await expect
    .poll(() => content().find((e) => e.className === "choice-reason")?.textContent.length)
    .toBe(large.length);
  expect(content().find((e) => e.className === "choice-reason")?.textContent).toBe(large);
  expect(fetch.mock.calls.at(-1)?.[0]).toContain("/calls/chosen/transcript?");
});

it("does not borrow an explanation from a mismatched or unavailable answer", async () => {
  const { state } = projectWorkflowRunForServer(decisionRun(large).input);
  for (const transcriptResult of ["Not a receipt", '{"value":"accept","reason":"Other call"}', '"revise"']) {
    const { get } = await browser(state, "live", { transcriptResult });
    get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
    await expect
      .poll(() =>
        get("body")
          .all()
          .some((e) => e.textContent === "Verified reason is unavailable."),
      )
      .toBe(true);
    expect(
      get("body")
        .all()
        .some((e) => e.className === "choice-reason"),
    ).toBe(false);
  }
});

it("keeps plain decisions, fallback diagnostics and distinct calls separate from agent explanations", async () => {
  const run = runFixture(source);
  const reason = "The example matches the requirements.";
  for (const [i, decision] of [
    { source: "validated", returnVia: "text", value: "accept" },
    { source: "fallback", returnVia: "tool", value: "revise", reason: "output-contract-exhausted" },
    { source: "validated", returnVia: "tool", value: "accept", agentReason: reason },
  ].entries()) {
    const callId = "visit-" + i;
    const evidence = run.store.recordAgentEvidence({
      callId,
      name: "review",
      text: '{"value":"accept","reason":"Unconfirmed"}',
      replayed: false,
    });
    run.log("agent_start", { callId, slotKey: "review" });
    run.end(callId, conversation("Visit " + i), { slotKey: "review", answerArtifact: evidence.answer });
    run.log("log", { source: "runtime", message: "[workflow:choice]", callId, choiceDecision: decision });
  }
  run.settle();
  const { state } = projectWorkflowRunForServer(run.input);
  const { get } = await browser(state, "live");
  get("map").children.find((e) => e.dataset.kind === "agent")!.onclick!();
  const content = () => get("body").all();
  content().find((e) => e.textContent === "iter 3")!.onclick!();
  expect(content().find((e) => e.className === "choice-reason")?.textContent).toBe(reason);
  for (const visit of [2, 1]) {
    content().find((e) => e.textContent === "iter " + visit)!.onclick!();
    expect(content().some((e) => e.className === "choice-reason" || e.textContent === "Reason")).toBe(false);
    expect(content().some((e) => e.textContent === "output-contract-exhausted")).toBe(false);
  }
});
