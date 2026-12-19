import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

export interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

export interface WorkflowJob {
  if?: string;
  environment?: string;
  uses?: string;
  with?: Record<string, unknown>;
  permissions?: Record<string, string>;
  steps?: WorkflowStep[];
}

export interface WorkflowDoc {
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, WorkflowJob>;
}

export function parseWorkflowYaml(source: string): WorkflowDoc {
  return parse(source);
}

export interface FetchResponseMock {
  status?: number;
  body?: unknown;
  error?: string;
}

export interface FixtureOptions {
  version?: string;
  sha?: string;
  tagSha?: string;
  withTarball?: boolean;
  pkgName?: string;
  pkgVersion?: string;
  lockRootVersion?: string;
  changelog?: string;
  repoUrl?: string;
  mainRef?: unknown;
  tagRef?: unknown;
  tagObj?: unknown;
  ghFailEndpoint?: string;
  npmVersion?: string;
  fetchResponses?: FetchResponseMock[];
}

export interface SharedStubs {
  rootDir: string;
  binDir: string;
  preloadPath: string;
  cleanup: () => void;
}

export function createSharedStubs(): SharedStubs {
  const rootDir = mkdtempSync(path.join(tmpdir(), "publish-workflow-stubs-"));
  const binDir = path.join(rootDir, "bin");
  mkdirSync(binDir);

  const ghPath = path.join(binDir, "gh");
  writeFileSync(
    ghPath,
    `#!/bin/sh
set -eu
[ "$1" = "api" ] || { echo "unexpected gh command" >&2; exit 2; }
key=$(printf '%s' "$2" | tr '/:' '__')
file="$TEST_GH_ROUTES_DIR/$key"
[ -f "$file" ] || { echo "simulated gh API error for $2" >&2; exit 1; }
cat "$file"
`,
  );
  chmodSync(ghPath, 0o755);

  const npmPath = path.join(binDir, "npm");
  writeFileSync(
    npmPath,
    `#!/bin/sh
set -eu
if [ "$1" = "--version" ]; then echo "$TEST_NPM_VERSION"; exit 0; fi
if [ "$*" = "config get tag" ]; then echo "$TEST_DEFAULT_TAG"; exit 0; fi
NODE_OPTIONS= ${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync(process.env.TEST_NPM_RECEIPT, JSON.stringify({ args: process.argv.slice(1), userconfig: process.env.NPM_CONFIG_USERCONFIG ?? null }))' "$@"
`,
  );
  chmodSync(npmPath, 0o755);

  const preloadPath = path.join(rootDir, "fetch-preload.mjs");
  writeFileSync(
    preloadPath,
    `import fs from "node:fs";
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
globalThis.fetch = async (url) => {
  const href = String(url);
  if (href !== "https://registry.npmjs.org/@locus-forge%2Flocus-pi") throw new Error("unexpected URL: " + href);
  const statePath = process.env.TEST_FETCH_STATE;
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.calls.push(href);
  const entry = state.responses[Math.min(state.index, state.responses.length - 1)];
  state.index += 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  if (entry.error) throw new Error(entry.error);
  return {
    status: entry.status ?? 200,
    async json() {
      return typeof entry.body === "string" ? JSON.parse(entry.body) : entry.body;
    },
  };
};
`,
  );

  return { rootDir, binDir, preloadPath, cleanup: () => rmSync(rootDir, { recursive: true, force: true }) };
}

