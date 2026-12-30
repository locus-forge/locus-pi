import { chmodSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  projectWorkflowRun,
  readWorkflowTranscript,
  writeWorkflowRunSnapshotHtml,
} from "../../../../extensions/workflows/visualizer/index.js";
import { embeddedJson, renderSnapshotSvg } from "../../../../extensions/workflows/visualizer/document.js";
import { flattenGraph } from "../../../../extensions/workflows/visualizer/graph.js";
import {
  replaceWorkflowRunFileAtomically,
  workflowRunViewerMetadataPath,
  workflowRunViewerHtmlPath,
} from "../../../../extensions/workflows/runtime/workflow-run-layout.js";
import {
  assistant,
  buildDialogueBudgetSnapshot,
  conversation,
  embedded,
  hostile,
  jsonl,
  roots,
  runFixture,
  simple,
} from "./fixtures.js";

afterEach(roots.cleanup);
const callId = "call-0001";
const slotKey = "opaque/value.7";
it("orders two logical passes independently of three physical attempts, journal rounds and same-session corrections", () => {
  const { input, log, store } = runFixture();
  for (const [i, logicalCallId] of ["first", "first", "second"].entries()) {
    const base = { callId: "call-" + i, slotKey, attempt: i === 1 ? 2 : 1, attempts: 2, logicalCallId };
    log("agent_start", { ...base, requestedModel: "requested", modelRole: "review" });
    log("agent_end", {
      ...base,
      round: 10 + i,
      status: i === 0 ? "failed" : "completed",
      executedModel: "actual",
      thinking: "high",
      outputAcceptance: { attempts: 2, source: "tool", toolName: "workflow_return" },
    });
  }
  const { calls } = projectWorkflowRun(input);
  expect(calls.map((c) => [c.iteration, c.attempts.length])).toEqual([
    [1, 2],
    [2, 1],
  ]);
  expect(calls[0]!.attempts[1]).toMatchObject({
    round: 11,
    attempt: 2,
    outputAcceptance: { attempts: 2 },
    requestedModel: "requested",
    executedModel: "actual",
    thinking: "high",
  });
  expect(calls[0]?.nodeId).toBe(calls[1]?.nodeId);
  for (const callId of ["legacy", "first"]) log("agent_end", { callId, status: "completed", slotKey });
  const replay = store.recordAgentEvidence({
    callId: "replay",
    name: "prior",
    text: "prior answer",
    replayed: true,
    replaySourceRunId: "prior-run",
  });
  log("agent_end", { callId: "replay", slotKey, replayed: true, answerArtifact: replay.answer, status: "completed" });
  const all = projectWorkflowRun(input).calls;
  expect(all.map((c) => c.iteration)).toEqual([1, 2, 3, 4, 5]);
  const last = all.at(-1)!.attempts[0]!;
  expect(last).toMatchObject({ status: "replayed", replaySourceRunId: "prior-run" });
  expect(last).not.toHaveProperty("executedModel");
  expect(last).not.toHaveProperty("usage");
  expect(readWorkflowTranscript({ ...input, evidenceRunId: input.runId, callId: "replay" }).items).toEqual([
    { kind: "recorded answer", text: "prior answer" },
  ]);
});
it("stops live reads on a thrown retry or evidence-adoption error and on settlement without agent_end", () => {
  const { input, log, live, settle } = runFixture();
  const lookup = vi.fn(() => ({ contextTokens: 50 }));
  const retry = { attempts: 2, logicalCallId: "logical" };
  log("agent_end", { callId: "previous", slotKey, status: "failed", attempt: 1, ...retry });
  log("agent_start", { callId, slotKey, attempt: 2, ...retry });
  live(callId, conversation("active"));
  expect(projectWorkflowRun({ ...input, lookup }).calls[0]!.attempts[1]!.telemetry.status).toBe("ready");
  log("error", { callId, message: "threw", attempt: 2, ...retry });
  log("agent_start", { callId: "adopt", slotKey });
  live("adopt", conversation("untrusted"));
  log("error", { callId: "adopt", message: "adoption failed", source: "runtime", executedModel: "host" });
  lookup.mockClear();
  const state = projectWorkflowRun({ ...input, lookup });
  expect(state.calls[0]!.attempts).toHaveLength(2);
  expect(state.calls[1]!.attempts[0]).toMatchObject({ executedModel: "host", error: "adoption failed" });
  for (const a of state.calls.flatMap((c) => c.attempts))
    expect(a).toMatchObject({ terminal: true, status: "failed", telemetry: { status: "unavailable" } });
  expect(lookup).not.toHaveBeenCalled();
  log("agent_start", { callId: "dangling", slotKey, thinking: "high" });
  live("dangling", conversation("stale"));
  settle("failed");
  const dangling = projectWorkflowRun({ ...input, lookup }).calls.at(-1)!.attempts[0]!;
  expect(dangling).toMatchObject({ terminal: true, telemetry: { status: "unavailable" } });
  expect("thinking" in dangling ? dangling.thinking : undefined).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});
