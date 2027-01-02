import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsState = vi.hoisted(() => ({
  failNextRename: false,
  writePaths: [] as string[],
  renameCalls: [] as Array<{ from: string; to: string }>,
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (typeof args[0] === "string") fsState.writePaths.push(args[0]);
      return actual.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      fsState.renameCalls.push({ from: String(args[0]), to: String(args[1]) });
      if (fsState.failNextRename) {
        fsState.failNextRename = false;
        const error = Object.assign(new Error("simulated EIO on rename"), { code: "EIO" });
        throw error;
      }
      return actual.renameSync(...args);
    },
  };
});

import { FileRuntimeArtifactStore } from "../../../extensions/_shared/runtime/artifacts.js";

const tempRoots: string[] = [];

afterEach(() => {
  fsState.failNextRename = false;
  fsState.writePaths.length = 0;
  fsState.renameCalls.length = 0;
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "locus-pi-artifacts-"));
  tempRoots.push(root);
  return root;
}

describe("FileRuntimeArtifactStore atomic persistence (L-4b)", () => {
  it("writes via a unique temp file in the same directory and atomically renames it into place", () => {
    const root = tempRoot();
    const store = new FileRuntimeArtifactStore({ rootDir: root, now: () => "2027-01-02T00:00:00.000Z" });

    const written = store.writeArtifact({
      id: "report-1",
      kind: "markdown",
      content: "# Summary\nAll green",
      title: "Summary",
    });

    expect(fsState.writePaths).toHaveLength(1);
    const tempPath = fsState.writePaths[0]!;
    expect(tempPath).not.toBe(written.path);
    expect(path.dirname(tempPath)).toBe(path.dirname(written.path));
    expect(fsState.renameCalls).toEqual([{ from: tempPath, to: written.path }]);
    expect(readdirSync(root)).toEqual([path.basename(written.path)]);

    const reloaded = new FileRuntimeArtifactStore({ rootDir: root });
    expect(reloaded.readArtifact("report-1")).toEqual(written);
  });

  it("cleans up the temporary file and preserves existing content when renameSync fails", () => {
    const root = tempRoot();
    const store = new FileRuntimeArtifactStore({ rootDir: root, now: () => "2027-01-02T00:00:00.000Z" });
    const first = store.writeArtifact({ id: "stable", kind: "text", content: "original content" });
    const originalRaw = readFileSync(first.path, "utf8");

    fsState.writePaths.length = 0;
    fsState.renameCalls.length = 0;
    fsState.failNextRename = true;

    expect(() =>
      store.writeArtifact({ id: "stable", path: first.path, kind: "text", content: "corrupted replacement" }),
    ).toThrow("simulated EIO on rename");

    expect(readFileSync(first.path, "utf8")).toBe(originalRaw);
    expect(readdirSync(root)).toEqual([path.basename(first.path)]);
    expect(store.readArtifact("stable")?.content).toBe("original content");
  });
});
