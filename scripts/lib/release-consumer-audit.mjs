import assert from "node:assert/strict";

const ALLOWED_STANDARD_SEVERITIES = new Set(["info", "low", "moderate"]);

/** @param {string} graph */
export function consumerAuditLevel(graph) {
  return graph === "standard" ? "high" : "info";
}

/**
 * Evaluate whether a validated npm audit v2 report meets the strict baseline threshold.
 * @param {string} graph
 * @param {{ vulnerabilities: Record<string, { severity?: string }>, metadata: { vulnerabilities: Record<string, number> } }} report
 * @param {number | null} status
 */
export function evaluateConsumerAuditBaseline(graph, report, status) {
  const level = consumerAuditLevel(graph);
  const counts = report.metadata.vulnerabilities;
  const findings = Object.values(report.vulnerabilities);
  const baselinePassed =
    status === 0 &&
    (level === "high"
      ? counts.high === 0 &&
        counts.critical === 0 &&
        findings.every(
          (finding) => typeof finding.severity === "string" && ALLOWED_STANDARD_SEVERITIES.has(finding.severity),
        )
      : counts.total === 0);
  return { level, exitStatus: status, baselinePassed, counts };
}

/**
 * Validate an npm audit JSON output. Default mode enforces strict baseline gates;
 * passing `{ enforce: false }` (used only for explicit non-baseline `--pi-version` probes)
 * still validates report integrity while allowing the caller to record advisory findings.
 * @param {string} graph
 * @param {string} stdout
 * @param {number | null} status
 * @param {{ enforce?: boolean }} [options]
 */
export function checkConsumerAudit(graph, stdout, status, options = {}) {
  const enforce = options.enforce ?? true;
  const report = JSON.parse(stdout);
  if (report.error) throw new Error(JSON.stringify(report.error));
  assert.equal(report.auditReportVersion, 2, "Expected npm audit report v2");
  const counts = report.metadata?.vulnerabilities;
  const findings = report.vulnerabilities;
  assert(findings && typeof findings === "object" && !Array.isArray(findings), "Missing npm audit findings");
  assert.equal(counts?.total, Object.keys(findings).length, "Incomplete npm audit report");
  if (counts.total > 0) console.warn(`${graph} npm audit findings: ${JSON.stringify(findings)}`);
  const level = consumerAuditLevel(graph);
  assert.notEqual(status, null, `${graph}: npm audit failed at level ${level}`);
  if (!enforce) return report;
  assert.equal(status, 0, `${graph}: npm audit failed at level ${level}`);
  if (level === "high") {
    assert.equal(counts.high, 0, "High severity findings in the standard install");
    assert.equal(counts.critical, 0, "Critical severity findings in the standard install");
    for (const finding of Object.values(findings)) {
      assert(ALLOWED_STANDARD_SEVERITIES.has(finding.severity), "Unexpected npm audit severity");
    }
  } else {
    assert.equal(counts.total, 0, `${graph}: expected a clean npm audit`);
  }
  return report;
}