it("binds parallel live children only from runtime records, then verifies settled sources and resumed siblings with identical call IDs", () => {
  const parent = `export default async function run(dsl){await dsl.parallel([()=>dsl.invokeWorkflow({key:"a",child:"a"}),()=>dsl.invokeWorkflow({key:"b",child:"b"})]);}`;
  const root = runFixture(parent);
  const { projectRoot, runId } = root.input;
  const location = { storageRootRunId: runId, kind: "child" } as const;
  const a = runFixture(simple, "old-a", projectRoot, location),
    b = runFixture(simple, "old-b", projectRoot, location);
  const childLine = (r: typeof a, key: string, skip = false) =>
    `[workflow:child-${skip ? "skip" : "start"}] key="${key}" ${skip ? "sourceRunId" : "runId"}=${r.input.runId} childScriptSha256=${r.scriptIdentity.scriptSha256}`;
  for (const [child, key] of [
    [a, "a"],
    [b, "b"],
  ] as const) {
    root.log("log", { source: "runtime", message: childLine(child, key) });
    child.log("agent_start", { callId, slotKey });
    child.live(callId, conversation("live " + key));
    writeFileSync(child.sourcePath, "export default 4");
  }
  writeFileSync(root.sourcePath, "export default 5");
  expect(projectWorkflowRun(root.input).calls.map((c) => c.evidenceRunId)).toEqual(["old-a", "old-b"]);
  expect(readWorkflowTranscript({ ...root.input, evidenceRunId: "old-b", callId }).items[0]?.text).toBe("live b");
  a.end(callId, conversation("old answer"));
  a.settle();
  b.end(callId, conversation("b answer"));
  b.settle();
  root.settle();
  expect(projectWorkflowRun(root.input).calls).toHaveLength(2);
  const resume = runFixture(parent, "resume", projectRoot, { ...location, kind: "attempt" });
  const fresh = runFixture(simple, "new-b", projectRoot, location);
  fresh.log("agent_start", { callId, slotKey });
  fresh.live(callId, conversation("new answer"));
  resume.log("log", { source: "script", message: childLine(b, "b") });
  resume.log("log", { source: "runtime", message: childLine(a, "a", true) });
  resume.log("log", { source: "runtime", message: childLine(fresh, "b") });
  const view = () => projectWorkflowRun(resume.input);
  const transcript = (evidenceRunId: string) => readWorkflowTranscript({ ...resume.input, evidenceRunId, callId });
  expect(view().calls.map((c) => c.iteration)).toEqual([1, 1]);
  expect(transcript("old-a").items[0]?.text).toBe("old answer");
  expect(transcript("new-b").items[0]?.text).toBe("new answer");
  expect(transcript("old-b").status).toBe("unavailable");
  expect(transcript("../old-a").status).toBe("unavailable");
  chmodSync(fresh.scriptIdentity.snapshotPath, 0o600);
  writeFileSync(fresh.scriptIdentity.snapshotPath, "tampered");
  expect(transcript("new-b").status).toBe("unavailable");
  expect(flattenGraph(view().graph.nodes).find((n) => n.child === "b")?.badge).toBe("unavailable");
  chmodSync(a.scriptIdentity.snapshotPath, 0o600);
  writeFileSync(a.scriptIdentity.snapshotPath, "tampered");
  expect(transcript("old-a").status).toBe("unavailable");
});
it.each(["completed", "failed", "cancelled", "awaiting_operator"])("replaces the initial snapshot on %s", (status) => {
  const { input, runDir, settle } = runFixture();
  const file = writeWorkflowRunSnapshotHtml(input);
  expect(file).toBe(workflowRunViewerHtmlPath(runDir));
  expect(embedded(file).status).toBe("running / initial snapshot");
  const initial = statSync(file).ino;
  settle(status);
  expect(writeWorkflowRunSnapshotHtml(input)).toBe(file);
  expect(embedded(file).status).toBe(status);
  expect(statSync(file).ino).not.toBe(initial);
});
it("bounds escaped excerpts across calls and renders hostile prompts, model selectors and tool data as text", () => {
  const { input, log, end, settle } = runFixture();
  for (const id of ["one", "two"]) {
    log("agent_start", { callId: id, requestedModel: hostile });
    const tool = {
      ...assistant("tool", "u"),
      message: {
        ...assistant("tool", "u").message,
        content: [{ type: "toolCall", name: "hostile", arguments: { value: hostile } }],
      },
    };
    const result = {
      type: "message",
      id: "result",
      parentId: "tool",
      message: { role: "toolResult", toolName: "hostile", content: [{ type: "text", text: hostile.repeat(2500) }] },
    };
    end(id, conversation(hostile) + jsonl(tool, result, assistant("final", "result")), { executedModel: hostile });
  }
  settle();
  const file = writeWorkflowRunSnapshotHtml(input);
  const state = embedded(file);
  expect(state.truncated).toBe(true);
  expect(state.excerpts).toHaveLength(2);
  expect(Buffer.byteLength(embeddedJson(state.excerpts))).toBeLessThanOrEqual(256 * 1024);
  for (const entry of state.excerpts!) {
    expect(entry.items.map((i) => i.kind)).toEqual([
      "user",
      "tool call · hostile",
      "tool result · hostile",
      "assistant",
    ]);
    expect(entry.items.at(-1)?.text).toBe("answer");
    expect(entry.items[2]!.text.length).toBeGreaterThan(10000);
  }
  expect(readFileSync(file, "utf8")).not.toMatch(/<img|<svg onload|<\/script><script>|innerHTML/u);
});
it("opens private temp files for both creation and replacement", () => {
  const { runDir } = runFixture();
  const destination = workflowRunViewerMetadataPath(runDir);
  for (const value of ["first", "second"]) {
    replaceWorkflowRunFileAtomically(runDir, destination, value, {
      mode: 0o600,
      beforeRename() {
        const directory = path.dirname(destination);
        const temporary = readdirSync(directory).find((n) => n.startsWith(".viewer.json.tmp-"))!;
        expect(statSync(path.join(directory, temporary)).mode & 0o777).toBe(0o600);
      },
    });
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(readFileSync(destination, "utf8")).toBe(value);
  }
});
it("preserves graph, calls and child snapshots when settledStatus is supplied without result.json", () => {
  const parentSource = `export default async function run(dsl){await dsl.agent("plan",{label:"review"});await dsl.invokeWorkflow({key:"sub",child:"sub"});}`;
  const root = runFixture(parentSource);
  const { projectRoot, runId } = root.input;
  const child = runFixture(simple, "child-1", projectRoot, { storageRootRunId: runId, kind: "child" });
  root.log("agent_start", { callId: "root-call", slotKey, thinking: "high" });
  root.log("log", {
    source: "runtime",
    message: `[workflow:child-start] key="sub" runId=${child.input.runId} childScriptSha256=${child.scriptIdentity.scriptSha256}`,
  });
  child.log("agent_start", { callId: "child-call", slotKey, thinking: "medium" });
  const state = projectWorkflowRun({ ...root.input, settledStatus: "failed" });
  const allNodes = flattenGraph(state.graph.nodes);
  expect(state.status).toBe("failed");
  expect(state.graph.warnings).not.toContain("Workflow snapshot unavailable");
  expect(allNodes.some((n) => n.kind === "agent" && n.evidenceRunId === runId)).toBe(true);
  expect(allNodes.some((n) => n.kind === "agent" && n.evidenceRunId === child.input.runId)).toBe(true);
  const subNode = allNodes.find((n) => n.kind === "invokeWorkflow" && n.key === "sub");
  expect(subNode?.status).toBe("unavailable");
  expect(subNode?.lanes).toHaveLength(1);
  expect(state.calls.map((c) => c.evidenceRunId)).toEqual([runId, child.input.runId]);
  for (const attempt of state.calls.flatMap((c) => c.attempts)) {
    expect(attempt.terminal).toBe(true);
    expect("thinking" in attempt ? attempt.thinking : undefined).toBeUndefined();
  }
});
it("attaches canonical [workflow:choice] runtime logs after agent_end and activates matching choice routes", () => {
  const choiceSource = `export default async function run({agent}) { return agent("decide", { label: "gate", choice: ["accept", "revise"] }); }`;
  const { input, log } = runFixture(choiceSource);
  log("agent_start", { callId: "c1", label: "gate" });
  log("agent_end", { callId: "c1", label: "gate", status: "completed" });
  log("log", {
    source: "runtime",
    message: "[workflow:choice]",
    callId: "c1",
    label: "gate",
    choiceDecision: { value: "revise", source: "validated", returnVia: "tool", attempts: 1 },
  });
  const first = projectWorkflowRun(input);
  expect(first.calls[0]!.attempts[0]!.choiceDecision).toEqual({
    value: "revise",
    source: "validated",
    returnVia: "tool",
    attempts: 1,
  });
  const firstRoutes = flattenGraph(first.graph.nodes).filter((n) => n.kind === "route");
  expect(firstRoutes.find((r) => r.title === "revise")?.status).toBe("completed");
  expect(firstRoutes.find((r) => r.title === "accept")?.status).toBeUndefined();
  log("agent_start", { callId: "c2", label: "gate" });
  log("agent_end", { callId: "c2", label: "gate", status: "completed" });
  log("log", {
    source: "runtime",
    message: "[workflow:choice]",
    label: "gate",
    choiceDecision: {
      value: "accept",
      source: "fallback",
      returnVia: "tool",
      attempts: 3,
      reason: "output-contract-exhausted",
    },
  });
  const second = projectWorkflowRun(input);
  expect(second.calls[0]!.attempts[0]!.choiceDecision?.value).toBe("revise");
  expect(second.calls[1]!.attempts[0]!.choiceDecision).toEqual({
    value: "accept",
    source: "fallback",
    returnVia: "tool",
    attempts: 3,
    reason: "output-contract-exhausted",
  });
  const secondRoutes = flattenGraph(second.graph.nodes).filter((n) => n.kind === "route");
  expect(secondRoutes.find((r) => r.title === "accept")?.status).toBe("completed");
});
it("keeps unstarted invokeWorkflow nodes neutral while marking failed child links unavailable and preserving depth > 1 badges", () => {
  const parentSource = `export default async function run(dsl){if(true){await dsl.invokeWorkflow({key:"a",child:"a"});}else{await dsl.invokeWorkflow({key:"b",child:"b"});}}`;
  const nestedChildSource = `export default async function run(dsl){await dsl.invokeWorkflow({key:"deep",child:"deep"});}`;
  const root = runFixture(parentSource);
  const { projectRoot, runId } = root.input;
  const location = { storageRootRunId: runId, kind: "child" } as const;
  const initialNodes = flattenGraph(projectWorkflowRun(root.input).graph.nodes);
  const initialA = initialNodes.find((n) => n.key === "a");
  const initialB = initialNodes.find((n) => n.key === "b");
  expect(initialA?.status).toBeUndefined();
  expect(initialA?.badge).toBeUndefined();
  expect(initialB?.status).toBeUndefined();
  expect(initialB?.badge).toBeUndefined();
  const a = runFixture(nestedChildSource, "child-a", projectRoot, location);
  root.log("log", {
    source: "runtime",
    message: `[workflow:child-start] key="a" runId=${a.input.runId} childScriptSha256=${a.scriptIdentity.scriptSha256}`,
  });
  const afterA = flattenGraph(projectWorkflowRun(root.input).graph.nodes);
  expect(afterA.find((n) => n.key === "a")?.status).toBe("running");
  const deep = afterA.find((n) => n.key === "deep");
  expect(deep?.badge).toBe("unsupported (depth > 1)");
  expect(deep?.status).toBeUndefined();
  const unstartedB = afterA.find((n) => n.key === "b");
  expect(unstartedB?.status).toBeUndefined();
  expect(unstartedB?.badge).toBeUndefined();
  const b1 = runFixture(simple, "child-b1", projectRoot, location);
  const b2 = runFixture(simple, "child-b2", projectRoot, location);
  root.log("log", {
    source: "runtime",
    message: `[workflow:child-start] key="b" runId=${b1.input.runId} childScriptSha256=${b1.scriptIdentity.scriptSha256}`,
  });
  root.log("log", {
    source: "runtime",
    message: `[workflow:child-start] key="b" runId=${b2.input.runId} childScriptSha256=${b2.scriptIdentity.scriptSha256}`,
  });
  const afterDup = flattenGraph(projectWorkflowRun(root.input).graph.nodes);
  expect(afterDup.find((n) => n.key === "a")?.status).toBe("running");
  expect(afterDup.find((n) => n.key === "b")).toMatchObject({ status: "unavailable", badge: "unavailable" });
});

