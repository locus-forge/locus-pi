import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runPreflight } from "../../../scripts/preflight/checks.mjs";
import { executeCli } from "../../../scripts/preflight/cli.mjs";

const tempRoots: string[] = [];

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "pf-roles-"));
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

function writeRolesConfig(baseDir: string, data: unknown) {
  writeFile(path.join(baseDir, "model-roles", "config.json"), `${JSON.stringify(data, null, 2)}\n`);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("preflight model roles and packaged workflows", () => {
  it("fails cold-start post-code-review across all 7 children and passes once smol is assigned", () => {
    const fx = createFixture();
    const cold = runPreflight({
      target: "post-code-review",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(cold.ok).toBe(false);
    expect(cold.inspectedFiles).toHaveLength(8);
    const missingSmol = cold.diagnostics.filter((d) => d.code === "PF_ROLE_REQUIRED_UNASSIGNED");
    expect(missingSmol).toHaveLength(8);
    const failedChildren = new Set(missingSmol.map((d) => path.basename(d.file ?? "")));
    expect(failedChildren).toEqual(
      new Set([
        "boundaries.workflow.mjs",
        "contracts.workflow.mjs",
        "necessity.workflow.mjs",
        "scope.workflow.mjs",
        "simplicity.workflow.mjs",
        "style.workflow.mjs",
        "synthesis.workflow.mjs",
      ]),
    );

    writeRolesConfig(fx.modelRolesHome, { version: 1, roles: { smol: "openai/gpt-5-mini" } });
    const ready = runPreflight({
      target: "post-code-review",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(ready.ok).toBe(true);
    expect(ready.counts.errors).toBe(0);
    expect(ready.counts.warnings).toBe(0);
    expect(ready.diagnostics.some((d) => d.code === "PF_MODEL_REGISTRY_RUNTIME_ONLY")).toBe(true);
  });

  it("applies whole-file first-wins precedence (empty project config shadows valid user config) and PI_MODEL_ROLES_HOME", () => {
    const fx = createFixture();
    writeRolesConfig(fx.modelRolesHome, { version: 1, roles: { smol: "openai/gpt-5-mini" } });

    const viaEnv = runPreflight({
      target: "post-code-review",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      env: { PI_MODEL_ROLES_HOME: fx.modelRolesHome },
    });
    expect(viaEnv.ok).toBe(true);
    expect(viaEnv.environment.modelRoles.source).toBe("user");

    writeFile(path.join(fx.projectRoot, ".pi", "model-roles", "config.json"), "{}\n");
    const shadowed = runPreflight({
      target: "post-code-review",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(shadowed.ok).toBe(false);
    expect(shadowed.environment.modelRoles.source).toBe("project");
    expect(shadowed.diagnostics.filter((d) => d.code === "PF_ROLE_REQUIRED_UNASSIGNED")).toHaveLength(8);
  });

  it("runs --all-packaged smoke across all 13 packaged workflows", () => {
    const fx = createFixture();
    const coldRes = executeCli([
      "--all-packaged",
      "--json",
      "--project-root",
      fx.projectRoot,
      "--user-home",
      fx.userHome,
      "--model-roles-home",
      fx.modelRolesHome,
    ]);
    expect(coldRes.exitCode).toBe(1);
    const coldBatch = JSON.parse(coldRes.stdout);
    expect(coldBatch.summary.total).toBe(13);
    expect(coldBatch.summary.failed).toBe(8);
    expect(coldBatch.summary.ready).toBe(5);

    writeRolesConfig(fx.modelRolesHome, { version: 1, roles: { smol: "openai/gpt-5-mini" } });
    const readyRes = executeCli([
      "--all-packaged",
      "--json",
      "--project-root",
      fx.projectRoot,
      "--user-home",
      fx.userHome,
      "--model-roles-home",
      fx.modelRolesHome,
    ]);
    expect(readyRes.exitCode).toBe(0);
    const readyBatch = JSON.parse(readyRes.stdout);
    expect(readyBatch.summary.total).toBe(13);
    expect(readyBatch.summary.ready).toBe(13);
    expect(readyBatch.summary.failed).toBe(0);
  });

  it("fails closed on malformed role assignments (including default agent role), option conflicts, and pi/* in workflow source", () => {
    const fx = createFixture();
    writeRolesConfig(fx.modelRolesHome, {
      version: 1,
      roles: { smol: "deepseek-v4-flash", agent: "bad-default-agent" },
    });
    const wfPath = path.join(fx.projectRoot, "conflicts.workflow.mjs");
    writeFile(
      wfPath,
      [
        "export default async function (dsl) {",
        '  await dsl.agent("bare");',
        '  await dsl.agent("opt-malformed", { modelRole: "smol" });',
        '  await dsl.agent("req-no-role", { requireModelRole: true });',
        '  await dsl.agent("req-and-model", { model: "openai/gpt-5", modelRole: "slow", requireModelRole: true });',
        '  await dsl.agent("slash-role", { modelRole: "openai/gpt-5" });',
        '  await dsl.agent("bad-model", { model: "not-a-selector" });',
        '  await dsl.agent("pi-prefix", { model: "pi/smol" });',
        '  await dsl.agent("opt-unassigned", { modelRole: "slow:high" });',
        "}",
      ].join("\n"),
    );

    const report = runPreflight({
      target: "conflicts.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(report.ok).toBe(false);
    const codes = report.diagnostics.map((d) => d.code);
    expect(codes.filter((c) => c === "PF_ROLE_MALFORMED_ASSIGNMENT")).toHaveLength(2);
    expect(codes.filter((c) => c === "PF_MODEL_OPTION_CONFLICT")).toHaveLength(3);
    expect(codes.filter((c) => c === "PF_MODEL_SELECTOR_INVALID")).toHaveLength(2);
    expect(
      report.diagnostics.some(
        (d) => d.code === "PF_MODEL_SELECTOR_INVALID" && d.message.includes('use modelRole: "smol"'),
      ),
    ).toBe(true);
    expect(codes).toContain("PF_ROLE_OPTIONAL_UNASSIGNED");

    const warnOnlyPath = path.join(fx.projectRoot, "warn-only.workflow.mjs");
    writeRolesConfig(fx.modelRolesHome, { version: 1, roles: {} });
    writeFile(warnOnlyPath, 'export default async (dsl) => { await dsl.agent("hi", { modelRole: "slow" }); };\n');
    const normal = runPreflight({
      target: "warn-only.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(normal.ok).toBe(true);
    expect(normal.counts.warnings).toBe(1);

    const strict = runPreflight({
      target: "warn-only.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      strictWarnings: true,
      env: {},
    });
    expect(strict.ok).toBe(false);
  });
});

describe("preflight agent catalog, schema provider gate, and fusion checks", () => {
  it("discovers nearest ancestor .agents/agents, ignores .pi/agents/, flags missing agents and legacy pi/<role>", () => {
    const fx = createFixture();
    const nestedProject = path.join(fx.projectRoot, "packages", "app");
    mkdirSync(nestedProject, { recursive: true });
    writeFile(
      path.join(fx.userHome, ".agents", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: User reviewer\nmodel: openai/gpt-5\n---\nPrompt\n",
    );
    writeFile(
      path.join(fx.projectRoot, ".agents", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Ancestor reviewer\nmodel: pi/smol:high\nreadOnly: true\n---\nPrompt\n",
    );
    writeFile(
      path.join(nestedProject, ".pi", "agents", "ignored.md"),
      "---\nname: ignored-pi-agent\ndescription: Should not be scanned\n---\nPrompt\n",
    );
    const wfPath = path.join(nestedProject, "agents.workflow.mjs");
    writeFile(
      wfPath,
      [
        "export default async function (dsl) {",
        '  await dsl.agent("use-ancestor", { agent: "reviewer", tools: ["read"], readOnly: true });',
        '  await dsl.agent("use-pi-dir", { agent: "ignored-pi-agent" });',
        '  await dsl.agent("use-missing", { agent: "ghost" });',
        "}",
      ].join("\n"),
    );

    const report = runPreflight({
      target: "agents.workflow.mjs",
      projectRoot: nestedProject,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(report.ok).toBe(false);
    expect(report.environment.agentCatalog.names).toEqual(["reviewer"]);
    expect(report.diagnostics.filter((d) => d.code === "PF_AGENT_NOT_FOUND")).toHaveLength(2);
    expect(report.diagnostics.some((d) => d.code === "PF_LEGACY_PI_ROLE")).toBe(true);
    expect(report.diagnostics.some((d) => d.code === "PF_ROLE_OPTIONAL_UNASSIGNED")).toBe(true);
    expect(report.diagnostics.filter((d) => d.code === "PF_AGENT_OPTION_IGNORED")).toHaveLength(2);
    expect(report.diagnostics.some((d) => d.code === "PF_AGENT_READONLY_IGNORED")).toBe(true);
  });

  it("enforces agent({ schema }) openai-codex gate across model, modelRole, frontmatter, default agent role, and inherit", () => {
    const fx = createFixture();
    writeRolesConfig(fx.modelRolesHome, {
      version: 1,
      roles: {
        smol: "openai/gpt-5-mini",
        codex: "openai-codex/gpt-5.3-codex",
      },
    });
    writeFile(
      path.join(fx.projectRoot, ".agents", "agents", "writer.md"),
      "---\nname: writer\ndescription: Anthropic writer\nmodel: anthropic/claude-sonnet-4\n---\nBody\n",
    );
    const wfPath = path.join(fx.projectRoot, "schema-gate.workflow.mjs");
    writeFile(
      wfPath,
      [
        'const OUT = { type: "object", properties: { ok: { type: "boolean" } } };',
        "export default async function (dsl) {",
        '  await dsl.agent("ok-codex", { model: "openai-codex/gpt-5.3-codex", schema: OUT });',
        '  await dsl.agent("ok-role", { modelRole: "codex", schema: OUT });',
        '  await dsl.agent("bad-model", { model: "openai/gpt-5", schema: OUT });',
        '  await dsl.agent("bad-role", { modelRole: "smol", schema: OUT });',
        '  await dsl.agent("bad-agent", { agent: "writer", schema: OUT });',
        '  await dsl.agent("inherit-warn", { schema: OUT });',
        "}",
      ].join("\n"),
    );

    const report = runPreflight({
      target: "schema-gate.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(report.ok).toBe(false);
    expect(report.diagnostics.filter((d) => d.code === "PF_SCHEMA_PROVIDER_UNSUPPORTED")).toHaveLength(3);
    expect(report.diagnostics.filter((d) => d.code === "PF_SCHEMA_PROVIDER_INHERITED")).toHaveLength(1);

    writeRolesConfig(fx.modelRolesHome, { version: 1, roles: { agent: "anthropic/claude-sonnet-4" } });
    const bareSchemaPath = path.join(fx.projectRoot, "bare-schema.workflow.mjs");
    writeFile(
      bareSchemaPath,
      'export default async (dsl) => { await dsl.agent("bare", { schema: { type: "string" } }); };\n',
    );
    const bareReport = runPreflight({
      target: "bare-schema.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(bareReport.ok).toBe(false);
    expect(bareReport.diagnostics.some((d) => d.code === "PF_SCHEMA_PROVIDER_UNSUPPORTED")).toBe(true);
  });

  it("rejects Fusion tool-free legs whose agent profile requires evidence", () => {
    const fx = createFixture();
    writeFile(
      path.join(fx.projectRoot, ".agents", "agents", "ev-agent.md"),
      [
        "---",
        "name: ev-agent",
        "description: Requires tool evidence",
        "evidence:",
        "  mode: require",
        "---",
        "Body",
      ].join("\n"),
    );
    const wfPath = path.join(fx.projectRoot, "fusion-ev.workflow.mjs");
    writeFile(
      wfPath,
      [
        "export default async function (dsl) {",
        '  await dsl.fusion("compare", {',
        '    mode: "tool-free",',
        "    members: [",
        '      { model: "openai/gpt-5", agent: "ev-agent" },',
        '      { model: "anthropic/claude-sonnet-4" },',
        "    ],",
        '    judge: { model: "openai/gpt-5-mini" },',
        "  });",
        "}",
      ].join("\n"),
    );
    const report = runPreflight({
      target: "fusion-ev.workflow.mjs",
      projectRoot: fx.projectRoot,
      userHome: fx.userHome,
      modelRolesHome: fx.modelRolesHome,
      env: {},
    });
    expect(report.ok).toBe(false);
    expect(report.diagnostics.some((d) => d.code === "PF_FUSION_EVIDENCE_CONFLICT")).toBe(true);
  });
});
