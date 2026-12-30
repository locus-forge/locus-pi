import { appendFile, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { checkExtensionLayers } from "../../scripts/check-extension-layers.js";

/** Where the registry and facade cases plant violations: the one feature that reads workflow runs from outside. */
const CROSS_FEATURE_READER = "extensions/agents/index.ts";
const fixtureRoots: string[] = [];

afterEach(async () => {
  while (fixtureRoots.length > 0) await rm(fixtureRoots.pop()!, { recursive: true, force: true });
});

describe("extension layer checker negative rules", () => {
  it.each(["skills-fs", "skills-destinations"])("keeps %s internal to the workflows feature", async (module) => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      `\nimport "../workflows/command/skill-doctor/${module}.js";\n`,
    );
    await expectRule(root, "rule 6 (feature-internal facade)");
  });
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
    await expectRule(root, "rule 1 (no upward import)");
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nconst duplicateActivity = Symbol.for("locus-pi.activity-store.v1");\n',
    );
    await expectRule(root, "rule 4");
  });

  it("keeps model-role persistence below features and selector choices inside model", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/model/model-role-config.ts"),
      '\nimport "../../agents/index.js";\n',
    );
    await expectRule(root, "rule 1 (no upward import)");
    await appendFile(path.join(root, CROSS_FEATURE_READER), '\nimport "../model/selector/options.js";\n');
    await expectRule(root, "rule 6 (feature-internal facade)");
  });
  it("keeps typed input admission inside the workflow facade and free of filesystem I/O", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-input.js";\n',
      "utf8",
    );
    await expectRule(root, "rule 6 (feature-internal facade)");
    await appendFile(
      path.join(root, "extensions/workflows/runtime/workflow-input.ts"),
      '\nimport "node:fs";\n',
      "utf8",
    );
    await expectRule(root, "rule 7 (pure modules)");
  });
  it.each([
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
    "visualizer/pi/surface",
    "source/profiles/workflow-source-dataflow",
    "source/profiles/workflow-source-profile",
  ])("rejects cross-feature imports of %s", async (owner) => {
    const root = await extensionFixture();
    await appendFile(path.join(root, CROSS_FEATURE_READER), `\nimport "../workflows/${owner}.js";\n`, "utf8");
    await expectRule(root, "rule 6 (feature-internal facade)");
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
      path.join(root, "extensions/_shared/runtime/execution-state.ts"),
      '\nimport "../../workflows/runtime/workflow-budget.js";\n',
      "utf8",
    );
    await expectRule(root, "rule 1 (no upward import)");
  });

  it("keeps shared execution ownership host-agnostic through the DSL closure", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/_shared/runtime/execution-scheduler.ts"),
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

  it("rejects a cross-feature import of structured source coverage", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/structured-results/source-coverage.js";\n',
      "utf8",
    );
    await expectRule(root, "rule 6 (feature-internal facade)");
  });
  it.each([
    "source/workflow-source-structured",
    "source/workflow-source-structured-rules",
    "source/workflow-source-provenance-query",
    "runtime/structured-results/types",
  ])("rejects a cross-feature import of structured authoring owner %s", async (owner) => {
    const root = await extensionFixture();
    await appendFile(path.join(root, CROSS_FEATURE_READER), `\nimport "../workflows/${owner}.js";\n`, "utf8");
    await expectRule(root, "rule 6 (feature-internal facade)");
  });
  it("rejects a cross-feature import of source agent-option policy", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/source/workflow-source-agent-options.js";\n',
      "utf8",
    );
    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a cross-feature import that bypasses the read facade", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-journal.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it.each(["workflow-location-lease", "workflow-lease-evidence", "workflow-state-files", "workflow-child-task"])(
    "rejects a cross-feature import of location-state owner %s",
    async (moduleName) => {
      const root = await extensionFixture();
      await appendFile(
        path.join(root, CROSS_FEATURE_READER),
        `\nimport "../workflows/runtime/location-state/${moduleName}.js";\n`,
        "utf8",
      );

      await expectRule(root, "rule 6 (feature-internal facade)");
    },
  );

  it("rejects a cross-feature import of workflow workspace state", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-workspace-state.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a cross-feature import of the journal event format", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-journal-format.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a cross-feature import of the persisted result envelope", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-result.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a cross-feature import of the persisted run snapshot reader", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-run-snapshot.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a cross-feature import of the resume authority", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-run-resume.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a cross-feature import of the ordered run admission", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-run-admission.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a cross-feature import of the workflow live projection", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      '\nimport "../workflows/runtime/workflow-live.js";\n',
      "utf8",
    );

    await expectRule(root, "rule 6 (feature-internal facade)");
  });

  it("rejects a declared pure module that value-imports a host-bound builtin", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, "extensions/workflows/runtime/workflow-outcome.ts"),
      '\nimport { readFileSync } from "node:fs";\nvoid readFileSync;\n',
      "utf8",
    );

    await expectRule(root, "rule 7 (pure modules)");
  });

  it("accepts a per-specifier type-only edge from a pure module into a host-bound module", async () => {
    const root = await extensionFixture();
    // No `type` on the clause: only the specifier is type-only, so the edge
    // erases at compile time and rule 7 must not follow it into workflow-result.ts,
    // which reaches node:fs through the run layout.
    await appendFile(
      path.join(root, "extensions/workflows/runtime/workflow-outcome.ts"),
      '\nimport { type WorkflowResultPersistence } from "./workflow-result.js";\nexport type PersistenceEcho = WorkflowResultPersistence;\n',
      "utf8",
    );

    await expectClean(root);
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
  await cp(path.resolve("extensions"), path.join(root, "extensions"), { recursive: true });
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

async function expectRule(root: string, message: string): Promise<void> {
  const previousExitCode = process.exitCode;
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  process.exitCode = undefined;
  try {
    await checkExtensionLayers(root);
    const output = error.mock.calls.flatMap((call) => call.map(String)).join("\n");
    expect(process.exitCode).toBe(1);
    expect(output).toContain(message);
  } finally {
    error.mockRestore();
    process.exitCode = previousExitCode;
  }
}
