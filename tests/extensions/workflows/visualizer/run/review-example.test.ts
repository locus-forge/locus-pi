import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { runWorkflowScript } from "../../../../../extensions/workflows/runtime/workflow-runner.js";
import { orchestrationOnlyWorkflowSourceShapeDiagnostics } from "../../../../../extensions/workflows/tool/workflow-source-shape.js";
import { projectWorkflowRun } from "../../../../../extensions/workflows/visualizer/index.js";
import { acceptWorkflowReturn } from "../../../../fixtures/workflow-return-acceptance.js";
import { createHarness } from "../../../../test-harness.js";
import { roots, writeProjectWorkflow } from "../fixtures.js";

afterEach(roots.cleanup);

const guide = readFileSync("docs/workflows/inspection.md", "utf8");
const example = guide.match(/```js\n(export const meta = \{ name: "two-round-review"[\s\S]*?)\n```/u)![1]!;
const task = "Check the empty input case.";

async function review(choices: string[], totalAgents?: number) {
  const findings = choices.map((choice, index) => {
    const finding =
      choice === "accept"
        ? "Empty input passed."
        : choice === "revise"
          ? "Empty input failed."
          : "The check could not run.";
    return "Pass " + (index + 1) + ". " + finding;
  });
  const projectRoot = roots.temporaryRoot();
  writeProjectWorkflow(projectRoot, "two-round-review", example);
  const { pi, ctx } = createHarness(projectRoot);
  const prompts: string[] = [];
  const run = await runWorkflowScript({
    pi,
    ctx,
    name: "two-round-review",
    input: task,
    signal: new AbortController().signal,
    ...(totalAgents === undefined ? {} : { budget: { totalAgents } }),
    createExecutor: () => ({
      async run(request) {
        const round = Math.floor(prompts.length / 2);
        prompts.push(request.task);
        const accepted = acceptWorkflowReturn(request, JSON.stringify(choices[round]));
        return {
          status: "completed",
          reason: "answered",
          diagnostics: [],
          lifecycleEntryIds: [],
          ...(accepted ?? { text: findings[round]! }),
        };
      },
    }),
  });
  const state = projectWorkflowRun({ projectRoot, runId: run.runId });
  return { run, state, prompts, findings };
}

it("checks the documented review against the orchestration-only source rules", () => {
  expect(orchestrationOnlyWorkflowSourceShapeDiagnostics(example).filter((d) => d.severity === "error")).toEqual([]);
});

it.each([
  { choices: ["accept"], ok: true, reason: "Review accepted" },
  { choices: ["revise", "accept"], ok: true, reason: "Review accepted" },
  { choices: ["revise", "revise"], ok: true, reason: "Round limit reached" },
  { choices: ["revise", "incomplete"], ok: false, reason: "Checks incomplete" },
])(
  "runs the documented workflow through $choices and publishes only the final report",
  async ({ choices, ok, reason }) => {
    const { run, state, prompts, findings } = await review(choices);
    const n = choices.length;
    const summary = findings[n - 1];
    expect(run.ok, run.error).toBe(ok);
    expect(run.result).toEqual({
      ...(ok ? { ok: true } : { partial: true }),
      decision: choices.at(-1),
      reason,
      summary,
    });
    expect(run.artifactRefs?.map((ref) => ref.name)).toEqual(["review.md"]);
    expect(prompts).toHaveLength(n * 2);
    for (const [index, prompt] of prompts.entries()) {
      const round = Math.floor(index / 2) + 1;
      expect(prompt).toContain(task);
      expect(prompt).toContain("Round " + round + " of 2.");
      expect(prompt).toContain(round === 1 ? "One recheck is available." : "Final round. Give a final assessment now.");
      if (index > 0) expect(prompt).toContain(findings[Math.floor((index - 1) / 2)]);
    }
    expect(state.status).toBe(ok ? "completed" : "failed");
    expect(state.outcome).toMatchObject({
      decision: choices.at(-1),
      reason,
      text: summary,
      primary: { name: "review.md", sameAsReturn: true },
    });
    expect(state.calls.at(-1)?.loop).toEqual({ round: n, limit: 2 });
    expect(state.calls.at(-1)?.attempts.at(-1)?.choiceDecision?.value).toBe(choices.at(-1));
  },
);

it("distinguishes the runtime call budget from the author's final review round", async () => {
  const { run, state, prompts } = await review(["revise"], 2);
  expect(run.ok).toBe(false);
  expect(prompts).toHaveLength(2);
  expect(state.outcome).toEqual({ budgetStop: "totalAgents" });
  expect(run.artifactRefs).toBeUndefined();
});
