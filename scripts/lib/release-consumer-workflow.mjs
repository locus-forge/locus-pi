import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const CONSUMER_SMOKE_WORKFLOW_NAME = "consumer-smoke";
export const CONSUMER_SMOKE_WORKFLOW_RELATIVE_PATH = ".locus-pi/workflows/consumer-smoke/consumer-smoke.workflow.mjs";
export const CONSUMER_SMOKE_PROVIDER = "local-workflow-stub";
export const CONSUMER_SMOKE_MODEL = "local-workflow-model";
export const CONSUMER_SMOKE_INPUT = "consumer-e2e-topic";

export const CONSUMER_SMOKE_WORKFLOW_SOURCE = `export const meta = {
  name: "${CONSUMER_SMOKE_WORKFLOW_NAME}",
  profile: "standard",
  description: "Deterministic consumer user-scenario smoke workflow.",
};
export default async function runWorkflow(dsl, input) {
  const topic = typeof input === "string" && input.trim() ? input.trim() : "consumer smoke";
  dsl.phase("draft");
  dsl.log(\`Starting consumer smoke for \${topic}\`);
  const draft = await dsl.agent(\`CONSUMER_SMOKE_STEP=draft [[topic:\${topic}]]\\nProduce one concise summary line.\`, { label: "draft", workspaceMode: "project" });
  dsl.phase("review");
  const review = await dsl.agent(\`CONSUMER_SMOKE_STEP=review [[draft:\${draft}]]\\nReturn one concise verdict line.\`, { label: "review", workspaceMode: "project" });
  return { topic, ok: true, draft, review };
}
`;

/** @param {unknown} messages @returns {string} */
function extractLastUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (!entry || typeof entry !== "object" || entry.role !== "user") continue;
    if (typeof entry.content === "string") return entry.content;
    if (Array.isArray(entry.content)) {
      return entry.content
        .map((/** @type {unknown} */ p) =>
          p && typeof p === "object" && "text" in p && typeof p.text === "string" ? p.text : "",
        )
        .join("\n");
    }
  }
  return "";
}

/** @param {string} userText @returns {string} */
export function defaultConsumerWorkflowReply(userText) {
  if (userText.includes("CONSUMER_SMOKE_STEP=draft")) {
    const topic = /\[\[topic:([^\]]+)\]\]/u.exec(userText)?.[1]?.trim() || CONSUMER_SMOKE_INPUT;
    return `Draft summary for ${topic}: deterministic consumer plan ready.`;
  }
  if (userText.includes("CONSUMER_SMOKE_STEP=review")) {
    const draft = /\[\[draft:([^\]]+)\]\]/u.exec(userText)?.[1]?.trim() || "missing-draft";
    return `Review verdict: approved (${draft})`;
  }
  throw new Error(`Unexpected prompt sent to consumer workflow stub: ${userText.slice(0, 160)}`);
}

