/**
 * The authoring references themselves: what the skill cards, manuals and
 * packaged examples must still say, and that every declared-standard snippet
 * they publish passes the checker they teach. These cases own documentation
 * truth, not the checker's rules.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { staticWorkflowMeta } from "../../../../extensions/workflows/catalog/workflow-meta.js";
import { standardWorkflowSourceShapeErrors } from "../../../../extensions/workflows/tool/workflow-source-shape.js";
import {
  packagedWorkflowNames,
  packagedWorkflowPath,
} from "../../../../extensions/workflows/runtime/workflow-discovery.js";

const root = process.cwd();

function source(relativePath: string): string {
  return readFileSync(path.join(root, relativePath), "utf8");
}

function sourceSection(relativePath: string, heading: string): string {
  const text = source(relativePath);
  const start = text.indexOf(`\n## ${heading}\n`);
  expect(start, `${relativePath} section ${heading}`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end < 0 ? undefined : end);
}

function standardSource(run: string, declarations = ""): string {
  return [
    'export const meta = { name: "contract-test", profile: "standard", description: "Contract test." };',
    declarations,
    run,
  ]
    .filter(Boolean)
    .join("\n");
}

function javascriptDocSnippets(relativePath: string): string[] {
  return [...source(relativePath).matchAll(/```(?:js|javascript|mjs)\n([\s\S]*?)```/gu)].map((match) => match[1] ?? "");
}

function declaredStandardDocSnippets(relativePath: string): string[] {
  return javascriptDocSnippets(relativePath).filter((snippet) => /profile:\s*["']standard["']/u.test(snippet));
}

describe("readable workflow authoring references", () => {
  const authoringSurfaces = [
    "skills/locus-pi-workflow-create/SKILL.md",
    "skills/locus-pi-workflow-create-detailed/SKILL.md",
    "skills/locus-pi-workflow-create/references/design-and-build.md",
    "extensions/workflows/tool/workflow-tool.ts",
    "extensions/workflows/manifest.json",
    "examples/workflows/README.md",
  ];

  it.each(authoringSurfaces)("keeps Design -> review -> Build continuous by default on %s", (relativePath) => {
    const text = source(relativePath);
    expect(text).toContain(".design.md");
    expect(text).toContain("Build design:");
    expect(text).toContain("Build approved design:");
    expect(text).toMatch(/design[- ]only|pause after design/iu);
  });

  it("documents the draft to concrete workflow source contract", () => {
    const text = source("examples/workflows/task/README.md");
    expect(text).toContain("`task` is a group-only Package namespace");
    expect(text).toContain("`task/draft` turns a raw request into `draft.md`");
    expect(text).toContain("Copy and edit this text when needed");
    expect(text).toContain("`task/plan` receives the complete accepted draft as semantic input");
    expect(text).toContain("the complete caller-assigned `workflow.mjs`");
    expect(text).toContain("`task/plan-light` receives the same input");
    expect(text).toContain("No task stage executes generated source.");
    expect(text).toContain("For an authorized create-and-run request");
  });

  it("keeps CLI syntax target-first on every active manual speaker", () => {
    const canonical =
      "/workflows run <name|path> [--run-name <name> | --workspace-dir <path>] [--resume <runId>] [--force] [--no-operator|--operator] [--] [input]";
    expect(source("docs/workflows/running.md")).toContain(canonical);
    expect(source("docs/workflows/running.md")).not.toContain("/workflow-run <name|path>");
    const running = source("docs/workflows/running.md");
    expect(running).toContain("--run-name <name>");
    expect(running).toContain("--workspace-dir <path>");
    expect(running).not.toContain("/workflows run --workspace-dir <path>");
  });

  it.each([
    "skills/locus-pi-workflow-create/SKILL.md",
    "skills/locus-pi-workflow-create-detailed/SKILL.md",
    "docs/workflows/source-shape.md",
    "docs/workflows/authoring.md",
  ])("publishes the runnable standard source gate on %s", (relativePath) => {
    expect(source(relativePath)).toContain("workflow_check_source");
  });

  it("makes workflow authoring source-checking fail closed through either supported route", () => {
    const text = source("skills/locus-pi-workflow-create/SKILL.md");
    expect(text).toContain("workflow_check_source");
    expect(text).toContain("npm run check:workflow-source -- --mode orchestration-only <exact-path>");
    expect(text).toMatch(/unavailable or failed gate means Build failed/iu);
    expect(text).toContain("same non-executing gate");
    expect(text).toMatch(/never report success after skipping it/iu);
  });

  it("keeps the manual hello-world inside the enforced input-normalization grammar", () => {
    expect(source("docs/workflows/authoring.md")).toContain(
      'const task = typeof input === "string" && input.trim() ? input.trim() : "list the cwd";',
    );
  });

  it("runs every public declared-standard documentation snippet through the source checker", () => {
    const documents = [
      "docs/workflows/source-shape.md",
      "skills/locus-pi-workflow-create/references/source-boundary.md",
      "skills/locus-pi-workflow-create/SKILL.md",
      "skills/locus-pi-workflow-create-detailed/SKILL.md",
      ...readdirSync(path.join(root, "docs/workflows")).map((name) => `docs/workflows/${name}`),
      "examples/workflows/README.md",
      "README.md",
    ];
    const snippets = documents.flatMap((relativePath) =>
      declaredStandardDocSnippets(relativePath).map((snippet, index) => ({ index, relativePath, snippet })),
    );
    expect(snippets.length).toBeGreaterThan(0);
    for (const { index, relativePath, snippet } of snippets) {
      expect(standardWorkflowSourceShapeErrors(snippet), `${relativePath} standard snippet ${index + 1}`).toEqual([]);
    }
  });

  it("keeps standard teaching free of author-side capability and answer engineering", () => {
    const documents = [
      "docs/workflows/source-shape.md",
      "skills/locus-pi-workflow-create/references/source-boundary.md",
      "skills/locus-pi-workflow-create/SKILL.md",
      "skills/locus-pi-workflow-create-detailed/SKILL.md",
      ...readdirSync(path.join(root, "docs/workflows")).map((name) => `docs/workflows/${name}`),
      "examples/workflows/README.md",
      "README.md",
    ];
    const snippets = documents.flatMap((relativePath) => declaredStandardDocSnippets(relativePath));
    for (const snippet of snippets) {
      expect(snippet).not.toMatch(/\b(?:tools|readOnly|permissionMode|sandbox|validate|repair|outputTransport)\s*:/u);
      if (/\bschema\s*:/u.test(snippet)) expect(standardWorkflowSourceShapeErrors(snippet)).toEqual([]);
      expect(snippet).not.toMatch(/function\s+(?:parse|validate|render|repair|acknowledge)\w*/iu);
    }
  });

  it("teaches one project-local workflow workspace separate from two-zone run evidence", () => {
    for (const relativePath of [
      "skills/locus-pi-workflow-create/references/source-boundary.md",
      "docs/workflows/running.md",
    ]) {
      const text = source(relativePath);
      expect(text).toContain("exact");
      expect(text).toContain("caller");
      expect(text).toContain("cwd");
      expect(text).not.toContain("host-provided workspace");
      expect(text).not.toContain("outputs/<workflow-name>");
    }
    expect(source("skills/locus-pi-workflow-create/SKILL.md")).not.toContain(
      ".locus-pi/workspaces/<generated-run-name>",
    );
    const storage = source("docs/workflows/running.md");
    expect(storage).toContain("runs/<storageRootRunId>/");
    expect(storage).toContain("outputs/    human-readable host projection");
    expect(storage).toContain("runtime/    machine evidence and continuation authority");
    expect(storage).toContain("children/<runId>/");
    expect(storage).toContain("attempts/<runId>/");
    expect(storage).toContain("must never resolve to the same directory");
  });

  it("teaches durable workflow files separately from disposable scratch", () => {
    expect(source("skills/locus-pi-workflow-create/SKILL.md")).toContain("references/source-boundary.md");
    for (const relativePath of [
      "skills/locus-pi-workflow-create/references/source-boundary.md",
      "docs/workflows/dsl.md",
      "docs/workflows/running.md",
    ]) {
      const text = source(relativePath);
      expect(text).toContain("durable");
      expect(text).toContain("assigned");
      expect(text).toContain("temporary");
      expect(text).toContain("caller");
      expect(text).toMatch(/replay|Replay/u);
      expect(text).toMatch(/consumer|consuming/u);
      expect(text).not.toContain("Final results and deliverables belong beneath `outputDir()`");
    }
  });

  it("checks canonical standard AUTHORING fragments and both complete teaching modules", () => {
    const authoring = javascriptDocSnippets("docs/workflows/source-shape.md").filter(
      (snippet) => staticWorkflowMeta(snippet).profile !== "dataflow-v1",
    );
    const lessons = ["locus-pi-workflow-create", "locus-pi-workflow-create-detailed"];
    expect(authoring).toHaveLength(2);
    for (const lesson of lessons) {
      const modules = javascriptDocSnippets(`skills/${lesson}/SKILL.md`);
      expect(modules).toHaveLength(1);
      expect(modules[0]!.trim()).toBe(
        source("extensions/workflows/references/examples/starters/evaluator-optimizer.workflow.mjs").trim(),
      );
      expect(standardWorkflowSourceShapeErrors(modules[0]!)).toEqual([]);
    }

    const fragments = [
      {
        label: "AUTHORING choice fragment",
        source: standardSource(`export default async function run({ agent }) {
${authoring[0] ?? ""}
  return route;
}`),
      },
      ...authoring.slice(1).map((snippet, index) => ({
        label: `AUTHORING complete snippet ${index + 1}`,
        source: snippet,
      })),
    ];
    for (const fragment of fragments) {
      expect(standardWorkflowSourceShapeErrors(fragment.source), fragment.label).toEqual([]);
    }
  });

  it("keeps unused acknowledgement protocols review-owned instead of parsing prompt English", () => {
    expect(source("docs/workflows/authoring.md")).toContain("source-shape.md");
    const grammar = source("docs/workflows/source-shape.md");
    expect(grammar).toMatch(/acknowledgement/iu);
    expect(grammar).toMatch(/review/iu);
    expect(grammar).toMatch(/prompt[- ]English/iu);
  });

  it.each(["locus-pi-workflow-create", "locus-pi-workflow-create-detailed"])(
    "keeps %s within skill limits and shared contract ownership",
    (lesson) => {
      const text = source(`skills/${lesson}/SKILL.md`);
      expect((text.match(/\n/gu) ?? []).length).toBeLessThanOrEqual(120);
      expect([...text].length).toBeLessThanOrEqual(8_000);
      const body = text.slice(text.indexOf("\n---\n", 4) + 5);
      expect(body.split("\n").every((line) => [...line].length <= 200)).toBe(true);
      for (const contract of [
        "design-and-build.md",
        "source-boundary.md",
        "source-shape.md#machine-enforced-standard-source-shape",
        "dsl.md#dsl-surface-v0",
        "workflow_check_source",
        'mode: "orchestration-only"',
        "node --check <exact-path>",
        "Never import unchecked source",
        "without repeat approval",
      ])
        expect(text).toContain(contract);
      const design = source("skills/locus-pi-workflow-create/references/design-and-build.md");
      for (const contract of [
        "before any source",
        "## Entries",
        "group-only",
        "<name>/<child>",
        "workflow_check_source",
        "material algorithm mismatch",
      ])
        expect(design).toContain(contract);
    },
  );

  it("separates Task deliverables, shared handoffs and delegated internals in both lessons", () => {
    for (const lesson of ["locus-pi-workflow-create", "locus-pi-workflow-create-detailed"]) {
      const text = source(`skills/${lesson}/SKILL.md`);
      expect(text).toContain("original Task");
      expect(text).toContain("Task authoritative");
      expect(text).toMatch(/shared handoff/u);
      expect(text).toContain("Task-required output");
      expect(text).toMatch(/internal file/u);
      expect(text).toMatch(/narrower Task bound/u);
    }
    const design = source("skills/locus-pi-workflow-create/references/design-and-build.md");
    expect(design).toContain("an `index.html`-only product");
    expect(design).toContain("reviewer may write its assigned report and scratch files");
    expect(design).toContain("leaves the original unchanged");
    expect(design).toContain("Establish the plan before\nthe first product write");
    expect(design).toContain("the implementer and reviewer as readers");
    expect(design).toContain("bookkeeping into product requirements");
    expect(design).toContain("not repeated task");
    expect(design).toContain("or cumulative handoff history");
    expect(design).toContain("Bound costly checker commands");
    expect(design).toContain("exhaustion leaves required evidence incomplete");
    expect(design).toContain("Nonblocking suggestions do not become acceptance criteria");
    const styles = sourceSection(
      "skills/locus-pi-workflow-create/references/design-and-build.md",
      "Choose style, detail, size and executors separately",
    );
    expect(styles).toContain("fixed control skeleton does not require precomputed implementation work");
    expect(styles).toContain("granular per-item or per-file work fixed");
    expect(styles).not.toContain("every exact agent-file destination");
    const boundary = source("skills/locus-pi-workflow-create/references/source-boundary.md");
    expect(boundary).toContain("source-context root alone grants no write permission");
    expect(boundary).toContain("complete worker handoff can convey discovered paths");
    for (const manual of ["evidence", "dsl"]) {
      const text = source(`docs/workflows/${manual}.md`);
      expect(text).toMatch(/[Ss]hared handoff/u);
      expect(text).toContain("Task-required output");
      expect(text).toContain("internal files within delegated product roots");
    }
  });

  it("limits repeated review and added checks without weakening required acceptance evidence", () => {
    const design = source("skills/locus-pi-workflow-create/references/design-and-build.md").replace(/\s+/gu, " ");
    for (const rule of [
      "only for a named Task/contract requirement or concrete unresolved risk",
      "Generic caution or a desire for more confidence does not justify widening the checks.",
      "Keep any independent review required by the Task or selected authoring workflow.",
      "Once required reviews accept the current product bytes and evidence, do not run another full-scope review of that unchanged state.",
      "Reopen acceptance only for changed bytes or evidence, or a named unresolved requirement or risk; scope the added review to that delta or question.",
      "Correction receives the complete actionable findings and is followed by fresh review.",
    ])
      expect(design).toContain(rule);
    for (const lesson of ["locus-pi-workflow-create", "locus-pi-workflow-create-detailed"]) {
      const text = source(`skills/${lesson}/SKILL.md`).replace(/\s+/gu, " ");
      for (const rule of [
        "Required evidence stays binding",
        "Corrections require fresh review",
        "Do not repeat full review of accepted unchanged work and evidence",
        "Expand checks only for a named requirement/risk",
      ])
        expect(text).toContain(rule);
    }
  });

  it("keeps source grammar, labels, output and failure authority in canonical references", () => {
    const authoring =
      source("docs/workflows/source-shape.md") +
      source("skills/locus-pi-workflow-create/references/source-boundary.md");
    const dsl = source("docs/workflows/dsl.md");
    const policy = source("docs/workflows/budgets.md");
    const index = source("docs/workflows/index.md");
    const output = source("docs/workflows/agent-results.md");
    expect(authoring).toContain("exact text");
    expect(authoring).toContain("choice:");
    expect(authoring).not.toMatch(/handoffs:\s*\{/u);
    expect(authoring).toContain("literal `label`");
    expect(authoring).toContain("provenance");
    expect(authoring).toContain("Markdown/table/report renderers");
    expect(authoring).toContain("### Checked structured results");
    expect(authoring).toContain("one unshadowed top-level literal `const`");
    expect(authoring).toContain("`validate`, `repair` and `outputTransport` remain forbidden in both modes");
    expect(dsl).toContain("items()");
    expect(policy).toContain("## Run budget");
    expect(policy).toContain("No additional axis acquires a default without a separate policy decision.");
    for (const owner of ["agent-results.md", "dsl.md", "budgets.md", "recovery-and-continuation.md"])
      expect(index).toContain(owner);
    expect(output).toContain("returnVia");
    expect(output).toContain("workflow_return");
    expect(output).toContain("same");
    expect(output).toContain("fallback");
    expect(output).toContain("handoffs");
    expect(output).toContain("schema");
    expect(output).toContain("Format repair is not semantic retry");
  });

  it("keeps workflow-create snippets free of file parsing and default fuse boilerplate", () => {
    const authoredDocs = [
      "skills/locus-pi-workflow-create/SKILL.md",
      "skills/locus-pi-workflow-create-detailed/SKILL.md",
      ...readdirSync(path.join(root, "skills/locus-pi-workflow-create/references"))
        .filter((name) => name.endsWith(".md") && name !== "dsl.md")
        .map((name) => `skills/locus-pi-workflow-create/references/${name}`),
    ];
    for (const relativePath of authoredDocs) {
      for (const snippet of javascriptDocSnippets(relativePath)) {
        expect(snippet, relativePath).not.toMatch(
          /\b(?:consumeTextArtifact|projectRoot|promptFile|publishPrimaryFile|workspace|now|random)\s*\(/u,
        );
        expect(snippet, relativePath).not.toMatch(/\b(?:maxToolCalls|timeoutMs)\s*:/u);
      }
    }
    const card = sourceSection("skills/locus-pi-workflow-create/references/agentic-approaches.md", "Fixed graph");
    expect(card).toContain("author-known");
    expect(card).toContain("do not encode them as newline/CSV/JSON");
    const human = sourceSection(
      "skills/locus-pi-workflow-create/references/agentic-approaches.md",
      "Human continuation",
    );
    expect(human).toContain("integration/compatibility");
    expect(human).toContain("Do not label that example standard");
  });

  it("keeps the surviving runtime defaults in the runtime owner, not the router", () => {
    const manual = source("docs/workflows/budgets.md");
    const policy = manual.split("## Run budget\n")[1]?.split("\n---\n")[0] ?? "";
    expect(policy).toMatch(/Workflow `concurrency`\s*\| 4\s*\|/u);
    expect(policy).toMatch(/Workflow `totalAgents`\s*\| \*\*10,000 in headless; unbounded in TUI\/RPC\*\*/u);
    expect(policy).toMatch(/Standalone task runtime\s*\| `runtimeMs = 3_600_000`/u);
    expect(policy).toMatch(/Standalone task turns\/tools\s*\| Unbounded/u);
    for (const axis of ["runtimeMs", "timeoutMs", "toolCalls", "turns"]) {
      const row = policy.split("\n").find((line) => line.includes(`Workflow \`${axis}\``));
      expect(row, axis).toMatch(/\| Unbounded\s*\|/u);
    }
    expect(policy).toContain("No multiplication by turns");
    expect(policy).toContain("one active deadline per attempt");
    expect(policy).toContain("Live questions pause it");
    expect(policy).toContain("operatorWaitTimeoutMs");
    expect(manual).not.toMatch(/24-hour (?:emergency|new-child)|1,000 turns per child attempt/u);
    expect(source("skills/locus-pi-workflow-create/SKILL.md")).not.toContain("10,000");
  });

  it("states the deleted size limits as deleted, so no reader re-derives them from the manual", () => {
    // The runtime stopped guessing how long an answer, a handoff item or a routing list
    // may be. A manual that still printed those numbers would be the last place an author
    // could learn a rule the code no longer has.
    for (const file of readdirSync(path.join(root, "docs/workflows"))) {
      const manual = source(`docs/workflows/${file}`);
      expect(manual, file).not.toContain("SCHEMA_MAX_ATTEMPTS");
      expect(manual, file).not.toMatch(/500,000\s+(?:answer\s+)?characters/u);
      for (const mention of manual.split("\n").filter((line) => /maxItemChars|maxAnswerChars/u.test(line)))
        expect(mention, file).toContain("refused by name");
    }
    expect(source("docs/workflows/budgets.md")).toMatch(/all six resolved axes/u);
    expect(source("docs/workflows/agent-results.md")).toContain("## Removed shaped-result options");
  });

  it("distinguishes recorded discovery replay from unsafe rediscovered checkpoint identity", () => {
    const card = sourceSection("skills/locus-pi-workflow-create/references/agentic-approaches.md", "Decomposition");
    expect(card).toContain("dsl.items()");
    expect(card).toContain("exact caller-assigned file");
    expect(card).toContain("prefix");
    expect(card).toContain("keys");
    expect(card).not.toContain("intentionally non-resumable");
    expect(card).toContain("Never derive resumable positional");
  });

  it("classifies every existing Package registry entry", () => {
    const profiles = Object.fromEntries(
      packagedWorkflowNames().map((name) => {
        const text = readFileSync(packagedWorkflowPath(name), "utf8");
        return [name, staticWorkflowMeta(text).profile];
      }),
    );

    expect(profiles).toEqual({
      "live-smoke": "standard",
      "task/draft": "standard",
      "task/plan": "standard",
      "task/plan-light": "standard",
      "post-code-review": "standard",
      "post-code-review/boundaries": "standard",
      "post-code-review/contracts": "standard",
      "post-code-review/necessity": "standard",
      "post-code-review/scope": "standard",
      "post-code-review/simplicity": "standard",
      "post-code-review/style": "standard",
      "post-code-review/synthesis": "standard",
      "stage-loop": "standard",
    });
    expect(packagedWorkflowNames()).toHaveLength(13);
    for (const name of [
      "live-smoke",
      "task/draft",
      "task/plan-light",
      "task/plan",
      "post-code-review",
      "post-code-review/boundaries",
      "post-code-review/contracts",
      "post-code-review/necessity",
      "post-code-review/scope",
      "post-code-review/simplicity",
      "post-code-review/style",
      "post-code-review/synthesis",
    ]) {
      expect(standardWorkflowSourceShapeErrors(readFileSync(packagedWorkflowPath(name), "utf8")), name).toEqual([]);
    }
  });

  it("reviews every paid revision and reports cap/no-progress without a final unreviewed worker", () => {
    const card = sourceSection(
      "skills/locus-pi-workflow-create/references/agentic-approaches.md",
      "Bounded refinement",
    );
    const example = source("extensions/workflows/references/examples/refinement.workflow.mjs");
    expect(card).toContain("3R");
    expect(card).toContain("cap/no-progress");
    // The card used to teach `returnVia: "tool"` as the cheaper transport. There is no
    // other transport now, so what it must still teach is the COST: a format correction
    // stays inside the child that already did the work.
    expect(card).not.toContain("returnVia");
    expect(card).toContain("never adds a physical child");
    expect(example).toContain('summary: "round_cap"');
    expect(example).toContain('summary: "no_progress"');
    expect(example.indexOf('label: "worker"')).toBeLessThan(example.indexOf('label: "reviewer"'));
    expect(example.indexOf('label: "reviewer"')).toBeLessThan(example.indexOf('route === "complete"'));
    expect((example.match(/label: "worker"/gu) ?? []).length).toBe(1);
  });
});
