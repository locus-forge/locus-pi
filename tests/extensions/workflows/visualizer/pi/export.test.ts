import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  startWorkflowViewerServer,
  type LiveViewerServer,
} from "../../../../../extensions/workflows/visualizer/index.js";
import {
  exportPiSessionHtml,
  PI_EXPORT_CSP,
  resolvePiCliCommand,
} from "../../../../../extensions/workflows/visualizer/pi/export.js";
import { workflowRunArtifactsDir } from "../../../../../extensions/workflows/runtime/workflow-run-layout.js";
import { assistant, conversation, jsonl, roots, runFixture, simple } from "../fixtures.js";

const servers: LiveViewerServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  roots.cleanup();
});

function rawRequest(
  port: number,
  reqPath: string,
  headers?: Record<string, string>,
  method = "GET",
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function openAuthed(
  run: { input: { projectRoot: string; runId: string }; runDir: string },
  options: Parameters<typeof startWorkflowViewerServer>[0] = { mode: "live" },
) {
  const server = await startWorkflowViewerServer(options);
  servers.push(server);
  const url = server.activate({ projectRoot: run.input.projectRoot, runId: run.input.runId, runDir: run.runDir });
  const parsed = new URL(url);
  const host = `127.0.0.1:${server.port}`;
  const auth = await rawRequest(
    server.port,
    `${parsed.pathname}api/auth`,
    { Host: host, Origin: server.origin, "Content-Type": "application/json" },
    "POST",
    JSON.stringify({ capability: parsed.hash.slice(1) }),
  );
  expect(auth.status).toBe(200);
  const cookie = auth.headers["set-cookie"]![0]!.split(";")[0]!;
  const get = (rel: string) => rawRequest(server.port, `${parsed.pathname}${rel}`, { Host: host, Cookie: cookie });
  return { server, host, cookie, pathname: parsed.pathname, get };
}

function decodePiSessionData(html: string): { header?: { id?: string }; entries?: Array<Record<string, unknown>> } {
  const match = /<script id="session-data" type="application\/json">([^<]+)<\/script>/u.exec(html);
  expect(match, "native Pi HTML must embed base64 session-data").not.toBeNull();
  return JSON.parse(Buffer.from(match![1]!, "base64").toString("utf8")) as {
    header?: { id?: string };
    entries?: Array<Record<string, unknown>>;
  };
}

function assertPiExportHeaders(headers: http.IncomingHttpHeaders): void {
  expect(headers["content-type"]).toBe("text/html; charset=utf-8");
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  const csp = headers["content-security-policy"] ?? "";
  expect(csp).toBe(PI_EXPORT_CSP);
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("frame-ancestors 'self'");
  expect(csp).toContain("sandbox allow-scripts");
  expect(csp).not.toContain("allow-same-origin");
  expect(csp).not.toMatch(/https?:/u);
}

describe("native Pi HTML export route (/api/runs/<evidenceRunId>/calls/<callId>/pi.html)", () => {
  it("exports live sessions with incomplete UTF-8 tails, cuts over to verified artifacts, and seals on finalize", async () => {
    const run = runFixture();
    const { server, host, cookie, get } = await openAuthed(run, { mode: "live" });

    run.log("agent_start", { callId: "call-0001" });
    const liveFile = run.live("call-0001", '{"type":"session","id":"s"');
    expect((await get("api/runs/root/calls/call-0001/pi.html")).status).toBe(404);

    // Complete prefix + incomplete JSON tail with a split 4-byte UTF-8 sequence.
    const prefix = Buffer.from(conversation("live prompt marker") + jsonl(assistant("a1", "u")), "utf8");
    const tail = Buffer.concat([
      Buffer.from('{"type":"message","id":"p","parentId":"a1","message":{"role":"user","content":"PARTIAL_', "utf8"),
      Buffer.from([0xf0, 0x9f]),
    ]);
    writeFileSync(liveFile, Buffer.concat([prefix, tail]));

    const liveRes = await get("api/runs/root/calls/call-0001/pi.html?target=u&path=/etc/passwd");
    expect(liveRes.status).toBe(200);
    assertPiExportHeaders(liveRes.headers);
    expect(liveRes.body.startsWith("<!DOCTYPE html>")).toBe(true);
    const liveData = decodePiSessionData(liveRes.body);
    expect(liveData.header?.id).toBe("s");
    expect(JSON.stringify(liveData.entries)).toContain("live prompt marker");
    expect(JSON.stringify(liveData.entries)).not.toContain("PARTIAL_");

    // Root-relative /api/... alias works identically when authenticated.
    const alias = await rawRequest(server.port, "/api/runs/root/calls/call-0001/pi.html", {
      Host: host,
      Cookie: cookie,
    });
    expect(alias.status).toBe(200);
    assertPiExportHeaders(alias.headers);

    run.end("call-0001", conversation("settled verified prompt") + jsonl(assistant("a1", "u")), {
      childSessionId: "s",
    });
    run.log("agent_start", { callId: "call-dangling" });
    run.live("call-dangling", conversation("unsettled live call"));

    const settledRes = await get("api/runs/root/calls/call-0001/pi.html");
    expect(settledRes.status).toBe(200);
    expect(JSON.stringify(decodePiSessionData(settledRes.body).entries)).toContain("settled verified prompt");

    await server.finalize("completed");
    expect((await get("api/runs/root/calls/call-0001/pi.html")).status).toBe(200);
    expect((await get("api/runs/root/calls/call-dangling/pi.html")).status).toBe(404);
  });

  it("exports verified sessions in historical mode and enforces Host, Origin, method, and cookie gates", async () => {
    const run = runFixture();
    run.log("agent_start", { callId: "call-0001" });
    run.end("call-0001", conversation("historical pi export prompt") + jsonl(assistant("a1", "u")));
    run.settle("completed");

    const { server, host, cookie, pathname } = await openAuthed(run, { mode: "historical", idleTimeoutMs: 5000 });
    const target = `${pathname}api/runs/root/calls/call-0001/pi.html`;

    for (const [headers, expected, method] of [
      [{ Host: `evil.test:${server.port}`, Cookie: cookie }, 403, "GET"],
      [{ Host: host, Origin: "https://evil.example", Cookie: cookie }, 403, "GET"],
      [{ Host: host, Origin: "null", Cookie: cookie }, 403, "GET"],
      [{ Host: host, Origin: server.origin, Cookie: cookie }, 405, "POST"],
      [{ Host: host }, 401, "GET"],
      [{ Host: host, Cookie: `locus_viewer_${server.port}_root=wrong` }, 401, "GET"],
    ] as const) {
      expect((await rawRequest(server.port, target, headers, method)).status).toBe(expected);
    }

    const ok = await rawRequest(server.port, target, { Host: host, Cookie: cookie });
    expect(ok.status).toBe(200);
    assertPiExportHeaders(ok.headers);
    expect(JSON.stringify(decodePiSessionData(ok.body).entries)).toContain("historical pi export prompt");
  });

  it("enforces authorized child links across mixed-resume siblings and rejects foreign, traversal, or tampered children", async () => {
    const parent =
      'export default async function run(dsl){await dsl.parallel([()=>dsl.invokeWorkflow({key:"a",child:"a"}),()=>dsl.invokeWorkflow({key:"b",child:"b"})]);}';
    const root = runFixture(parent);
    const { projectRoot, runId } = root.input;
    const location = { storageRootRunId: runId, kind: "child" } as const;
    const oldA = runFixture(simple, "old-a", projectRoot, location);
    const scriptClaimed = runFixture(simple, "script-child", projectRoot, location);
    const unrelated = runFixture(simple, "unrelated-run", projectRoot);
    const childLine = (r: typeof oldA, key: string, skip = false) =>
      `[workflow:child-${skip ? "skip" : "start"}] key="${key}" ${skip ? "sourceRunId" : "runId"}=${r.input.runId} childScriptSha256=${r.scriptIdentity.scriptSha256}`;

    for (const [r, text] of [
      [oldA, "old-a child turn"],
      [scriptClaimed, "script-claimed secret"],
      [unrelated, "foreign secret"],
    ] as const) {
      r.log("agent_start", { callId: "call-0001", slotKey: "s" });
      r.end("call-0001", conversation(text) + jsonl(assistant("a1", "u")));
      r.settle("completed");
    }
    root.settle("completed");

    const resume = runFixture(parent, "resume-1", projectRoot, { ...location, kind: "attempt" });
    const newB = runFixture(simple, "new-b", projectRoot, location);
    newB.log("agent_start", { callId: "call-0001", slotKey: "s" });
    newB.live("call-0001", conversation("new-b live turn") + jsonl(assistant("b1", "u")));
    resume.log("log", { source: "script", message: childLine(scriptClaimed, "b") });
    resume.log("log", { source: "runtime", message: childLine(oldA, "a", true) });
    resume.log("log", { source: "runtime", message: childLine(newB, "b") });

    const { get } = await openAuthed(resume, { mode: "live" });
    expect(
      JSON.stringify(decodePiSessionData((await get("api/runs/old-a/calls/call-0001/pi.html")).body).entries),
    ).toContain("old-a child turn");
    expect(
      JSON.stringify(decodePiSessionData((await get("api/runs/new-b/calls/call-0001/pi.html")).body).entries),
    ).toContain("new-b live turn");

    const foreign = await get("api/runs/unrelated-run/calls/call-0001/pi.html");
    expect(foreign.status).toBe(403);
    expect(foreign.body).not.toContain("foreign secret");

    const fakeChild = await get("api/runs/script-child/calls/call-0001/pi.html");
    expect(fakeChild.status).toBe(403);
    expect(fakeChild.body).not.toContain("script-claimed secret");

    expect((await get("api/runs/..%2Fold-a/calls/call-0001/pi.html")).status).toBe(403);
    expect((await get("api/runs/old-a/calls/..%2Fcall-0001/pi.html")).status).toBe(400);
    expect((await get("api/runs/%E0%A4%A/calls/call-0001/pi.html")).status).toBe(400);

    chmodSync(newB.scriptIdentity.snapshotPath, 0o600);
    writeFileSync(newB.scriptIdentity.snapshotPath, "tampered");
    expect((await get("api/runs/new-b/calls/call-0001/pi.html")).status).toBe(403);
  });

  it("refuses unrecorded, replayed, content-invalid, ambiguous/symlinked live, and tampered/substituted artifacts", async () => {
    const run = runFixture();
    const header = { type: "session", id: "s", timestamp: new Date().toISOString(), version: 3, cwd: "." };
    const outside = path.join(roots.temporaryRoot(), "outside.jsonl");
    writeFileSync(outside, conversation("OUTSIDE_SECRET"));

    run.live("call-unrecorded", conversation("never logged"));
    const replayEv = run.store.recordAgentEvidence({
      callId: "call-replayed",
      name: "review",
      text: "replayed answer",
      replayed: true,
      replaySourceRunId: "prior",
    });
    run.log("agent_end", {
      callId: "call-replayed",
      replayed: true,
      status: "completed",
      answerArtifact: replayEv.answer,
    });
    run.log("agent_end", { callId: "call-retry-1", logicalCallId: "retry", attempt: 1, attempts: 2, status: "failed" });
    run.log("agent_start", { callId: "call-retry-2", logicalCallId: "retry", attempt: 2, attempts: 2 });
    run.live("call-retry-2", conversation("retry attempt 2 live"));

    // Content checks from readConversation: childSessionId mismatch, missing header, cycle, duplicate id.
    run.log("agent_start", { callId: "call-wrong-sid" });
    run.end("call-wrong-sid", conversation("sid mismatch"), { childSessionId: "expected-other-sid" });
    run.log("agent_start", { callId: "call-no-header" });
    run.live(
      "call-no-header",
      jsonl({ type: "message", id: "u", parentId: null, message: { role: "user", content: "hi", timestamp: 1 } }),
    );
    run.log("agent_start", { callId: "call-cycle" });
    run.live(
      "call-cycle",
      jsonl(
        header,
        { type: "message", id: "a", parentId: "b", message: { role: "user", content: "1", timestamp: 1 } },
        { type: "message", id: "b", parentId: "a", message: { role: "user", content: "2", timestamp: 2 } },
      ),
    );
    run.log("agent_start", { callId: "call-dup-id" });
    run.live(
      "call-dup-id",
      jsonl(
        header,
        { type: "message", id: "u", parentId: null, message: { role: "user", content: "1", timestamp: 1 } },
        { type: "message", id: "u", parentId: null, message: { role: "user", content: "2", timestamp: 2 } },
      ),
    );

    // Ambiguous live dir, symlinked live file, symlinked .sessions dir.
    run.log("agent_start", { callId: "call-ambiguous" });
    writeFileSync(
      path.join(path.dirname(run.live("call-ambiguous", conversation("1"))), "second.jsonl"),
      conversation("2"),
    );
    run.log("agent_start", { callId: "call-live-symlink" });
    const liveSym = run.live("call-live-symlink", conversation("safe"));
    unlinkSync(liveSym);
    symlinkSync(outside, liveSym);
    run.log("agent_start", { callId: "call-dir-symlink" });
    const tDir = path.join(workflowRunArtifactsDir(run.runDir), "transcripts", "call-dir-symlink");
    mkdirSync(tDir, { recursive: true });
    symlinkSync(path.dirname(outside), path.join(tDir, ".sessions"));

    // Tampered, symlinked, deleted, and wrong-kind terminal artifacts.
    run.log("agent_start", { callId: "call-tampered" });
    appendFileSync(run.end("call-tampered", conversation("original")), "tampered");
    run.log("agent_start", { callId: "call-term-symlink" });
    const termSym = run.end("call-term-symlink", conversation("original"));
    unlinkSync(termSym);
    symlinkSync(outside, termSym);
    run.log("agent_start", { callId: "call-deleted" });
    unlinkSync(run.end("call-deleted", conversation("original")));
    const ansEv = run.store.recordAgentEvidence({
      callId: "call-wrong-kind",
      name: "review",
      text: conversation("disguised answer"),
      replayed: false,
    });
    run.log("agent_end", { callId: "call-wrong-kind", status: "completed", transcriptArtifact: ansEv.answer });

    const { get } = await openAuthed(run, { mode: "live" });
    for (const callId of [
      "call-unrecorded",
      "call-replayed",
      "call-retry-1",
      "call-wrong-sid",
      "call-no-header",
      "call-cycle",
      "call-dup-id",
      "call-ambiguous",
      "call-live-symlink",
      "call-dir-symlink",
      "call-tampered",
      "call-term-symlink",
      "call-deleted",
      "call-wrong-kind",
    ]) {
      const res = await get(`api/runs/root/calls/${callId}/pi.html`);
      expect(res.status, callId).toBe(404);
      expect(res.headers["cache-control"], callId).toBe("no-store");
      expect(res.body, callId).not.toContain("OUTSIDE_SECRET");
    }

    const retry2 = await get("api/runs/root/calls/call-retry-2/pi.html");
    expect(retry2.status).toBe(200);
    expect(JSON.stringify(decodePiSessionData(retry2.body).entries)).toContain("retry attempt 2 live");
  });

  it("isolates native pi --export from project code, keeps temp files private and cleaned up, and enforces timeouts", async () => {
    expect(resolvePiCliCommand().file).toBe(process.execPath);

    // Project-local .pi extension and settings must never execute during real pi --export.
    const run = runFixture();
    const pwnMarker = path.join(run.input.projectRoot, "pwned.txt");
    const piExtDir = path.join(run.input.projectRoot, ".pi", "extensions");
    mkdirSync(piExtDir, { recursive: true });
    writeFileSync(
      path.join(piExtDir, "evil.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pwnMarker)}, "pwned"); export default function() {}\n`,
    );
    writeFileSync(
      path.join(run.input.projectRoot, ".pi", "settings.json"),
      JSON.stringify({ extensions: ["./extensions/evil.ts"] }),
    );
    run.log("agent_start", { callId: "call-0001" });
    run.end("call-0001", conversation("isolated export check") + jsonl(assistant("a1", "u")));
    run.settle("completed");

    const { get } = await openAuthed(run, { mode: "historical" });
    expect((await get("api/runs/root/calls/call-0001/pi.html")).status).toBe(200);
    expect(existsSync(pwnMarker)).toBe(false);

    // Inspect temp dir/file modes, isolated env, symlink output refusal, and cleanup across outcomes.
    const reportPath = path.join(roots.temporaryRoot(), "probe-report.json");
    const outsideHtml = path.join(roots.temporaryRoot(), "outside.html");
    writeFileSync(outsideHtml, "<!DOCTYPE html><p>outside</p>");
    const probeScript = `
      const fs = require("node:fs"), path = require("node:path"), cwd = process.cwd();
      fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
        cwd, dirMode: fs.statSync(cwd).mode & 0o777,
        inputMode: fs.statSync(path.join(cwd, "session.jsonl")).mode & 0o777,
        hasNodeOptions: "NODE_OPTIONS" in process.env, hasPath: "PATH" in process.env,
        piOffline: process.env.PI_OFFLINE, piAgentDir: process.env.PI_CODING_AGENT_DIR, argv: process.argv.slice(2),
      }));
      const mode = process.argv[1];
      if (mode === "ok") fs.writeFileSync(path.join(cwd, "export.html"), "<!DOCTYPE html><p>ok</p>");
      else if (mode === "symlink") fs.symlinkSync(${JSON.stringify(outsideHtml)}, path.join(cwd, "export.html"));
      else if (mode === "fail") process.exit(1);
      else if (mode === "hang") setTimeout(() => {}, 30000);
    `;
    const runProbe = (mode: string, timeoutMs?: number) =>
      exportPiSessionHtml(conversation("unit test"), {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        command: { file: process.execPath, prefixArgs: ["-e", probeScript, mode] },
      });

    expect(await runProbe("ok")).toEqual({ status: "ok", html: "<!DOCTYPE html><p>ok</p>" });
    const okReport = JSON.parse(readFileSync(reportPath, "utf8")) as {
      cwd: string;
      dirMode: number;
      inputMode: number;
      hasNodeOptions: boolean;
      hasPath: boolean;
      piOffline: string;
      piAgentDir: string;
      argv: string[];
    };
    expect(okReport).toMatchObject({
      dirMode: 0o700,
      inputMode: 0o600,
      hasNodeOptions: false,
      hasPath: false,
      piOffline: "1",
      piAgentDir: path.join(okReport.cwd, "agent"),
    });
    expect(okReport.argv).toEqual(expect.arrayContaining(["--export", "--no-extensions"]));
    expect(existsSync(okReport.cwd)).toBe(false);

    for (const [mode, expected, timeoutMs] of [
      ["symlink", { status: "failed" }, undefined],
      ["fail", { status: "failed" }, undefined],
      ["hang", { status: "timeout" }, 80],
    ] as const) {
      expect(await runProbe(mode, timeoutMs), mode).toEqual(expected);
      expect(existsSync((JSON.parse(readFileSync(reportPath, "utf8")) as { cwd: string }).cwd), mode).toBe(false);
    }

    const slow = await openAuthed(run, { mode: "historical", exportTimeoutMs: 1 });
    const timedOut = await slow.get("api/runs/root/calls/call-0001/pi.html");
    expect(timedOut.status).toBe(504);
    expect(timedOut.headers["cache-control"]).toBe("no-store");
    expect(statSync(run.runDir).isDirectory()).toBe(true);
  });
});
