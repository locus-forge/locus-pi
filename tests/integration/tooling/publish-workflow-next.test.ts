import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createSharedStubs,
  createWorkflowFixture,
  parseWorkflowYaml,
  type FixtureOptions,
  type SharedStubs,
} from "./publish-workflow-harness.js";

const root = process.cwd();
const publishWorkflow = parseWorkflowYaml(readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8"));

const tempRoots: string[] = [];
let stubs: SharedStubs;

beforeAll(() => {
  stubs = createSharedStubs();
});

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  stubs.cleanup();
});

const makeNextFixture = (options: FixtureOptions = {}) =>
  createWorkflowFixture(publishWorkflow, stubs, tempRoots, { channel: "next", ...options });

function registry(opts: {
  latest?: string;
  next?: string;
  extraVersions?: Record<string, unknown>;
  extraTime?: Record<string, string>;
}) {
  const name = "@locus-forge/locus-pi";
  const latest = opts.latest ?? "0.16.3";
  const versions: Record<string, unknown> = {
    [latest]: { name, version: latest },
    ...(opts.next ? { [opts.next]: { name, version: opts.next } } : {}),
    ...opts.extraVersions,
  };
  const time: Record<string, string> = {
    [latest]: "2026-12-16T00:00:00.000Z",
    ...(opts.next ? { [opts.next]: "2026-12-18T00:00:00.000Z" } : {}),
    ...opts.extraTime,
  };
  const distTags: Record<string, string> = { latest, ...(opts.next ? { next: opts.next } : {}) };
  return { name, "dist-tags": distTags, versions, time };
}

