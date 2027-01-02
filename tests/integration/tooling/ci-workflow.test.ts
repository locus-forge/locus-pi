import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name: string;
  run?: string;
  uses?: string;
  if?: string;
}

function workflow(name: string) {
  return parse(readFileSync(`.github/workflows/${name}.yml`, "utf8"));
}

describe("automatic dev checks", () => {
  const ci = workflow("ci");
  const { validate, "report-status": report } = ci.jobs;
  const steps: Step[] = validate.steps;

  it("shortens only automatic dev runs and keeps the PR policy on both branches", () => {
    expect(ci.on.pull_request.branches).toEqual(["dev", "main"]);
    expect(ci.on.push.branches).toEqual(["dev", "main"]);
    expect(validate.env.QUICK_DEV.replace(/\s+/g, " ").trim()).toBe(
      "${{ inputs.upload-candidate != true && ((github.event_name == 'pull_request' && github.base_ref == 'dev') || (github.event_name == 'push' && github.ref == 'refs/heads/dev')) }}",
    );
    expect(steps.find((s) => s.run === "npm run check:pull-request")?.if).toBe("github.event_name == 'pull_request'");
    expect(steps.find((step) => step.run === "npm run check:topology")).toMatchObject({
      if: "github.event_name == 'pull_request'",
      env: { LOCUS_TOPOLOGY_BASE: "${{ github.event.pull_request.base.sha }}" },
    });
    const devCommands = steps.filter((s) => !s.if || s.if === "env.QUICK_DEV == 'true'").flatMap((s) => s.run ?? []);
    expect(devCommands).toEqual([
      expect.stringContaining("ripgrep"),
      "npm ci --ignore-scripts",
      "npm run check:fast && npm run check:release",
    ]);
    expect(validate.permissions).toEqual({ contents: "read" });
    expect(report.needs).toBe("validate");
    expect(report.permissions).toEqual({ statuses: "write" });
    expect(report.steps[0].env.RESULT).toBe("${{ needs.validate.result }}");
  });

  it("keeps full validation and external consumer coverage on the release path", () => {
    const full = steps.filter((s) => s.if === "env.QUICK_DEV != 'true'").map((s) => s.run);
    expect(full).toEqual([
      "npm run check",
      "npm audit --omit=dev",
      "./node_modules/.bin/pi --version",
      expect.stringContaining("npm@11.19.1"),
      'node scripts/release-candidate.mjs pack "$RUNNER_TEMP/candidate"',
      'node scripts/release-consumer-smoke.mjs "$RUNNER_TEMP/candidate"',
    ]);
    expect(steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"))?.if).toBe(
      "inputs.upload-candidate == true",
    );
  });

  it("blocks previews before the optional staging job can submit to latest", () => {
    const stage: Step[] = workflow("stage").jobs.stage.steps;
    const guard = stage.findIndex(
      (s) => s.run?.includes("release-candidate.mjs verify") && s.run.endsWith("--stable-only"),
    );
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(stage[guard]).not.toHaveProperty("if");
    expect(stage.findIndex((s) => s.run?.includes("npm stage publish"))).toBeGreaterThan(guard);
  });
});