it.each([
  [16, "ASCII", "A"],
  [16, "escaped", "<"],
  [16, "Cyrillic", "Я"],
  [16, "surrogate", "🚀"],
  [64, "ASCII", "A"],
  [64, "escaped", "<"],
  [64, "Cyrillic", "Я"],
  [64, "surrogate", "🚀"],
] as const)(
  "preserves all primary text and bounds auxiliary activity after HTML escaping for %i %s calls",
  (callCount, _kind, fillChar) => {
    const { state, combinedBytes, primaryBytes, promptBody, answerBody } = buildDialogueBudgetSnapshot(
      callCount,
      fillChar,
    );
    expect(state.calls).toHaveLength(callCount);
    for (const call of state.calls) {
      expect(call.attempts[0]?.requestText).toBe(promptBody);
      expect(call.attempts[0]?.resultText).toBe(answerBody);
    }
    expect(combinedBytes).toBeLessThanOrEqual(Math.max(262_144, primaryBytes));
    expect(state.truncated).toBe(true);
  },
);

it("applies enclosing invokeWorkflow disposition precedence over inner agent status in scene and static SVG", () => {
  const parentSource = `export default async function run(dsl) {
    await dsl.parallel([
      () => dsl.invokeWorkflow({ key: "skip", child: "boundaries" }),
      () => dsl.invokeWorkflow({ key: "fail", child: "style" }),
      () => dsl.invokeWorkflow({ key: "bad", child: "tamper" }),
    ]);
  }`;
  const root = runFixture(parentSource);
  const { projectRoot, runId } = root.input;
  const loc = { storageRootRunId: runId, kind: "child" } as const;
  const skippedChild = runFixture(simple, "c-skip", projectRoot, loc);
  skippedChild.log("agent_start", { callId: "call-1", slotKey: "s" });
  skippedChild.end("call-1", conversation("reused"), { slotKey: "s" });
  skippedChild.settle("completed");
  const failedChild = runFixture(simple, "c-fail", projectRoot, loc);
  failedChild.log("agent_start", { callId: "call-1", slotKey: "s" });
  failedChild.end("call-1", conversation("inner ok"), { slotKey: "s" });
  failedChild.settle("failed");
  const badChild = runFixture(simple, "c-bad", projectRoot, loc);
  chmodSync(badChild.scriptIdentity.snapshotPath, 0o600);
  writeFileSync(badChild.scriptIdentity.snapshotPath, "tampered");
  const link = (r: typeof skippedChild, key: string, skip = false) =>
    `[workflow:child-${skip ? "skip" : "start"}] key="${key}" ${skip ? "sourceRunId" : "runId"}=${r.input.runId} childScriptSha256=${r.scriptIdentity.scriptSha256}`;
  root.log("log", { source: "runtime", message: link(skippedChild, "skip", true) });
  root.log("log", { source: "runtime", message: link(failedChild, "fail") });
  root.log("log", { source: "runtime", message: link(badChild, "bad") });
  const state = projectWorkflowRun(root.input);
  const svg = renderSnapshotSvg(state.runOverview!);
  expect(JSON.stringify(state.scene)).not.toMatch(/"status"|"childDisposition"|reused prior run|· failed|· skipped/u);
  const skipCard = state.runOverview!.cards.find((c) => c.subworkflow === "workflow · boundaries")!;
  const failCard = state.runOverview!.cards.find((c) => c.subworkflow === "workflow · style")!;
  const badCard = state.runOverview!.cards.find((c) => c.kind === "invokeWorkflow" && c.lines.join(" ") === "tamper")!;
  expect(skipCard).toMatchObject({
    status: "skipped",
    statusLabel: "↷ skipped",
    childDisposition: { name: "boundaries", status: "skipped", note: "reused prior run" },
  });
  expect(skipCard.aliasIds).toEqual([skipCard.wrapperId]);
  expect(failCard).toMatchObject({
    status: "failed",
    statusLabel: "✕ failed",
    childDisposition: { name: "style", status: "failed" },
  });
  expect(badCard).toMatchObject({ status: "unavailable", statusLabel: "✕ unavailable" });
  expect(svg).toContain(`data-node-id="${skipCard.id}" data-kind="agent" data-status="skipped"`);
  expect(svg).toContain(`data-node-id="${failCard.id}" data-kind="agent" data-status="failed"`);
  expect(svg).toContain(`data-node-id="${badCard.id}" data-kind="invokeWorkflow" data-status="unavailable"`);
});

