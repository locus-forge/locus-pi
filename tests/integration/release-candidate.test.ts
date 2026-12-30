import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const script = path.resolve("scripts/release-candidate.mjs");

describe("npm release candidate", () => {
  it.each(["1.2.3", "1.2.4-next.0", "1.2.4-next.12"])("verifies %s and keeps staging stable-only", (version) => {
    const directory = mkdtempSync(path.join(tmpdir(), "locus-pi-version-"));
    try {
      const dest = path.join(directory, "candidate");
      writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "@locus-forge/locus-pi", version }));
      const invoke = (...args: string[]) =>
        execFileSync(process.execPath, [script, ...args], { cwd: directory, stdio: "pipe" });
      invoke("pack", dest);
      invoke("verify", dest);
      const stage = () => invoke("verify", dest, "--stable-only");
      if (version.includes("-")) expect(stage).toThrow(/expected a stable candidate/);
      else expect(stage).not.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([{ tag: "next" }, { publishConfig: { tag: "next" } }])(
    "refuses a stable archive that overrides the requested tag via %j",
    (override) => {
      const directory = mkdtempSync(path.join(tmpdir(), "locus-pi-dist-tag-"));
      try {
        const dest = path.join(directory, "candidate");
        writeFileSync(
          path.join(directory, "package.json"),
          JSON.stringify({ name: "@locus-forge/locus-pi", version: "1.2.3", ...override }),
        );
        const run = (command: string) =>
          execFileSync(process.execPath, [script, command, dest, "--stable-only"], { cwd: directory, stdio: "pipe" });
        expect(() => run("pack")).toThrow(/override the npm dist-tag/);
        expect(() => run("verify")).toThrow(/override the npm dist-tag/);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("rejects other channels and malformed preview versions before accepting an archive", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "locus-pi-bad-version-"));
    try {
      for (const version of ["1.2.3-rc.0", "1.2.3-next", "01.2.3-next.0", "1.2.3-next.00", "1.2.3-next.0+foo"]) {
        writeFileSync(
          path.join(directory, "candidate.json"),
          JSON.stringify({ name: "@locus-forge/locus-pi", version }),
        );
        expect(() => execFileSync(process.execPath, [script, "verify", directory], { stdio: "pipe" })).toThrow(
          /candidate identity is invalid/,
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("binds the staged filename, package identity, and bytes to pack evidence", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "locus-pi-candidate-test-"));
    try {
      execFileSync(process.execPath, [script, "pack", directory]);
      const evidencePath = path.join(directory, "candidate.json");
      const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as { filename: string; name: string };

      evidence.name = "@other/package";
      writeFileSync(evidencePath, JSON.stringify(evidence));
      expect(() => execFileSync(process.execPath, [script, "verify", directory], { stdio: "pipe" })).toThrow();

      evidence.name = "@locus-forge/locus-pi";
      writeFileSync(evidencePath, JSON.stringify(evidence));
      writeFileSync(path.join(directory, evidence.filename), "tampered");
      expect(() => execFileSync(process.execPath, [script, "verify", directory], { stdio: "pipe" })).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const root = process.cwd();
const consumerScript = pathToFileURL(path.join(root, "scripts/release-consumer-smoke.mjs")).href;
const workflows = JSON.parse(readFileSync(path.join(root, "dist/public-catalogs.json"), "utf8")).workflows;

function probe(mutate?: (packageRoot: string) => void): string {
  const temporaryRoot = mkdtempSync(path.join(tmpdir(), "locus-pi-consumer-probe-"));
  try {
    const packageRoot = path.join(temporaryRoot, "package");
    const projectRoot = path.join(temporaryRoot, "consumer");
    const home = path.join(temporaryRoot, "home");
    mkdirSync(projectRoot);
    mkdirSync(home);
    cpSync(path.join(root, "extensions"), path.join(packageRoot, "extensions"), { recursive: true });
    cpSync(path.join(root, "examples"), path.join(packageRoot, "examples"), { recursive: true });
    writeFileSync(path.join(packageRoot, "package.json"), '{"type":"module"}\n');
    symlinkSync(path.join(root, "node_modules"), path.join(packageRoot, "node_modules"), "dir");
    mutate?.(packageRoot);
    // These fixtures exercise failures quickly; CI separately runs the same verifier
    // in a real tarball consumer with independently installed Pi dependencies.
    const source = `
      import { workflowFileHashes, verifyInstalledWorkflows } from ${JSON.stringify(consumerScript)};
      await verifyInstalledWorkflows(${JSON.stringify(packageRoot)}, {
        workflows: ${JSON.stringify(workflows)},
        workflowFiles: workflowFileHashes(${JSON.stringify(path.join(root, "examples/workflows"))})
      }, ${JSON.stringify(projectRoot)});
    `;
    return execFileSync(process.execPath, ["--input-type=module", "--eval", source], {
      cwd: projectRoot,
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      stdio: "pipe",
    });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

describe("release consumer workflow verification", () => {
  it("discovers installed examples and preserves complete User and Project copies", () => {
    expect(probe()).toContain("Verified 13 installed workflows and complete Project/User namespace copies");
  }, 30_000);

  it("rejects an installed package with a missing runnable workflow", () => {
    expect(() =>
      probe((packageRoot) => {
        rmSync(path.join(packageRoot, "examples/workflows/task/plan.workflow.mjs"));
      }),
    ).toThrow(/Installed workflow names differ from checked source/);
  }, 30_000);

  it("rejects changed namespace resources even when all workflow names remain", () => {
    expect(() =>
      probe((packageRoot) => {
        writeFileSync(
          path.join(packageRoot, "examples/workflows/post-code-review/post-code-review-pipeline.svg"),
          "changed",
        );
      }),
    ).toThrow(/Installed workflow bytes differ from checked source/);
  }, 30_000);
});

describe("release consumer HTTP response evidence", () => {
  const response = async (events: unknown[], answer = "fixture-answer") => {
    const { assertAssistantResponse } = await import("../../scripts/lib/release-consumer-transport.mjs");
    assertAssistantResponse(events.map((event) => JSON.stringify(event)).join("\n"), answer);
  };
  const accepted = {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "fixture-answer" }], stopReason: "stop" },
  };

  it("requires a completed assistant response rather than the echoed prompt", async () => {
    await expect(response([accepted])).resolves.toBeUndefined();
    await expect(
      response([{ type: "message_end", message: { role: "user", content: "fixture-answer" } }]),
    ).rejects.toThrow();
    await expect(response([{ ...accepted, message: { ...accepted.message, stopReason: "error" } }])).rejects.toThrow();
    await expect(response([accepted], "different-answer")).rejects.toThrow();
    await expect(response([accepted, accepted])).rejects.toThrow();
    await expect(response([])).rejects.toThrow();
  });
});

describe("installed Pi glob consumers", () => {
  it("preserves package filters and model scope through actual SDK exports", async () => {
    const { verifyConsumerGlobs } = await import("../../scripts/lib/release-consumer-globs.mjs");
    const result = await verifyConsumerGlobs(process.cwd());
    expect(result.packageCases).toEqual([
      "wildcard",
      "globstar",
      "include-exclude",
      "case-sensitive",
      "literal",
      "negative",
    ]);
    expect(result.modelCases).toEqual(["wildcard", "globstar", "nocase", "literal", "negative"]);
  });
});

describe("release consumer audit", () => {
  const audit = async (graph: string, severity?: string, status: number | null = 0) => {
    const { checkConsumerAudit } = await import("../../scripts/lib/release-consumer-audit.mjs");
    const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: severity ? 1 : 0 };
    const report = {
      auditReportVersion: 2,
      vulnerabilities: severity ? { dependency: { severity } } : {},
      metadata: { vulnerabilities: severity ? { ...counts, [severity]: 1 } : counts },
    };
    return checkConsumerAudit(graph, JSON.stringify(report), status);
  };

  it("uses the npm threshold for each install and keeps both clean reports valid", async () => {
    const { consumerAuditLevel } = await import("../../scripts/lib/release-consumer-audit.mjs");
    expect(consumerAuditLevel("standard")).toBe("high");
    expect(consumerAuditLevel("root-overrides")).toBe("info");
    for (const graph of ["standard", "root-overrides"]) {
      expect((await audit(graph)).metadata.vulnerabilities.total).toBe(0);
    }
  });

  it.each(["info", "low", "moderate"])("retains %s reports and requires a clean override install", async (severity) => {
    expect((await audit("standard", severity)).vulnerabilities.dependency.severity).toBe(severity);
    await expect(audit("root-overrides", severity)).rejects.toThrow(/clean npm audit/);
  });

  it.each(["high", "critical", "unknown"])("rejects %s findings even with exit code zero", async (severity) => {
    await expect(audit("standard", severity)).rejects.toThrow(/severity/i);
  });

  it("rejects failed commands, registry errors and incomplete results", async () => {
    const { checkConsumerAudit } = await import("../../scripts/lib/release-consumer-audit.mjs");
    await expect(audit("standard", undefined, 1)).rejects.toThrow(/npm audit failed/);
    await expect(audit("standard", undefined, null)).rejects.toThrow(/npm audit failed/);
    expect(() => checkConsumerAudit("standard", '{"error":"unavailable"}', 1)).toThrow(/unavailable/);
    expect(() => checkConsumerAudit("standard", '{"auditReportVersion":2,"vulnerabilities":{}}', 0)).toThrow(
      /Incomplete/,
    );
  });
});
