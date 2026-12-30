import { describe, expect, it } from "vitest";
import { checkWorkflowSourceText } from "../../../../extensions/workflows/tool/workflow-source-check-tool.js";

function source(options: string, declarations = ""): string {
  return `export const meta = { name: "choice-contract", profile: "standard" };
${declarations}
export default async function run(dsl) {
  return dsl.agent("Choose the next action", ${options});
}`;
}

describe("static agent choice declarations", () => {
  for (const mode of ["compatibility", "orchestration-only", "dataflow-v1"] as const) {
    const check = (options: string, body = "return review;", wait = "await ") => {
      const profile = mode === "dataflow-v1" ? mode : "standard";
      return checkWorkflowSourceText(
        `export const meta = {name:"review", profile:"${profile}"};
         export default async function run({agent}, input) {
           const review = ${wait}agent(input, {label: "review", ${options}});
           ${body}
         }`,
        mode,
      ).filter((d) => d.severity === "error");
    };
    const choice = 'choice: ["accept","revise"], result: "decision"';
    it(`checks a decision and forwards its optional explanation in ${mode}`, () => {
      expect(
        check(
          choice,
          'if (review.decision === "revise") return agent(`Fix: ${review.reason ?? "Check the report."}`, {label:"fix"}); return review;',
        ),
      ).toEqual([]);
      expect(check(choice, "return { decision: review.decision, reason: review.reason };")).toEqual([]);
      expect(check(choice, 'const note=review.reason; return agent(note ?? "Review", {label:"next"});')).toEqual([]);
      expect(check(choice, 'const note=review.reason ?? "Review"; return agent(note, {label:"next"});')).toEqual([]);
      expect(check(choice, "return review.decision;", "")).not.toEqual([]);
    });
    it.each([
      'result: "decision"',
      'result: "decision", choiceFallback: "accept"',
      'result: "decision", schema: {type: "string"}',
      choice + ', choiceFallback: "stop"',
      choice + ', result: "report"',
    ])(`rejects incompatible decision declarations in ${mode} (%s)`, (options) => {
      expect(check(options)).not.toEqual([]);
    });
    if (mode !== "dataflow-v1") {
      it.each([
        'if (review.reason === "accept") return 1;',
        "const text = review.reason; if (text) return 1;",
        'const text = review.reason ?? ""; if (text === "yes") return 1;',
        "return review.reason.length;",
        'return review["decision"];',
        "return review.value;",
        'if (review === "revise") return 1;',
        'return agent(review, {label:"next"});',
        'return agent(`Fix: ${review}`, {label:"next"});',
        'return agent("Fix: " + review, {label:"next"});',
        `return agent("Fix: " + (await agent(input, {label:"inline", ${choice}})), {label:"next"});`,
        'const note = review.reason; if (note ?? "missing") return 1;',
        "switch (review.decision) { case review.reason: return 1; }",
        'switch ("accept") { case review.reason ?? "revise": return 1; }',
        'return agent("Route", {label:"next", choice:["accept","revise"], choiceFallback:review.reason});',
        'const note=review.reason; return agent("Route", {label:"next", choice:["accept","revise"], choiceFallback:note ?? "revise"});',
        'return agent("Next", {label:"next", agent: review.reason});',
        'return agent("Next", {label:"next", model: review.reason ?? "model"});',
        'return agent(`Fix: ${await agent("One", {label:"one", model: review.reason})}`, {label:"next"});',
      ])(`keeps explanation text opaque in ${mode} (%s)`, (body) => {
        expect(check(choice, body)).not.toEqual([]);
      });
    }
  }
  it.each(["validate", "repair", "outputTransport"])("names removed %s without restoring an author API", (option) => {
    for (const mode of ["compatibility", "orchestration-only"] as const)
      expect(checkWorkflowSourceText(source(`{ label: "result", ${option}: {} }`), mode)).toContainEqual(
        expect.objectContaining({
          code: "WF_POLICY",
          severity: "error",
          message: expect.stringContaining(`agent ${option} was removed`),
        }),
      );
  });
  it.each(["compatibility", "orchestration-only"] as const)("rejects an undeclared fallback in %s mode", (mode) => {
    const diagnostics = checkWorkflowSourceText(
      source(
        '{ label: "route", choice: ["route_to_verify", "route_to_fix_defects"], choiceFallback: "route_to_stop_run" }',
      ),
      mode,
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "WF_POLICY",
        severity: "error",
        message: "agent choiceFallback must be one of the declared choices",
      }),
    );
  });

  it("accepts a declared fallback with parentheses, escapes, comments and a trailing comma", () => {
    expect(
      checkWorkflowSourceText(
        source('{ label: "route", choice: (["accept", ("f\\u0069x"), /* branch */]), choiceFallback: (`fix`) }'),
        "orchestration-only",
      ),
    ).toEqual([]);
  });

  it("honors the last direct property instead of rejecting an overwritten fallback", () => {
    expect(
      checkWorkflowSourceText(
        source('{ label: "route", choice: ["accept", "fix"], choiceFallback: "stop", choiceFallback: "fix" }'),
        "orchestration-only",
      ),
    ).toEqual([]);
  });

  it.each([
    ['{ label: "route", choice: ["accept", "fix"], choiceFallback: FALLBACK }', 'const FALLBACK = "fix";'],
    ['{ label: "route", choice: CHOICES, choiceFallback: "stop" }', 'const CHOICES = ["accept", "stop"];'],
    [
      '{ label: "route", choice: ["accept", "fix"], ...OPTIONS, choiceFallback: "stop" }',
      'const OPTIONS = { choice: ["accept", "stop"] };',
    ],
    ['{ label: "route", choice: ["accept", , "fix"], choiceFallback: "stop" }', ""],
  ])("leaves unresolved declaration values to the runtime", (options, declarations) => {
    expect(
      checkWorkflowSourceText(source(options, declarations), "orchestration-only").map(
        (diagnostic) => diagnostic.message,
      ),
    ).not.toContain("agent choiceFallback must be one of the declared choices");
  });
});
