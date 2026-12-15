import assert from "node:assert/strict";

/** @param {string} graph */
export function consumerAuditLevel(graph) {
  return graph === "standard" ? "high" : "info";
}

/** @param {string} graph @param {string} stdout @param {number | null} status */
export function checkConsumerAudit(graph, stdout, status) {
  const report = JSON.parse(stdout);
  if (report.error) throw new Error(JSON.stringify(report.error));
  assert.equal(report.auditReportVersion, 2, "Expected npm audit report v2");
  const counts = report.metadata?.vulnerabilities;
  const findings = report.vulnerabilities;
  assert(findings && typeof findings === "object" && !Array.isArray(findings), "Missing npm audit findings");
  assert.equal(counts?.total, Object.keys(findings).length, "Incomplete npm audit report");
  if (counts.total > 0) console.warn(`${graph} npm audit findings: ${JSON.stringify(findings)}`);
  assert.equal(status, 0, `${graph}: npm audit failed at level ${consumerAuditLevel(graph)}`);
  if (consumerAuditLevel(graph) === "high") {
    assert.equal(counts.high, 0, "High severity findings in the standard install");
    assert.equal(counts.critical, 0, "Critical severity findings in the standard install");
    for (const finding of Object.values(findings)) {
      assert(["info", "low", "moderate"].includes(finding.severity), "Unexpected npm audit severity");
    }
  } else {
    assert.equal(counts.total, 0, `${graph}: expected a clean npm audit`);
  }
  return report;
}
