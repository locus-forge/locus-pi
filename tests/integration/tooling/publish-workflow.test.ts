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
  it("enforces trigger, concurrency, permissions, environment, action pins, and publish isolation", () => {
    expect(Object.keys(publishWorkflow.on ?? {})).toEqual(["workflow_dispatch"]);
    const inputs = (publishWorkflow.on?.workflow_dispatch as { inputs?: Record<string, Record<string, unknown>> })
      ?.inputs;
    expect(inputs?.version).toMatchObject({ required: true, type: "string" });
    expect(publishWorkflow.concurrency).toEqual({ group: "npm-production-publish", "cancel-in-progress": false });
    expect(publishWorkflow.permissions).toEqual({});

    const guard = "github.repository == 'locus-forge/locus-pi' && github.ref == 'refs/heads/main'";
    const jobs = Object.entries(publishWorkflow.jobs);
    expect(jobs.map(([name]) => name)).toEqual(["preflight", "candidate", "verify", "publish", "verify-registry"]);
    for (const [, job] of jobs) expect(job.if).toBe(guard);

    expect(jobs.filter(([, j]) => j.environment !== undefined).map(([n, j]) => [n, j.environment])).toEqual([
      ["publish", "npm-production"],
    ]);
    expect(jobs.filter(([, j]) => j.permissions?.["id-token"] !== undefined).map(([n]) => n)).toEqual(["publish"]);
    expect(publishWorkflow.jobs.publish?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(publishWorkflow.jobs.preflight?.permissions).toEqual({ contents: "read" });
    expect(publishWorkflow.jobs.verify?.permissions).toEqual({ contents: "read" });
    expect(publishWorkflow.jobs["verify-registry"]?.permissions).toEqual({});

    expect(publishWorkflow.jobs.candidate).toMatchObject({
      uses: "./.github/workflows/ci.yml",
      with: { "upload-candidate": true },
      permissions: { contents: "read", statuses: "write" },
    });
    expect(ciWorkflow.jobs.validate?.permissions).toEqual({ contents: "read" });
    expect(ciWorkflow.jobs["report-status"]?.if).toContain("inputs.upload-candidate != true");

    const stageActions = new Set(
      Object.values(stageWorkflow.jobs)
        .flatMap((job) => job.steps ?? [])
        .map((step) => step.uses)
        .filter((uses): uses is string => Boolean(uses)),
    );
    for (const [, job] of jobs) {
      for (const step of job.steps ?? []) {
        if (step.uses) {
          expect(step.uses).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
          expect(stageActions.has(step.uses)).toBe(true);
        }
        if (step.run) expect(step.run).not.toContain("${{");
      }
    }

    expect(publishRaw).not.toContain("secrets.");
    const publishSteps = publishWorkflow.jobs.publish?.steps ?? [];
    expect(publishSteps.some((step) => step.uses?.startsWith("actions/checkout@"))).toBe(false);
    expect(publishSteps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.with).toEqual({
      "node-version": "22.19.0",
    });
    const checkTarget = publishWorkflow.jobs.preflight?.steps?.find(
      (s) => s.name === "Check main, annotated tag and registry",
    );
    expect(checkTarget?.run).toBeTruthy();
    expect(publishSteps.at(-2)).toEqual(checkTarget);
    const downloads = ["verify", "publish"].map(
      (job) => publishWorkflow.jobs[job]?.steps?.find((s) => s.uses?.startsWith("actions/download-artifact@"))?.with,
    );
    const upload = ciWorkflow.jobs.validate?.steps?.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.with?.name).toBe("npm-candidate-${{ github.sha }}");
    for (const download of downloads)
      expect(download).toEqual({ name: upload?.with?.name, path: "${{ runner.temp }}/candidate" });
    expect(publishSteps.at(-1)?.env?.EXPECTED_TARBALL_INTEGRITY).toBe("${{ needs.verify.outputs.integrity }}");
    expect(publishWorkflow.jobs.publish).toMatchObject({ needs: "verify" });
    expect(publishWorkflow.jobs.verify).toMatchObject({
      needs: ["preflight", "candidate"],
      outputs: { integrity: "${{ steps.bind.outputs.integrity }}" },
    });
    expect(publishWorkflow.jobs.candidate).toMatchObject({ needs: "preflight" });
    const publishRuns = publishSteps.map((step) => step.run ?? "").join("\n");
    expect(publishRuns).not.toMatch(/\btar\b|\bscripts\//);
    expect(publishRuns).toContain(
      "npm install --global --ignore-scripts --registry=https://registry.npmjs.org/ npm@11.19.1",
    );
    for (const flag of ['"--ignore-scripts"', '"--access"', '"--provenance"']) {
      expect(publishRuns).toContain(flag);
    }
  });
});