export function createWorkflowFixture(
  workflow: WorkflowDoc,
  stubs: SharedStubs,
  tempRoots: string[],
  options: FixtureOptions = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), "publish-workflow-case-"));
  tempRoots.push(dir);
  const sha = options.sha ?? "a".repeat(40);
  const tagSha = options.tagSha ?? "b".repeat(40);
  const version = options.version ?? "0.16.3";
  const repoDir = path.join(dir, "repo");
  const candidateDir = path.join(dir, "candidate");
  const ghRoutesDir = path.join(dir, "gh-routes");
  mkdirSync(repoDir);
  mkdirSync(candidateDir);
  mkdirSync(ghRoutesDir);

  const pkg = {
    name: options.pkgName ?? "@locus-forge/locus-pi",
    version: options.pkgVersion ?? version,
    repository: { type: "git", url: options.repoUrl ?? "git+https://github.com/locus-forge/locus-pi.git" },
    publishConfig: { access: "public", registry: "https://registry.npmjs.org/" },
  };
  writeFileSync(path.join(repoDir, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(
    path.join(repoDir, "package-lock.json"),
    JSON.stringify({
      name: "@locus-forge/locus-pi",
      version,
      packages: { "": { name: "@locus-forge/locus-pi", version: options.lockRootVersion ?? version } },
    }),
  );
  writeFileSync(
    path.join(repoDir, "CHANGELOG.md"),
    options.changelog ?? `# Changelog\n\n## [${version}] - 2026-12-19\n`,
  );

  const filename = `locus-forge-locus-pi-${version}.tgz`;
  const tarballPath = path.join(candidateDir, filename);
  let sha256 = "0".repeat(64);
  let integrity = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  if (options.withTarball) {
    const tarSrc = path.join(dir, "tar-src/package");
    mkdirSync(tarSrc, { recursive: true });
    writeFileSync(path.join(tarSrc, "package.json"), JSON.stringify(pkg, null, 2));
    execFileSync("tar", ["-czf", tarballPath, "-C", path.join(dir, "tar-src"), "package"]);
    const bytes = readFileSync(tarballPath);
    sha256 = createHash("sha256").update(bytes).digest("hex");
    integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    writeFileSync(
      path.join(candidateDir, "candidate.json"),
      JSON.stringify({ name: pkg.name, version: pkg.version, filename, integrity, sha256 }, null, 2),
    );
    writeFileSync(path.join(candidateDir, "consumer-standard.json"), '{"ok":true}\n');
  }

  const ghMap: Record<string, unknown> = {
    "repos/locus-forge/locus-pi/git/ref/heads/main":
      options.mainRef !== undefined ? options.mainRef : { ref: "refs/heads/main", object: { type: "commit", sha } },
    [`repos/locus-forge/locus-pi/git/ref/tags/v${version}`]:
      options.tagRef !== undefined
        ? options.tagRef
        : { ref: `refs/tags/v${version}`, object: { type: "tag", sha: tagSha } },
    [`repos/locus-forge/locus-pi/git/tags/${tagSha}`]:
      options.tagObj !== undefined
        ? options.tagObj
        : { tag: `v${version}`, sha: tagSha, object: { type: "commit", sha } },
  };
  for (const [endpoint, payload] of Object.entries(ghMap)) {
    if (!options.ghFailEndpoint || !endpoint.includes(options.ghFailEndpoint)) {
      writeFileSync(path.join(ghRoutesDir, endpoint.replace(/[/:]/g, "_")), JSON.stringify(payload));
    }
  }

  const fetchStatePath = path.join(dir, "fetch-state.json");
  const defaultPackument = {
    name: "@locus-forge/locus-pi",
    "dist-tags": { latest: "0.16.2" },
    versions: { "0.16.2": { name: "@locus-forge/locus-pi", version: "0.16.2" } },
    time: { created: "2026-12-01T00:00:00.000Z", "0.16.2": "2026-12-16T00:00:00.000Z" },
  };
  writeFileSync(
    fetchStatePath,
    JSON.stringify({
      index: 0,
      calls: [],
      responses: options.fetchResponses ?? [{ status: 200, body: defaultPackument }],
    }),
  );

  const npmReceiptPath = path.join(dir, "npm-receipt.json");
  const outputPath = path.join(dir, "github-output.txt");
  const summaryPath = path.join(dir, "github-summary.md");
  writeFileSync(outputPath, "");
  writeFileSync(summaryPath, "");

  const runStep = (job: string, stepName: string, extraEnv: Record<string, string | undefined> = {}, cwd = repoDir) => {
    const step = workflow.jobs[job]?.steps?.find((entry) => entry.name === stepName);
    if (!step?.run) throw new Error(`Missing run step "${stepName}" in job "${job}"`);
    const merged: Record<string, string | undefined> = {
      PATH: `${stubs.binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: dir,
      NODE_OPTIONS: `--import=${stubs.preloadPath}`,
      TEST_GH_ROUTES_DIR: ghRoutesDir,
      TEST_NPM_RECEIPT: npmReceiptPath,
      TEST_DEFAULT_TAG: "latest",
      TEST_NPM_VERSION: options.npmVersion ?? "11.19.1",
      TEST_FETCH_STATE: fetchStatePath,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "locus-forge/locus-pi",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: sha,
      GH_TOKEN: "test-read-token",
      RELEASE_VERSION: version,
      CANDIDATE_DIR: candidateDir,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      EXPECTED_TARBALL_INTEGRITY: integrity,
      NPM_CONFIG_USERCONFIG: "/dev/null",
      ...extraEnv,
    };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) if (v !== undefined) env[k] = v;
    return spawnSync("/bin/bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      cwd,
      env,
      encoding: "utf8",
    });
  };

  return {
    dir,
    candidateDir,
    filename,
    tarballPath,
    sha256,
    integrity,
    outputPath,
    summaryPath,
    npmReceiptPath,
    fetchStatePath,
    runStep,
  };
}
