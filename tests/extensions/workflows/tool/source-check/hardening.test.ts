import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  simulateTimeout: false,
  spawnOptions: [] as Array<Record<string, unknown> | undefined>,
  readPaths: [] as string[],
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => {
      mocks.spawnOptions.push(args[2] as Record<string, unknown> | undefined);
      if (mocks.simulateTimeout) {
        const error = Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" });
        return {
          pid: 0,
          output: [null, "", ""],
          stdout: "",
          stderr: "",
          status: null,
          signal: "SIGTERM",
          error,
        };
      }
      return actual.spawnSync(...args);
    },
  };
});

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (typeof args[0] === "string") mocks.readPaths.push(args[0]);
      return actual.readFileSync(...args);
    },
  };
});

import workflows from "../../../../../extensions/workflows/index.js";
import { checkWorkflowSourceText } from "../../../../../extensions/workflows/tool/workflow-source-check-tool.js";
import { createHarness, runTool } from "../../../../test-harness.js";

const roots: string[] = [];

afterEach(() => {
  mocks.simulateTimeout = false;
  mocks.spawnOptions.length = 0;
  mocks.readPaths.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workflow_check_source hardening (L-1)", () => {
  it("passes a bounded timeout to Node syntax check and emits a clean ETIMEDOUT diagnostic on timeout", () => {
    const source =
      'export const meta = { name: "sample", profile: "standard" };\nexport default function run({ agent }) { return agent("ok"); }\n';
    mocks.simulateTimeout = true;

    const diagnostics = checkWorkflowSourceText(source, "compatibility");

    expect(mocks.spawnOptions).toHaveLength(1);
    expect(mocks.spawnOptions[0]?.timeout).toBeGreaterThan(0);
    expect(mocks.spawnOptions[0]?.timeout).toBeLessThanOrEqual(10_000);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "WF_SOURCE_PARSE",
        severity: "error",
        message: expect.stringContaining("ETIMEDOUT"),
      }),
    );
  });

  it("reads the canonical physicalFile path rather than lexicalFile to close the symlink TOCTOU window", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "workflow-source-check-toctou-"));
    roots.push(root);
    mkdirSync(path.join(root, ".locus-pi", "workflows"), { recursive: true });
    const targetRel = ".locus-pi/workflows/target.workflow.mjs";
    const aliasRel = ".locus-pi/workflows/alias.workflow.mjs";
    const targetFile = path.join(root, targetRel);
    const aliasFile = path.join(root, aliasRel);
    writeFileSync(
      targetFile,
      'export const meta = { name: "sample", profile: "standard" };\nexport default function run({ agent }) { return agent("ok"); }\n',
    );
    symlinkSync(targetFile, aliasFile);

    const harness = createHarness(root);
    workflows(harness.pi);
    const result = await runTool(harness, "workflow_check_source", { path: aliasRel });

    expect(result.isError).not.toBe(true);
    const canonicalTarget = realpathSync(targetFile);
    expect(mocks.readPaths).toContain(canonicalTarget);
    expect(mocks.readPaths).not.toContain(path.resolve(root, aliasRel));
    expect(result.details?.path).toBe(targetRel);
  });
});
