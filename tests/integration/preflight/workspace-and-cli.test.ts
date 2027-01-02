import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runPreflight } from "../../../scripts/preflight/checks.mjs";
import { sanitizeMarkdownCell } from "../../../scripts/preflight/cli.mjs";

const CLI_PATH = fileURLToPath(new URL("../../../scripts/preflight/cli.mjs", import.meta.url));
const tempRoots: string[] = [];

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "pf-ws-cli-"));
  tempRoots.push(root);
  const projectRoot = path.join(root, "project");
  const userHome = path.join(root, "home");
  const modelRolesHome = path.join(root, "roles-home");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  mkdirSync(modelRolesHome, { recursive: true });
  return { root, projectRoot, userHome, modelRolesHome };
}

function writeFile(filePath: string, content: string) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function git(cwd: string, args: string[]) {
  execFileSync("git", ["-C", cwd, ...args], {
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  if (!("PI_MODEL_ROLES_HOME" in extraEnv)) delete env.PI_MODEL_ROLES_HOME;
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8", env });
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("preflight workspace/worktree preconditions and retry refusal", () => {
  it("flags non-git root, unborn HEAD, unignored .locus-pi/, bad refs, and attempts > 1 on worktree calls", () => {
    const fx = createFixture();
    const wfPath = path.join(fx.projectRoot, "ws.workflow.mjs");
    writeFile(
      wfPath,
      [
        "export default async function (dsl) {",
        '  const ws = await dsl.workspace("lane", "HEAD");',
        '  await dsl.agent("a", { model: "openai/gpt-5", workspaceHandle: ws, attempts: 2 });',
        '  await dsl.agent("b", { model: "openai/gpt-5", workspaceMode: "temporary-worktree", attempts: 3 });',
        '  await dsl.agent("c", { model: "openai/gpt-5", sandbox: "workspace-write", attempts: 2 });',
        '  await dsl.agent("d", { model: "openai/gpt-5", attempts: 2 });',
        "}",
      ].join("\n"),
    );

    const noGit = runPreflight({
      target: "ws.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(noGit.diagnostics.some((d) => d.code === "PF_WORKSPACE_GIT_REQUIRED")).toBe(true);
    expect(noGit.diagnostics.filter((d) => d.code === "PF_WORKSPACE_RETRY_FORBIDDEN")).toHaveLength(3);

    git(fx.projectRoot, ["init"]);
    const unborn = runPreflight({
      target: "ws.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(unborn.diagnostics.some((d) => d.code === "PF_WORKSPACE_HEAD_INVALID")).toBe(true);
    expect(unborn.diagnostics.some((d) => d.code === "PF_WORKSPACE_LOCUS_PI_UNIGNORED")).toBe(true);

    writeFile(path.join(fx.projectRoot, "README.md"), "init\n");
    git(fx.projectRoot, ["add", "README.md"]);
    git(fx.projectRoot, ["commit", "-m", "init"]);

    const cleanWf = path.join(fx.projectRoot, "clean-ws.workflow.mjs");
    writeFile(
      cleanWf,
      [
        "export default async function (dsl) {",
        '  const ws = await dsl.workspace("ok", "HEAD");',
        '  await dsl.agent("work", { model: "openai/gpt-5", workspaceHandle: ws, attempts: 1 });',
        "}",
      ].join("\n"),
    );
    const unignored = runPreflight({
      target: "clean-ws.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(unignored.ok).toBe(false);
    expect(unignored.diagnostics.some((d) => d.code === "PF_WORKSPACE_LOCUS_PI_UNIGNORED")).toBe(true);

    writeFile(path.join(fx.projectRoot, ".gitignore"), ".locus-pi/\n");
    const ready = runPreflight({
      target: "clean-ws.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(ready.ok).toBe(true);

    const badRefWf = path.join(fx.projectRoot, "bad-ref.workflow.mjs");
    writeFile(
      badRefWf,
      'export default async (dsl) => { await dsl.workspace("a", "no-such-ref"); await dsl.workspace("b", "--bad"); };\n',
    );
    const badRef = runPreflight({
      target: "bad-ref.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(badRef.diagnostics.filter((d) => d.code === "PF_WORKSPACE_REF_INVALID")).toHaveLength(2);
  });
});

describe("preflight --no-operator, size boundaries, syntax errors, and CLI contract", () => {
  it("enforces --no-operator on ask: true and awaitOperator(), and warns on meta > 64 KiB and source > 512 KiB", () => {
    const fx = createFixture();
    writeFile(
      path.join(fx.projectRoot, "op.workflow.mjs"),
      [
        "export default async function (dsl) {",
        '  await dsl.agent("q", { model: "openai/gpt-5", ask: true });',
        '  dsl.awaitOperator({ summary: "Need confirmation" });',
        "}",
      ].join("\n"),
    );
    const allowed = runPreflight({
      target: "op.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(allowed.ok).toBe(true);

    const blocked = runPreflight({
      target: "op.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      noOperator: true,
      env: {},
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.diagnostics.filter((d) => d.code === "PF_NO_OPERATOR_FORBIDDEN")).toHaveLength(2);

    writeFile(
      path.join(fx.projectRoot, "late-meta.workflow.mjs"),
      `// ${"a".repeat(66 * 1024)}\nexport const meta = { name: "late" };\nexport default async () => {};\n`,
    );
    const lateMeta = runPreflight({
      target: "late-meta.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(lateMeta.ok).toBe(true);
    expect(lateMeta.diagnostics.some((d) => d.code === "PF_META_PAST_64K")).toBe(true);

    writeFile(
      path.join(fx.projectRoot, "huge.workflow.mjs"),
      `// ${"b".repeat(520 * 1024)}\nexport default async () => {};\n`,
    );
    const huge = runPreflight({
      target: "huge.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(huge.ok).toBe(true);
    expect(huge.diagnostics.some((d) => d.code === "PF_SOURCE_EXCEEDS_512K")).toBe(true);
  });

  it("enforces CLI exit codes 0/1/2, --input-json-file, --no-children, Markdown sanitization, parse errors, and zero execution", () => {
    const fx = createFixture();
    const markerFile = path.join(fx.projectRoot, "should-never-exist.txt");
    writeFile(
      path.join(fx.projectRoot, "side-effect.workflow.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(markerFile)}, "EXECUTED");`,
        'throw new Error("must never run");',
        'export default async (dsl) => { await dsl.agent("ok", { model: "openai/gpt-5" }); };',
      ].join("\n"),
    );
    const zeroExec = runCli([
      "side-effect.workflow.mjs",
      "--json",
      "--project-root",
      fx.projectRoot,
      "--user-home",
      fx.userHome,
      "--model-roles-home",
      fx.modelRolesHome,
    ]);
    expect(zeroExec.status).toBe(0);
    expect(existsSync(markerFile)).toBe(false);

    writeFile(path.join(fx.projectRoot, "broken.workflow.mjs"), "export default async function (dsl {\n");
    const parseErr = runCli([
      "broken.workflow.mjs",
      "--json",
      "--project-root",
      fx.projectRoot,
      "--user-home",
      fx.userHome,
      "--model-roles-home",
      fx.modelRolesHome,
    ]);
    expect(parseErr.status).toBe(1);
    expect(JSON.parse(parseErr.stdout).diagnostics.some((d: { code: string }) => d.code === "PF_PARSE_ERROR")).toBe(
      true,
    );

    const noChildren = runCli([
      "post-code-review",
      "--no-children",
      "--project-root",
      fx.projectRoot,
      "--user-home",
      fx.userHome,
      "--model-roles-home",
      fx.modelRolesHome,
    ]);
    expect(noChildren.status).toBe(0);
    expect(noChildren.stdout).toContain("- Status: **READY**");

    writeFile(path.join(fx.projectRoot, "payload.json"), '{"icon":"x"}\n');
    writeFile(
      path.join(fx.projectRoot, "typed-cli.workflow.mjs"),
      'export const meta = { inputSchema: { type: "object", required: ["icon"], properties: { icon: { type: "string" } } } };\nexport default async () => {};\n',
    );
    const viaFile = runCli([
      "typed-cli.workflow.mjs",
      "--input-json-file",
      path.join(fx.projectRoot, "payload.json"),
      "--project-root",
      fx.projectRoot,
      "--user-home",
      fx.userHome,
      "--model-roles-home",
      fx.modelRolesHome,
    ]);
    expect(viaFile.status).toBe(0);

    expect(runCli([]).status).toBe(2);
    expect(runCli(["live-smoke", "--input-json", "{bad json"]).status).toBe(2);
    expect(runCli(["live-smoke", "--input", "a", "--input-json", "1"]).status).toBe(2);
    expect(runCli(["--help"]).status).toBe(0);

    expect(sanitizeMarkdownCell("a|b\r\nc\x00\x07d")).toBe("a&#124;b cd");
  });

  it("isolates non-DSL parameters, bounds 26-layer diamond const expansion, and rejects POSIX FIFOs without hanging", () => {
    const fx = createFixture();
    // Defect #3: 2nd parameter `input` must never share DSL parameter binding id.
    writeFile(
      path.join(fx.projectRoot, "non-dsl-param.workflow.mjs"),
      [
        "export default async function (dsl, input) {",
        '  input.agent("not-dsl", { model: "invalid" });',
        "  const { workspace } = input;",
        '  workspace("x", "no-such-ref");',
        '  await dsl.agent("real", { model: "openai/gpt-5" });',
        "}",
      ].join("\n"),
    );
    const paramRes = runPreflight({
      target: "non-dsl-param.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(paramRes.ok).toBe(true);
    expect(paramRes.counts.errors).toBe(0);

    // Defect #2 / per-expression budget: 26-layer diamond in one property must NOT blind sibling properties or trailing calls.
    const layers = ["const a0 = { v: 1 };"];
    for (let i = 1; i <= 26; i += 1) layers.push(`const a${i} = { x: a${i - 1}, y: a${i - 1} };`);
    writeFile(
      path.join(fx.projectRoot, "diamond.workflow.mjs"),
      [
        ...layers,
        "export default async function (dsl) {",
        '  await dsl.agent("boom", { label: a26, model: "invalid" });',
        '  dsl.promptFile("../../etc/passwd.prompt.md");',
        "}",
      ].join("\n"),
    );
    const t0 = Date.now();
    const diamond = runPreflight({
      target: "diamond.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(diamond.ok).toBe(false);
    expect(diamond.diagnostics.some((d) => d.code === "PF_MODEL_SELECTOR_INVALID")).toBe(true);
    expect(diamond.diagnostics.some((d) => d.code === "PF_PROMPT_PATH_INVALID")).toBe(true);

    // Spread diamonds ({ ...s26, model: "invalid" } and direct agent("boom", s18)) must stay bounded and not blind sibling/trailing checks.
    const spreadLayers = ["const s0 = { v: 1 };"];
    for (let i = 1; i <= 26; i += 1) spreadLayers.push(`const s${i} = { ...s${i - 1}, ...s${i - 1} };`);
    writeFile(
      path.join(fx.projectRoot, "spread-diamond.workflow.mjs"),
      [
        ...spreadLayers,
        "export default async function (dsl) {",
        '  await dsl.agent("boom", { ...s26, model: "invalid" });',
        '  dsl.promptFile("../../etc/passwd.prompt.md");',
        "}",
      ].join("\n"),
    );
    const tSpread1 = Date.now();
    const spread1 = runPreflight({
      target: "spread-diamond.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(Date.now() - tSpread1).toBeLessThan(1000);
    expect(spread1.ok).toBe(false);
    expect(spread1.diagnostics.some((d) => d.code === "PF_MODEL_SELECTOR_INVALID")).toBe(true);
    expect(spread1.diagnostics.some((d) => d.code === "PF_PROMPT_PATH_INVALID")).toBe(true);

    writeFile(
      path.join(fx.projectRoot, "spread-direct.workflow.mjs"),
      [
        ...spreadLayers.slice(0, 19),
        "export default async function (dsl) {",
        '  await dsl.agent("boom", s18);',
        '  await dsl.agent("after", { model: "invalid" });',
        '  dsl.promptFile("../../etc/passwd.prompt.md");',
        "}",
      ].join("\n"),
    );
    const tSpread2 = Date.now();
    const spread2 = runPreflight({
      target: "spread-direct.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(Date.now() - tSpread2).toBeLessThan(1000);
    expect(spread2.ok).toBe(false);
    expect(spread2.diagnostics.some((d) => d.code === "PF_MODEL_SELECTOR_INVALID")).toBe(true);
    expect(spread2.diagnostics.some((d) => d.code === "PF_PROMPT_PATH_INVALID")).toBe(true);

    // Large valid workflow reusing a 35-field schema across meta + 12 agent calls must not starve or blind trailing invalid call.
    const props = Array.from({ length: 35 }, (_, i) => `    f${i}: { type: "string" },`).join("\n");
    const calls = Array.from(
      { length: 12 },
      (_, i) => `  await dsl.agent("s${i}", { model: "openai-codex/gpt-5.3-codex", schema: REPORT_SCHEMA });`,
    );
    writeFile(
      path.join(fx.projectRoot, "large-schema.workflow.mjs"),
      [
        'const REPORT_SCHEMA = {\n  type: "object",\n  properties: {\n' + props + "\n  },\n};",
        'export const meta = { name: "large-schema", inputSchema: REPORT_SCHEMA };',
        "export default async function (dsl) {",
        ...calls,
        '  await dsl.agent("bad-final", { model: "not-a-model", requireModelRole: true });',
        "}",
      ].join("\n"),
    );
    const largeRes = runPreflight({
      target: "large-schema.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(largeRes.ok).toBe(false);
    expect(largeRes.diagnostics.some((d) => d.code === "PF_AGENT_SCHEMA_INVALID")).toBe(false);
    expect(largeRes.diagnostics.some((d) => d.code === "PF_INPUT_SCHEMA_INVALID")).toBe(false);
    expect(largeRes.diagnostics.some((d) => d.code === "PF_MODEL_OPTION_CONFLICT")).toBe(true);

    // Defect #1: POSIX FIFOs must fail immediately with O_NONBLOCK instead of hanging.
    if (process.platform !== "win32") {
      const wfFifo = path.join(fx.projectRoot, "pipe.workflow.mjs");
      const promptFifo = path.join(fx.projectRoot, "pipe.prompt.md");
      const jsonFifo = path.join(fx.projectRoot, "pipe.json");
      const mk = spawnSync("mkfifo", [wfFifo, promptFifo, jsonFifo], { encoding: "utf8" });
      if (mk.status === 0) {
        const tPipe = Date.now();
        const wfRes = runPreflight({
          target: "pipe.workflow.mjs",
          projectRoot: fx.projectRoot,
          userHome: fx.userHome,
          modelRolesHome: fx.modelRolesHome,
          env: {},
        });
        expect(wfRes.ok).toBe(false);
        expect(wfRes.diagnostics.some((d) => d.code === "PF_TARGET_INVALID")).toBe(true);

        writeFile(
          path.join(fx.projectRoot, "reads-pipe.workflow.mjs"),
          'export default async (dsl) => { dsl.promptFile("pipe.prompt.md"); };\n',
        );
        const promptRes = runPreflight({
          target: "reads-pipe.workflow.mjs",
          projectRoot: fx.projectRoot,
          userHome: fx.userHome,
          modelRolesHome: fx.modelRolesHome,
          env: {},
        });
        expect(promptRes.ok).toBe(false);
        expect(promptRes.diagnostics.some((d) => d.code === "PF_PROMPT_PATH_INVALID")).toBe(true);

        const cliRes = runCli([
          "live-smoke",
          "--input-json-file",
          jsonFifo,
          "--project-root",
          fx.projectRoot,
          "--user-home",
          fx.userHome,
          "--model-roles-home",
          fx.modelRolesHome,
        ]);
        expect(cliRes.status).toBe(2);
        expect(Date.now() - tPipe).toBeLessThan(2000);
      }
    }
  });
});
