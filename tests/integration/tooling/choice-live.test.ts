import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkWorkflowSourceText } from "../../../extensions/workflows/tool/workflow-source-check-tool.js";

let root: string;
const noNetwork = vi.fn(() => {
  throw new Error("An offline check attempted a network request");
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "choice-config-"));
  vi.stubEnv("OPENAI_API_KEY", "offline-fixture");
  vi.stubGlobal("fetch", noNetwork);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  expect(noNetwork).not.toHaveBeenCalled();
});

it("resolves the default and a replacement locally without running the manual CLI", async () => {
  const { selectTestModel } = await import("../../manual/choice-live/run.js");
  const first = await selectTestModel(root, []);
  const other = await selectTestModel(root, ["--model", "openai/gpt-6-sol"]);
  expect(first.model.id).toBe("gpt-6-luna");
  expect(other.model.id).toBe("gpt-6-sol");
  expect(other.model.provider).toBe("openai");
});

it("refuses a missing key and unknown or unqualified models before inference", async () => {
  const { selectTestModel } = await import("../../manual/choice-live/run.js");
  await expect(selectTestModel(root, ["--model", "openai/no-such-model"])).rejects.toThrow("Unknown Pi model");
  await expect(selectTestModel(root, ["--model", "gpt-6-luna"])).rejects.toThrow("provider/id");
  vi.stubEnv("OPENAI_API_KEY", undefined);
  await expect(selectTestModel(root, [])).rejects.toThrow("OPENAI_API_KEY");
});

it("accepts the saved Choice workflow under both source checks", () => {
  const source = readFileSync(new URL("../../manual/choice-live/choice-live.workflow.mjs", import.meta.url), "utf8");
  for (const mode of ["compatibility", "orchestration-only"] as const)
    expect(checkWorkflowSourceText(source, mode).filter((d) => d.severity === "error")).toEqual([]);
});
