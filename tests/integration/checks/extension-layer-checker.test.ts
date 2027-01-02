import { cpSync, rmSync } from "node:fs";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { checkExtensionLayers } from "../../../scripts/check-extension-layers.js";

/** Where the registry and facade cases plant violations: the one feature that reads workflow runs from outside. */
const CROSS_FEATURE_READER = "extensions/agents/index.ts";
const fixtureRoots: string[] = [];

afterEach(() => {
  while (fixtureRoots.length > 0) rmSync(fixtureRoots.pop()!, { recursive: true, force: true });
});

describe("extension layer checker negative rules", () => {
  it("allows agents to import the run read facade", async () => {
    const root = await extensionFixture();
    const reader = path.join(root, CROSS_FEATURE_READER);
    await appendFile(reader, '\nimport "../workflows/run/run-read.js";\n');
    await expectClean(root);
  });

  it("checks imports, re-exports and deferred or type-only edges across features", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      `
      import "../workflows";
      import "../workflows/operator/progress-widget.js";
      export * from "../workflows/tool/workflow-tool-card.js";
      import type { WorkflowSessionLease } from "../workflows/run/background-run-registry.js";
      type Hidden = import("../workflows/runtime/workflow-output.js").Hidden;
      void import("../workflows/index.js");
    `,
    );
    await appendFile(path.join(root, "extensions/model/index.ts"), '\nimport "../workflows/run/run-read.js";\n');
    const output = await expectRule(root, "rule 8 (cross-feature boundary)");
    for (const target of [
      "operator/progress-widget",
      "tool/workflow-tool-card",
      "run/background-run-registry",
      "runtime/workflow-output",
      "index",
      "run/run-read",
    ]) {
      expect(output).toContain(`imports "../workflows/${target}.js" across features`);
    }
    expect(output).toContain('imports "../workflows" across features');
    expect(output.match(/rule 8 /g)).toHaveLength(7);
  });

  it("rejects a stale cross-feature target", async () => {
    const root = await extensionFixture();
    const target = "extensions/workflows/run/run-read.ts";
    await rm(path.join(root, target));
    const output = await expectRule(root, "rule 8 (cross-feature boundary)");
    expect(output).toContain(`declared target ${target} does not exist`);
  });

  it("matches readonly annotations to container kinds, including in .mts files", async () => {
    const root = await extensionFixture();
    await writeFile(
      path.join(root, "extensions/agents/state.mts"),
      `
      const bad: Readonly<Map<string, string>> = new Map();
      const set = new Set<string>() as Readonly<Set<string>>;
      const weak: Readonly<WeakMap<object, string>> = new WeakMap();
      const weakSet = new WeakSet() as ReadonlySet<object>;
      const dict = Object.create(null);
      const shallow = Object.freeze(new Map());
      const mismatch = new Map() as ReadonlySet<string>;
      const map: ReadonlyMap<string, string> = new Map();
      const lookup = new Set<string>() as ReadonlySet<string>;
      const fixed = Object.freeze(Object.create(null));
      const record: Readonly<Record<string, number>> = {};
      const list: readonly string[] = [];
    `,
    );
    const output = await expectRule(root, "rule 5 (mutable module state)");
    for (const binding of ["bad", "set", "weak", "weakSet", "dict", "shallow", "mismatch"]) {
      expect(output).toContain(`binding "${binding}"`);
    }
    expect(output.match(/rule 5 /g)).toHaveLength(7);
  });

  it("checks bare dependencies against the originating pure module", async () => {
    const root = await extensionFixture();
    const file = "extensions/workflows/runtime/outcome/disposition.ts";
    await appendFile(path.join(root, file), '\nimport "@earendil-works/pi-tui";\n');
    await expectRule(root, `rule 7 (pure modules): ${file} reaches @earendil-works/pi-tui`);
  });

  it("rejects unresolved and non-literal value edges in pure modules", async () => {
    const root = await extensionFixture();
    const runtime = path.join(root, "extensions/workflows/runtime");
    await appendFile(path.join(runtime, "dsl/input.ts"), "\nvoid import(spec);\n");
    await appendFile(path.join(runtime, "outcome/disposition.ts"), "\nrequire(spec);\n");
    await appendFile(path.join(runtime, "outcome/handoff-contract.ts"), '\nimport "./missing.js";\n');
    const output = await expectRule(root, "rule 7 (pure modules)");
    expect(output).toContain("dsl/input.ts reaches non-literal import");
    expect(output).toContain("outcome/disposition.ts reaches non-literal require");
    expect(output).toContain("outcome/handoff-contract.ts reaches unresolved ./missing.js");
  });

  it("requires explicit ownership for private mutable state across features and shared layers", async () => {
    const root = await extensionFixture();
    await appendFile(
      path.join(root, CROSS_FEATURE_READER),
      `
      let sequence = 0;
      const cache = new Map();
      const weakOwners = new WeakMap();
      const mutable = [] satisfies readonly string[];
      const settings = {} as Record<string, string>;
      const lookup: ReadonlySet<string> = new Set();
      const frozen = Object.freeze({});
      const tuple = ["a"] as const;
      function local() { let inner = 0; }
    `,
    );
    await appendFile(path.join(root, "extensions/_shared/host/files.ts"), "\nvar privateHostState = 0;\n");
    const output = await expectRule(root, "rule 5 (mutable module state)");
    for (const name of ["sequence", "cache", "weakOwners", "mutable", "settings", "privateHostState"]) {
      expect(output).toContain(`binding "${name}"`);
    }
    expect(output.match(/rule 5 /g)).toHaveLength(6);
  });

  it("rejects unlisted packages and builtins throughout pure value closures", async () => {
    const root = await extensionFixture();
    await appendFile(path.join(root, "extensions/workflows/runtime/dsl/input.ts"), '\nimport "node:crypto";\n');
    await appendFile(
      path.join(root, "extensions/workflows/runtime/outcome/disposition.ts"),
      '\nexport * from "node:http";\n',
    );
    await appendFile(path.join(root, "extensions/agents/sessions/model.ts"), '\nvoid import("@ast-grep/napi");\n');
    const output = await expectRule(root, "rule 7 (pure modules)");
    for (const name of ["node:http", "node:crypto", "@ast-grep/napi"])
      expect(output).toContain(`reaches ${name} through value imports`);
  });

  it("keeps the fleet, card and registry owners in their declared shared layers", async () => {
    const root = await extensionFixture();
    const shared = path.join(root, "extensions/_shared");
    for (const name of ["fleet-progress", "tool-card-primitives"]) {
      await appendFile(
        path.join(shared, `agent-runtime/ui/${name}.ts`),
        '\nimport "../../operator/command-ui.js";\nimport "../../../agents/index.js";\n',
      );
    }
    await appendFile(
      path.join(shared, "runtime/background-run-registry.ts"),
      '\nimport "../../workflows/index.js";\nimport "../agent-runtime/ui/fleet-progress.js";\n',
    );
    await appendFile(
      path.join(shared, "operator/command-ui.ts"),
      '\nimport "../agent-runtime/ui/tool-card-primitives.js";\n',
    );
    await appendFile(
      path.join(root, "extensions/workflows/run/background-run-registry.ts"),
      '\nSymbol.for("locus-pi.workflow-background-runs.v1");\n',
    );
    const output = await expectRule(root, "rule 4 (registry ownership)");
    expect(output).toContain("is owned by extensions/_shared/runtime/background-run-registry.ts");
    for (const name of [
      "agent-runtime/ui/fleet-progress",
      "agent-runtime/ui/tool-card-primitives",
      "runtime/background-run-registry",
    ]) {
      expect(output).toContain(`rule 1 (no upward import): extensions/_shared/${name}.ts`);
      expect(output).toContain(`rule 2 (layer order): extensions/_shared/${name}.ts`);
    }
    expect(output).toContain("rule 2 (layer order): extensions/_shared/operator/command-ui.ts");
  });

  it("requires the registered fleet, card and background registry paths", async () => {
    const root = await extensionFixture();
    for (const name of [
      "agent-runtime/ui/fleet-progress",
      "agent-runtime/ui/tool-card-primitives",
      "runtime/background-run-registry",
    ]) {
      await rm(path.join(root, "extensions/_shared", name + ".ts"));
    }
    const missing = await expectRule(root, "rule 3 (complete ownership)");
    for (const name of ["fleet-progress", "tool-card-primitives", "background-run-registry"]) {
      expect(missing).toContain(`declares "${name}" at`);
    }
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
      "runtime/structured-results/prefix-identity",
      "runtime/structured-results/source-coverage",
      "source/workflow-source-structured",
      "source/workflow-source-structured-rules",
      "source/provenance/query",
      "runtime/structured-results/types",
      "source/workflow-source-agent-options",
      "runtime/scripts/input-identity",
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
    cpSync(path.join(root, owner), path.join(root, "extensions/_shared/agent-runtime/agent-output-contract.ts"));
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
