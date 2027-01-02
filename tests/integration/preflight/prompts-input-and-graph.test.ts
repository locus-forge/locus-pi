import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runPreflight } from "../../../scripts/preflight/checks.mjs";

const tempRoots: string[] = [];

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "pf-graph-"));
  tempRoots.push(root);
  const projectRoot = path.join(root, "project");
  const outsideDir = path.join(root, "outside");
  const userHome = path.join(root, "home");
  const modelRolesHome = path.join(root, "roles-home");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(modelRolesHome, { recursive: true });
  return { root, projectRoot, outsideDir, userHome, modelRolesHome };
}

function writeFile(filePath: string, content: string) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("preflight promptFile confinement and template variable checks", () => {
  it("rejects escaped, absolute, non-.prompt.md, symlink-escaped, NUL, missing, and empty prompts", () => {
    const fx = createFixture();
    const wfDir = path.join(fx.projectRoot, "wf");
    mkdirSync(wfDir, { recursive: true });
    writeFile(path.join(fx.outsideDir, "secret.prompt.md"), "Secret\n");
    writeFile(path.join(wfDir, "empty.prompt.md"), "   \n\t  ");
    writeFile(path.join(wfDir, "plain.txt"), "Not a prompt file\n");
    symlinkSync(path.join(fx.outsideDir, "secret.prompt.md"), path.join(wfDir, "escape-link.prompt.md"));

    const wfPath = path.join(wfDir, "bad-prompts.workflow.mjs");
    writeFile(
      wfPath,
      [
        "export default async function (dsl) {",
        '  dsl.promptFile("/opt/secret.prompt.md");',
        '  dsl.promptFile("plain.txt");',
        '  dsl.promptFile("../../outside/secret.prompt.md");',
        '  dsl.promptFile("escape-link.prompt.md");',
        '  dsl.promptFile("bad\\u0000.prompt.md");',
        '  dsl.promptFile("missing.prompt.md");',
        '  dsl.promptFile("empty.prompt.md");',
        "}",
      ].join("\n"),
    );

    const report = runPreflight({
      target: "wf/bad-prompts.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(report.ok).toBe(false);
    expect(report.diagnostics.filter((d) => d.code === "PF_PROMPT_PATH_INVALID")).toHaveLength(7);
  });

  it("validates strict {{VAR}} matching, undefined vars argument, and flags dynamic paths/vars as info", () => {
    const fx = createFixture();
    const wfDir = path.join(fx.projectRoot, "wf");
    writeFile(path.join(wfDir, "review.prompt.md"), "Check {{TARGET_FILE}} for {{RULE_1}}.\n");
    writeFile(
      path.join(wfDir, "vars.workflow.mjs"),
      [
        "export default async function (dsl, input) {",
        '  dsl.promptFile("review.prompt.md", { TARGET_FILE: "a.ts", RULE_1: "ok" });',
        '  dsl.promptFile("review.prompt.md", { TARGET_FILE: "a.ts", EXTRA: "x" });',
        '  dsl.promptFile("review.prompt.md", undefined);',
        "  dsl.promptFile(input, { TARGET_FILE: input });",
        '  dsl.promptFile("review.prompt.md", input);',
        "}",
      ].join("\n"),
    );

    const report = runPreflight({
      target: "wf/vars.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(report.ok).toBe(false);
    expect(report.diagnostics.filter((d) => d.code === "PF_PROMPT_VAR_MISSING")).toHaveLength(3);
    expect(report.diagnostics.filter((d) => d.code === "PF_PROMPT_VAR_UNUSED")).toHaveLength(1);
    expect(report.diagnostics.filter((d) => d.code === "PF_DYNAMIC_UNVERIFIED")).toHaveLength(2);
  });
});

describe("preflight meta.inputSchema, grapheme lengths, undefined hardening, and TASK_PLAN_REFS", () => {
  it("accepts one top-level literal const schema, rejects Object.freeze/chained const/undefined, and checks grapheme lengths", () => {
    const fx = createFixture();
    const wfPath = path.join(fx.projectRoot, "typed.workflow.mjs");
    writeFile(
      wfPath,
      [
        "const INPUT_SCHEMA = {",
        '  type: "object",',
        "  additionalProperties: false,",
        '  required: ["icon", "count"],',
        "  properties: {",
        '    icon: { type: "string", minLength: 1, maxLength: 1 },',
        '    count: { type: "integer", minimum: 1 },',
        "  },",
        "};",
        'export const meta = { name: "typed", inputSchema: INPUT_SCHEMA };',
        'export default async (dsl) => { await dsl.agent("ok", { model: "openai/gpt-5" }); };',
      ].join("\n"),
    );

    const okEmoji = runPreflight({
      target: "typed.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      hasInputValue: true,
      inputValue: { icon: "👨‍👩‍👧‍👦", count: 2 },
      env: {},
    });
    expect(okEmoji.ok).toBe(true);

    const badValues = runPreflight({
      target: "typed.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      hasInputValue: true,
      inputValue: { icon: "ab", count: 1.5, extra: true },
      env: {},
    });
    expect(badValues.ok).toBe(false);
    expect(badValues.diagnostics.filter((d) => d.code === "PF_INPUT_SCHEMA_MISMATCH")).toHaveLength(3);

    const conflict = runPreflight({
      target: "typed.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      input: "legacy",
      hasInputValue: true,
      inputValue: { icon: "a", count: 1 },
      env: {},
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.diagnostics.some((d) => d.code === "PF_INPUT_CONFLICT")).toBe(true);

    // Runtime parity (workflow-source-structured.ts:81-101): reject Object.freeze, chained consts, and undefined in schema.
    for (const [name, src] of [
      [
        "frozen.workflow.mjs",
        'const S = Object.freeze({ type: "object" });\nexport const meta = { inputSchema: S };\n',
      ],
      [
        "chained.workflow.mjs",
        'const A = { type: "object" };\nconst B = A;\nexport const meta = { inputSchema: B };\n',
      ],
      ["undef-enum.workflow.mjs", 'export const meta = { inputSchema: { type: "string", enum: [undefined] } };\n'],
      ["undef-prop.workflow.mjs", 'export const meta = { inputSchema: { type: "object", properties: undefined } };\n'],
    ] as const) {
      writeFile(path.join(fx.projectRoot, name), `${src}export default async () => {};\n`);
      const res = runPreflight({
        target: name,
        projectRoot: fx.projectRoot,
        userHome: fx.userHome,
        modelRolesHome: fx.modelRolesHome,
        env: {},
      });
      expect(res.ok, name).toBe(false);
      expect(
        res.diagnostics.some((d) => d.code === "PF_INPUT_SCHEMA_INVALID"),
        name,
      ).toBe(true);
    }
  });

  it("enforces non-empty --input on packaged task/plan strictly when source === package && kind === name", () => {
    const fx = createFixture();
    const emptyPkg = runPreflight({
      target: "task/plan",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      input: "   ",
      env: {},
    });
    expect(emptyPkg.ok).toBe(false);
    expect(emptyPkg.diagnostics.some((d) => d.code === "PF_TASK_PLAN_INPUT_REQUIRED")).toBe(true);

    const okPkg = runPreflight({
      target: "task/plan-light",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      input: "Build feature X",
      env: {},
    });
    expect(okPkg.ok).toBe(true);

    writeFile(
      path.join(fx.projectRoot, ".locus-pi", "workflows", "task", "plan.workflow.mjs"),
      'export default async (dsl) => { await dsl.agent("shadow", { model: "openai/gpt-5" }); };\n',
    );
    const projectShadow = runPreflight({
      target: "task/plan",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      input: "   ",
      env: {},
    });
    expect(projectShadow.ok).toBe(true);
    expect(projectShadow.target.source).toBe("project");
  });
});

describe("preflight invokeWorkflow child graph contract", () => {
  it("validates selectors, closed 9-field object, folder-owned root requirement, keys, depth-1, typed child input", () => {
    const fx = createFixture();
    const nsDir = path.join(fx.projectRoot, ".locus-pi", "workflows", "suite");
    writeFile(
      path.join(nsDir, "suite.workflow.mjs"),
      [
        "export default async function (dsl, input) {",
        '  const keys = ["typed", "deep", "pkg"];',
        '  await dsl.invokeWorkflow({ child: "typed", input, keys, key: "typed" });',
        '  await dsl.invokeWorkflow({ child: "deep", input, keys, key: "deep" });',
        '  await dsl.invokeWorkflow({ packageName: "live-smoke", input, keys, key: "pkg", extraField: 1 });',
        '  await dsl.invokeWorkflow({ child: "missing", input, keys, key: "undeclared" });',
        '  await dsl.invokeWorkflow({ child: "typed", inputValue: { n: 1 }, keys, key: "typed" });',
        "}",
      ].join("\n"),
    );
    writeFile(
      path.join(nsDir, "typed.workflow.mjs"),
      [
        'export const meta = { inputSchema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } } };',
        'export default async (dsl) => { await dsl.agent("ok", { model: "openai/gpt-5" }); };',
      ].join("\n"),
    );
    writeFile(
      path.join(nsDir, "deep.workflow.mjs"),
      [
        "export default async function (dsl) {",
        '  await dsl.invokeWorkflow({ packageName: "live-smoke", keys: ["a"], key: "a" });',
        "}",
      ].join("\n"),
    );

    const report = runPreflight({
      target: "suite",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(report.ok).toBe(false);
    const codes = report.diagnostics.map((d) => d.code);
    expect(codes).toContain("PF_CHILD_INPUT_MISMATCH");
    expect(codes).toContain("PF_CHILD_DEPTH_EXCEEDED");
    expect(codes).toContain("PF_CHILD_INVALID_INVOCATION");
    expect(codes).toContain("PF_CHILD_TARGET_NOT_FOUND");
    expect(codes).toContain("PF_CHILD_KEY_UNDECLARED");
    expect(codes).toContain("PF_CHILD_KEY_DUPLICATE");

    const viaScriptPath = runPreflight({
      target: ".locus-pi/workflows/suite/suite.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(
      viaScriptPath.diagnostics.some((d) => d.code === "PF_CHILD_TARGET_NOT_FOUND" && d.message.includes("saved root")),
    ).toBe(true);

    writeFile(
      path.join(fx.projectRoot, ".locus-pi", "workflows", "flat.workflow.mjs"),
      'export default async (dsl) => { await dsl.invokeWorkflow({ child: "sub", keys: ["a"], key: "a" }); };\n',
    );
    const viaFlat = runPreflight({
      target: "flat",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(
      viaFlat.diagnostics.some(
        (d) => d.code === "PF_CHILD_TARGET_NOT_FOUND" && d.message.includes("folder-owned root"),
      ),
    ).toBe(true);
  });

  it("detects cycles by both realpath and identical scriptSha256", () => {
    const fx = createFixture();
    const identical = [
      "export default async function (dsl) {",
      '  await dsl.invokeWorkflow({ scriptPath: "clone.workflow.mjs", keys: ["a"], key: "a" });',
      "}",
    ].join("\n");
    writeFile(path.join(fx.projectRoot, "orig.workflow.mjs"), identical);
    writeFile(path.join(fx.projectRoot, "clone.workflow.mjs"), identical);

    const shaCycle = runPreflight({
      target: "orig.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(shaCycle.ok).toBe(false);
    expect(shaCycle.diagnostics.some((d) => d.code === "PF_CHILD_CYCLE")).toBe(true);

    writeFile(
      path.join(fx.projectRoot, "self.workflow.mjs"),
      'export default async (dsl) => { await dsl.invokeWorkflow({ scriptPath: "self.workflow.mjs", keys: ["a"], key: "a" }); };\n',
    );
    const selfCycle = runPreflight({
      target: "self.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(selfCycle.ok).toBe(false);
    expect(selfCycle.diagnostics.some((d) => d.code === "PF_CHILD_CYCLE")).toBe(true);
  });

  it("handles explicit undefined options, rejects undefined in JSON inputValue, and confines invokeWorkflow scriptPath to projectRoot", () => {
    const fx = createFixture();
    writeFile(
      path.join(fx.modelRolesHome, "model-roles", "config.json"),
      JSON.stringify({ version: 1, roles: { smol: "openai/gpt-5-mini" } }),
    );
    writeFile(
      path.join(fx.projectRoot, "undef-ok.workflow.mjs"),
      [
        "export default async function (dsl) {",
        '  await dsl.agent("a", { model: undefined, modelRole: "smol", requireModelRole: true });',
        '  await dsl.agent("b", { model: "openai/gpt-5", workspaceHandle: undefined, attempts: 2 });',
        '  await dsl.invokeWorkflow({ child: undefined, packageName: "live-smoke", keys: ["k"], key: "k" });',
        "}",
      ].join("\n"),
    );
    const ok = runPreflight({
      target: "undef-ok.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(ok.ok).toBe(true);

    writeFile(
      path.join(fx.projectRoot, "typed-child.workflow.mjs"),
      'export const meta = { inputSchema: { type: "object" } };\nexport default async () => {};\n',
    );
    writeFile(
      path.join(fx.projectRoot, "undef-json.workflow.mjs"),
      [
        "export default async function (dsl) {",
        '  await dsl.invokeWorkflow({ scriptPath: "typed-child.workflow.mjs", inputValue: { a: undefined }, keys: ["a", "b"], key: "a" });',
        '  await dsl.invokeWorkflow({ scriptPath: "typed-child.workflow.mjs", inputValue: undefined, keys: ["a", "b"], key: "b" });',
        "}",
      ].join("\n"),
    );
    const badJson = runPreflight({
      target: "undef-json.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(badJson.ok).toBe(false);
    expect(badJson.diagnostics.filter((d) => d.code === "PF_CHILD_INPUT_MISMATCH")).toHaveLength(2);

    // scriptPath must NOT fall back to saved/packaged workflow names like "live-smoke".
    writeFile(
      path.join(fx.projectRoot, "bad-script-path.workflow.mjs"),
      'export default async (dsl) => { await dsl.invokeWorkflow({ scriptPath: "live-smoke", keys: ["a"], key: "a" }); };\n',
    );
    const badSp = runPreflight({
      target: "bad-script-path.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(badSp.ok).toBe(false);
    expect(badSp.diagnostics.some((d) => d.code === "PF_CHILD_TARGET_NOT_FOUND")).toBe(true);
  });
});
