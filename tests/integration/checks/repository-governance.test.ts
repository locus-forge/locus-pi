import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { evaluatePullRequestPolicy } from "../../../scripts/checks/pull-request-policy.js";
import { candidateFiles, repositoryProblems } from "../../../scripts/checks/repository.js";
import { evaluateReleaseMetadata } from "../../../scripts/checks/release-metadata.js";

const execFileAsync = promisify(execFile);
const fixtureRoots: string[] = [];
const releaseHeading = "# Changelog\n\n## [0.3.0] - 2026-07-16\n";

afterEach(async () => {
  while (fixtureRoots.length > 0) await rm(fixtureRoots.pop()!, { recursive: true, force: true });
});

describe("repository pull-request policy", () => {
  it("accepts a task branch into dev without requiring a changelog entry", () => {
    expect(
      evaluatePullRequestPolicy({
        baseRef: "dev",
        headRef: "codex/example",
        changedFiles: ["README.md"],
        baseVersion: "0.2.0",
        headVersion: "0.2.0",
        headChangelog: releaseHeading,
      }),
    ).toEqual([]);
  });

  it("still rejects integration branches that target dev", () => {
    expect(
      evaluatePullRequestPolicy({
        baseRef: "dev",
        headRef: "dev",
        changedFiles: ["extensions/workflows/index.ts"],
        baseVersion: "0.2.0",
        headVersion: "0.2.0",
        headChangelog: releaseHeading,
      }),
    ).toContain("normal pull requests into dev must come from a task branch, not dev");
  });

  it("rejects feature branches that target main directly", () => {
    expect(
      evaluatePullRequestPolicy({
        baseRef: "main",
        headRef: "codex/example",
        changedFiles: ["package.json", "CHANGELOG.md"],
        baseVersion: "0.2.0",
        headVersion: "0.3.0",
        headChangelog: releaseHeading,
      }),
    ).toContain("main accepts only the release pull request from dev");
  });

  it("requires a version bump for the dev to main release pull request", () => {
    expect(
      evaluatePullRequestPolicy({
        baseRef: "main",
        headRef: "dev",
        changedFiles: ["CHANGELOG.md"],
        baseVersion: "0.2.0",
        headVersion: "0.2.0",
        headChangelog: releaseHeading,
      }),
    ).toContain("release pull request must bump package version above 0.2.0");
  });

  it("rejects a release version lower than main", () => {
    expect(
      evaluatePullRequestPolicy({
        baseRef: "main",
        headRef: "dev",
        changedFiles: ["package.json", "CHANGELOG.md"],
        baseVersion: "0.3.0",
        headVersion: "0.2.0",
        headChangelog: "# Changelog\n\n## [0.2.0] - 2026-07-16\n",
      }),
    ).toContain("release pull request must bump package version above 0.3.0");
  });

  it("accepts a versioned dev to main release pull request", () => {
    expect(
      evaluatePullRequestPolicy({
        baseRef: "main",
        headRef: "dev",
        changedFiles: ["package.json", "CHANGELOG.md"],
        baseVersion: "0.2.0",
        headVersion: "0.3.0",
        headChangelog: releaseHeading,
      }),
    ).toEqual([]);
  });
});

describe("release metadata", () => {
  it("accepts a package version with a matching changelog heading and tag", () => {
    expect(evaluateReleaseMetadata({ version: "0.3.0", changelog: releaseHeading, tagName: "v0.3.0" })).toEqual([]);
  });

  it("rejects a tag that does not match the package version", () => {
    expect(evaluateReleaseMetadata({ version: "0.3.0", changelog: releaseHeading, tagName: "v0.2.0" })).toContain(
      "tag v0.2.0 does not match package version 0.3.0",
    );
  });
});

describe("repository hygiene", () => {
  it("uses Git as the repository inventory and excludes tracked files deleted from the working tree", async () => {
    const root = await gitFixture({ "kept.txt": "kept\n", "deleted.txt": "deleted\n" });
    await unlink(path.join(root, "deleted.txt"));

    await expect(candidateFiles(root)).resolves.toEqual(["kept.txt"]);
  });

  it("does not scan ignored local state", async () => {
    const root = await gitFixture({ ".gitignore": "private.txt\n", "kept.txt": "kept\n" });
    await writeFile(path.join(root, "private.txt"), ["", "Users", "private", "local"].join("/"), "utf8");

    await expect(candidateFiles(root)).resolves.toEqual([".gitignore", "kept.txt"]);
  });

  it("rejects internal paths that were force-added to Git", async () => {
    const root = await gitFixture({ ".locus/private.md": "private\n" });

    await expect(repositoryProblems(root)).resolves.toContain("forbidden repository path: .locus/private.md");
  });

  it("allows the public root AGENTS.md", async () => {
    const root = await gitFixture({ "AGENTS.md": "# Public repository guidance\n" });

    await expect(repositoryProblems(root)).resolves.toEqual([]);
  });

  it.each(["AGENTS.local.md", "agents.local.md", "RELEASING.md", "RELEASING.local.md"])(
    "rejects private operator instructions force-added as %s",
    async (filename) => {
      const root = await gitFixture({ ".gitignore": `${filename}\n`, [filename]: "Private operator instructions\n" });

      await expect(repositoryProblems(root)).resolves.toContain(`forbidden repository path: ${filename}`);
    },
  );

  it("rejects tracked symlinks", async () => {
    const root = await gitFixture({ "target.txt": "target\n" });
    await symlink("target.txt", path.join(root, "link.txt"));
    await execFileAsync("git", ["add", "link.txt"], { cwd: root });

    await expect(repositoryProblems(root)).resolves.toContain("symlink is not allowed: link.txt");
  });

  it.each([
    ["absolute workstation path", ["", "Users", "example", "private", "file"].join("/")],
    ["private key material", "-----BEGIN " + "OPENSSH PRIVATE KEY-----\n"],
    ["npm auth configuration", "//registry." + "npmjs.org/pkg/" + ":_authToken=secret\n"],
  ])("rejects %s", async (kind, content) => {
    const root = await gitFixture({ "unsafe.txt": content });

    await expect(repositoryProblems(root)).resolves.toContain(`${kind} found: unsafe.txt`);
  });
});

