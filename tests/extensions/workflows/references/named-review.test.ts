import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runWorkflowScript } from "../../../../extensions/workflows/runtime/workflow-runner.js";
import { temporary } from "../../../fixtures/scripted-agent-runtime.js";
import { createHarness } from "../../../test-harness.js";

function copyReview(root: string) {
  const destination = path.join(root, ".locus-pi", "workflows", "named-review");
  cpSync("extensions/workflows/references/examples/named-review", destination, { recursive: true });
  return destination;
}

it("runs the copied reviewers by saved name and keeps reverse-order answers with their roles", async () => {
  await temporary(async (root) => {
    copyReview(root);
    const roles = path.join(root, ".pi", "model-roles");
    mkdirSync(roles, { recursive: true });
    writeFileSync(path.join(roles, "config.json"), JSON.stringify({ roles: {} }));
    const { pi, ctx } = createHarness(root);
    ctx.model = { provider: "test", id: "strong", name: "Test Strong" };
    const input = "Review the parser change.\nInclude the empty string case.";
    const completed: string[] = [];
    let finishTests!: () => void;
    const testsDone = new Promise<void>((resolve) => {
      finishTests = resolve;
    });

    const run = await runWorkflowScript({
      pi,
      ctx,
      signal: new AbortController().signal,
      name: "named-review",
      input,
      createExecutor: ({ live, model }) => ({
        async run(request) {
          expect(model).toEqual(ctx.model);
          expect(request.executionMode).toBe("bare");
          expect(request.allowedTools).toEqual(["*"]);
          expect(request.task).toContain(input);
          const label = live?.label ?? "";
          if (label === "contracts") {
            expect(request.task).toContain("existing callers");
            await testsDone;
          } else {
            expect(label).toBe("tests");
            expect(request.task).toContain("test coverage");
            finishTests();
          }
          completed.push(label);
          return {
            status: "completed",
            text: label === "contracts" ? "Caller A" : "Assertion B",
            reason: "answered",
            diagnostics: [],
            lifecycleEntryIds: [],
          };
        },
      }),
    });

    expect(run.ok, run.error).toBe(true);
    expect(completed).toEqual(["tests", "contracts"]);
    expect(run.result).toBe("## Caller compatibility\n\nCaller A\n\n## Test coverage\n\nAssertion B");
    expect(run.scriptIdentity?.identityCoverage).toBe("entry-only");
    expect(run.replay).toMatchObject({ recorded: false, notRecordedReason: "identity-coverage-unproven" });
  });
});

it("reports the missing role before starting either reviewer", async () => {
  await temporary(async (root) => {
    rmSync(path.join(copyReview(root), "test-reviewer.mjs"));
    const { pi, ctx } = createHarness(root);
    const createExecutor = vi.fn(() => {
      throw new Error("unexpected child");
    });
    const run = await runWorkflowScript({
      pi,
      ctx,
      signal: new AbortController().signal,
      name: "named-review",
      createExecutor,
    });
    expect(run.ok).toBe(false);
    expect(run.error).toContain("test-reviewer.mjs");
    expect(createExecutor).not.toHaveBeenCalled();
  });
});
