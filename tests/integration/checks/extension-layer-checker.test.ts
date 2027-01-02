import { cpSync } from "node:fs";
import { appendFile, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { checkExtensionLayers } from "../../../scripts/check-extension-layers.js";

/** Where the registry and facade cases plant violations: the one feature that reads workflow runs from outside. */
const CROSS_FEATURE_READER = "extensions/agents/index.ts";
const fixtureRoots: string[] = [];

afterEach(async () => {
  while (fixtureRoots.length > 0) await rm(fixtureRoots.pop()!, { recursive: true, force: true });
});

describe("extension layer checker negative rules", () => {
  it("keeps the side chat SDK session internal to agents", async () => {
    const root = await extensionFixture();
    await appendFile(path.join(root, "extensions/model/index.ts"), '\nimport "../agents/side-chat/session.js";\n');
    await expectRule(root, "rule 6 (feature-internal facade)");
  });
  it("keeps Command Center row and repository projection behind the agents facade", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/model/index.ts"),
      '\nimport "../agents/fleet/command-center/model.js";\n',
    );
    await expectRule(root, "rule 6 (feature-internal facade)");
  });
  it("keeps activity projection foundational and its global registry single-owned", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/agent-runtime/activity-store.ts"),
      '\nimport "../../agents/index.js";\n',
    );
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nconst duplicateActivity = Symbol.for("locus-pi.activity-store.v1");\n',
    );
    const output = await expectRule(
      root,
      "rule 1 (no upward import): extensions/_shared/agent-runtime/activity-store.ts",
    );
    expect(output).toContain('rule 4 (registry ownership): Symbol.for("locus-pi.activity-store.v1")');
  });

  it("keeps model-role persistence below features and selector choices inside model", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/model/model-role-config.ts"),
      '\nimport "../../agents/index.js";\n',
    );
    await appendFile(path.join(root, CROSS_FEATURE_READER), '\nimport "../model/selector/options.js";\n');
    const output = await expectRule(root, "rule 1 (no upward import): extensions/_shared/model/model-role-config.ts");
    expect(output).toContain(`rule 6 (feature-internal facade): ${CROSS_FEATURE_READER}`);
    expect(output).toContain('value import of "../model/selector/options.js"');
  });
  it("keeps typed input admission inside the workflow facade and free of filesystem I/O", async () => {
    const root = await extensionFixture();
    await appendFile(path.join(root, CROSS_FEATURE_READER), '\nimport "../workflows/runtime/dsl/input.js";\n', "utf8");
    await appendFile(path.join(root, "extensions/workflows/runtime/dsl/input.ts"), '\nimport "node:fs";\n', "utf8");
    const output = await expectRule(root, `rule 6 (feature-internal facade): ${CROSS_FEATURE_READER}`);
    expect(output).toContain('value import of "../workflows/runtime/dsl/input.js"');
    expect(output).toContain("rule 7 (pure modules): extensions/workflows/runtime/dsl/input.ts reaches node:fs");
  });
  it("reports each forbidden import across the workflow facade", async () => {
    const owners = [
      "command/skill-doctor/skills-fs",
      "command/skill-doctor/skills-destinations",
      "visualizer/sessions",
      "visualizer/graph",
      "visualizer/render/scene",
      "visualizer/analysis/annotations",
      "visualizer/browser/dialogue",
      "visualizer/browser/inspector-structure",
      "visualizer/browser/markdown",
      "visualizer/browser/run-path",
      "visualizer/pi/export",
      "visualizer/render/diagram",
      "visualizer/render/run-scene",
      "visualizer/render/text",
      "visualizer/analysis/decisions",
      "visualizer/analysis/iterations",
      "visualizer/render/routes",
      "visualizer/render/geometry",
      "visualizer/render/control",
      "visualizer/browser/canvas",
      "visualizer/browser/inspector",
      "visualizer/server",
      "visualizer/run/lifecycle",
      "visualizer/run/outcome",
      "visualizer/pi/surface",
      "source/profiles/workflow-source-dataflow",
      "source/profiles/workflow-source-profile",
      "runtime/structured-results/source-coverage",
      "source/workflow-source-structured",
      "source/workflow-source-structured-rules",
      "source/provenance/query",
      "runtime/structured-results/types",
      "source/workflow-source-agent-options",
      "runtime/records/journal",
      "runtime/location-state/workflow-location-lease",
      "runtime/location-state/workflow-lease-evidence",
      "runtime/location-state/workflow-state-files",
      "runtime/location-state/workflow-child-task",
      "runtime/location-state/workspace-state",
      "runtime/records/journal-format",
      "runtime/records/result",
      "runtime/lifecycle/run-snapshot",
      "runtime/lifecycle/run-resume",
      "runtime/lifecycle/run-admission",
      "runtime/lifecycle/host-crash-guard",
      "runtime/workflow-live",
    ];
    const root = await extensionFixture();
    // The checker reports every edge. Verify each resolved module so another violation cannot mask a missing rule.
    const imports = owners.map((owner) => `import "../workflows/${owner}.js";`);
    await appendFile(path.join(root, CROSS_FEATURE_READER), "\n" + imports.join("\n") + "\n");
    const output = await expectRule(root, "rule 6 (feature-internal facade)");
    for (const owner of owners) {
      expect(output, owner).toContain(
        `value import of "../workflows/${owner}.js" resolves to extensions/workflows/${owner}.ts,`,
      );
    }
  });

  it.each(["agent-output-admission", "agent-output-contract"])(
    "rejects feature imports from nested output owner %s",
    async (name) => {
      const root = await extensionFixture();
      await appendFile(
        path.join(root, `extensions/_shared/agent-runtime/output-acceptance/${name}.ts`),
        '\nimport "../../../workflows/index.js";\n',
      );
      await expectRule(root, "rule 1 (no upward import)");
    },
  );
  it("keeps a nested output owner's declared location strict", async () => {
    const root = await extensionFixture();
    const owner = "extensions/_shared/agent-runtime/output-acceptance/agent-output-contract.ts";
    await cp(path.join(root, owner), path.join(root, "extensions/_shared/agent-runtime/agent-output-contract.ts"));
    await rm(path.join(root, owner));
    await expectRule(root, "rule 3 (complete ownership)");
  });
  it.each(["startup", "startup-format"])("keeps %s below feature policy", async (owner) => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, `extensions/_shared/agent-runtime/session/${owner}.ts`),
      '\nimport "../../../workflows/index.js";\n',
    );
    await expectRule(root, "rule 1 (no upward import)");
  });

  it("rejects a shared module importing feature code", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/host/error-text.ts"),
      '\nimport "../../workflows/index.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 1 (no upward import)");
  });

  it("keeps shared execution ownership below workflow feature policy", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/runtime/execution/execution-state.ts"),
      '\nimport "../../../workflows/runtime/dsl/budget.js";\n',
      "utf8",
    );
    await expectRule(root, "rule 1 (no upward import)");
  });

  it("keeps shared execution ownership host-agnostic through the DSL closure", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/runtime/execution/execution-scheduler.ts"),
      '\nimport { readFileSync } from "node:fs";\nvoid readFileSync;\n',
      "utf8",
    );
    await expectRule(root, "rule 7 (pure modules)");
  });

  it("rejects a shared module importing a higher layer", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/host/error-text.ts"),
      '\nimport "../runtime/session-core.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 2 (layer order)");
  });

  it("keeps command admission independent of feature policy", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/operator/command-ui/admission.ts"),
      '\nimport "../../../workflows/index.js";\n',
    );
    await expectRule(root, "rule 1 (no upward import)");
  });

  it("rejects an unowned shared module", async () => {
    const root = await extensionFixture();
    await writeFile(path.join(root, "extensions/_shared/host/unowned.ts"), "export const unowned = true;\n", "utf8");

    await expectRule(root, "rule 3 (complete ownership)");
  });

  it("rejects a registry symbol named outside its owner", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nvoid Symbol.for("locus-pi.agent-live-store.v6");\n',
      "utf8",
    );

    await expectRule(root, "rule 4 (registry ownership)");
  });

  it("rejects an undeclared mutable shared export", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/host/error-text.ts"),
      "\nexport const reviewMutableState = new Map<string, string>();\n",
      "utf8",
    );

    await expectRule(root, "rule 5 (mutable module state)");
  });

  it("rejects a declared pure module that value-imports a host-bound builtin", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/workflows/runtime/outcome/disposition.ts"),
      '\nimport { readFileSync } from "node:fs";\nvoid readFileSync;\n',
      "utf8",
    );

    await expectRule(root, "rule 7 (pure modules)");
  });

  it("accepts a per-specifier type-only edge from a pure module into a host-bound module", async () => {
    const root = await extensionFixture();
    // No `type` on the clause: only the specifier is type-only, so the edge
    // erases at compile time and rule 7 must not follow it into records/result.ts,
    // which reaches node:fs through the run layout.
    await appendFile(
      path.join(root, "extensions/workflows/runtime/outcome/disposition.ts"),
      '\nimport { type WorkflowResultPersistence } from "../records/result.js";\nexport type PersistenceEcho = WorkflowResultPersistence;\n',
      "utf8",
    );

    await expectClean(root);
  });

  it("rejects feature imports from nested read-only owner git-read-policy", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/agent-runtime/read-only/git-read-policy.ts"),
      '\nimport "../../../workflows/index.js";\n',
    );
    await expectRule(root, "rule 1 (no upward import)");
  });

  it("keeps the sessions pure presentation model free of host filesystem builtins", async () => {
    const root = await extensionFixture();
    await appendFile(path.join(root, "extensions/agents/sessions/model.ts"), '\nimport "node:fs";\n', "utf8");

    await expectRule(root, "rule 7 (pure modules)");
  });
});

async function extensionFixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "locus-extension-layers-"));
  fixtureRoots.push(root);
  cpSync(path.resolve("extensions"), path.join(root, "extensions"), { recursive: true });
  return root;
}

async function expectClean(root: string): Promise<void> {
  const previousExitCode = process.exitCode;
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  process.exitCode = undefined;
  try {
    await checkExtensionLayers(root);
    expect(error.mock.calls.flatMap((call) => call.map(String)).join("\n")).toBe("");
    expect(process.exitCode).toBeUndefined();
  } finally {
    error.mockRestore();
    log.mockRestore();
    process.exitCode = previousExitCode;
  }
}

async function expectRule(root: string, message: string): Promise<string> {
  const previousExitCode = process.exitCode;
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  process.exitCode = undefined;
  try {
    await checkExtensionLayers(root);
    const output = error.mock.calls.flatMap((call) => call.map(String)).join("\n");
    expect(process.exitCode).toBe(1);
    expect(output).toContain(message);
    return output;
  } finally {
    error.mockRestore();
    process.exitCode = previousExitCode;
  }
}
