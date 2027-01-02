import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertWorkflowOutputDirRemoved,
  readWorkflowMeta,
} from "../../../../extensions/workflows/catalog/workflow-meta.js";

const OUTPUT_DIR_ERROR = "Workflow meta.outputDir was removed: assign exact file destinations in agent prompts";
const roots: string[] = [];

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__retiredOutputImported;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeFixture(contents: string, name = "retired.workflow.mjs"): { root: string; file: string } {
  const root = mkdtempSync(path.join(tmpdir(), "wf-catalog-retired-output-"));
  roots.push(root);
  const file = path.join(root, name);
  writeFileSync(file, contents, "utf8");
  return { root, file };
}

// Admission examines source declarations without executing workflow modules.
describe("retired workflow output metadata", () => {
  it.each(['"reports"', '""', "undefined", "chooseDirectory()"])(
    "refuses a removed outputDir declaration with value %s without evaluating the module",
    (value) => {
      const { file } = writeFixture(
        `globalThis.__retiredOutputImported = true; export const meta = { outputDir: ${value} }; export default () => null;`,
      );
      expect(() => assertWorkflowOutputDirRemoved(file)).toThrow(OUTPUT_DIR_ERROR);
      expect((globalThis as Record<string, unknown>).__retiredOutputImported).toBeUndefined();
    },
  );

  it("refuses outputDir placed past 64 KiB and straddling byte 65,536", () => {
    const past64kPadding = `// ${"a".repeat(70 * 1024)}\n`;
    const past64k = writeFixture(
      `globalThis.__retiredOutputImported = true;\n${past64kPadding}export const meta = { outputDir: "out" };\nexport default () => null;\n`,
      "past-64k.workflow.mjs",
    );
    expect(() => assertWorkflowOutputDirRemoved(past64k.file)).toThrow(OUTPUT_DIR_ERROR);

    const straddlePrefix = `// ${"b".repeat(65536 - 24)}\n`;
    expect(Buffer.byteLength(straddlePrefix, "utf8")).toBe(65516);
    const straddling = writeFixture(
      `${straddlePrefix}export const meta = { outputDir: "out" };\nexport default () => null;\n`,
      "straddle-64k.workflow.mjs",
    );
    expect(() => assertWorkflowOutputDirRemoved(straddling.file)).toThrow(OUTPUT_DIR_ERROR);
    expect((globalThis as Record<string, unknown>).__retiredOutputImported).toBeUndefined();
  });

  it.each([
    ["same-name const re-export", 'const meta = { outputDir: "out" }; export { meta };'],
    ["aliased const re-export", 'const localMeta = { outputDir: "out" }; export { localMeta as meta };'],
    ["string-aliased re-export", 'const localMeta = { outputDir: "out" }; export { localMeta as "meta" };'],
    ["mutable let export", 'export let meta = { outputDir: "out" };'],
    ["direct let export reassigned", 'export let meta; meta = { outputDir: "out" };'],
    ["initialized direct let export reassigned", 'export let meta = {}; meta = { outputDir: "out" };'],
    ["direct let export nullish-assigned", 'export let meta; meta ??= { outputDir: "out" };'],
    ["direct var export reassigned", 'export var meta; meta = { outputDir: "out" };'],
    ["mutable var re-export", 'var localMeta = { outputDir: "out" }; export { localMeta as meta };'],
    ["split mutable assignment", 'let meta; meta = { outputDir: "out" }; export { meta };'],
    ["spread from top-level binding", 'const base = { outputDir: "out" }; export const meta = { ...base };'],
    ["parenthesized object", 'export const meta = ({ outputDir: "out" });'],
    [
      "aliased re-export past 64 KiB",
      `// ${"c".repeat(70 * 1024)}\nconst localMeta = { outputDir: "out" }; export { localMeta as meta };`,
    ],
  ])("refuses %s without executing the module", (_label, declaration) => {
    const { file } = writeFixture(
      `globalThis.__retiredOutputImported = true;\n${declaration}\nexport default () => null;\n`,
    );
    expect(() => assertWorkflowOutputDirRemoved(file)).toThrow(OUTPUT_DIR_ERROR);
    expect((globalThis as Record<string, unknown>).__retiredOutputImported).toBeUndefined();
  });

  it("ignores nested keys, function-local decoys, external re-exports, and cyclic aliases", () => {
    const cases = [
      'export const meta = { nested: { outputDir: "ok" }, description: "Safe." };',
      'function local() { const meta = { outputDir: "out" }; return meta; }\nexport const meta = { description: "Safe." };',
      'const meta = { outputDir: "out" }; export { meta } from "./other.mjs";',
      "const a = b; const b = a; export const meta = a;",
      "const a = { ...a }; export const meta = a;",
    ];
    for (const source of cases) {
      const { file } = writeFixture(`${source}\nexport default () => null;\n`);
      expect(() => assertWorkflowOutputDirRemoved(file), source).not.toThrow();
    }
  });

  it("handles 22-layer diamond alias and spread chains in linear time without stack overflow", () => {
    const aliasLines: string[] = ["globalThis.__retiredOutputImported = true;"];
    for (let i = 0; i < 22; i += 1) aliasLines.push(`let a${i}; a${i} = a${i + 1}; a${i} = a${i + 1};`);
    aliasLines.push('const a22 = { outputDir: "out" }; export { a0 as meta }; export default () => null;');
    const aliasDiamond = writeFixture(aliasLines.join("\n"), "diamond-alias.workflow.mjs");
    expect(() => assertWorkflowOutputDirRemoved(aliasDiamond.file)).toThrow(OUTPUT_DIR_ERROR);

    const spreadLines: string[] = ["globalThis.__retiredOutputImported = true;"];
    for (let i = 0; i < 22; i += 1) spreadLines.push(`const s${i} = { ...s${i + 1}, ...s${i + 1} };`);
    spreadLines.push('const s22 = { outputDir: "out" }; export const meta = s0; export default () => null;');
    const spreadDiamond = writeFixture(spreadLines.join("\n"), "diamond-spread.workflow.mjs");
    expect(() => assertWorkflowOutputDirRemoved(spreadDiamond.file)).toThrow(OUTPUT_DIR_ERROR);
    expect((globalThis as Record<string, unknown>).__retiredOutputImported).toBeUndefined();
  });

  it("rejects non-regular files and oversized regular files safely without hanging", () => {
    const { root } = writeFixture('export const meta = { description: "ok" };\n');
    expect(() => assertWorkflowOutputDirRemoved(root)).toThrow(/not a regular file|EISDIR|EACCES/u);
    expect(readWorkflowMeta(root)).toEqual({
      description: "description unavailable",
      profile: "unclassified",
      phases: [],
    });

    const oversized = writeFixture(
      'export const meta = { description: "Bounded header.", profile: "standard" };\n',
      "oversized.workflow.mjs",
    );
    truncateSync(oversized.file, 16 * 1024 * 1024 + 1);
    expect(() => assertWorkflowOutputDirRemoved(oversized.file)).toThrow(/exceeds maximum 16777216-byte scan limit/u);
    expect(readWorkflowMeta(oversized.file)).toEqual({
      description: "Bounded header.",
      profile: "standard",
      phases: [],
    });

    if (process.platform !== "win32") {
      const fifo = path.join(root, "stream.workflow.mjs");
      execFileSync("mkfifo", [fifo]);
      expect(() => assertWorkflowOutputDirRemoved(fifo)).toThrow(/not a regular file/u);
      expect(readWorkflowMeta(fifo)).toEqual({
        description: "description unavailable",
        profile: "unclassified",
        phases: [],
      });
    }
  });
});
