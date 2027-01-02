import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import astGrep from "../../../packages/ast-structural-edit/ast-grep.js";
import astEdit from "../../../packages/ast-structural-edit/ast-edit.js";
import astApply from "../../../packages/ast-structural-edit/resolve.js";
import astStructuralEdit from "../../../packages/ast-structural-edit/index.js";
import { createHarness, runTool } from "../../test-harness.js";
import { expandPaths as coreExpandPaths } from "../../../extensions/_shared/host/files.js";
import { expandPaths } from "../../../packages/ast-structural-edit/lib/paths.js";
import {
  astPreview,
  astSearch,
  getPreview,
  getLatestPendingPreview,
  applyPreview,
} from "../../../packages/ast-structural-edit/ast-engine.js";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, rename: vi.fn(original.rename) };
});

async function fixtureRoot() {
  const dir = path.join(tmpdir(), `pi-dev-ext-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "sample.ts"),
    "function greet(name) { return name }\nconst value = greet('x')\n",
    "utf8",
  );
  await writeFile(
    path.join(dir, "sample.py"),
    "def greet(name):\n    return name\n\nvalue = greet('x')\ntext = \"greet('string')\"\n# greet('comment')\n",
    "utf8",
  );
  await writeFile(
    path.join(dir, "script.txt"),
    "def greet(name):\n    return name\n\nvalue = greet('override')\n",
    "utf8",
  );
  return dir;
}

describe("AST tools", () => {
  it("finds, previews, applies, and rejects stale AST edits", async () => {
    const root = await fixtureRoot();
    const h = createHarness(root);
    astStructuralEdit(h.pi);
    const grep = await runTool(h, "ast_grep", { pat: "greet($A)", paths: ["sample.ts"] });
    expect(grep.details?.totalMatches).toBeGreaterThan(0);
    const preview = await runTool(h, "ast_edit", {
      ops: [{ pat: "greet($A)", out: "hello($A)" }],
      paths: ["sample.ts"],
    });
    expect(await readFile(path.join(root, "sample.ts"), "utf8")).toContain("greet('x')");
    const previewId = String(preview.details?.previewId);
    const applied = await runTool(h, "resolve", { action: "apply", reason: "test apply" });
    expect(applied.isError).not.toBe(true);
    expect(applied.details).toMatchObject({ extra: { previewId }, filesApplied: 1 });
    expect(await readFile(path.join(root, "sample.ts"), "utf8")).toContain("hello('x')");
    expect(h.entries.some((entry) => entry.type === "decision")).toBe(false);

    const stale = await runTool(h, "ast_edit", { ops: [{ pat: "hello($A)", out: "greet($A)" }], paths: ["sample.ts"] });
    const staleId = String(stale.details?.previewId);
    await writeFile(path.join(root, "sample.ts"), "changed()\n", "utf8");
    const rejected = await runTool(h, "resolve", {
      action: "apply",
      reason: "test stale apply",
      extra: { previewId: staleId },
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.details).toMatchObject({ stale: [path.join(root, "sample.ts")] });
    expect(await readFile(path.join(root, "sample.ts"), "utf8")).toBe("changed()\n");
  });

  it("discards the latest pending AST preview without writing files", async () => {
    const root = await fixtureRoot();
    const h = createHarness(root);
    astEdit(h.pi);
    astApply(h.pi);
    const preview = await runTool(h, "ast_edit", {
      ops: [{ pat: "greet($A)", out: "hello($A)" }],
      paths: ["sample.ts"],
    });
    const previewId = String(preview.details?.previewId);

    const discarded = await runTool(h, "resolve", { action: "discard", reason: "not needed" });

    expect(discarded.isError).not.toBe(true);
    expect(discarded.details).toMatchObject({ action: "discard", extra: { previewId } });
    expect(await readFile(path.join(root, "sample.ts"), "utf8")).toContain("greet('x')");
    expect(await readFile(path.join(root, "sample.ts"), "utf8")).not.toContain("hello('x')");
    const retry = await runTool(h, "resolve", { action: "apply", reason: "should be gone" });
    expect(retry.isError).toBe(true);
    expect(retry.content[0]?.type === "text" ? retry.content[0].text : "").toContain("No pending action to resolve");
  });

  it("supports Python AST search, rewrite, language override, and stale rejection", async () => {
    const root = await fixtureRoot();
    const h = createHarness(root);
    astGrep(h.pi);
    astEdit(h.pi);
    astApply(h.pi);

    const grep = await runTool(h, "ast_grep", { pat: "greet($A)", paths: ["sample.py"] });
    expect(grep.details?.totalMatches).toBe(1);
    expect(String(grep.content[0]?.type === "text" ? grep.content[0].text : "")).toContain("greet('x')");
    expect(String(grep.content[0]?.type === "text" ? grep.content[0].text : "")).not.toContain("comment");
    expect(String(grep.content[0]?.type === "text" ? grep.content[0].text : "")).not.toContain("string");

    const override = await runTool(h, "ast_grep", { pat: "greet($A)", paths: ["script.txt"], language: "python" });
    expect(override.details?.totalMatches).toBe(1);
    expect((await runTool(h, "ast_grep", { pat: "greet($A)", paths: ["script.txt"] })).isError).toBe(true);

    const preview = await runTool(h, "ast_edit", {
      ops: [{ pat: "greet($A)", out: "hello($A)" }],
      paths: ["sample.py"],
      language: "python",
    });
    const previewId = String(preview.details?.previewId);
    const applied = await runTool(h, "resolve", { action: "apply", reason: "test python apply", extra: { previewId } });
    expect(applied.isError).not.toBe(true);
    expect(await readFile(path.join(root, "sample.py"), "utf8")).toContain("hello('x')");

    const stale = await runTool(h, "ast_edit", { ops: [{ pat: "hello($A)", out: "greet($A)" }], paths: ["sample.py"] });
    const staleId = String(stale.details?.previewId);
    await writeFile(path.join(root, "sample.py"), "changed()\n", "utf8");
    const rejected = await runTool(h, "resolve", {
      action: "apply",
      reason: "test python stale apply",
      extra: { previewId: staleId },
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.details).toMatchObject({ stale: [path.join(root, "sample.py")] });
    expect(await readFile(path.join(root, "sample.py"), "utf8")).toBe("changed()\n");
  });
});

const ops = [{ pat: "greet($A)", out: "hello($A)" }];

describe("project file confinement", () => {
  it.each([
    ["core", coreExpandPaths],
    ["standalone", expandPaths],
  ] as const)(
    "excludes external links, directory aliases, Git metadata and escaping globs in %s",
    async (_, expand) => {
      const root = await fixtureRoot();
      const outside = await fixtureRoot();
      const git = path.join(root, ".GiT");
      await mkdir(git);
      await writeFile(path.join(git, "hidden.ts"), "greet(0)");
      await symlink(git, path.join(root, "metadata"));
      await symlink(path.join(outside, "sample.ts"), path.join(root, "linked.ts"));
      await symlink(outside, path.join(root, "linked"));
      await symlink(root, path.join(root, "cycle"));
      const unsafe = [
        "linked.ts",
        "linked",
        "linked/sample.ts",
        "linked/*.ts",
        ".GiT/hidden.ts",
        ".git/config",
        "metadata/hidden.ts",
        "metadata/*",
        path.join(outside, "sample.ts"),
        "../**/*.ts",
        "**/../../*.ts",
      ];
      expect(await expand(unsafe, root)).toEqual([]);
      expect((await expand([".", "**/*.ts"], root)).sort()).toEqual(
        ["sample.py", "sample.ts"].map((name) => path.join(root, name)),
      );
    },
  );

  it("rechecks direct engine input and pending previews when a parent becomes a link", async () => {
    const root = await fixtureRoot();
    const outside = await fixtureRoot();
    const parent = path.join(root, "src");
    await mkdir(parent);
    const file = path.join(parent, "sample.ts");
    await writeFile(file, await readFile(path.join(outside, "sample.ts")));
    const preview = await astPreview(ops, [file], "auto", root);
    await rename(parent, path.join(root, ".git"));
    await symlink(outside, parent);
    expect(getLatestPendingPreview(root)).toBeUndefined();
    await expect(applyPreview(preview.id, root)).rejects.toThrow(/Unsafe/);
    for (const target of [file, path.join(root, ".git", "sample.ts"), path.join(outside, "sample.ts")]) {
      await expect(astSearch("greet($A)", [target], "auto", root)).rejects.toThrow(/Unsafe/);
      await expect(astPreview(ops, [target], "auto", root)).rejects.toThrow(/Unsafe/);
    }
    expect(await readFile(file, "utf8")).toContain("greet('x')");
  });

  it("refuses a symlink substituted for a previewed file even inside the project", async () => {
    const root = await fixtureRoot();
    const file = path.join(root, "sample.ts");
    const preview = await astPreview(ops, [file], "auto", root);
    await rename(file, file + ".saved");
    await symlink(file + ".saved", file);
    expect(getLatestPendingPreview(root)).toBeUndefined();
    await expect(applyPreview(preview.id, root)).rejects.toThrow(/Unsafe/);
    expect(await readFile(file, "utf8")).toContain("greet('x')");
  });
});

describe("bounded structural edits", () => {
  it("substitutes declared captures once and leaves undeclared names intact", async () => {
    const root = await fixtureRoot();
    const file = path.join(root, "sample.ts");
    await writeFile(file, "pair('$B', 42)");
    const preview = await astPreview(
      [{ pat: "pair($A, $B)", out: "show($A, $B, $BA, $$$UNKNOWN)" }],
      [file],
      "auto",
      root,
    );
    expect(preview.replacements[0]?.after).toBe("show('$B', 42, $BA, $$$UNKNOWN)");
  });

  it("skips binary and oversized sources and stops searching at 500 matches", async () => {
    const root = await fixtureRoot();
    const files = ["binary.ts", "large.ts", "sample.ts"].map((name) => path.join(root, name));
    await writeFile(files[0]!, "greet(1);\0");
    await writeFile(files[1]!, "greet(1);" + " ".repeat(2 * 1024 * 1024));
    expect((await astPreview(ops, files, "auto", root)).replacements.map((item) => item.file)).toEqual([files[2]]);
    await writeFile(files[2]!, "greet(2);\n".repeat(501));
    const h = createHarness(root);
    astGrep(h.pi);
    const result = await runTool(h, "ast_grep", { pat: "greet($A)", paths: [...files, "script.txt"] });
    expect(result.details).toMatchObject({ totalMatches: 500, filesSearched: 1, truncated: true });
  });

  it("propagates cancellation from Pi to every tool without applying an edit", async () => {
    const root = await fixtureRoot();
    const h = createHarness(root);
    astStructuralEdit(h.pi);
    const signal = AbortSignal.abort(new Error("cancelled"));
    const file = path.join(root, "sample.ts");
    const preview = await astPreview(ops, [file], "auto", root);
    for (const [name, params] of Object.entries({
      ast_grep: { pat: "greet($A)", paths: [file] },
      ast_edit: { ops, paths: [file] },
      resolve: { action: "apply", reason: "cancel", extra: { previewId: preview.id } },
    })) {
      await expect(h.tools.get(name)!.execute("call", params, signal, () => {}, h.ctx)).rejects.toThrow("cancelled");
    }
    expect(await readFile(file, "utf8")).toContain("greet('x')");
  });

  it.each(["rename failure", "abort"])("restores bytes and modes after a mid-batch %s", async (failure) => {
    const root = await fixtureRoot();
    const files = ["sample.ts", "sample.py"].map((name) => path.join(root, name));
    await chmod(files[0]!, 0o751);
    const original = await Promise.all(files.map((file) => readFile(file)));
    const preview = await astPreview(ops, files, "auto", root);
    const controller = new AbortController();
    const realRename = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename;
    const mocked = vi.mocked(rename);
    mocked.mockImplementationOnce(async (from, to) => {
      expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toHaveLength(2);
      await realRename(from, to);
      if (failure === "abort") controller.abort(new Error(failure));
    });
    if (failure === "rename failure") mocked.mockRejectedValueOnce(new Error(failure));
    await expect(applyPreview(preview.id, root, controller.signal)).rejects.toThrow(failure);
    expect(await Promise.all(files.map((file) => readFile(file)))).toEqual(original);
    expect((await stat(files[0]!)).mode & 0o777).toBe(0o751);
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(await applyPreview(preview.id, root)).toMatchObject({ applied: 2 });
    expect((await stat(files[0]!)).mode & 0o777).toBe(0o751);
  });

  it("checks the destination again after staging and restores earlier files if it became a link", async () => {
    const root = await fixtureRoot();
    const outside = await fixtureRoot();
    const target = path.join(root, "sample.py");
    const external = path.join(outside, "sample.py");
    const preview = await astPreview(ops, ["sample.ts", "sample.py"], "auto", root);
    const realRename = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename;
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      await realRename(from, to);
      await realRename(target, target + ".saved");
      await symlink(external, target);
    });
    await expect(applyPreview(preview.id, root)).rejects.toThrow("Unsafe");
    expect(await readFile(path.join(root, "sample.ts"), "utf8")).toContain("greet('x')");
    expect(await readFile(external, "utf8")).toContain("greet('x')");
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("evicts by recency without changing which preview is latest", async () => {
    const root = await fixtureRoot();
    const create = () => astPreview(ops, [path.join(root, "sample.ts")], "auto", root);
    const ids: string[] = [];
    for (let i = 0; i < 32; i++) ids.push((await create()).id);
    expect(getPreview(ids[0]!)).toBeDefined();
    expect(getLatestPendingPreview(root)?.id).toBe(ids[31]);
    await create();
    expect(getPreview(ids[1]!)).toBeUndefined();
    expect(getPreview(ids[0]!)).toBeDefined();
  });

  it("counts both input and output toward the 32 MiB cache limit", async () => {
    const root = await fixtureRoot();
    const file = path.join(root, "sample.ts");
    await writeFile(file, "greet(1);".padEnd(2 * 1024 * 1024, " "));
    const first = await astPreview(ops, [file], "auto", root);
    for (let i = 0; i < 8; i++) await astPreview(ops, [file], "auto", root);
    expect(getPreview(first.id)).toBeUndefined();
    expect(getLatestPendingPreview(root)).toBeDefined();
  });
});

it("packs the standalone entrypoint with all local imports confined to the package", async () => {
  const cwd = path.resolve("packages/ast-structural-edit");
  const [pack] = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], { cwd, encoding: "utf8" }),
  );
  const files = new Set<string>(pack.files.map((file: { path: string }) => file.path));
  expect(pack.name).toBe("@locus-forge/locus-pi-ast-edit");
  expect(files).toContain("index.ts");
  for (const file of files) {
    if (!file.endsWith(".ts")) continue;
    const source = await readFile(path.join(cwd, file), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const target = path.posix.join(path.posix.dirname(file), fileName).replace(/\.js$/, ".ts");
      expect(files, `${file} imports ${fileName}`).toContain(target);
    }
  }
});
