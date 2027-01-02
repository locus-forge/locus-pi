import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunRequest } from "../../../../../extensions/_shared/agent-runtime/agent-runner.js";
import {
  buildWorkflowFailureDiagnostic,
  formatWorkflowFailureDiagnosticLines,
  parseWorkflowFailureDiagnostic,
} from "../../../../../extensions/workflows/runtime/outcome/failure.js";
import {
  readWorkflowRunResult,
  readWorkflowRunSummary,
} from "../../../../../extensions/workflows/runtime/records/journal.js";
import { runWorkflowScript } from "../../../../../extensions/workflows/runtime/workflow-runner.js";
import type { WorkflowJournalLine } from "../../../../../extensions/workflows/runtime/workflow-runtime.js";
import { createHarness } from "../../../../test-harness.js";

const runPaths = (runId: string) => ({
  projectRoot: "/repo",
  runDir: `/repo/.pi/locus-pi/runs/${runId}`,
  journalPath: `/repo/.pi/locus-pi/runs/${runId}/journal.ndjson`,
});

const agentEnd = (
  runId: string,
  callId: string,
  status: string,
  extra: Partial<WorkflowJournalLine> = {},
): WorkflowJournalLine => ({ ts: "t", runId, kind: "agent_end", status, callId, ...extra });

function journal(runId: string, phases: readonly string[]): WorkflowJournalLine[] {
  return phases.map((phase, index) => ({
    ts: `2026-01-01T00:00:0${index}.000Z`,
    runId,
    kind: "phase",
    phase,
  })) as WorkflowJournalLine[];
}