/** @param {import("node:http").ServerResponse} response @param {number} status @param {unknown} body */
function sendJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/** @param {{ respond?: (userText: string, payload: Record<string, unknown>) => string, model?: string }} [options] */
export async function startLocalWorkflowStubServer(options = {}) {
  const respond = options.respond ?? defaultConsumerWorkflowReply;
  const fallbackModel = options.model ?? CONSUMER_SMOKE_MODEL;
  /** @type {{ method: string | undefined, url: string | undefined, model: string, stream: boolean, userText: string, reply: string, body: string }[]} */
  const requests = [];
  let seq = 0;

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      return sendJson(res, 404, { error: { message: `Unsupported route: ${req.method} ${req.url}` } });
    }
    /** @type {Record<string, unknown>} */
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return sendJson(res, 400, { error: { message: "Invalid JSON request body" } });
    }
    const model = typeof payload.model === "string" ? payload.model : fallbackModel;
    const stream = payload.stream !== false;
    const userText = extractLastUserText(payload.messages);
    let reply;
    try {
      reply = respond(userText, payload);
    } catch (error) {
      return sendJson(res, 400, { error: { message: error instanceof Error ? error.message : String(error) } });
    }
    requests.push({ method: req.method, url: req.url, model, stream, userText, reply, body });
    const id = `local-workflow-completion-${++seq}`;
    const usage = { prompt_tokens: 16, completion_tokens: 12, total_tokens: 28 };
    if (!stream) {
      const choice = { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" };
      return sendJson(res, 200, { id, object: "chat.completion", created: 1, model, choices: [choice], usage });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id, object: "chat.completion.chunk", created: 1, model };
    const c1 = { ...base, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] };
    const c2 = { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage };
    res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const address = server.address();
  assert(address && typeof address !== "string", "Loopback stub server did not bind a TCP port");
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** @param {string} stdout */
export function parseWorkflowRunReceipts(stdout) {
  /** @type {Record<string, unknown>[]} */
  const receipts = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    /** @type {Record<string, unknown>} */
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = /** @type {Record<string, unknown> | undefined} */ (event.message);
    if (event.type === "message_end" && msg?.role === "custom" && msg.customType === "locus-workflow-run") {
      if (msg.details && typeof msg.details === "object")
        receipts.push(/** @type {Record<string, unknown>} */ (msg.details));
    }
  }
  return {
    start: receipts.find((e) => e.eventKind === "workflow_start") ?? null,
    end: [...receipts].reverse().find((e) => e.eventKind === "workflow_end") ?? null,
    rejected: receipts.find((e) => e.eventKind === "workflow_rejected") ?? null,
    receipts,
  };
}

/** @param {string} filePath */
function readNdjson(filePath) {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => /** @type {Record<string, unknown>} */ (JSON.parse(line)));
}

/** @param {string} filePath @param {string} label */
function readJsonFile(filePath, label) {
  assert(existsSync(filePath), `Missing ${label}: ${filePath}`);
  return /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(filePath, "utf8")));
}

