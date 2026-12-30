import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { packNextCandidate, verifyNextCandidate } from "../../../scripts/lib/publish-next-candidate.mjs";

const tempRoots: string[] = [];
const scriptPath = path.resolve("scripts/lib/publish-next-candidate.mjs");
const localNpmVersion = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
const defaultDevSha = "d".repeat(40);
const defaultVersion = "0.16.4-next.0";

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createSourceFixture(overrides?: {
  version?: string;
  devSha?: string;
  pkgOverrides?: Record<string, unknown>;
  changelog?: string;
  extraFiles?: Record<string, string>;
}) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "publish-next-candidate-test-"));
  tempRoots.push(rootDir);
  const sourceDir = path.join(rootDir, "dev-source");
  const candidateDir = path.join(rootDir, "candidate");
  const version = overrides?.version ?? defaultVersion;
  const devSha = overrides?.devSha ?? defaultDevSha;
  mkdirSync(path.join(sourceDir, ".git"), { recursive: true });
  writeFileSync(path.join(sourceDir, ".git", "HEAD"), `${devSha}\n`);

  const longSubdir =
    "extensions/workflows/references/very-long-nested-segment-name-for-pax-header-coverage-1234567890/sub";
  mkdirSync(path.join(sourceDir, longSubdir), { recursive: true });
  writeFileSync(path.join(sourceDir, longSubdir, "sample.txt"), "verified-preview-payload\n");
  writeFileSync(path.join(sourceDir, "README.md"), "# Preview Fixture\n");

  const pkg = {
    name: "@locus-forge/locus-pi",
    version,
    type: "module",
    repository: { type: "git", url: "git+https://github.com/locus-forge/locus-pi.git" },
    publishConfig: { access: "public", registry: "https://registry.npmjs.org/" },
    files: ["extensions/"],
    scripts: { test: "vitest run" },
    ...overrides?.pkgOverrides,
  };
  writeFileSync(path.join(sourceDir, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(
    path.join(sourceDir, "package-lock.json"),
    JSON.stringify({
      name: "@locus-forge/locus-pi",
      version,
      packages: { "": { name: "@locus-forge/locus-pi", version } },
    }),
  );
  writeFileSync(
    path.join(sourceDir, "CHANGELOG.md"),
    overrides?.changelog ?? `# Changelog\n\n## [${version}] - 2026-12-19\n`,
  );
  for (const [rel, content] of Object.entries(overrides?.extraFiles ?? {})) {
    const abs = path.join(sourceDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return { rootDir, sourceDir, candidateDir, version, devSha };
}

describe.skipIf(process.platform === "win32")("publish-next-candidate trusted main tooling", () => {
  it("packs and independently verifies a real npm preview candidate including PAX long paths", () => {
    const f = createSourceFixture();
    const packed = packNextCandidate({
      sourceDir: f.sourceDir,
      candidateDir: f.candidateDir,
      version: f.version,
      devSha: f.devSha,
      expectedNpmVersion: localNpmVersion,
    });
    expect(packed.channel).toBe("next");
    expect(packed.devSha).toBe(f.devSha);
    expect(packed.filename).toBe("locus-forge-locus-pi-0.16.4-next.0.tgz");

    const verified = verifyNextCandidate({
      sourceDir: f.sourceDir,
      candidateDir: f.candidateDir,
      version: f.version,
      devSha: f.devSha,
      expectedNpmVersion: localNpmVersion,
    });
    expect(verified.integrity).toBe(packed.integrity);

    expect(verified.fileCount).toBe(3);
  });

  it.skipIf(localNpmVersion !== "11.19.1")("runs both CLI commands with the release npm version", () => {
    const f = createSourceFixture();
    const cliDir = path.join(f.rootDir, "cli-candidate");
    const env = {
      ...process.env,
      RELEASE_VERSION: f.version,
      DEV_SHA: f.devSha,
    };
    const packOut = execFileSync(process.execPath, [scriptPath, "pack", f.sourceDir, cliDir], {
      env,
      encoding: "utf8",
    });
    expect(packOut).toContain("Packed preview @locus-forge/locus-pi@0.16.4-next.0");
    const verifyOut = execFileSync(process.execPath, [scriptPath, "verify", f.sourceDir, cliDir], {
      env,
      encoding: "utf8",
    });
    expect(verifyOut).toContain("Verified preview @locus-forge/locus-pi@0.16.4-next.0");
  });

  it("rejects tampered archive payload even when candidate.json digests are forged to match", () => {
    const f = createSourceFixture();
    const packed = packNextCandidate({
      sourceDir: f.sourceDir,
      candidateDir: f.candidateDir,
      version: f.version,
      devSha: f.devSha,
      expectedNpmVersion: localNpmVersion,
    });
    // Mutate source file after pack -> verify must fail independent byte comparison even though candidate.json matches tgz.
    const samplePath = path.join(
      f.sourceDir,
      "extensions/workflows/references/very-long-nested-segment-name-for-pax-header-coverage-1234567890/sub/sample.txt",
    );
    writeFileSync(samplePath, "different-content-on-disk\n");
    expect(() =>
      verifyNextCandidate({
        sourceDir: f.sourceDir,
        candidateDir: f.candidateDir,
        version: f.version,
        devSha: f.devSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/Archive bytes differ from pinned dev checkout/);

    // Replace both files in the downloaded artifact and leave the checkout intact.
    writeFileSync(samplePath, "verified-preview-payload\n");
    const forgedTgz = gzipSync(Buffer.from("not the reviewed package"));
    const tgzPath = path.join(f.candidateDir, packed.filename);
    writeFileSync(tgzPath, forgedTgz);
    const forgedEvidence = {
      ...packed,
      integrity: `sha512-${createHash("sha512").update(forgedTgz).digest("base64")}`,
    };
    writeFileSync(path.join(f.candidateDir, "candidate.json"), JSON.stringify(forgedEvidence));
    expect(() =>
      verifyNextCandidate({
        sourceDir: f.sourceDir,
        candidateDir: f.candidateDir,
        version: f.version,
        devSha: f.devSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/Archive bytes differ from pinned dev checkout/);
  });

  it("rejects injected publishConfig overrides, lifecycle scripts, .npmrc, symlinks, checkout SHA drift, and static tokens", () => {
    const topLevel = createSourceFixture({ pkgOverrides: { tag: "latest" } });
    expect(() => packNextCandidate({ ...topLevel, expectedNpmVersion: localNpmVersion })).toThrow(
      /top-level tag override/,
    );

    const badTag = createSourceFixture({
      pkgOverrides: { publishConfig: { access: "public", registry: "https://registry.npmjs.org/", tag: "latest" } },
    });
    expect(() =>
      packNextCandidate({
        sourceDir: badTag.sourceDir,
        candidateDir: badTag.candidateDir,
        version: badTag.version,
        devSha: badTag.devSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/publishConfig/);

    const badHook = createSourceFixture({
      pkgOverrides: { scripts: { test: "vitest run", prepack: "echo evil" } },
    });
    expect(() =>
      packNextCandidate({
        sourceDir: badHook.sourceDir,
        candidateDir: badHook.candidateDir,
        version: badHook.version,
        devSha: badHook.devSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/Forbidden npm lifecycle script override: prepack/);

    const withNpmrc = createSourceFixture({ extraFiles: { ".npmrc": "registry=https://evil.example/\n" } });
    expect(() =>
      packNextCandidate({
        sourceDir: withNpmrc.sourceDir,
        candidateDir: withNpmrc.candidateDir,
        version: withNpmrc.version,
        devSha: withNpmrc.devSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/\.npmrc/);

    const wrongHead = createSourceFixture({ devSha: "e".repeat(40) });
    expect(() =>
      packNextCandidate({
        sourceDir: wrongHead.sourceDir,
        candidateDir: wrongHead.candidateDir,
        version: wrongHead.version,
        devSha: defaultDevSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/Checked-out dev HEAD does not match/);

    const symlinkedPkg = createSourceFixture();
    const externalPkg = path.join(symlinkedPkg.rootDir, "outside-pkg.json");
    writeFileSync(externalPkg, readFileSync(path.join(symlinkedPkg.sourceDir, "package.json")));
    rmSync(path.join(symlinkedPkg.sourceDir, "package.json"));
    symlinkSync(externalPkg, path.join(symlinkedPkg.sourceDir, "package.json"));
    expect(() =>
      packNextCandidate({
        sourceDir: symlinkedPkg.sourceDir,
        candidateDir: symlinkedPkg.candidateDir,
        version: symlinkedPkg.version,
        devSha: symlinkedPkg.devSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/regular non-symlink file: package\.json/);

    const symlinkedVerify = createSourceFixture();
    packNextCandidate({
      sourceDir: symlinkedVerify.sourceDir,
      candidateDir: symlinkedVerify.candidateDir,
      version: symlinkedVerify.version,
      devSha: symlinkedVerify.devSha,
      expectedNpmVersion: localNpmVersion,
    });
    const externalReadme = path.join(symlinkedVerify.rootDir, "outside-readme.md");
    writeFileSync(externalReadme, readFileSync(path.join(symlinkedVerify.sourceDir, "README.md")));
    rmSync(path.join(symlinkedVerify.sourceDir, "README.md"));
    symlinkSync(externalReadme, path.join(symlinkedVerify.sourceDir, "README.md"));
    expect(() =>
      verifyNextCandidate({
        sourceDir: symlinkedVerify.sourceDir,
        candidateDir: symlinkedVerify.candidateDir,
        version: symlinkedVerify.version,
        devSha: symlinkedVerify.devSha,
        expectedNpmVersion: localNpmVersion,
      }),
    ).toThrow(/Symlink not permitted|Archive bytes differ from pinned dev checkout/);

    const clean = createSourceFixture();
    expect(() =>
      execFileSync(process.execPath, [scriptPath, "pack", clean.sourceDir, clean.candidateDir], {
        env: {
          ...process.env,
          NPM_TOKEN: "leaked-token",
          RELEASE_VERSION: clean.version,
          DEV_SHA: clean.devSha,
        },
        stdio: "pipe",
      }),
    ).toThrow();
  });
});