async function runTempScript(
  prefix: string,
  scriptName: string,
  source: string,
  createExecutor?: Parameters<typeof runWorkflowScript>[0]["createExecutor"],
  verify?: (root: string, result: Awaited<ReturnType<typeof runWorkflowScript>>) => void,
) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const harness = createHarness(root, { sessionId: prefix });
  try {
    writeFileSync(path.join(root, scriptName), source, "utf8");
    const result = await runWorkflowScript({
      pi: harness.pi,
      ctx: harness.ctx,
      signal: new AbortController().signal,
      scriptPath: scriptName,
      ...(createExecutor ? { createExecutor } : {}),
    });
    verify?.(root, result);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const okAnswerExecutor = (answer: (task: string) => string) => () => ({
  async run(request: AgentRunRequest) {
    return {
      status: "completed" as const,
      agentName: request.agent?.name ?? "sub-agent",
      reason: "answered",
      text: answer(request.task),
      diagnostics: [],
      lifecycleEntryIds: [],
    };
  },
});

describe("workflow failure diagnostic", () => {
  it("names the failing stage, owning script, and the answer that stage produced", () => {
    const diagnostic = buildWorkflowFailureDiagnostic({
      ...runPaths("run-1"),
      journal: [
        ...journal("run-1", ["resolve-scope", "inventory-changes"]),
        agentEnd("run-1", "call-0003", "completed", { ts: "2026-01-01T00:00:02.000Z", phase: "inventory-changes" }),
      ],
      origin: "script",
      error: "review inventory returned neither a coverage entry nor the declaration",
      target: { ref: "review" },
      scriptIdentity: { sourcePath: "/repo/examples/workflows/review/review.workflow.mjs" },
      artifacts: [
        { kind: "answer", stage: "resolve-scope", relativePath: "answers/call-0002-scope.md.md" },
        {
          kind: "answer",
          callId: "call-0003",
          stage: "inventory-changes",
          relativePath: "answers/call-0003-inventory.md.md",
        },
        { kind: "published", stage: "resolve-scope", relativePath: "published/published-0001-intent.md" },
      ],
    });

    expect(diagnostic).toEqual({
      origin: "script",
      message: "review inventory returned neither a coverage entry nor the declaration",
      stage: "inventory-changes",
      workflow: "review",
      scriptPath: "examples/workflows/review/review.workflow.mjs",
      evidencePath: ".pi/locus-pi/runs/run-1/runtime/artifacts/answers/call-0003-inventory.md.md",
      journalPath: ".pi/locus-pi/runs/run-1/journal.ndjson",
      repairRequest:
        'Fix the "review" workflow: its script rejected the run at stage "inventory-changes" — review inventory ' +
        "returned neither a coverage entry nor the declaration. " +
        "Script: examples/workflows/review/review.workflow.mjs. " +
        "Failure evidence: .pi/locus-pi/runs/run-1/runtime/artifacts/answers/call-0003-inventory.md.md. " +
        "Run journal: .pi/locus-pi/runs/run-1/journal.ndjson.",
    });
    expect(parseWorkflowFailureDiagnostic(JSON.parse(JSON.stringify(diagnostic)))).toEqual(diagnostic);
  });

  it("states what it cannot prove instead of guessing a stage, script, or answer", () => {
    const diagnostic = buildWorkflowFailureDiagnostic({
      ...runPaths("run-2"),
      journal: [],
      error: "  Pi SDK host: connection refused  ",
    });

    expect(diagnostic.origin).toBe("runtime");
    expect(diagnostic).not.toHaveProperty("stage");
    expect(diagnostic).not.toHaveProperty("scriptPath");
    expect(diagnostic).not.toHaveProperty("evidencePath");
    expect(diagnostic.repairRequest).toBe(
      "Diagnose this workflow: the workflow runtime failed — Pi SDK host: connection refused. " +
        "Run journal: .pi/locus-pi/runs/run-2/journal.ndjson.",
    );
    expect(formatWorkflowFailureDiagnosticLines(diagnostic)).toEqual([
      "journal: .pi/locus-pi/runs/run-2/journal.ndjson",
    ]);
    expect(formatWorkflowFailureDiagnosticLines(diagnostic, { repairRequest: true }).at(-1)).toBe(
      `copy: ${diagnostic.repairRequest}`,
    );
  });

  it("rejects a persisted diagnostic that lost a required field", () => {
    expect(parseWorkflowFailureDiagnostic({ origin: "script", message: "x", journalPath: "j" })).toBeUndefined();
    expect(
      parseWorkflowFailureDiagnostic({ origin: "guess", message: "x", journalPath: "j", repairRequest: "r" }),
    ).toBeUndefined();
    expect(parseWorkflowFailureDiagnostic("failed")).toBeUndefined();
  });

  it("attaches the diagnostic to a thrown script run, persists it, and reads it back", async () => {
    const source =
      "export const meta = { name: 'boom', description: 'throws in a declared stage' };\n" +
      "export default async function run({ agent, phase }) {\n" +
      "  phase('inventory-changes');\n" +
      "  await agent('inventory the changes', { label: 'inventory' });\n" +
      "  throw new Error('inventory answer does not follow its prompt');\n}\n";
    await runTempScript(
      "wf-failure-diagnostic-",
      "boom.workflow.mjs",
      source,
      okAnswerExecutor(() => "inventory: two files changed"),
      (root, result) => {
        expect(result.ok).toBe(false);
        expect(result.failureDiagnostic).toMatchObject({
          origin: "script",
          message: "inventory answer does not follow its prompt",
          stage: "inventory-changes",
          workflow: "boom.workflow.mjs",
          scriptPath: "boom.workflow.mjs",
        });
        expect(result.failureDiagnostic?.journalPath).toContain(result.runId);
        const evidencePath = result.failureDiagnostic?.evidencePath;
        expect(evidencePath).toBeDefined();
        expect(existsSync(path.resolve(root, evidencePath ?? ""))).toBe(true);
        expect(readFileSync(path.resolve(root, evidencePath ?? ""), "utf8")).toContain("inventory: two files changed");
        expect(result.failureDiagnostic?.repairRequest).toContain('Fix the "boom.workflow.mjs" workflow');
        expect(result.failureDiagnostic?.repairRequest).toContain("Script: boom.workflow.mjs");
        const persisted = JSON.parse(readFileSync(result.resultPersistence.path, "utf8")) as {
          failureDiagnostic?: unknown;
        };
        expect(persisted.failureDiagnostic).toEqual(result.failureDiagnostic);
        expect(readWorkflowRunResult(root, result.runId)?.failureDiagnostic).toEqual(result.failureDiagnostic);
      },
    );
  });

  it("points to the failed child's persisted result instead of a prior successful answer", async () => {
    const source =
      "export default async function run({ agent, phase }) {\n" +
      "  phase('review');\n  await agent('child A success', { label: 'A' });\n" +
      "  await agent('child B failure', { label: 'B' });\n}\n";
    await runTempScript(
      "wf-failed-child-",
      "sequence.workflow.mjs",
      source,
      (options) => ({
        async run(request) {
          const failed = request.task.includes("child B");
          const childName = failed ? "child-b" : "child-a";
          const tracePath = path.join(options.reportsDir!, `${childName}.jsonl`);
          mkdirSync(options.reportsDir!, { recursive: true });
          writeFileSync(tracePath, `${JSON.stringify({ type: "session", id: childName })}\n`, "utf8");
          const childTrace = { path: tracePath, format: "pi-session-jsonl" as const, childSessionId: childName };
          return failed
            ? {
                status: "failed" as const,
                reason: "child B failed",
                failureCause: "call-timeout" as const,
                diagnostics: ["child B evidence"],
                lifecycleEntryIds: [],
                childTrace,
              }
            : {
                status: "completed" as const,
                reason: "child A completed",
                text: "child A answer",
                diagnostics: [],
                lifecycleEntryIds: [],
                childTrace,
              };
        },
      }),
      (root, result) => {
        expect(result.ok).toBe(false);
        expect(result.failureDiagnostic?.evidencePath).toContain("/results/");
        expect(result.failureDiagnostic?.evidencePath).not.toContain("answers/");
        const failedEvidence = result.failureDiagnostic?.evidencePath;
        expect(failedEvidence).toBeDefined();
        const failedEnvelope = JSON.parse(readFileSync(path.resolve(root, failedEvidence!), "utf8")) as {
          kind?: string;
          content?: string;
        };
        expect(failedEnvelope.kind).toBe("json");
        expect(failedEnvelope.content).toContain('"status": "failed"');
        expect(failedEnvelope.content).toContain('"reason": "child B failed"');
        expect(result.failureDiagnostic?.repairRequest).toContain("Failure evidence:");
        const persisted = JSON.parse(readFileSync(result.resultPersistence.path, "utf8")) as {
          failureDiagnostic?: { evidencePath?: string };
        };
        expect(persisted.failureDiagnostic?.evidencePath).toBe(result.failureDiagnostic?.evidencePath);
      },
    );
  });

  it("keeps retries exact, omits missing evidence, and refuses ambiguous parallel targets", () => {
    const base = { ...runPaths("run-evidence"), error: "child execution failed", target: { ref: "sequence" } } as const;
    const retryJournal: WorkflowJournalLine[] = [
      agentEnd("run-evidence", "call-a", "failed", { ts: "t1", phase: "review", resultArtifact: "/tmp/a-result.json" }),
      agentEnd("run-evidence", "call-b", "failed", {
        ts: "t2",
        phase: "review",
        resultArtifact: "/tmp/b-result.json",
        childTrace: { path: "/tmp/b-trace.jsonl", format: "pi-session-jsonl", childSessionId: "b" },
      }),
    ];
    const firstRetryLine = retryJournal[0]!;
    expect(
      buildWorkflowFailureDiagnostic({
        ...base,
        journal: retryJournal,
        failedChild: { resultArtifact: "/tmp/b-result.json", childTrace: { path: "/tmp/b-trace.jsonl" } },
        artifacts: [
          { kind: "answer", callId: "call-a", stage: "review", relativePath: "answers/call-a.md" },
          { kind: "result", callId: "call-b", stage: "review", relativePath: "results/call-b/result.json" },
        ],
      }).evidencePath,
    ).toBe(".pi/locus-pi/runs/run-evidence/runtime/artifacts/results/call-b/result.json");
    expect(
      buildWorkflowFailureDiagnostic({
        ...base,
        journal: retryJournal.slice(1),
        failedChild: { childTrace: { path: "/tmp/b-trace.jsonl" } },
        artifacts: [
          { kind: "transcript", callId: "call-b", stage: "review", relativePath: "transcripts/call-b.jsonl" },
        ],
      }).evidencePath,
    ).toBe(".pi/locus-pi/runs/run-evidence/runtime/artifacts/transcripts/call-b.jsonl");
    expect(
      buildWorkflowFailureDiagnostic({
        ...base,
        journal: retryJournal.slice(1),
        failedChild: { resultArtifact: "/tmp/b-result.json", childTrace: { path: "/tmp/b-trace.jsonl" } },
        artifacts: [{ kind: "answer", callId: "call-a", stage: "review", relativePath: "answers/call-a.md" }],
      }),
    ).not.toHaveProperty("evidencePath");
    expect(
      buildWorkflowFailureDiagnostic({
        ...base,
        journal: [
          { ...firstRetryLine, callId: "call-left", resultArtifact: "/tmp/left-result.json" },
          { ...firstRetryLine, callId: "call-right", resultArtifact: "/tmp/right-result.json" },
        ],
        artifacts: [
          { kind: "result", callId: "call-left", relativePath: "results/left/result.json" },
          { kind: "result", callId: "call-right", relativePath: "results/right/result.json" },
        ],
      }),
    ).not.toHaveProperty("evidencePath");
  });

  it("keeps the later script-owned answer after an earlier child failure was handled", () => {
    const diagnostic = buildWorkflowFailureDiagnostic({
      ...runPaths("run-handled"),
      journal: [
        agentEnd("run-handled", "call-a", "failed", { phase: "review", resultArtifact: "/tmp/a-result.json" }),
        agentEnd("run-handled", "call-b", "completed", { phase: "review" }),
      ],
      origin: "script",
      error: "validation rejected the successful review answer",
      target: { ref: "sequence" },
      artifacts: [
        { kind: "result", callId: "call-a", stage: "review", relativePath: "results/call-a/result.json" },
        { kind: "answer", callId: "call-b", stage: "review", relativePath: "answers/call-b-review.md" },
      ],
    });
    expect(diagnostic.evidencePath).toBe(".pi/locus-pi/runs/run-handled/runtime/artifacts/answers/call-b-review.md");
  });

  it("does not blame a successful answer for a runtime finalization failure", () => {
    const diagnostic = buildWorkflowFailureDiagnostic({
      projectRoot: "/repo",
      runDir: "/repo/run",
      journalPath: "/repo/run/runtime/journal.ndjson",
      origin: "runtime",
      error: "result persistence failed",
      journal: [{ runId: "run", ts: "t", kind: "agent_end", callId: "call-success", status: "completed" }],
      artifacts: [{ kind: "answer", callId: "call-success", relativePath: "answers/success.md" }],
    });
    expect(diagnostic).not.toHaveProperty("evidencePath");
    expect(diagnostic.repairRequest).not.toContain("success.md");
    expect(diagnostic.journalPath).toBe("run/runtime/journal.ndjson");
  });

  it("does not replace a missing last-call answer with an older answer in the same phase", () => {
    const diagnostic = buildWorkflowFailureDiagnostic({
      projectRoot: "/repo",
      runDir: "/repo/run",
      journalPath: "/repo/run/runtime/journal.ndjson",
      origin: "script",
      error: "answer rejected",
      journal: [{ runId: "run", ts: "t", kind: "agent_end", status: "completed", callId: "call-new", phase: "review" }],
      artifacts: [{ kind: "answer", callId: "call-old", stage: "review", relativePath: "answers/old.md" }],
    });
    expect(diagnostic).not.toHaveProperty("evidencePath");
  });

  it.each<[string, string, (string | undefined)?, (string | undefined)?]>([
    [
      "handled child inside the currently failing group",
      "await parallel([async () => { try { await agent('FAIL_HANDLED', { label: 'handled' }); } catch {} return 'handled'; }, async () => { await agent('OK_LATER', { label: 'later' }); throw new Error('branch configuration failed'); }]);",
    ],
    [
      "phase change after a completed answer",
      "phase('collect'); await agent('OK_COLLECT', { label: 'collect' }); phase('publish'); throw new Error('publish configuration failed');",
      undefined,
      "publish configuration failed",
    ],
    [
      "script rejection of a completed group aggregate",
      "await parallel([() => agent('OK_LEFT', { label: 'left' }), () => agent('OK_RIGHT', { label: 'right' })]); throw new Error('aggregate rejected');",
      undefined,
      "aggregate rejected",
    ],
    [
      "caught group followed by script rejection",
      "try { await parallel([() => agent('FAIL_OLD', { label: 'old-fail' })]); } catch {} await agent('OK_FINAL', { label: 'later-success' }); throw new Error('reject the later answer');",
      "later-success",
    ],
    [
      "one failed child in the current group",
      "await parallel([() => agent('FAIL_NEW', { label: 'new-fail' }), () => agent('OK_NEW', { label: 'new-success' })]);",
    ],
    [
      "ambiguous current group",
      "await parallel([() => agent('FAIL_LEFT', { label: 'left' }), () => agent('FAIL_RIGHT', { label: 'right' })]);",
    ],
    [
      "historical group followed by a different failing group",
      "try { await parallel([() => agent('FAIL_OLD', { label: 'old-fail' })]); } catch {} await parallel([() => agent('FAIL_NEW', { label: 'new-fail' }), () => agent('OK_NEW', { label: 'new-success' })]);",
    ],
    [
      "one nested failed child",
      "await parallel([() => parallel([() => agent('FAIL_NESTED', { label: 'nested-fail' })]), () => agent('OK_PEER', { label: 'peer' })]);",
    ],
    [
      "nested and direct failures remain ambiguous",
      "await parallel([() => parallel([() => agent('FAIL_NESTED', { label: 'nested-fail' })]), () => agent('FAIL_DIRECT', { label: 'direct-fail' })]);",
    ],
    [
      "successful retry does not compete with the current failed child",
      "await parallel([() => agent('RETRY_OK', { label: 'retry', attempts: 2 }), () => agent('FAIL_NEW', { label: 'new-fail' })]);",
    ],
  ])("binds only current causal evidence: %s", async (_name, body, expectedLabel, expectedError) => {
    const attempts = new Map<string, number>();
    let sessions = 0;
    await runTempScript(
      "wf-causal-group-",
      "group.workflow.mjs",
      `export default async ({ agent, parallel, phase }) => { ${body} };\n`,
      (options) => ({
        async run(request) {
          const key = request.task.match(/\b(?:FAIL|OK)_[A-Z]+\b|\bRETRY_OK\b/)?.[0];
          expect(key).toBeDefined();
          const count = (attempts.get(key!) ?? 0) + 1;
          attempts.set(key!, count);
          const failed = key!.startsWith("FAIL_") || (key === "RETRY_OK" && count === 1);
          const name = `child-${++sessions}`;
          mkdirSync(options.reportsDir!, { recursive: true });
          const tracePath = path.join(options.reportsDir!, `${name}.jsonl`);
          writeFileSync(tracePath, `${JSON.stringify({ type: "session", id: name })}\n`);
          return {
            status: failed ? ("failed" as const) : ("completed" as const),
            reason: failed ? "test child failed" : "test child completed",
            ...(failed ? { failureCause: "call-timeout" as const } : { text: key! }),
            diagnostics: [],
            lifecycleEntryIds: [],
            childTrace: { path: tracePath, format: "pi-session-jsonl" as const, childSessionId: name },
          };
        },
      }),
      (root, result) => {
        expect(result.ok).toBe(false);
        expect(result.error).toContain(
          expectedError ?? (expectedLabel === "later-success" ? "reject the later answer" : "parallel failed"),
        );
        const evidence = result.failureDiagnostic?.evidencePath;
        if (expectedLabel === undefined) {
          expect(evidence).toBeUndefined();
        } else {
          const owner = result.journal.find((line) => line.kind === "agent_end" && line.label === expectedLabel);
          expect(owner?.callId).toBeDefined();
          expect(owner?.status).toBe(expectedLabel === "later-success" ? "completed" : "failed");
          expect(evidence).toContain(owner!.callId);
          expect(existsSync(path.resolve(root, evidence!))).toBe(true);
        }
        const persisted = JSON.parse(readFileSync(result.resultPersistence.path, "utf8"));
        expect(persisted.failureDiagnostic).toEqual(result.failureDiagnostic);
      },
    );
  });

  it("leaves deliberate returned-outcome failures without a repair request", async () => {
    for (const testCase of [
      { name: "ok-false", expression: "{ ok: false, summary: 'Acceptance remains open' }" },
      { name: "blocked", expression: "{ status: 'blocked', summary: 'Owner decision required' }" },
    ]) {
      await runTempScript(
        `wf-semantic-${testCase.name}-`,
        "verdict.workflow.mjs",
        `export default () => (${testCase.expression});\n`,
        undefined,
        (root, result) => {
          expect(result.ok, testCase.name).toBe(false);
          expect(result.error, testCase.name).toBeUndefined();
          expect(result.failureDiagnostic, testCase.name).toBeUndefined();
          expect(readWorkflowRunSummary(root, result.runId).status, testCase.name).toBe("failed");
        },
      );
    }
  });

  it("preserves root stage and evidencePath after completed parallel branches with branch-local phase()", async () => {
    const source =
      "export default async function run({ agent, parallel, phase }) {\n" +
      "  phase('synthesize');\n" +
      "  await parallel([async () => { phase('branch-audit'); return agent('audit branch', { label: 'audit' }); }]);\n" +
      "  await agent('final synthesis', { label: 'synth' });\n  throw new Error('synthesis output rejected');\n}\n";
    await runTempScript(
      "wf-branch-phase-root-fail-",
      "branch-phase.workflow.mjs",
      source,
      okAnswerExecutor((task) => (task.includes("final synthesis") ? "synth-answer" : "audit-answer")),
      (root, result) => {
        expect(result.ok).toBe(false);
        expect(result.failureDiagnostic?.stage).toBe("synthesize");
        const evidencePath = result.failureDiagnostic?.evidencePath;
        expect(evidencePath).toBeDefined();
        expect(existsSync(path.resolve(root, evidencePath!))).toBe(true);
        expect(readFileSync(path.resolve(root, evidencePath!), "utf8")).toContain("synth-answer");
      },
    );
  });

  it("does not leak closed branch-local phase when root declared no phase, while preserving in-branch failure stage", async () => {
    const g = { groupId: "parallel-1", groupKind: "parallel" as const };
    const end = (runId: string, status: "completed" | "failed", f = 0): WorkflowJournalLine => ({
      ts: "t",
      runId,
      kind: "group_end",
      status,
      ...g,
      groupTotal: f + 1,
      groupCompleted: 1,
      groupFailed: f,
    });
    const unitDiagnostic = buildWorkflowFailureDiagnostic({
      ...runPaths("run-no-root-phase"),
      origin: "script",
      error: "root validation rejected",
      journal: [
        { ts: "t1", runId: "run-no-root-phase", kind: "group_start", ...g, groupTotal: 1 },
        { ts: "t2", runId: "run-no-root-phase", kind: "phase", phase: "branch-audit", ...g },
        end("run-no-root-phase", "completed"),
        agentEnd("run-no-root-phase", "call-root", "completed"),
      ],
      artifacts: [{ kind: "answer", callId: "call-root", relativePath: "answers/call-root.md" }],
    });
    expect(unitDiagnostic.stage).toBeUndefined();
    expect(unitDiagnostic.evidencePath).toBe(
      ".pi/locus-pi/runs/run-no-root-phase/runtime/artifacts/answers/call-root.md",
    );
    const phaseless = buildWorkflowFailureDiagnostic({
      ...runPaths("run-phaseless-err"),
      origin: "script",
      error: "parallel failed",
      unhandledGroupFailure: true,
      journal: [
        { ts: "t1", runId: "run-phaseless-err", kind: "group_start", ...g, groupTotal: 2 },
        { ts: "t2", runId: "run-phaseless-err", kind: "phase", phase: "passing-sibling", ...g },
        { ts: "t3", runId: "run-phaseless-err", kind: "error", message: "boom", ...g },
        end("run-phaseless-err", "failed", 1),
      ],
    });
    expect(phaseless.stage).toBeUndefined();

    await runTempScript(
      "wf-branch-phase-inner-fail-",
      "branch-fail.workflow.mjs",
      "export default async ({ agent, parallel, phase }) => { phase('outer'); await parallel([async () => { phase('branch-audit'); await agent('audit', { label: 'audit' }); throw new Error('branch audit rejected'); }]); };\n",
      okAnswerExecutor(() => "ok"),
      (_root, result) => {
        expect(result.ok).toBe(false);
        expect(result.failureDiagnostic?.stage).toBe("branch-audit");
      },
    );
  });
});
