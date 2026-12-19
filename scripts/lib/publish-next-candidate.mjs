// Run only this main-branch tool in the build and verification jobs. Treat the
// separate dev checkout as input data. Neither job receives publication rights.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const name = "@locus-forge/locus-pi";
const preview = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}-next\.(?:0|[1-9]\d*)$/u;

/** @param {string} directory @param {string} file */
function regularFile(directory, file) {
  const target = path.join(directory, file);
  assert(lstatSync(target).isFile(), `Expected regular non-symlink file: ${file}`);
  return target;
}

/** @param {string} source @param {string} version @param {string} devSha */
function checkSource(source, version, devSha) {
  assert.match(version, preview);
  assert.match(devSha, /^[0-9a-f]{40}$/u);
  // actions/checkout uses a detached HEAD for the exact requested commit.
  assert.equal(
    readFileSync(regularFile(source, ".git/HEAD"), "utf8").trim(),
    devSha,
    "Checked-out dev HEAD does not match pinned dev_sha",
  );
  const configs = new Set([".npmrc", ".yarnrc", ".yarnrc.yml"]);
  for (const entry of readdirSync(source)) assert(!configs.has(entry), `Unexpected package manager config: ${entry}`);
  const manifest = JSON.parse(readFileSync(regularFile(source, "package.json"), "utf8"));
  assert.equal(manifest.name, name);
  assert(!Object.hasOwn(manifest, "tag"), "Unexpected top-level tag override");
  assert.equal(manifest.version, version);
  assert.equal(manifest.repository?.url, "git+https://github.com/locus-forge/locus-pi.git");
  assert.deepEqual(
    manifest.publishConfig,
    { access: "public", registry: "https://registry.npmjs.org/" },
    "Unexpected publishConfig",
  );
  for (const hook of [
    "prepare",
    "prepack",
    "postpack",
    "prepublish",
    "prepublishOnly",
    "publish",
    "postpublish",
    "preinstall",
    "install",
    "postinstall",
  ]) {
    assert(!Object.hasOwn(manifest.scripts ?? {}, hook), `Forbidden npm lifecycle script override: ${hook}`);
  }
}

/** @typedef {{ sourceDir: string, candidateDir: string, version: string, devSha: string, expectedNpmVersion?: string }} CandidateOptions */

/** @param {"pack" | "verify"} command @param {CandidateOptions} options */
function candidate(command, { sourceDir, candidateDir, version, devSha, expectedNpmVersion = "11.19.1" }) {
  assert(
    !process.env.NODE_AUTH_TOKEN &&
      !process.env.NPM_TOKEN &&
      !Object.entries(process.env).some(([key, value]) => /^npm_config_.*auth/i.test(key) && value),
    "Unexpected static npm credentials",
  );
  const source = path.resolve(sourceDir);
  const dir = path.resolve(candidateDir);
  checkSource(source, version, devSha);
  /** @param {string[]} args */
  const npm = (...args) =>
    execFileSync("npm", args, {
      cwd: source,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NPM_CONFIG_USERCONFIG: "/dev/null" },
    });
  assert.equal(npm("--version").trim(), expectedNpmVersion, "Unexpected npm version");
  const packing = command === "pack";
  if (packing) mkdirSync(dir, { recursive: true });

  // npm computes the archive integrity even for dry runs. Recompute it from
  // a separate checkout instead of trusting either file in the uploaded artifact.
  /** @type {{name:string, version:string, filename:string, integrity:string, files:{path:string}[]}[]} */
  const report = JSON.parse(
    npm("pack", "--json", "--ignore-scripts", ...(packing ? ["--pack-destination", dir] : ["--dry-run"])),
  );
  assert.equal(report.length, 1);
  const [packed] = report;
  assert(packed);
  const filename = `locus-forge-locus-pi-${version}.tgz`;
  assert.equal(packed.name, name);
  assert.equal(packed.version, version);
  assert.equal(packed.filename, filename);
  assert(packed.files.some((f) => f.path === "package.json"));
  for (const file of packed.files) {
    const segments = file.path.split("/");
    assert(
      !segments.some((part) => !part || part === "." || part === ".." || part === ".npmrc" || part.includes("\\")),
      "Unsafe package path",
    );
    let current = source;
    for (const part of segments) {
      current = path.join(current, part);
      assert(!lstatSync(current).isSymbolicLink(), `Symlink not permitted: ${file.path}`);
    }
  }
  assert.deepEqual(readdirSync(dir).sort(), packing ? [filename] : ["candidate.json", filename]);
  const bytes = readFileSync(regularFile(dir, filename));
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  assert.equal(integrity, packed.integrity, "Archive bytes differ from pinned dev checkout");
  const evidence = { channel: "next", name, version, devSha, filename, integrity };
  if (packing) writeFileSync(path.join(dir, "candidate.json"), JSON.stringify(evidence, null, 2) + "\n");
  else
    assert.deepEqual(
      JSON.parse(readFileSync(regularFile(dir, "candidate.json"), "utf8")),
      evidence,
      "Preview candidate metadata mismatch",
    );
  return { ...evidence, fileCount: packed.files.length };
}

/** @param {CandidateOptions} options */
export const packNextCandidate = (options) => candidate("pack", options);
/** @param {CandidateOptions} options */
export const verifyNextCandidate = (options) => candidate("verify", options);

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const [command, sourceDir, candidateDir] = process.argv.slice(2);
  assert(
    sourceDir && candidateDir && (command === "pack" || command === "verify"),
    "Expected pack or verify, source and candidate directory",
  );
  const result = candidate(command, {
    sourceDir,
    candidateDir,
    version: process.env.RELEASE_VERSION ?? "",
    devSha: process.env.DEV_SHA ?? "",
  });
  console.log(`${command === "pack" ? "Packed" : "Verified"} preview ${name}@${result.version} (${result.devSha})`);
}