describe.skipIf(process.platform === "win32")("publish.yml next preview offline execution behavior", () => {
  const preflightStep = "Check main, target ref and registry";
  const metadataStep = "Check release metadata";
  const bindStep = "Bind verified candidate metadata to job outputs";
  const publishStep = "Publish verified tarball to npm via OIDC";
  const postVerifyStep = "Verify published version, tarball integrity, and provenance metadata";
  it("checks dev in isolation and builds the upload from a fresh checkout only after success", () => {
    const verify = publishWorkflow.jobs["next-verify"]!;
    const build = publishWorkflow.jobs["next-candidate"]!;
    expect(verify).toMatchObject({ needs: "preflight", permissions: { contents: "read" } });
    expect(build.needs).toEqual(["preflight", "next-verify"]);
    const steps = verify.steps!;
    expect(steps.slice(0, 2)).toEqual(build.steps!.slice(0, 2));
    for (const step of steps.slice(0, 2)) {
      expect(step.with).toMatchObject({ "fetch-depth": 1, "persist-credentials": false });
    }
    expect(steps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.with).toEqual({
      "node-version": "22.19.0",
      cache: "npm",
      "cache-dependency-path": "dev-source/package-lock.json",
    });
    expect(steps.some((step) => step.uses?.startsWith("actions/upload-artifact@"))).toBe(false);
    const commands = steps.filter((step) => step.run);
    expect(commands.map((step) => step.run)).toEqual([
      expect.stringContaining("ripgrep"),
      expect.stringContaining("--ignore-scripts --registry=https://registry.npmjs.org/ npm@11.19.1"),
      "npm ci --ignore-scripts",
      "npm run check",
      "npm audit --omit=dev",
      'node ../trusted-main/scripts/lib/publish-next-candidate.mjs pack . "$RUNNER_TEMP/smoke-candidate"',
      'node ../trusted-main/scripts/release-consumer-smoke.mjs "$RUNNER_TEMP/smoke-candidate"',
    ]);
    for (const step of commands.slice(2)) {
      expect(step).toMatchObject({ "working-directory": "dev-source" });
      expect(step).not.toHaveProperty("if");
      expect(step).not.toHaveProperty("continue-on-error");
    }
    expect(commands.at(-2)?.env).toEqual({
      NPM_CONFIG_USERCONFIG: "/dev/null",
      RELEASE_VERSION: "${{ inputs.version }}",
      DEV_SHA: "${{ inputs.dev_sha }}",
    });
    expect(build.steps!.filter((step) => step.run).map((step) => step.run)).toEqual([
      commands[1]?.run,
      'node trusted-main/scripts/lib/publish-next-candidate.mjs pack "$SOURCE_DIR" "$CANDIDATE_DIR"',
    ]);
  });

  it("rejects a top-level tag before packing and again before binding the archive", () => {
    const f = makeNextFixture({ withTarball: true, pkgOverrides: { tag: "latest" } });
    expect(f.runStep("preflight", metadataStep).stderr).toContain("top-level tag override");
    expect(f.runStep("verify", bindStep).stderr).toContain("top-level tag override");
    expect(readFileSync(f.outputPath, "utf8")).toBe("");
  });

  it("passes preflight for first preview 0.16.4-next.0 with no tag prerequisite and emits baseline dist-tags", () => {
    const f = makeNextFixture({ version: "0.16.4-next.0", preflightLatest: "0.16.3" });
    const res = f.runStep("preflight", preflightStep);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Preflight verified @locus-forge/locus-pi@0.16.4-next.0 (next)");
    expect(readFileSync(f.outputPath, "utf8")).toBe("latest=0.16.3\nnext=absent\n");
    expect(f.runStep("preflight", metadataStep).status).toBe(0);
  });

  it("passes preflight for numeric next progression including 0.16.4-next.10 > 0.16.4-next.9", () => {
    const f = makeNextFixture({
      version: "0.16.4-next.10",
      preflightLatest: "0.16.3",
      preflightNext: "0.16.4-next.9",
      fetchResponses: [{ status: 200, body: registry({ latest: "0.16.3", next: "0.16.4-next.9" }) }],
    });
    const res = f.runStep("preflight", preflightStep);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(f.outputPath, "utf8")).toBe("latest=0.16.3\nnext=0.16.4-next.9\n");
  });

  it.each([
    "",
    "0.16.4",
    "v0.16.4-next.0",
    "0.16.4-rc.0",
    "0.16.4-next",
    "0.16.4-next.01",
    "0.16.4-next.0.1",
    "0.16.4-next.0+meta",
    "0.16.4-next.0; id",
  ])("rejects invalid next prerelease version %j", (badVersion) => {
    const res = makeNextFixture().runStep("preflight", preflightStep, { RELEASE_VERSION: badVersion });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("X.Y.Z-next.N");
  });

  it.each(["", "abc1234", "D".repeat(40), "d".repeat(39), "d".repeat(41), "refs/heads/dev", `${"d".repeat(40)}\n`])(
    "rejects missing or malformed dev_sha %j on next channel",
    (badSha) => {
      const res = makeNextFixture().runStep("preflight", preflightStep, { DEV_SHA: badSha });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("dev_sha");
    },
  );

  it("rejects dev head drift, main drift, array ref response, and gh API errors at preflight and pre-publish", () => {
    const devDrifted = makeNextFixture({
      withTarball: true,
      devRef: { ref: "refs/heads/dev", object: { type: "commit", sha: "e".repeat(40) } },
    });
    for (const job of ["preflight", "publish"]) {
      expect(devDrifted.runStep(job, preflightStep).stderr).toContain("dev ref drift");
    }

    const mainDrifted = makeNextFixture({
      withTarball: true,
      mainRef: { ref: "refs/heads/main", object: { type: "commit", sha: "f".repeat(40) } },
    });
    for (const job of ["preflight", "publish"]) {
      expect(mainDrifted.runStep(job, preflightStep).stderr).toContain("ref drift");
    }

    const arrayDev = makeNextFixture({
      devRef: [{ ref: "refs/heads/dev-other", object: { type: "commit", sha: "d".repeat(40) } }],
    });
    expect(arrayDev.runStep("preflight", preflightStep).stderr).toContain("dev ref drift");

    expect(
      makeNextFixture({ ghFailEndpoint: "git/ref/heads/dev" }).runStep("preflight", preflightStep).stderr,
    ).toContain("GitHub API lookup failed");
  });

  it.each<[string, FixtureOptions, string]>([
    [
      "duplicate next version in versions",
      {
        version: "0.16.4-next.0",
        fetchResponses: [{ status: 200, body: registry({ latest: "0.16.3", next: "0.16.4-next.0" }) }],
      },
      "duplicate release refused",
    ],
    [
      "unpublished next version in time",
      {
        version: "0.16.4-next.0",
        fetchResponses: [
          {
            status: 200,
            body: registry({ latest: "0.16.3", extraTime: { "0.16.4-next.0": "2026-12-18T00:00:00.000Z" } }),
          },
        ],
      },
      "duplicate release refused",
    ],
    [
      "preview below latest stable",
      {
        version: "0.16.3-next.0",
        fetchResponses: [{ status: 200, body: registry({ latest: "0.16.3" }) }],
      },
      "downgrade/stale release refused",
    ],
    [
      "preview below higher published stable",
      {
        version: "0.16.4-next.0",
        fetchResponses: [
          {
            status: 200,
            body: registry({
              latest: "0.16.3",
              extraVersions: { "0.16.4": { name: "@locus-forge/locus-pi", version: "0.16.4" } },
            }),
          },
        ],
      },
      "highest published stable version 0.16.4",
    ],
    [
      "rollback against current dist-tags.next",
      {
        version: "0.16.4-next.0",
        fetchResponses: [{ status: 200, body: registry({ latest: "0.16.3", next: "0.16.4-next.1" }) }],
      },
      "downgrade/stale preview relative to next refused",
    ],
    [
      "rollback against higher unpublished next in time",
      {
        version: "0.16.4-next.1",
        fetchResponses: [
          {
            status: 200,
            body: registry({
              latest: "0.16.3",
              next: "0.16.4-next.0",
              extraTime: { "0.16.4-next.2": "2026-12-18T12:00:00.000Z" },
            }),
          },
        ],
      },
      "highest published next version 0.16.4-next.2",
    ],
    [
      "inconsistent dist-tags.next without version entry",
      {
        version: "0.16.4-next.1",
        fetchResponses: [
          {
            status: 200,
            body: {
              ...registry({ latest: "0.16.3" }),
              "dist-tags": { latest: "0.16.3", next: "0.16.4-next.0" },
            },
          },
        ],
      },
      "Inconsistent registry next",
    ],
  ])("fails closed on next registry monotonicity/integrity check: %s", (_label, opts, expectedError) => {
    const res = makeNextFixture(opts).runStep("preflight", preflightStep);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(expectedError);
  });

  it("distinguishes a missing output from the first preview", () => {
    const f = makeNextFixture({ withTarball: true });
    expect(f.runStep("publish", preflightStep, { PREFLIGHT_NEXT: "" }).stderr).toContain("registry next changed");
    expect(f.runStep("verify-registry", postVerifyStep, { PREFLIGHT_NEXT: "" }).stderr).toContain(
      "Missing preflight next baseline",
    );
  });

  it("refuses publish when latest or next dist-tag drifted since preflight", () => {
    const emptyWorkdir = mkdtempSync(path.join(tmpdir(), "publish-next-drift-"));
    tempRoots.push(emptyWorkdir);

    const latestChanged = makeNextFixture({
      version: "0.16.5-next.0",
      preflightLatest: "0.16.3",
      fetchResponses: [{ status: 200, body: registry({ latest: "0.16.4" }) }],
    });
    expect(latestChanged.runStep("publish", preflightStep, {}, emptyWorkdir).stderr).toContain(
      "registry latest changed since preflight",
    );

    const nextChanged = makeNextFixture({
      version: "0.16.4-next.2",
      preflightLatest: "0.16.3",
      preflightNext: "",
      fetchResponses: [{ status: 200, body: registry({ latest: "0.16.3", next: "0.16.4-next.1" }) }],
    });
    expect(nextChanged.runStep("publish", preflightStep, {}, emptyWorkdir).stderr).toContain(
      "registry next changed since preflight",
    );
  });

  it("rejects injected publishConfig overrides, lifecycle scripts, private packages, and .npmrc in metadata check", () => {
    const tagOverride = makeNextFixture({
      pkgOverrides: { publishConfig: { access: "public", registry: "https://registry.npmjs.org/", tag: "latest" } },
    });
    expect(tagOverride.runStep("preflight", metadataStep).status).not.toBe(0);

    const regOverride = makeNextFixture({
      pkgOverrides: { publishConfig: { access: "public", registry: "https://evil.example/" } },
    });
    expect(regOverride.runStep("preflight", metadataStep).status).not.toBe(0);

    const dirOverride = makeNextFixture({
      pkgOverrides: {
        repository: { type: "git", url: "git+https://github.com/locus-forge/locus-pi.git", directory: "sub" },
      },
    });
    expect(dirOverride.runStep("preflight", metadataStep).stderr).toContain("repository.directory");

    const privatePkg = makeNextFixture({ pkgOverrides: { private: true } });
    expect(privatePkg.runStep("preflight", metadataStep).stderr).toContain("private");

    for (const hook of ["prepack", "postpack", "prepare", "prepublishOnly", "postinstall"]) {
      const withHook = makeNextFixture({ pkgOverrides: { scripts: { [hook]: "echo pwn" } } });
      expect(withHook.runStep("preflight", metadataStep).stderr).toContain(
        `Forbidden npm lifecycle script override: ${hook}`,
      );
    }

    const withNpmrc = makeNextFixture();
    writeFileSync(path.join(withNpmrc.repoDir, ".npmrc"), "ignore-scripts=false\n");
    expect(withNpmrc.runStep("preflight", metadataStep).stderr).toContain(".npmrc");

    const symlinkPkg = makeNextFixture();
    const outside = path.join(symlinkPkg.dir, "outside.json");
    writeFileSync(outside, readFileSync(path.join(symlinkPkg.repoDir, "package.json")));
    rmSync(path.join(symlinkPkg.repoDir, "package.json"));
    symlinkSync(outside, path.join(symlinkPkg.repoDir, "package.json"));
    expect(symlinkPkg.runStep("preflight", metadataStep).stderr).toContain("non-symlink");
  });

  it("binds next candidate, rejects cross-channel metadata, and publishes with explicit --tag next without checkout", () => {
    const emptyWorkdir = mkdtempSync(path.join(tmpdir(), "publish-next-empty-"));
    tempRoots.push(emptyWorkdir);

    const f = makeNextFixture({ withTarball: true, version: "0.16.4-next.0", preflightLatest: "0.16.3" });
    const bound = f.runStep("verify", bindStep);
    expect(bound.status, bound.stderr).toBe(0);
    expect(readFileSync(f.outputPath, "utf8")).toBe(`integrity=${f.integrity}\n`);

    const wrongDevSha = makeNextFixture({
      withTarball: true,
      candidateMetadataOverrides: { devSha: "e".repeat(40) },
    });
    expect(wrongDevSha.runStep("verify", bindStep).stderr).toContain("channel/devSha mismatch");

    const pre = f.runStep("publish", preflightStep, {}, emptyWorkdir);
    expect(pre.status, pre.stderr).toBe(0);
    const pub = f.runStep("publish", publishStep, { GH_TOKEN: undefined }, emptyWorkdir);
    expect(pub.status, pub.stderr).toBe(0);
    expect(JSON.parse(readFileSync(f.npmReceiptPath, "utf8"))).toEqual({
      args: [
        "publish",
        f.tarballPath,
        "--ignore-scripts",
        "--access",
        "public",
        "--tag",
        "next",
        "--provenance",
        "--registry=https://registry.npmjs.org/",
      ],
      userconfig: "/dev/null",
    });
    expect(readFileSync(f.summaryPath, "utf8")).toContain("@locus-forge/locus-pi@0.16.4-next.0 (next)");
  });

  it("verifies next registry convergence across >=6m retry budget, downloaded tarball bytes, and unchanged latest", () => {
    const base = makeNextFixture({ withTarball: true, version: "0.16.4-next.0", preflightLatest: "0.16.3" });
    const tarballUrl = "https://registry.npmjs.org/@locus-forge/locus-pi/-/locus-pi-0.16.4-next.0.tgz";
    const lagging = registry({ latest: "0.16.3" });
    const ready = {
      name: "@locus-forge/locus-pi",
      "dist-tags": { latest: "0.16.3", next: "0.16.4-next.0" },
      versions: {
        "0.16.3": { name: "@locus-forge/locus-pi", version: "0.16.3" },
        "0.16.4-next.0": {
          name: "@locus-forge/locus-pi",
          version: "0.16.4-next.0",
          dist: {
            tarball: tarballUrl,
            integrity: base.integrity,
            attestations: {
              url: "https://registry.npmjs.org/-/npm/v1/attestations/@locus-forge%2Flocus-pi@0.16.4-next.0",
              provenance: { predicateType: "https://slsa.dev/provenance/v1" },
            },
          },
        },
      },
    };

    // Simulate 14 lagging packument responses (~6 minutes of registry lag) + 1 transient tarball 503 before success.
    const responses = [
      ...Array.from({ length: 14 }, () => ({ status: 200, body: lagging })),
      { status: 200, body: ready },
    ];
    const okFixture = makeNextFixture({
      version: "0.16.4-next.0",
      preflightLatest: "0.16.3",
      fetchResponses: responses,
      tarballResponses: [{ status: 503 }, { status: 200, bodyBase64: base.tarballBase64 }],
    });
    const ok = okFixture.runStep("verify-registry", postVerifyStep, { EXPECTED_TARBALL_INTEGRITY: base.integrity });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("channel=next");
    expect(ok.stdout).toContain("latest=0.16.3");
    expect(ok.stdout).toContain("next=0.16.4-next.0");
    const state = JSON.parse(readFileSync(okFixture.fetchStatePath, "utf8"));
    expect(state.calls).toHaveLength(16);
    expect(state.tarballCalls).toEqual([tarballUrl, tarballUrl]);
    expect(state.delays.reduce((a: number, b: number) => a + b, 0)).toBeGreaterThanOrEqual(360_000);

    // Fail fast if preview altered latest.
    const latestMutated = makeNextFixture({
      version: "0.16.4-next.0",
      preflightLatest: "0.16.3",
      fetchResponses: [
        { status: 200, body: { ...ready, "dist-tags": { latest: "0.16.4-next.0", next: "0.16.4-next.0" } } },
      ],
    });
    const changed = latestMutated.runStep("verify-registry", postVerifyStep, {
      EXPECTED_TARBALL_INTEGRITY: base.integrity,
    });
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain("preview changed latest dist-tag");
    expect(JSON.parse(readFileSync(latestMutated.fetchStatePath, "utf8")).calls).toHaveLength(1);

    // Fail fast if tarball URL is unexpected.
    const badUrl = makeNextFixture({
      version: "0.16.4-next.0",
      preflightLatest: "0.16.3",
      fetchResponses: [
        {
          status: 200,
          body: {
            ...ready,
            versions: {
              ...ready.versions,
              "0.16.4-next.0": {
                ...ready.versions["0.16.4-next.0"],
                dist: { ...ready.versions["0.16.4-next.0"].dist, tarball: "https://evil.example/evil.tgz" },
              },
            },
          },
        },
      ],
    });
    expect(
      badUrl.runStep("verify-registry", postVerifyStep, { EXPECTED_TARBALL_INTEGRITY: base.integrity }).stderr,
    ).toContain("unexpected tarball URL");

    // Fail fast if downloaded tarball bytes do not match expected integrity even when packument dist.integrity matches.
    const badDownload = makeNextFixture({
      version: "0.16.4-next.0",
      preflightLatest: "0.16.3",
      fetchResponses: [{ status: 200, body: ready }],
      tarballResponses: [{ status: 200, bodyBase64: Buffer.from("corrupted-tarball-bytes").toString("base64") }],
    });
    const badBytes = badDownload.runStep("verify-registry", postVerifyStep, {
      EXPECTED_TARBALL_INTEGRITY: base.integrity,
    });
    expect(badBytes.status).not.toBe(0);
    expect(badBytes.stderr).toContain("downloaded tarball integrity mismatch");
    expect(JSON.parse(readFileSync(badDownload.fetchStatePath, "utf8")).calls).toHaveLength(1);
  });
});
