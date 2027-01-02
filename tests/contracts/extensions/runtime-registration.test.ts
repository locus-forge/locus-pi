import { readFileSync } from "node:fs";
import astEdit from "../../../packages/ast-structural-edit/index.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../extensions/_shared/host/pi-api.js";
import { createHarness } from "../../test-harness.js";
import { defaultExtensionManifests, root, topLevelCommands } from "../helpers/package-contract.js";

describe("extension runtime registration contract", () => {
  it("registers structural editing only through the standalone package", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "packages/ast-structural-edit/manifest.json"), "utf8"));
    const harness = createHarness();
    astEdit(harness.pi);
    expect([...harness.tools.keys()]).toEqual(["ast_grep", "ast_edit", "resolve"]);
    expect([...harness.tools.keys()]).toEqual(manifest.provides.tools);
    expect(
      defaultExtensionManifests()
        .flatMap(({ manifest }) => manifest.provides.tools)
        .filter((name) => harness.tools.has(name)),
    ).toEqual([]);
  });

  it("keeps runtime slash-command registration aligned with extension manifests", async () => {
    for (const { id, manifestPath, manifest } of defaultExtensionManifests()) {
      const entrypoint = `./extensions/${id}/index.ts`;
      const module = (await import(pathToFileURL(path.join(root, entrypoint)).href)) as { default: ExtensionFactory };
      const harness = createHarness();
      await module.default(harness.pi);
      expect([...harness.commands.keys()].sort(), `runtime commands differ from ${manifestPath}`).toEqual(
        topLevelCommands(manifest.provides.commands),
      );
      expect([...harness.tools.keys()].sort(), `runtime tools differ from ${manifestPath}`).toEqual(
        [...manifest.provides.tools].sort(),
      );
    }
  });
});
