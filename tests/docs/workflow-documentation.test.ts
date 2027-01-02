import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { root } from "../contracts/helpers/package-contract.js";

const chapters = [
  "agent-results.md",
  "authoring.md",
  "budgets.md",
  "catalog.md",
  "create.md",
  "dsl.md",
  "error-diagnostics.md",
  "evidence.md",
  "fusion.md",
  "index.md",
  "inspection.md",
  "models.md",
  "outcomes.md",
  "recovery-and-continuation.md",
  "replay.md",
  "running.md",
  "source-shape.md",
  "trust.md",
];
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const workflowLaunchDefaults =
  "Workflow launch defaults are mode-scoped: every run defaults to `concurrency = 4`; headless Pi `print`/`json` root launches additionally default to `totalAgents = 10_000`, shared across fresh physical child attempts made by the root, saved children and Fusion; `totalAgents` is unbounded in TUI/RPC. Every other undeclared workflow budget axis is unbounded.";

describe("installed workflow documentation ownership", () => {
  it("publishes doctor as the external skill entry in all installed manuals", () => {
    const manifest = JSON.parse(read("extensions/workflows/manifest.json")) as { runtimeRequirements: string[] };
    const menu = manifest.runtimeRequirements.find((line) => line.startsWith("bare /workflows"));
    expect(menu).toContain("stop, and doctor;");
    expect(menu).not.toContain("stop, and skills;");
    for (const file of [
      "extensions/workflows/README.md",
      "docs/workflows/running.md",
      "skills/README.md",
      "extensions/workflows/manifest.json",
    ]) {
      const text = read(file);
      expect(text).toContain("/workflows doctor");
      expect(text).toContain("/workflows doctor recovery");
      expect(text).not.toContain("/workflows skills ");
    }
  });

  it("keeps the advertised Pi minimum aligned with the package peer range", () => {
    const range = JSON.parse(read("package.json")).peerDependencies["@earendil-works/pi-tui"] as string;
    const minimum = range.slice(2);
    const workflow = read("extensions/workflows/manifest.json");
    expect(workflow).toContain(`Pi ${minimum} is the minimum supported workflow host`);
    expect(workflow).not.toContain("benchmarks/weak-model-workflow-v2");
    expect(read("extensions/status-line/manifest.json")).toContain(`minimum host floor ${minimum}`);
  });

  it("advertises bounded checked schema results without widening the standard tool or host contract", () => {
    const manifest = JSON.parse(read("extensions/workflows/manifest.json")) as { runtimeRequirements: string[] };
    const contract = manifest.runtimeRequirements.find((requirement) =>
      requirement.startsWith("standard workflow source"),
    );
    expect(contract).toBeDefined();
    for (const boundary of [
      "exact text, exact choice and bounded literal-schema JSON",
      "both standard and orchestration-only source checks",
      "a direct explicit options object, a literal label, and literal schema data or one unshadowed top-level literal const",
      "await before reading required declared fields",
      "optional or unknown fields, unchecked indexing, dynamic schemas and unproven array items remain outside checked consumption",
      "plain model text stays opaque",
      "validate, output, repair, outputTransport",
      "refused by name before any child starts, before the replay lookup",
      "same workflow_return tool carrying the actual caller schema",
      "Pi >=1.8.0 and the verified openai-codex raw/admission capabilities",
      "strict:prefer is requested only for closed/all-required objects, typed arrays and no grapheme length bounds",
      "local schema/raw-terminal validation remains authoritative",
      "the package owns two submissions total",
      "native v5 and removed custom-validation evidence remain readable but cannot replay as current acceptance",
    ])
      expect(contract).toContain(boundary);
    expect(contract).not.toMatch(/two result modes|trusted runtime source additionally supports schema/u);
  });

  it("publishes a reviewed topical inventory reachable from the workflow entry", () => {
    expect(readdirSync(path.join(root, "docs/workflows")).sort()).toEqual(chapters);
    const index = read("docs/workflows/index.md");
    for (const chapter of chapters.filter((file) => file !== "index.md")) expect(index).toContain(`](${chapter}`);
    expect(read("extensions/workflows/README.md")).toContain("docs/workflows/index.md");
    expect(index).toContain("## What belongs here");
    expect(index).not.toMatch(/10[_,]000|3_600_000/u);
  });

  it("retires former documentation addresses instead of publishing parallel entrypoints", () => {
    for (const file of [
      "docs/workflows.md",
      "docs/locus-pi-workflows.md",
      "extensions/workflows/REFERENCE.md",
      ...[
        "output-acceptance",
        "execution-controls",
        "source-shape",
        "recovery-and-continuation",
        "error-diagnostics",
        "patterns",
      ].map((name) => `extensions/workflows/references/${name}.md`),
      "examples/README.md",
    ])
      expect(existsSync(path.join(root, file)), file).toBe(false);
  });

  it("owns read-only limits in the trust guide and links agent readers to them", () => {
    const trust = read("docs/workflows/trust.md").replace(/\s+/gu, " ");
    for (const limit of [
      "no general security sandbox",
      "read-only intent, not a technical guarantee",
      "call fields are ignored and do not independently narrow permissions",
      "Standalone named read-only",
      "not a complete filesystem or command-execution security guarantee",
      "External CLI adapters",
      "Fusion tool-free",
      "requires active-tool readback before prompting",
      "option admission is incomplete",
      "Pi native approval policy owns",
    ])
      expect(trust).toContain(limit);
    expect(trust).not.toContain(
      "rejects mutation, output-file, external-diff, textconv, pager, signature, and config options",
    );
    expect(read("extensions/agents/README.md")).toContain("../../docs/workflows/trust.md#approval--trust-discipline");
  });

  it("routes machine-visible contract prose to the same public owners", () => {
    const workflowTool = read("extensions/workflows/tool/workflow-tool.ts");
    for (const owner of [
      "skills/locus-pi-workflow-create/references/dsl.md",
      "skills/locus-pi-workflow-create/references/source-boundary.md",
      "docs/workflows/index.md",
    ])
      expect(workflowTool).toContain(owner);
    for (const file of ["docs/workflows/budgets.md", "extensions/workflows/manifest.json"])
      expect(read(file), file).toContain(workflowLaunchDefaults);
    expect(read("extensions/workflows/manifest.json")).not.toContain(
      "execution budgets are explicit-only and there are no package defaults",
    );
    expect(read("docs/workflows/authoring.md")).not.toContain("package defaults are the emergency policy");
    expect(read("skills/locus-pi-workflow-create/references/design-and-build.md")).toContain(
      "launch defaults apply; every other undeclared workflow budget axis is unbounded",
    );
    expect(read("skills/locus-pi-workflow-run/SKILL.md")).toContain("docs/workflows/budgets.md#run-budget");
    const replay = read("docs/workflows/replay.md");
    for (const field of ["timeoutMs", "maxTurns", "maxToolCalls", "returnContract"])
      expect(replay.split("## What is compared\n")[1]?.split("## Continuing a repaired workflow")[0]).toContain(field);
    expect(replay.split("| Miss")[1]?.split("A `fusion()`")[0]).toContain("return-contract-changed");
    for (const skill of ["create", "run"]) {
      const router = read(`skills/locus-pi-workflow-${skill}/SKILL.md`);
      expect(router).not.toMatch(/None has a package default|Unspecified axes stay unbounded/u);
      expect(router).toContain("docs/workflows/budgets.md#run-budget");
    }
    for (const file of ["extensions/workflows/runtime/dsl/budget.ts", "extensions/agents/run/run-launcher.ts"])
      expect(read(file)).toContain("docs/workflows/budgets.md#run-budget");
    for (const chapter of chapters)
      expect(read(`docs/workflows/${chapter}`)).not.toMatch(
        /\]\([^)]*extensions\/workflows\/(?:REFERENCE\.md|references\/(?:output-acceptance|execution-controls|source-shape|recovery-and-continuation|error-diagnostics)\.md)/u,
      );
  });
});
