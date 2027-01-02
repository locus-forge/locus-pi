import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultExtensionManifests, root } from "../contracts/helpers/package-contract.js";

const expectedDocs = [
  "architecture.md",
  "configuration.md",
  "design-review.md",
  "environment-variables.md",
  "extensions.md",
  "getting-started.md",
  "index.md",
  "tui-design.md",
  "workflows",
];

describe("public documentation topology", () => {
  it("keeps docs small and free of internal history surfaces", () => {
    expect(
      readdirSync(path.join(root, "docs"), { withFileTypes: true })
        .map((entry) => entry.name)
        .sort(),
    ).toEqual(expectedDocs);
    for (const relativePath of [
      "docs/adr",
      "docs/decisions",
      "docs/prd",
      "docs/source-audit",
      "docs/internal",
      "docs/archive",
      "docs/milestones.md",
    ]) {
      expect(existsSync(path.join(root, relativePath)), relativePath).toBe(false);
    }
  });

  it("exposes authoring from the public guide and retires the hidden omnibus manual", () => {
    const guide = readFileSync(path.join(root, "docs/workflows/create.md"), "utf8");
    expect(guide).toContain("skills/locus-pi-workflow-create/SKILL.md");
    expect(guide).toContain("source-boundary.md");
    expect(guide).toContain("source-shape.md");
    expect(existsSync(path.join(root, "extensions/workflows/AUTHORING.md"))).toBe(false);
  });

  it("directs structural editing users to a separate package from every installation guide", () => {
    for (const file of ["README.md", "docs/extensions.md", "docs/getting-started.md"]) {
      const guide = readFileSync(path.join(root, file), "utf8");
      expect(guide).toContain("@locus-forge/locus-pi-ast-edit");
      expect(guide).not.toContain("extensions/ast-structural-edit/README.md");
    }
  });

  it("co-locates one manual with every default extension", () => {
    const index = readFileSync(path.join(root, "docs/extensions.md"), "utf8");
    for (const { id, manifest } of defaultExtensionManifests()) {
      expect(manifest.docsPath).toBe(`extensions/${id}/README.md`);
      expect(existsSync(path.join(root, manifest.docsPath)), manifest.docsPath).toBe(true);
      expect(index).toContain(`extensions/${id}/README.md`);
    }
  });

  it("shows the exact Pi dependency overrides tested in clean SDK installs", () => {
    const guide = readFileSync(path.join(root, "docs/getting-started.md"), "utf8");
    const example = guide
      .split("## Development dependency graph and release consumer verification")[1]
      ?.match(/```json\n([^]*?)\n```/u);
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    expect(JSON.parse(example?.[1] ?? "null")).toEqual({ overrides: manifest.overrides });
  });

  it("links the public guides from the short root README", () => {
    const readme = readFileSync(path.join(root, "README.md"), "utf8");
    for (const relativePath of [
      "docs/configuration.md",
      "docs/getting-started.md",
      "docs/extensions.md",
      "docs/index.md",
      "docs/workflows/dsl.md",
      "docs/workflows/running.md",
      "examples/workflows/README.md",
      "skills/locus-pi-workflow-create/SKILL.md",

      "docs/workflows/create.md",
      "skills/README.md",
    ]) {
      expect(readme).toContain(relativePath);
      expect(existsSync(path.join(root, relativePath)), relativePath).toBe(true);
    }
  });
});