/** @param {{ runId: string, runDir: string, journalPath: string, resultPath: string, viewerHtmlPath: string, expectedResult: Record<string, unknown>, expectedLabels: string[], expectedReplayed: boolean, expectedSourceRunId?: string, expectedExecutedModel?: string }} o */
export function verifyWorkflowRunArtifacts(o) {
  assert(existsSync(o.journalPath), `Missing workflow journal: ${o.journalPath}`);
  const journalLines = readNdjson(o.journalPath);
  assert.equal(journalLines.filter((line) => line.kind === "error").length, 0, "Journal contains error entries");
  const agentEnds = journalLines.filter((line) => line.kind === "agent_end");
  assert.equal(agentEnds.length, o.expectedLabels.length, `Expected ${o.expectedLabels.length} agent_end entries`);
  for (const [index, label] of o.expectedLabels.entries()) {
    const entry = agentEnds[index];
    assert(entry && entry.label === label, `Unexpected agent_end label at index ${index}`);
    assert.equal(entry.status, "completed", `Agent ${label} did not complete`);
    assert.equal(typeof entry.callId, "string", `Agent ${label} missing callId`);
    assert.equal(Boolean(entry.replayed), o.expectedReplayed, `Agent ${label} replay flag mismatch`);
    if (!o.expectedReplayed) {
      assert.equal(typeof entry.childSessionId, "string", `Fresh agent ${label} missing childSessionId`);
      if (o.expectedExecutedModel) assert.equal(entry.executedModel, o.expectedExecutedModel);
    }
  }
  const phases = new Set(journalLines.filter((line) => line.kind === "phase").map((line) => line.phase));
  for (const label of o.expectedLabels) assert(phases.has(label), `Journal missing phase ${label}`);

  const env = readJsonFile(o.resultPath, "workflow result envelope");
  assert.equal(env.ok, true, `result.json ok must be true: ${JSON.stringify(env)}`);
  assert.equal(env.runId, o.runId, "result.json runId mismatch");
  assert.deepEqual(env.result, o.expectedResult, "result.json value mismatch");
  const replay = /** @type {Record<string, unknown> | undefined} */ (env.replay);
  assert(replay && typeof replay === "object", "result.json missing replay envelope");
  assert.equal(replay.recorded, true, "replay envelope must confirm recorded=true");
  assert.equal(replay.replayed, o.expectedReplayed, "replay envelope replayed flag mismatch");
  assert.equal(replay.replayedCalls, o.expectedReplayed ? o.expectedLabels.length : 0, "replayedCalls mismatch");
  assert.equal(replay.freshCalls, o.expectedReplayed ? 0 : o.expectedLabels.length, "freshCalls mismatch");
  if (o.expectedReplayed && o.expectedSourceRunId) assert.equal(replay.sourceRunId, o.expectedSourceRunId);

  const replayPath = path.join(o.runDir, "runtime", "replay.ndjson");
  assert(existsSync(replayPath), `Missing replay log: ${replayPath}`);
  const recordedCount = readNdjson(replayPath).filter((e) => e.kind === "agent" && e.ok === true).length;
  assert.equal(recordedCount, o.expectedLabels.length, "Replay log missing successful agent entries");

  const artifactsDir = path.join(o.runDir, "runtime", "artifacts");
  const idx = readJsonFile(path.join(artifactsDir, "index.json"), "artifact index");
  assert.equal(idx.runId, o.runId, "Artifact index runId mismatch");
  const artifacts = /** @type {Record<string, unknown>[]} */ (Array.isArray(idx.artifacts) ? idx.artifacts : []);
  const answerArtifacts = artifacts.filter((e) => e.kind === "answer");
  const transcriptArtifacts = artifacts.filter((e) => e.kind === "transcript");
  assert.equal(answerArtifacts.length, o.expectedLabels.length, "Artifact index missing answer artifacts");
  if (!o.expectedReplayed) {
    assert.equal(transcriptArtifacts.length, o.expectedLabels.length, "Artifact index missing child transcripts");
    for (const rec of transcriptArtifacts) {
      const file = path.join(artifactsDir, String(rec.relativePath ?? ""));
      assert(existsSync(file), `Missing child session trace file: ${file}`);
      const bytes = readFileSync(file);
      assert.equal(bytes.byteLength, rec.size, `Transcript byte size mismatch: ${file}`);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), rec.sha256, "Transcript SHA-256 mismatch");
      const hdr = /** @type {Record<string, unknown>} */ (JSON.parse(bytes.toString("utf8").split("\n", 1)[0] ?? ""));
      assert.equal(hdr.type, "session", `Invalid child session trace header: ${file}`);
      assert.equal(hdr.id, rec.childSessionId, "Child session id mismatch in trace header");
    }
  }

  assert(existsSync(o.viewerHtmlPath), `Missing visualizer HTML snapshot: ${o.viewerHtmlPath}`);
  const html = readFileSync(o.viewerHtmlPath, "utf8");
  assert.match(html.trimStart(), /^<!doctype html>/iu, `Snapshot HTML missing DOCTYPE: ${o.viewerHtmlPath}`);
  assert(html.includes("<html") && html.includes("</html>"), `Snapshot HTML incomplete: ${o.viewerHtmlPath}`);
  assert(!html.includes("Workflow snapshot unavailable"), `Snapshot HTML degraded: ${o.viewerHtmlPath}`);
  assert(html.includes(o.runId) && html.includes(CONSUMER_SMOKE_WORKFLOW_NAME), "Snapshot HTML missing run identity");
  for (const label of o.expectedLabels) assert(html.includes(label), `Snapshot HTML missing label ${label}`);
  assert(html.includes(o.expectedReplayed ? "replayed" : "completed"), "Snapshot HTML missing status marker");
  return {
    runId: o.runId,
    runDir: o.runDir,
    journalLines: journalLines.length,
    agentEnds: agentEnds.length,
    replay,
    answerArtifacts: answerArtifacts.length,
    transcriptArtifacts: transcriptArtifacts.length,
    viewerHtmlPath: o.viewerHtmlPath,
    viewerHtmlBytes: Buffer.byteLength(html, "utf8"),
  };
}

