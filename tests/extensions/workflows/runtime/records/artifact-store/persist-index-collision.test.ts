import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkflowArtifactStore,
  readWorkflowArtifactIndex,
} from "../../../../../../extensions/workflows/runtime/records/artifacts.js";
import { ensureWorkflowRunDir } from "../../../../../../extensions/workflows/runtime/workflow-run-layout.js";

const tempRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("artifact store persistIndex temp filename uniqueness", () => {
  it("avoids same-millisecond EEXIST collisions across rapid persistIndex calls", () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "locus-artifacts-persist-"));
    tempRoots.push(projectRoot);
    const fixedNow = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    const runId = "same-ms-persist";
    const runDir = ensureWorkflowRunDir(projectRoot, runId);
    const store = createWorkflowArtifactStore({
      projectRoot,
      runId,
      runDir,
      now: () => "2027-01-02T00:00:00.000Z",
    });

    // Plant the exact legacy temp filename that collided before randomUUID() was added.
    const legacyTempPath = path.join(store.artifactsDir, `.index-${process.pid}-${fixedNow}.tmp`);
    writeFileSync(legacyTempPath, "stale", { flag: "wx" });

    const refs = Array.from({ length: 10 }, (_, index) =>
      store.publishText(`report-${index}.md`, `content-${index}\n`, "verify"),
    );

    expect(refs).toHaveLength(10);
    expect(store.list()).toHaveLength(10);
    const persisted = readWorkflowArtifactIndex(projectRoot, runId, runDir);
    expect(persisted.status).toBe("ready");
    if (persisted.status === "ready") {
      expect(persisted.index.artifacts.map((entry) => entry.name)).toEqual(
        Array.from({ length: 10 }, (_, index) => `report-${index}.md`),
      );
    }
  });
});