it("tracks recurring parallel group status across loop rounds and keeps ambiguous same-phase groups honest", () => {
  const doneAgent = (r: ReturnType<typeof runFixture>, id: string, label: string, status = "completed") => {
    r.log("agent_start", { callId: id, label, slotKey: label });
    r.log("agent_end", { callId: id, label, slotKey: label, status });
  };
  const endGroup = (r: ReturnType<typeof runFixture>, groupId: string, status: "completed" | "failed") =>
    r.log("group_end", {
      groupId,
      groupKind: "parallel",
      groupTotal: 2,
      groupCompleted: status === "completed" ? 2 : 1,
      groupFailed: status === "completed" ? 0 : 1,
      status,
    });
  const loopSource = `export default async function run(dsl) {
    for (let r = 1; r <= 2; r += 1) {
      dsl.phase("gate");
      await dsl.parallel([() => dsl.agent("rev", { label: "review" }), () => dsl.agent("chk", { label: "checks" })]);
    }
  }`;
  const run = runFixture(loopSource, "loop-grp");
  run.log("phase", { phase: "gate" });
  run.log("group_start", { groupId: "g1", groupKind: "parallel", groupTotal: 2, phase: "gate" });
  doneAgent(run, "r1", "review");
  doneAgent(run, "c1", "checks");
  endGroup(run, "g1", "completed");
  // Round 2 starts: review done, checks still running -> fork & join bars must reflect running!
  run.log("phase", { phase: "gate" });
  run.log("group_start", { groupId: "g2", groupKind: "parallel", groupTotal: 2, phase: "gate" });
  doneAgent(run, "r2", "review");
  run.log("agent_start", { callId: "c2", label: "checks", slotKey: "c" });
  expect(projectWorkflowRun(run.input).runOverview!.bars.map((b) => [b.role, b.status])).toEqual([
    ["fork", "running"],
    ["join", "running"],
  ]);
  run.log("agent_end", { callId: "c2", label: "checks", slotKey: "c", status: "failed" });
  endGroup(run, "g2", "failed");
  run.settle("failed");
  expect(projectWorkflowRun(run.input).runOverview!.bars.map((b) => [b.role, b.status])).toEqual([
    ["fork", "failed"],
    ["join", "failed"],
  ]);

  // Two same-phase parallel groups: group 1 skipped; group 2 loops, inner agents complete, then round 2 branch throws -> group_end failed!
  const multiSource = `export default async function run(dsl, flag) {
    dsl.phase("audit");
    if (flag) { await dsl.parallel([() => dsl.agent("a", { label: "a" }), () => dsl.agent("b", { label: "b" })]); }
    for (let r = 1; r <= 2; r += 1) {
      await dsl.parallel([() => dsl.agent("c", { label: "c" }), () => dsl.agent("d", { label: "d" })]);
    }
  }`;
  const multi = runFixture(multiSource, "multi-grp");
  multi.log("phase", { phase: "audit" });
  multi.log("group_start", { groupId: "gm1", groupKind: "parallel", groupTotal: 2, phase: "audit" });
  doneAgent(multi, "c1", "c");
  multi.log("agent_start", { callId: "d1", label: "d", slotKey: "d" });
  expect(
    projectWorkflowRun(multi.input)
      .runOverview!.bars.filter((b) => b.role === "fork")
      .map((b) => b.status),
  ).toEqual([undefined, "running"]);
  multi.log("agent_end", { callId: "d1", label: "d", slotKey: "d", status: "completed" });
  endGroup(multi, "gm1", "completed");
  multi.log("group_start", { groupId: "gm2", groupKind: "parallel", groupTotal: 2, phase: "audit" });
  doneAgent(multi, "c2", "c");
  doneAgent(multi, "d2", "d");
  endGroup(multi, "gm2", "failed");
  multi.settle("failed");
  const multiDone = projectWorkflowRun(multi.input);
  const groupIds = flattenGraph(multiDone.graph.nodes)
    .filter((n) => n.kind === "parallel")
    .map((n) => n.id);
  expect(
    multiDone.runOverview!.bars.filter((b) => b.nodeId === groupIds[0]).map((b) => [b.role, b.status ?? ""]),
  ).toEqual([
    ["fork", ""],
    ["join", ""],
  ]);
  expect(
    multiDone.runOverview!.bars.filter((b) => b.nodeId === groupIds[1]).map((b) => [b.role, b.status ?? ""]),
  ).toEqual([
    ["fork", "failed"],
    ["join", "failed"],
  ]);

  // Without group_end evidence, completed inner agents never fabricate a green completed group status.
  const unresolved = runFixture(multiSource, "unresolved-grp");
  doneAgent(unresolved, "c1", "c");
  doneAgent(unresolved, "d1", "d");
  expect(projectWorkflowRun(unresolved.input).runOverview!.bars.every((b) => b.status === undefined)).toBe(true);
});