/** @param {{ piBin: string, cwd: string, env: NodeJS.ProcessEnv, command: string, evidencePrefix: string, label: string, requireStart?: boolean }} opts */
async function executeWorkflowCommand(opts) {
  const piArgs = `--provider ${CONSUMER_SMOKE_PROVIDER} --model ${CONSUMER_SMOKE_MODEL} --mode json -p --no-session --approve`;
  /** @type {{ stdout: string, stderr: string, timedOut: boolean, exitCode: number | null, signal: string | null, error: string | null }} */
  const output = await new Promise((resolve) => {
    const child = spawn(process.execPath, [opts.piBin, ...piArgs.split(" "), opts.command], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "",
      timedOut = false;
    const timer = setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), 60_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    /** @param {{ exitCode: number | null, signal: string | null, error: string | null }} done */
    const finish = (done) => {
      clearTimeout(timer);
      writeFileSync(opts.evidencePrefix + ".stdout", stdout);
      writeFileSync(opts.evidencePrefix + ".stderr", stderr);
      writeFileSync(opts.evidencePrefix + ".json", JSON.stringify({ timedOut, ...done }, null, 2) + "\n");
      resolve({ stdout, stderr, timedOut, ...done });
    };
    child.once("error", (error) => finish({ exitCode: null, signal: null, error: error.message }));
    child.once("close", (code, signal) => finish({ exitCode: code, signal, error: null }));
  });
  assert.equal(output.error, null, `${opts.label} spawn error: ${output.error}`);
  assert.equal(output.timedOut, false, `${opts.label} timed out`);
  assert.equal(output.exitCode, 0, `${opts.label} failed (stderr: ${output.stderr})`);
  const receipts = parseWorkflowRunReceipts(output.stdout);
  assert.equal(receipts.rejected, null, `${opts.label} rejected: ${JSON.stringify(receipts.rejected)}`);
  if (opts.requireStart) assert(receipts.start, `${opts.label} missing workflow_start receipt`);
  assert(receipts.end, `${opts.label} missing workflow_end receipt`);
  assert.equal(receipts.end.workflowStatus, "completed", `${opts.label} failed: ${JSON.stringify(receipts.end)}`);
  assert.equal(receipts.end.resultPersisted, true, `${opts.label} result was not persisted`);
  return receipts.end;
}

