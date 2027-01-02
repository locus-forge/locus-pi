import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const publishRaw = readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8");
const publishWorkflow = parseWorkflowYaml(publishRaw);
const ciWorkflow = parseWorkflowYaml(readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"));
const stageWorkflow = parseWorkflowYaml(readFileSync(path.join(root, ".github/workflows/stage.yml"), "utf8"));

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

const makeFixture = (options?: FixtureOptions) => createWorkflowFixture(publishWorkflow, stubs, tempRoots, options);

describe("publish.yml workflow structure and security boundaries", () => {
  it("enforces trigger, dual-channel inputs, concurrency, permissions, environment, pins, and publish isolation", () => {
    expect(Object.keys(publishWorkflow.on ?? {})).toEqual(["workflow_dispatch"]);
    const inputs = (publishWorkflow.on?.workflow_dispatch as { inputs?: Record<string, Record<string, unknown>> })
      ?.inputs;
    expect(inputs?.version).toMatchObject({ required: true, type: "string" });
    expect(inputs?.channel).toMatchObject({
      required: false,
      default: "latest",
      type: "choice",
      options: ["latest", "next"],
    });
    expect(inputs?.dev_sha).toMatchObject({ required: false, default: "", type: "string" });
    expect(publishWorkflow.concurrency).toEqual({ group: "npm-production-publish", "cancel-in-progress": false });
    expect(publishWorkflow.permissions).toEqual({});

    const guard = "github.repository == 'locus-forge/locus-pi' && github.ref == 'refs/heads/main'";
    const jobs = Object.entries(publishWorkflow.jobs);
    expect(jobs.map(([name]) => name)).toEqual([
      "preflight",
      "candidate",
      "next-verify",
      "next-candidate",
      "verify",
      "publish",
      "verify-registry",
    ]);
    for (const [, job] of jobs) expect(job.if).toContain(guard);
    expect(publishWorkflow.jobs.preflight?.if).toBe(guard);
    expect(publishWorkflow.jobs.candidate?.if).toBe(`${guard} && inputs.channel == 'latest'`);
    expect(publishWorkflow.jobs["next-verify"]?.if).toBe(`${guard} && inputs.channel == 'next'`);
    expect(publishWorkflow.jobs["next-candidate"]?.if).toBe(`${guard} && inputs.channel == 'next'`);
    for (const clause of [
      "!cancelled()",
      "needs.preflight.result == 'success'",
      "needs.candidate.result == 'success'",
      "needs.next-candidate.result == 'skipped'",
      "needs.next-candidate.result == 'success'",
      "needs.candidate.result == 'skipped'",
    ]) {
      expect(publishWorkflow.jobs.verify?.if).toContain(clause);
    }
    const ready = `!cancelled() && ${guard} && needs.preflight.result == 'success' && needs.verify.result == 'success'`;
    expect(publishWorkflow.jobs.publish?.if).toBe(ready);
    expect(publishWorkflow.jobs["verify-registry"]?.if).toBe(`${ready} && needs.publish.result == 'success'`);

    expect(jobs.filter(([, j]) => j.environment !== undefined).map(([n, j]) => [n, j.environment])).toEqual([
      ["publish", "npm-production"],
    ]);
    expect(jobs.filter(([, j]) => j.permissions?.["id-token"] !== undefined).map(([n]) => n)).toEqual(["publish"]);
    expect(publishWorkflow.jobs.publish?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(publishWorkflow.jobs.preflight?.permissions).toEqual({ contents: "read" });
    expect(publishWorkflow.jobs["next-candidate"]?.permissions).toEqual({ contents: "read" });
    expect(publishWorkflow.jobs.verify?.permissions).toEqual({ contents: "read" });
    expect(publishWorkflow.jobs["verify-registry"]?.permissions).toEqual({});
    expect(publishWorkflow.jobs["verify-registry"]?.["timeout-minutes"]).toBeGreaterThanOrEqual(10);

    expect(publishWorkflow.jobs.candidate).toMatchObject({
      needs: "preflight",
      uses: "./.github/workflows/ci.yml",
      with: { "upload-candidate": true },
      permissions: { contents: "read", statuses: "write" },
    });
    expect(ciWorkflow.jobs.validate?.permissions).toEqual({ contents: "read" });
    expect(ciWorkflow.jobs["report-status"]?.if).toContain("inputs.upload-candidate != true");

    const trustedActions = new Set(
      [...Object.values(stageWorkflow.jobs), ...Object.values(ciWorkflow.jobs)]
        .flatMap((job) => job.steps ?? [])
        .map((step) => step.uses)
        .filter((uses): uses is string => Boolean(uses)),
    );
    for (const [, job] of jobs) {
      for (const step of job.steps ?? []) {
        if (step.uses) {
          expect(step.uses).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
          expect(trustedActions.has(step.uses)).toBe(true);
        }
        if (step.run) expect(step.run).not.toContain("${{");
      }
    }

    expect(publishRaw).not.toContain("secrets.");
    const nextCheckouts = (publishWorkflow.jobs["next-candidate"]?.steps ?? []).filter((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(nextCheckouts.map((s) => [s.with?.ref, s.with?.path])).toEqual([
      ["${{ github.sha }}", "trusted-main"],
      ["${{ inputs.dev_sha }}", "dev-source"],
    ]);
    const nextUpload = publishWorkflow.jobs["next-candidate"]?.steps?.find((s) =>
      s.uses?.startsWith("actions/upload-artifact@"),
    );
    const ciUpload = ciWorkflow.jobs.validate?.steps?.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect([ciUpload?.with?.name, nextUpload?.with?.name]).toEqual([
      "npm-candidate-${{ github.sha }}",
      "npm-candidate-next-${{ inputs.dev_sha }}",
    ]);

    for (const jobName of ["verify", "publish"]) {
      const dls = (publishWorkflow.jobs[jobName]?.steps ?? []).filter((s) =>
        s.uses?.startsWith("actions/download-artifact@"),
      );
      expect(dls.map((s) => [s.if, s.with])).toEqual([
        ["inputs.channel == 'latest'", { name: ciUpload?.with?.name, path: "${{ runner.temp }}/candidate" }],
        ["inputs.channel == 'next'", { name: nextUpload?.with?.name, path: "${{ runner.temp }}/candidate" }],
      ]);
    }

    const stableVerify = publishWorkflow.jobs.verify?.steps?.find(
      (s) => s.name === "Verify candidate bytes with repository verifier",
    );
    expect(stableVerify?.run).toContain("release-candidate.mjs verify");
    expect(stableVerify?.run).toContain("--stable-only");

    const publishSteps = publishWorkflow.jobs.publish?.steps ?? [];
    expect(publishSteps.some((step) => step.uses?.startsWith("actions/checkout@"))).toBe(false);
    expect(publishSteps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.with).toEqual({
      "node-version": "22.19.0",
    });
    const checkTarget = publishWorkflow.jobs.preflight?.steps?.find(
      (s) => s.name === "Check main, target ref and registry",
    );
    expect(checkTarget?.run).toBeTruthy();
    expect(publishSteps.at(-2)).toEqual(checkTarget);
    expect(publishWorkflow.jobs.publish?.env).toEqual({
      REQUIRE_PREFLIGHT_DIST_TAGS: "1",
      PREFLIGHT_LATEST: "${{ needs.preflight.outputs.latest }}",
      PREFLIGHT_NEXT: "${{ needs.preflight.outputs.next }}",
    });
    expect(publishSteps.at(-1)?.env?.EXPECTED_TARBALL_INTEGRITY).toBe("${{ needs.verify.outputs.integrity }}");
    expect(publishWorkflow.jobs.publish?.needs).toEqual(["preflight", "verify"]);
    expect(publishWorkflow.jobs.verify).toMatchObject({
      needs: ["preflight", "candidate", "next-candidate"],
      outputs: { integrity: "${{ steps.bind.outputs.integrity }}" },
    });
    expect(publishWorkflow.jobs["verify-registry"]?.needs).toEqual(["preflight", "verify", "publish"]);
    const publishRuns = publishSteps.map((step) => step.run ?? "").join("\n");
    expect(publishRuns).not.toMatch(/\btar\b|\bscripts\//);
    expect(publishRuns).toContain(
      "npm install --global --ignore-scripts --registry=https://registry.npmjs.org/ npm@11.19.1",
    );
    for (const flag of ['"--ignore-scripts"', '"--access"', '"--provenance"']) expect(publishRuns).toContain(flag);
    const verifyRegistrySteps = publishWorkflow.jobs["verify-registry"]?.steps ?? [];
    expect(verifyRegistrySteps.some((s) => s.uses?.startsWith("actions/checkout@"))).toBe(false);
    expect(verifyRegistrySteps.map((s) => s.run ?? "").join("\n")).not.toMatch(/execFileSync|spawn|\bnpm\s+publish\b/);
  });
});

describe.skipIf(process.platform === "win32")("publish.yml stable offline execution behavior", () => {
  const preflightStep = "Check main, target ref and registry";
  const metadataStep = "Check release metadata";
  const bindStep = "Bind verified candidate metadata to job outputs";
  const publishStep = "Publish verified tarball to npm via OIDC";
  const postVerifyStep = "Verify published version, tarball integrity, and provenance metadata";
  it("rejects a top-level tag before packing and again before binding the archive", () => {
    const f = makeFixture({ withTarball: true, pkgOverrides: { tag: "next" } });
    expect(f.runStep("preflight", metadataStep).stderr).toContain("top-level tag override");
    expect(f.runStep("verify", bindStep).stderr).toContain("top-level tag override");
    expect(readFileSync(f.outputPath, "utf8")).toBe("");
  });

  const registry = (latest = "0.16.2") => ({
    name: "@locus-forge/locus-pi",
    "dist-tags": { latest },
    versions: { [latest]: { name: "@locus-forge/locus-pi", version: latest } },
    time: { [latest]: "2026-12-19T00:00:00.000Z" },
  });

  it.each([
    { ...registry(), time: undefined },
    { ...registry(), time: [] },
    { ...registry(), time: {} },
    { ...registry(), "dist-tags": { latest: "0.16.1" } },
    { ...registry(), versions: { "0.16.2": null } },
    { ...registry(), versions: { "0.16.2": { name: "other", version: "0.16.2" } } },
  ])("rejects an incomplete HTTP 200 registry response %# before granting a publish", (body) => {
    const f = makeFixture({ fetchResponses: [{ status: 200, body }] });
    for (const job of ["preflight", "publish"]) {
      const r = f.runStep(job, preflightStep);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/registry (time|latest)/);
    }
    expect(existsSync(f.npmReceiptPath)).toBe(false);
  });

  it("passes preflight for a monotonic stable release including 0.16.10 > 0.16.9 and emits outputs", () => {
    const f = makeFixture({
      version: "0.16.10",
      preflightLatest: "0.16.9",
      fetchResponses: [{ status: 200, body: registry("0.16.9") }],
    });
    const res = f.runStep("preflight", preflightStep);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Preflight verified @locus-forge/locus-pi@0.16.10");
    expect(readFileSync(f.outputPath, "utf8")).toBe("latest=0.16.9\nnext=absent\n");
  });

  it.each(["", "v0.16.3", "0.16.3-rc.1", "0.16.3-next.0", "0.16.3+meta", "01.2.3", "0.16.3; id", "../0.16.3"])(
    "rejects malformed or non-stable version input %j on latest channel",
    (badVersion) => {
      const res = makeFixture().runStep("preflight", preflightStep, { RELEASE_VERSION: badVersion });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("stable X.Y.Z");
    },
  );

  it("rejects wrong event, repository, ref, channel, dev_sha on latest, manifest, lockfile, or changelog", () => {
    const runPre = (env: Record<string, string>) => makeFixture().runStep("preflight", preflightStep, env).stderr;
    expect(runPre({ GITHUB_EVENT_NAME: "push" })).toContain("workflow_dispatch");
    expect(runPre({ GITHUB_REPOSITORY: "fork/locus-pi" })).toContain("locus-forge/locus-pi");
    expect(runPre({ GITHUB_REF: "refs/heads/dev" })).toContain("refs/heads/main");
    expect(runPre({ RELEASE_CHANNEL: "beta" })).toContain("latest or next");
    expect(runPre({ DEV_SHA: "d".repeat(40) })).toContain("dev_sha must be empty");

    expect(makeFixture().runStep("preflight", metadataStep).status).toBe(0);
    expect(makeFixture({ pkgVersion: "0.16.2" }).runStep("preflight", metadataStep).stderr).toContain("package.json");
    expect(
      makeFixture({ repoUrl: "git+https://github.com/fork/locus-pi.git" }).runStep("preflight", metadataStep).stderr,
    ).toContain("repository.url");
    expect(makeFixture({ lockRootVersion: "0.16.2" }).runStep("preflight", metadataStep).stderr).toContain(
      "package-lock.json",
    );
    expect(
      makeFixture({ changelog: "# Changelog\n\n## [0.16.3] - 2026-02-31\n" }).runStep("preflight", metadataStep).stderr,
    ).toContain("CHANGELOG.md");
  });

  it("rejects stale main, lightweight tags, tag drift, array ref matches, and gh lookup errors", () => {
    const preErr = (opts: FixtureOptions) => makeFixture(opts).runStep("preflight", preflightStep).stderr;
    expect(preErr({ mainRef: { ref: "refs/heads/main", object: { type: "commit", sha: "c".repeat(40) } } })).toContain(
      "ref drift",
    );
    expect(preErr({ tagRef: { ref: "refs/tags/v0.16.3", object: { type: "commit", sha: "a".repeat(40) } } })).toContain(
      "annotated tag",
    );
    expect(
      preErr({ tagRef: [{ ref: "refs/tags/v0.16.3-rc.1", object: { type: "tag", sha: "b".repeat(40) } }] }),
    ).toContain("missing exact remote tag");
    expect(
      preErr({ tagObj: { tag: "v0.16.3", sha: "b".repeat(40), object: { type: "commit", sha: "d".repeat(40) } } }),
    ).toContain("tag drift");
    expect(preErr({ ghFailEndpoint: "git/ref/heads/main" })).toContain("GitHub API lookup failed");
  });

  it.each<[string, FixtureOptions, string]>([
    ["HTTP 404", { fetchResponses: [{ status: 404, body: {} }] }, "HTTP 404"],
    ["HTTP 503", { fetchResponses: [{ status: 503, body: {} }] }, "HTTP 503"],
    ["network error", { fetchResponses: [{ error: "ETIMEDOUT" }] }, "ETIMEDOUT"],
    [
      "duplicate version",
      {
        fetchResponses: [{ status: 200, body: { ...registry(), versions: { ...registry().versions, "0.16.3": {} } } }],
      },
      "duplicate release refused",
    ],
    [
      "unpublished version in time",
      {
        fetchResponses: [
          { status: 200, body: { ...registry(), time: { ...registry().time, "0.16.3": "2026-12-18T00:00:00.000Z" } } },
        ],
      },
      "duplicate release refused",
    ],
    [
      "downgrade vs latest 0.16.10",
      { version: "0.16.9", fetchResponses: [{ status: 200, body: registry("0.16.10") }] },
      "downgrade/stale release refused",
    ],
    [
      "downgrade vs higher published stable",
      {
        version: "0.16.3",
        fetchResponses: [{ status: 200, body: { ...registry(), versions: { ...registry().versions, "0.17.0": {} } } }],
      },
      "highest published stable version 0.17.0",
    ],
  ])("fails closed on npm registry condition: %s", (_label, opts, expectedError) => {
    const res = makeFixture(opts).runStep("preflight", preflightStep);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(expectedError);
  });

  it("binds verified stable candidate outputs and rejects missing, extra, symlinked, cross-channel, or tampered artifacts", () => {
    const ok = makeFixture({ withTarball: true });
    const bound = ok.runStep("verify", bindStep);
    expect(bound.status, bound.stderr).toBe(0);
    expect(readFileSync(ok.outputPath, "utf8")).toBe(`integrity=${ok.integrity}\n`);

    expect(makeFixture().runStep("verify", bindStep).stderr).toContain("expected exactly one tarball");
    const extra = makeFixture({ withTarball: true });
    writeFileSync(path.join(extra.candidateDir, "extra-0.16.3.tgz"), "extra");
    expect(extra.runStep("verify", bindStep).stderr).toContain("expected exactly one tarball");

    const symlinked = makeFixture({ withTarball: true });
    const external = path.join(symlinked.dir, "outside.tgz");
    writeFileSync(external, readFileSync(symlinked.tarballPath));
    rmSync(symlinked.tarballPath);
    symlinkSync(external, symlinked.tarballPath);
    expect(symlinked.runStep("verify", bindStep).stderr).toContain("regular non-symlink file");

    const tampered = makeFixture({ withTarball: true });
    writeFileSync(tampered.tarballPath, "tampered-bytes");
    expect(tampered.runStep("verify", bindStep).stderr).toContain("integrity mismatch");

    const wrongChannel = makeFixture({ withTarball: true, candidateMetadataOverrides: { channel: "next" } });
    expect(wrongChannel.runStep("verify", bindStep).stderr).toContain("unexpected preview candidate");
  });

  it("re-verifies bytes, refs, and registry before OIDC stable publish without checkout and invokes exact flags", () => {
    const emptyWorkdir = mkdtempSync(path.join(tmpdir(), "publish-empty-cwd-"));
    tempRoots.push(emptyWorkdir);
    const f = makeFixture({ withTarball: true });

    expect(f.runStep("publish", preflightStep, {}, emptyWorkdir).status).toBe(0);
    const pub = f.runStep("publish", publishStep, { GH_TOKEN: undefined }, emptyWorkdir);
    expect(pub.status, pub.stderr).toBe(0);
    expect(JSON.parse(readFileSync(f.npmReceiptPath, "utf8"))).toEqual({
      args: [
        "publish",
        f.tarballPath,
        "--ignore-scripts",
        "--access",
        "public",
        "--provenance",
        "--registry=https://registry.npmjs.org/",
      ],
      userconfig: "/dev/null",
    });
    expect(readFileSync(f.summaryPath, "utf8")).toContain("@locus-forge/locus-pi@0.16.3 (latest)");

    const summaryFail = makeFixture({ withTarball: true });
    const summaryRes = summaryFail.runStep("publish", publishStep, { GITHUB_STEP_SUMMARY: summaryFail.dir });
    expect(summaryRes.status, summaryRes.stderr).toBe(0);
    expect(summaryRes.stderr).toContain("run summary was unavailable");
    expect(existsSync(summaryFail.npmReceiptPath)).toBe(true);
  });

  it("refuses drift, registry failure, static secrets, wrong npm version, or mutated bytes before publish", () => {
    const emptyWorkdir = mkdtempSync(path.join(tmpdir(), "publish-empty-cwd-"));
    tempRoots.push(emptyWorkdir);

    expect(
      makeFixture({
        withTarball: true,
        mainRef: { ref: "refs/heads/main", object: { type: "commit", sha: "e".repeat(40) } },
      }).runStep("publish", preflightStep, {}, emptyWorkdir).stderr,
    ).toContain("ref drift");
    expect(
      makeFixture({
        withTarball: true,
        tagObj: { tag: "v0.16.3", sha: "b".repeat(40), object: { type: "commit", sha: "f".repeat(40) } },
      }).runStep("publish", preflightStep, {}, emptyWorkdir).stderr,
    ).toContain("tag drift");
    expect(
      makeFixture({ withTarball: true, fetchResponses: [{ status: 500, body: {} }] }).runStep(
        "publish",
        preflightStep,
        {},
        emptyWorkdir,
      ).stderr,
    ).toContain("HTTP 500");

    for (const secretEnv of [{ NODE_AUTH_TOKEN: "x" }, { NPM_TOKEN: "x" }, { NPM_CONFIG__AUTHTOKEN: "x" }]) {
      const s = makeFixture({ withTarball: true });
      expect(s.runStep("publish", publishStep, secretEnv, emptyWorkdir).stderr).toContain("static npm credentials");
      expect(existsSync(s.npmReceiptPath)).toBe(false);
    }

    const wrongNpm = makeFixture({ withTarball: true, npmVersion: "10.9.8" });
    expect(wrongNpm.runStep("publish", publishStep, {}, emptyWorkdir).stderr).toContain("expected npm CLI 11.19.1");
    expect(existsSync(wrongNpm.npmReceiptPath)).toBe(false);

    const wrongTag = makeFixture({ withTarball: true });
    expect(wrongTag.runStep("publish", publishStep, { TEST_DEFAULT_TAG: "next" }, emptyWorkdir).status).not.toBe(0);
    expect(existsSync(wrongTag.npmReceiptPath)).toBe(false);

    const mutated = makeFixture({ withTarball: true });
    writeFileSync(mutated.tarballPath, "mutated");
    expect(mutated.runStep("publish", publishStep, {}, emptyWorkdir).stderr).toContain("integrity mismatch");
    expect(existsSync(mutated.npmReceiptPath)).toBe(false);
  });

  it("verifies published latest version, downloaded tarball integrity, and provenance with retries and fails fast on mismatch", () => {
    const base = makeFixture({ withTarball: true });
    const tarballUrl = "https://registry.npmjs.org/@locus-forge/locus-pi/-/locus-pi-0.16.3.tgz";
    const doc = (dist: Record<string, unknown>) => ({
      name: "@locus-forge/locus-pi",
      "dist-tags": { latest: "0.16.3" },
      versions: { "0.16.3": { name: "@locus-forge/locus-pi", version: "0.16.3", dist } },
    });
    const fullDist = {
      tarball: tarballUrl,
      integrity: base.integrity,
      attestations: {
        url: "https://registry.npmjs.org/-/npm/v1/attestations/@locus-forge%2Flocus-pi@0.16.3",
        provenance: { predicateType: "https://slsa.dev/provenance/v1" },
      },
    };
    const retrying = makeFixture({
      fetchResponses: [
        { status: 503, body: {} },
        { status: 200, body: registry("0.16.2") },
        { status: 200, body: doc(fullDist) },
      ],
      tarballResponses: [{ status: 404 }, { status: 200, bodyBase64: base.tarballBase64 }],
    });
    const ok = retrying.runStep("verify-registry", postVerifyStep, { EXPECTED_TARBALL_INTEGRITY: base.integrity });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("https://slsa.dev/provenance/v1");
    const retryState = JSON.parse(readFileSync(retrying.fetchStatePath, "utf8"));
    expect(retryState.calls).toHaveLength(4);
    expect(retryState.tarballCalls).toEqual([tarballUrl, tarballUrl]);

    const wrongDigest = makeFixture({ fetchResponses: [{ status: 200, body: doc({ integrity: "sha512-wrong==" }) }] });
    const mismatch = wrongDigest.runStep("verify-registry", postVerifyStep, {
      EXPECTED_TARBALL_INTEGRITY: base.integrity,
    });
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain("integrity mismatch");
    expect(JSON.parse(readFileSync(wrongDigest.fetchStatePath, "utf8")).calls).toHaveLength(1);

    const noProv = makeFixture({
      fetchResponses: [{ status: 200, body: doc({ tarball: tarballUrl, integrity: base.integrity }) }],
    });
    const failed = noProv.runStep("verify-registry", postVerifyStep, { EXPECTED_TARBALL_INTEGRITY: base.integrity });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("provenance attestation");
    const noProvState = JSON.parse(readFileSync(noProv.fetchStatePath, "utf8"));
    expect(noProvState.calls).toHaveLength(17);
    expect(noProvState.delays.reduce((a: number, b: number) => a + b, 0)).toBeGreaterThanOrEqual(360_000);
  });
});