describe.skipIf(process.platform === "win32")("publish.yml offline execution behavior", () => {
  const preflightStep = "Check main, annotated tag and registry";
  const bindStep = "Bind verified candidate metadata to job outputs";
  const prePublishStep = preflightStep;
  const publishStep = "Publish verified tarball to npm via OIDC";
  const postVerifyStep = "Verify published latest version, integrity, and provenance metadata";

  function registry(latest = "0.16.2") {
    const name = "@locus-forge/locus-pi";
    return {
      name,
      "dist-tags": { latest },
      versions: { [latest]: { name, version: latest } },
      time: { [latest]: "2026-12-19T00:00:00.000Z" },
    };
  }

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

  it("passes preflight for a monotonic stable release including 0.16.10 > 0.16.9", () => {
    const f = makeFixture({
      version: "0.16.10",
      fetchResponses: [
        {
          status: 200,
          body: registry("0.16.9"),
        },
      ],
    });
    const res = f.runStep("preflight", preflightStep);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Preflight verified @locus-forge/locus-pi@0.16.10");
  });

  it.each(["", "v0.16.3", "0.16.3-rc.1", "0.16.3+meta", "01.2.3", "0.16.3; id", "0.16.3$(whoami)", "../0.16.3"])(
    "rejects malformed or injected version input %j",
    (badVersion) => {
      const res = makeFixture().runStep("preflight", preflightStep, { RELEASE_VERSION: badVersion });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("stable X.Y.Z");
    },
  );

  it("rejects wrong event, repository, ref, manifest, lockfile, or changelog", () => {
    expect(makeFixture().runStep("preflight", preflightStep, { GITHUB_EVENT_NAME: "push" }).stderr).toContain(
      "workflow_dispatch",
    );
    expect(makeFixture().runStep("preflight", preflightStep, { GITHUB_REPOSITORY: "fork/locus-pi" }).stderr).toContain(
      "locus-forge/locus-pi",
    );
    expect(makeFixture().runStep("preflight", preflightStep, { GITHUB_REF: "refs/heads/dev" }).stderr).toContain(
      "refs/heads/main",
    );
    expect(makeFixture().runStep("preflight", "Check release metadata").status).toBe(0);
    expect(makeFixture({ pkgVersion: "0.16.2" }).runStep("preflight", "Check release metadata").stderr).toContain(
      "package.json",
    );
    expect(
      makeFixture({ repoUrl: "git+https://github.com/fork/locus-pi.git" }).runStep(
        "preflight",
        "Check release metadata",
      ).stderr,
    ).toContain("repository.url");
    expect(makeFixture({ lockRootVersion: "0.16.2" }).runStep("preflight", "Check release metadata").stderr).toContain(
      "package-lock.json",
    );
    expect(
      makeFixture({ changelog: "# Changelog\n\n## [0.16.3] - 2026-02-31\n" }).runStep(
        "preflight",
        "Check release metadata",
      ).stderr,
    ).toContain("CHANGELOG.md");
  });

  it("rejects stale main, lightweight tags, tag drift, array ref matches, and gh lookup errors", () => {
    expect(
      makeFixture({ mainRef: { ref: "refs/heads/main", object: { type: "commit", sha: "c".repeat(40) } } }).runStep(
        "preflight",
        preflightStep,
      ).stderr,
    ).toContain("ref drift");
    expect(
      makeFixture({ tagRef: { ref: "refs/tags/v0.16.3", object: { type: "commit", sha: "a".repeat(40) } } }).runStep(
        "preflight",
        preflightStep,
      ).stderr,
    ).toContain("annotated tag");
    expect(
      makeFixture({
        tagRef: [{ ref: "refs/tags/v0.16.3-rc.1", object: { type: "tag", sha: "b".repeat(40) } }],
      }).runStep("preflight", preflightStep).stderr,
    ).toContain("missing exact remote tag");
    expect(
      makeFixture({
        tagObj: { tag: "v0.16.3", sha: "b".repeat(40), object: { type: "commit", sha: "d".repeat(40) } },
      }).runStep("preflight", preflightStep).stderr,
    ).toContain("tag drift");
    expect(makeFixture({ ghFailEndpoint: "git/ref/heads/main" }).runStep("preflight", preflightStep).stderr).toContain(
      "GitHub API lookup failed",
    );
  });

  it.each<[string, FixtureOptions, string]>([
    ["HTTP 404", { fetchResponses: [{ status: 404, body: {} }] }, "HTTP 404"],
    ["HTTP 503", { fetchResponses: [{ status: 503, body: {} }] }, "HTTP 503"],
    ["network error", { fetchResponses: [{ error: "ETIMEDOUT" }] }, "ETIMEDOUT"],
    [
      "duplicate version",
      {
        fetchResponses: [
          {
            status: 200,
            body: {
              name: "@locus-forge/locus-pi",
              "dist-tags": { latest: "0.16.2" },
              versions: { "0.16.2": {}, "0.16.3": {} },
            },
          },
        ],
      },
      "duplicate release refused",
    ],
    [
      "unpublished version in time",
      {
        fetchResponses: [
          {
            status: 200,
            body: {
              name: "@locus-forge/locus-pi",
              "dist-tags": { latest: "0.16.2" },
              versions: { "0.16.2": {} },
              time: { "0.16.3": "2026-12-18T00:00:00.000Z" },
            },
          },
        ],
      },
      "duplicate release refused",
    ],
    [
      "downgrade vs latest 0.16.10",
      {
        version: "0.16.9",
        fetchResponses: [
          {
            status: 200,
            body: registry("0.16.10"),
          },
        ],
      },
      "downgrade/stale release refused",
    ],
    [
      "downgrade vs higher published stable",
      {
        version: "0.16.3",
        fetchResponses: [
          {
            status: 200,
            body: {
              ...registry(),
              versions: { ...registry().versions, "0.17.0": {} },
            },
          },
        ],
      },
      "highest published stable version 0.17.0",
    ],
  ])("fails closed on npm registry condition: %s", (_label, opts, expectedError) => {
    const res = makeFixture(opts).runStep("preflight", preflightStep);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(expectedError);
  });

  it("binds verified candidate outputs and rejects missing, extra, symlinked, or tampered artifacts", () => {
    const ok = makeFixture({ withTarball: true });
    const bound = ok.runStep("verify", bindStep);
    expect(bound.status, bound.stderr).toBe(0);
    const outputs = Object.fromEntries(
      readFileSync(ok.outputPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split(/=(.*)/s).slice(0, 2)),
    );
    expect(outputs).toEqual({ integrity: ok.integrity });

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
  });

  it("re-verifies bytes, refs, and registry before OIDC publish without checkout and invokes exact flags", () => {
    const emptyWorkdir = mkdtempSync(path.join(tmpdir(), "publish-empty-cwd-"));
    tempRoots.push(emptyWorkdir);
    const f = makeFixture({ withTarball: true });

    expect(f.runStep("publish", prePublishStep, {}, emptyWorkdir).status).toBe(0);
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
    expect(readFileSync(f.summaryPath, "utf8")).toContain("@locus-forge/locus-pi@0.16.3");
  });

  it("continues to registry verification when only the summary failed", () => {
    const f = makeFixture({ withTarball: true });
    const result = f.runStep("publish", publishStep, { GITHUB_STEP_SUMMARY: f.dir });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("run summary was unavailable");
    expect(existsSync(f.npmReceiptPath)).toBe(true);
  });

  it("refuses drift, registry failure, static secrets, wrong npm version, or mutated bytes before publish", () => {
    const emptyWorkdir = mkdtempSync(path.join(tmpdir(), "publish-empty-cwd-"));
    tempRoots.push(emptyWorkdir);

    const drifted = makeFixture({
      withTarball: true,
      mainRef: { ref: "refs/heads/main", object: { type: "commit", sha: "e".repeat(40) } },
    });
    expect(drifted.runStep("publish", prePublishStep, {}, emptyWorkdir).stderr).toContain("ref drift");

    const tagDrifted = makeFixture({
      withTarball: true,
      tagObj: { tag: "v0.16.3", sha: "b".repeat(40), object: { type: "commit", sha: "f".repeat(40) } },
    });
    expect(tagDrifted.runStep("publish", prePublishStep, {}, emptyWorkdir).stderr).toContain("tag drift");

    const regError = makeFixture({ withTarball: true, fetchResponses: [{ status: 500, body: {} }] });
    expect(regError.runStep("publish", prePublishStep, {}, emptyWorkdir).stderr).toContain("HTTP 500");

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

  it("verifies published latest version, integrity, and provenance with retries and fails fast on integrity mismatch", () => {
    const base = makeFixture({ withTarball: true });
    const publishedDoc = {
      name: "@locus-forge/locus-pi",
      "dist-tags": { latest: "0.16.3" },
      versions: {
        "0.16.3": {
          name: "@locus-forge/locus-pi",
          version: "0.16.3",
          dist: {
            integrity: base.integrity,
            attestations: {
              url: "https://registry.npmjs.org/-/npm/v1/attestations/@locus-forge%2Flocus-pi@0.16.3",
              provenance: { predicateType: "https://slsa.dev/provenance/v1" },
            },
          },
        },
      },
    };
    const retrying = makeFixture({
      fetchResponses: [
        { status: 503, body: {} },
        {
          status: 200,
          body: { name: "@locus-forge/locus-pi", "dist-tags": { latest: "0.16.2" }, versions: { "0.16.2": {} } },
        },
        { status: 200, body: publishedDoc },
      ],
    });
    const ok = retrying.runStep("verify-registry", postVerifyStep, { EXPECTED_TARBALL_INTEGRITY: base.integrity });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("https://slsa.dev/provenance/v1");
    expect(JSON.parse(readFileSync(retrying.fetchStatePath, "utf8")).calls).toHaveLength(3);

    const wrongDigest = makeFixture({
      fetchResponses: [
        {
          status: 200,
          body: {
            name: "@locus-forge/locus-pi",
            "dist-tags": { latest: "0.16.3" },
            versions: {
              "0.16.3": { name: "@locus-forge/locus-pi", version: "0.16.3", dist: { integrity: "sha512-wrong==" } },
            },
          },
        },
      ],
    });
    const mismatch = wrongDigest.runStep("verify-registry", postVerifyStep);
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain("integrity mismatch");
    expect(JSON.parse(readFileSync(wrongDigest.fetchStatePath, "utf8")).calls).toHaveLength(1);

    const noProv = makeFixture({
      fetchResponses: [
        {
          status: 200,
          body: {
            name: "@locus-forge/locus-pi",
            "dist-tags": { latest: "0.16.3" },
            versions: {
              "0.16.3": { name: "@locus-forge/locus-pi", version: "0.16.3", dist: { integrity: base.integrity } },
            },
          },
        },
      ],
    });
    const failed = noProv.runStep("verify-registry", postVerifyStep, { EXPECTED_TARBALL_INTEGRITY: base.integrity });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("provenance attestation");
    expect(JSON.parse(readFileSync(noProv.fetchStatePath, "utf8")).calls).toHaveLength(6);
  });
});