/** @param {string} consumerRoot @param {string} scenarioRoot @param {string} agentDir @param {NodeJS.ProcessEnv} env @param {string[]} args */
function runInstalledWorkflowToolsProbe(consumerRoot, scenarioRoot, agentDir, env, args) {
  const probePath = path.join(consumerRoot, "workflow-tools-probe.mjs");
  const piRoot = path.join(consumerRoot, "node_modules/@earendil-works/pi-coding-agent");
  const sdkEntry = JSON.parse(readFileSync(path.join(piRoot, "package.json"), "utf8")).exports["."].import;
  const sdkUrl = pathToFileURL(path.join(piRoot, sdkEntry)).href;
  const wf = JSON.stringify(CONSUMER_SMOKE_WORKFLOW_NAME);
  writeFileSync(
    probePath,
    `import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { DefaultResourceLoader, SettingsManager } from ${JSON.stringify(sdkUrl)};
const [mode, pkgRoot, cwd, agentDir, arg] = process.argv.slice(2);
const sm = SettingsManager.inMemory({ packages: [{ source: pkgRoot, extensions: ["extensions/workflows/index.ts"], skills: [] }] });
const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: sm });
await loader.reload();
const loaded = loader.getExtensions();
assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
const ctx = { cwd, session: { projectRoot: cwd, workingDirectory: cwd }, hasUI: false, mode: "print" };
const run = (n, p) => loaded.extensions[0].tools.get(n).definition.execute(n, p, undefined, undefined, ctx);
if (mode === "pre-run") {
  const chk = await run("workflow_check_source", { path: arg, mode: "orchestration-only" });
  assert(chk.isError !== true && chk.details?.errorCount === 0 && chk.details?.warningCount === 0, JSON.stringify(chk));
  const pre = await run("workflow_view", { mode: "source", target: ${wf} });
  assert.notEqual(pre.isError, true, JSON.stringify(pre));
  const html = readFileSync(pre.details.htmlPath, "utf8");
  assert(/^<!doctype html>/iu.test(html.trimStart()) && html.includes(${wf}) && html.includes("draft") && html.includes("review"));
  console.log(JSON.stringify({ checkPath: chk.details.path, sha256: chk.details.sha256, previewPath: pre.details.htmlPath }));
} else {
  const snap = await run("workflow_view", { mode: "snapshot", runId: arg });
  assert(snap.isError !== true && existsSync(snap.details?.htmlPath), JSON.stringify(snap));
  console.log(JSON.stringify({ htmlPath: snap.details.htmlPath, runId: snap.details.runId }));
}
`,
  );
  const stdout = execFileSync(process.execPath, [probePath, ...args], {
    cwd: scenarioRoot,
    env: { ...env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
  });
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
}

/**
 * End-to-end installed consumer user-scenario verification (save -> check -> run -> artifacts + HTML -> resume replay).
 * @param {string} consumerRoot @param {NodeJS.ProcessEnv} env @param {string} graph @param {string} evidenceDirectory @param {string} packageName
 */
export async function verifyConsumerWorkflowScenario(consumerRoot, env, graph, evidenceDirectory, packageName) {
  mkdirSync(evidenceDirectory, { recursive: true });
  const canonicalConsumerRoot = realpathSync(consumerRoot);
  const packageRoot = path.join(canonicalConsumerRoot, "node_modules", ...packageName.split("/"));
  const piRoot = path.join(canonicalConsumerRoot, "node_modules/@earendil-works/pi-coding-agent");
  const piBin = path.join(piRoot, JSON.parse(readFileSync(path.join(piRoot, "package.json"), "utf8")).bin.pi);
  const scenarioRoot = path.join(canonicalConsumerRoot, "workflow-scenario");
  const agentDir = path.join(canonicalConsumerRoot, "workflow-agent");
  const workflowFile = path.join(scenarioRoot, CONSUMER_SMOKE_WORKFLOW_RELATIVE_PATH);
  for (const dir of [path.join(scenarioRoot, ".pi"), path.dirname(workflowFile), agentDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(scenarioRoot, ".pi/settings.json"), JSON.stringify({ packages: [packageRoot] }, null, 2));
  writeFileSync(workflowFile, CONSUMER_SMOKE_WORKFLOW_SOURCE, "utf8");

  const stub = await startLocalWorkflowStubServer();
  try {
    const provider = {
      baseUrl: stub.baseUrl,
      api: "openai-completions",
      apiKey: "local-fixture-only",
      models: [
        {
          id: CONSUMER_SMOKE_MODEL,
          name: "Local stub",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16384,
          maxTokens: 256,
        },
      ],
    };
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({ providers: { [CONSUMER_SMOKE_PROVIDER]: provider } }),
    );
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: CONSUMER_SMOKE_PROVIDER, defaultModel: CONSUMER_SMOKE_MODEL }),
    );
    const probe = (/** @type {string[]} */ args) =>
      runInstalledWorkflowToolsProbe(canonicalConsumerRoot, scenarioRoot, agentDir, env, args);
    const preRun = probe(["pre-run", packageRoot, scenarioRoot, agentDir, CONSUMER_SMOKE_WORKFLOW_RELATIVE_PATH]);
    const scenarioEnv = { ...env, PI_CODING_AGENT_DIR: agentDir };
    const draft = defaultConsumerWorkflowReply(`CONSUMER_SMOKE_STEP=draft [[topic:${CONSUMER_SMOKE_INPUT}]]`);
    const review = defaultConsumerWorkflowReply(`CONSUMER_SMOKE_STEP=review [[draft:${draft}]]`);
    const expectedResult = { topic: CONSUMER_SMOKE_INPUT, ok: true, draft, review };
    /** @param {Record<string, unknown>} end @param {string} viewerHtmlPath @param {boolean} replayed @param {string} [sourceRunId] */
    const checkArtifacts = (end, viewerHtmlPath, replayed, sourceRunId) =>
      verifyWorkflowRunArtifacts({
        runId: String(end.runId),
        runDir: String(end.runDir),
        journalPath: String(end.journalPath),
        resultPath: String(end.resultPath),
        viewerHtmlPath,
        expectedResult,
        expectedLabels: ["draft", "review"],
        expectedReplayed: replayed,
        ...(sourceRunId
          ? { expectedSourceRunId: sourceRunId }
          : { expectedExecutedModel: `${CONSUMER_SMOKE_PROVIDER}/${CONSUMER_SMOKE_MODEL}` }),
      });
    const runCmd = (/** @type {string} */ command, /** @type {string} */ suffix, requireStart = false) =>
      executeWorkflowCommand({
        piBin,
        cwd: scenarioRoot,
        env: scenarioEnv,
        command,
        evidencePrefix: path.join(evidenceDirectory, `${graph}-${suffix}`),
        label: `${graph}/${suffix}`,
        requireStart,
      });

    const freshEnd = await runCmd(
      `/workflows run ${CONSUMER_SMOKE_WORKFLOW_NAME} -- ${CONSUMER_SMOKE_INPUT}`,
      "workflow-run",
      true,
    );
    assert.equal(stub.requests.length, 2, `Expected 2 stub calls for fresh run, got ${stub.requests.length}`);
    const firstRunId = String(freshEnd.runId);
    const snap = probe(["snapshot", packageRoot, scenarioRoot, agentDir, firstRunId]);
    const freshRun = checkArtifacts(freshEnd, String(snap.htmlPath ?? freshEnd.viewerHtmlPath ?? ""), false);

    const requestsBeforeResume = stub.requests.length;
    const resumeEnd = await runCmd(
      `/workflows run ${CONSUMER_SMOKE_WORKFLOW_NAME} --resume ${firstRunId} -- ${CONSUMER_SMOKE_INPUT}`,
      "workflow-resume",
    );
    assert.equal(stub.requests.length, requestsBeforeResume, "Resume replay must not re-query stub model");
    const resumeRunId = String(resumeEnd.runId);
    const resumeRunDir = String(resumeEnd.runDir);
    assert.notEqual(resumeRunId, firstRunId, "Resume attempt must create a distinct attempt runId");
    assert(
      resumeRunDir.includes(`${path.sep}attempts${path.sep}${resumeRunId}`),
      `Unexpected resume dir: ${resumeRunDir}`,
    );
    const resumeHtml = String(resumeEnd.viewerHtmlPath ?? path.join(resumeRunDir, "runtime", "index.html"));
    const resumeRun = checkArtifacts(resumeEnd, resumeHtml, true, firstRunId);
    console.log(
      `Verified consumer workflow scenario (${graph}): fresh ${firstRunId} (${requestsBeforeResume} calls) -> resumed ${resumeRunId} (0 new calls)`,
    );
    return {
      workflowName: CONSUMER_SMOKE_WORKFLOW_NAME,
      sourceCheck: { path: preRun.checkPath, sha256: preRun.sha256, mode: "orchestration-only" },
      sourcePreviewHtmlPath: preRun.previewPath,
      freshRun: { ...freshRun, stubRequests: requestsBeforeResume },
      resumeRun: { ...resumeRun, newStubRequests: stub.requests.length - requestsBeforeResume },
    };
  } finally {
    await stub.close();
  }
}