async function gitFixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "locus-repository-"));
  fixtureRoots.push(root);
  await execFileAsync("git", ["init", "--quiet"], { cwd: root });
  for (const [relativePath, content] of Object.entries(files)) {
    const destination = path.join(root, relativePath);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, content, "utf8");
  }
  await execFileAsync("git", ["add", "--force", "."], { cwd: root });
  return root;
}

describe("directory topology", () => {
  async function fixture(count: number) {
    const files = Array.from({ length: count }, (_, i) => [`tests/file ${i}.ts`, "export {};\n"]);
    const root = await gitFixture({
      ...Object.fromEntries(files),
      "tests/guide.Md": "Guide",
      "tests/empty.ts": "",
      "tests/subfolder/nested.ts": "nested",
      ".locus-topology.toml": 'schema = "locus.topology.v1"\nexclude_paths = [".locus/**"]\n',
    });
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: root });
    await git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "base",
    );
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const { stdout } = await execFileAsync("which", ["git"]);
    await symlink(stdout.trim(), path.join(bin, "git"));
    const script = path.resolve("scripts/checks/topology.mjs");
    const run = (base = "HEAD") =>
      execFileAsync(process.execPath, [script], {
        cwd: root,
        env: { ...process.env, LOCUS_TOPOLOGY_BASE: base, PATH: bin },
      });
    return { root, git, run, cli: path.join(bin, "locus") };
  }

  it("blocks the eighth meaningful file with or without Locus, including visible untracked paths", async () => {
    const { root, git, run, cli } = await fixture(7);
    await mkdir(path.join(root, ".locus/.state"), { recursive: true });
    for (let i = 0; i < 8; i++) await writeFile(path.join(root, ".locus/.state", String(i)), "local");
    await symlink("file 0.ts", path.join(root, "tests", "alias.ts"));
    await run();
    const eighth = path.join(root, "tests", "new\nfile.json");
    await writeFile(eighth, "{}");
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/tests.*8/) });
    await git("add", "tests");
    await symlink(process.execPath, cli);
    await writeFile(path.join(root, "topology"), "process.exit(0)");
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/tests.*8/) });
    await unlink(path.join(root, "tests/file 0.ts"));
    await run();
  });

  it("rejects a crowded test directory even if the Git base already contains it", async () => {
    const { root, run } = await fixture(8);
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/tests.*8/) });
    await unlink(path.join(root, "tests/file 1.ts"));
    await run();
    await writeFile(path.join(root, "tests/replacement.ts"), "replacement");
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/tests.*8/) });
  });

  it("protects the copyable review namespace without allowing a tenth file", async () => {
    const { root, run } = await fixture(7);
    const example = path.join(root, "examples/workflows/post-code-review");
    await mkdir(example, { recursive: true });
    for (let i = 0; i < 9; i++) await writeFile(path.join(example, String(i)), "content");
    await run();
    await writeFile(path.join(example, "extra"), "extra");
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/post-code-review.*10/) });
  });

  it("rejects a missing base and propagates an installed checker's failure", async () => {
    const { root, run, cli } = await fixture(7);
    await expect(run("--octopus")).rejects.toThrow();
    await expect(run("")).rejects.toThrow();
    await expect(run("no-such-base")).rejects.toThrow();
    await writeFile(cli, "not executable");
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining("EACCES") });
    await unlink(cli);
    await symlink("absent-locus", cli);
    await expect(run()).rejects.toMatchObject({ stderr: expect.stringContaining("ENOENT") });
    await unlink(cli);
    // Node runs the first argument as a script, so the stub checks the complete command.
    await symlink(process.execPath, cli);
    await writeFile(
      path.join(root, "topology"),
      'process.exit(process.argv.slice(2).join(" ") === "check --base HEAD" ? 19 : 0)',
    );
    await expect(run()).rejects.toMatchObject({ code: 19 });
  });
});
