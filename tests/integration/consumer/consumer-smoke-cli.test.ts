import { describe, expect, it } from "vitest";
import {
  CONSUMER_LOADING_PROFILES,
  parseConsumerSmokeArgs,
  resolveConsumerLoadingProfile,
} from "../../../scripts/release-consumer-smoke.mjs";
import {
  checkConsumerAudit,
  consumerAuditLevel,
  evaluateConsumerAuditBaseline,
} from "../../../scripts/lib/release-consumer-audit.mjs";

const baseManifest = {
  devDependencies: {
    "@earendil-works/pi-agent-core": "1.11.0",
    "@earendil-works/pi-ai": "1.11.0",
    "@earendil-works/pi-coding-agent": "1.11.0",
    "@earendil-works/pi-tui": "1.11.0",
  },
  overrides: {
    "@earendil-works/pi-coding-agent@1.11.0": {
      "minimatch@11.0.13": "11.0.25",
    },
  },
};

describe("release-consumer-smoke CLI argument parsing", () => {
  it("defaults to the pinned Pi devDependency version and keeps both graphs", () => {
    const parsed = parseConsumerSmokeArgs(["/tmp/candidate"], baseManifest);
    expect(parsed).toEqual({
      candidateDirectory: "/tmp/candidate",
      piVersion: "1.11.0",
      pinnedPiVersion: "1.11.0",
      piVersionOverridden: false,
      graphs: ["standard", "root-overrides"],
    });
  });

  it("supports --pi-version in separate or equals form and limits graphs to standard on non-baseline Pi", () => {
    const separate = parseConsumerSmokeArgs(["/tmp/candidate", "--pi-version", "1.8.0"], baseManifest);
    expect(separate).toEqual({
      candidateDirectory: "/tmp/candidate",
      piVersion: "1.8.0",
      pinnedPiVersion: "1.11.0",
      piVersionOverridden: true,
      graphs: ["standard"],
    });

    const beforePositional = parseConsumerSmokeArgs(["--pi-version=1.8.0", "/tmp/candidate"], baseManifest);
    expect(beforePositional).toEqual(separate);

    const prerelease = parseConsumerSmokeArgs(["/tmp/candidate", "--pi-version", "1.12.0-beta.1"], baseManifest);
    expect(prerelease.piVersion).toBe("1.12.0-beta.1");
    expect(prerelease.piVersionOverridden).toBe(true);
  });

  it("preserves baseline enforcement and graphs when --pi-version matches the pinned version", () => {
    const matching = parseConsumerSmokeArgs(["/tmp/candidate", "--pi-version", "1.11.0"], baseManifest);
    expect(matching.piVersionOverridden).toBe(false);
    expect(matching.graphs).toEqual(["standard", "root-overrides"]);
  });

  it("rejects missing or extra positionals, unknown flags, invalid semver, and mismatched devDependencies", () => {
    expect(() => parseConsumerSmokeArgs([], baseManifest)).toThrow(/usage:/);
    expect(() => parseConsumerSmokeArgs(["/tmp/a", "/tmp/b"], baseManifest)).toThrow(/usage:/);
    expect(() => parseConsumerSmokeArgs(["/tmp/a", "--unknown", "1"], baseManifest)).toThrow(/usage:/);
    for (const badVersion of ["", "latest", "1.8", "v1.8.0", "1.8.0;echo", "01.8.0"]) {
      expect(() => parseConsumerSmokeArgs(["/tmp/a", "--pi-version", badVersion], baseManifest)).toThrow(
        /Invalid --pi-version/,
      );
    }
    expect(() =>
      parseConsumerSmokeArgs(["/tmp/a"], {
        devDependencies: { ...baseManifest.devDependencies, "@earendil-works/pi-tui": "1.10.0" },
      }),
    ).toThrow(/exact version/);
  });
});

describe("release-consumer-smoke loading profiles", () => {
  const allExtensions = [
    "./extensions/agents/index.ts",
    "./extensions/model/index.ts",
    "./extensions/workflows/index.ts",
  ];
  const allSkills = ["locus-pi-workflow-create", "locus-pi-workflow-run"];

  it("includes agents-only alongside full and workflow profiles", () => {
    expect(CONSUMER_LOADING_PROFILES).toEqual(["full", "workflows-only", "workflows-with-skills", "agents-only"]);
    expect(resolveConsumerLoadingProfile("agents-only", allExtensions, allSkills)).toEqual({
      entries: ["./extensions/agents/index.ts"],
      includeSkills: false,
      expectedIds: ["agents"],
      expectedSkills: [],
      verifyWorkflows: false,
    });
    expect(resolveConsumerLoadingProfile("workflows-only", allExtensions, allSkills).expectedSkills).toEqual([]);
    expect(resolveConsumerLoadingProfile("workflows-with-skills", allExtensions, allSkills).expectedSkills).toEqual(
      allSkills,
    );
    expect(resolveConsumerLoadingProfile("full", allExtensions, allSkills).expectedIds).toEqual([
      "agents",
      "model",
      "workflows",
    ]);
    expect(() => resolveConsumerSmokeProfileInvalid()).toThrow(/Unknown consumer loading profile/);
  });

  function resolveConsumerSmokeProfileInvalid() {
    return resolveConsumerLoadingProfile("unknown-profile", allExtensions, allSkills);
  }
});

describe("release-consumer-audit non-baseline advisory mode", () => {
  const makeAuditReport = (severity?: string) => {
    const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: severity ? 1 : 0 };
    return JSON.stringify({
      auditReportVersion: 2,
      vulnerabilities: severity ? { dep: { severity } } : {},
      metadata: { vulnerabilities: severity ? { ...counts, [severity]: 1 } : counts },
    });
  };

  it("records high findings in advisory mode while still validating report integrity and status", () => {
    const raw = makeAuditReport("high");
    expect(() => checkConsumerAudit("standard", raw, 1)).toThrow(/npm audit failed/);
    const report = checkConsumerAudit("standard", raw, 1, { enforce: false });
    expect(report.metadata.vulnerabilities.high).toBe(1);
    expect(evaluateConsumerAuditBaseline("standard", report, 1)).toEqual({
      level: consumerAuditLevel("standard"),
      exitStatus: 1,
      baselinePassed: false,
      counts: report.metadata.vulnerabilities,
    });
    expect(() => checkConsumerAudit("standard", raw, null, { enforce: false })).toThrow(/npm audit failed/);
    expect(() => checkConsumerAudit("standard", '{"error":"registry down"}', 1, { enforce: false })).toThrow(
      /registry down/,
    );
    expect(() =>
      checkConsumerAudit("standard", '{"auditReportVersion":2,"vulnerabilities":{}}', 0, { enforce: false }),
    ).toThrow(/Incomplete/);
  });

  it("marks clean reports as baselinePassed=true", () => {
    const report = checkConsumerAudit("standard", makeAuditReport(), 0, { enforce: false });
    expect(evaluateConsumerAuditBaseline("standard", report, 0).baselinePassed).toBe(true);
  });
});
