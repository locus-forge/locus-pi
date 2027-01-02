import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  startWorkflowViewerServer,
  writeWorkflowRunSnapshotHtml,
  type LiveViewerServer,
} from "../../../../extensions/workflows/visualizer/index.js";
import { assistant, conversation, hostile, jsonl, roots, runFixture, simple } from "./fixtures.js";

const servers: LiveViewerServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  roots.cleanup();
});

function rawRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: opts.port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function openSse(opts: { port: number; path: string; cookie: string }) {
  const events: Array<{ event: string; data: string }> = [];
  let req: http.ClientRequest | undefined;
  const closed = new Promise<void>((resolve, reject) => {
    req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: "GET",
        path: opts.path,
        headers: { Host: `127.0.0.1:${opts.port}`, Cookie: opts.cookie },
      },
      (res) => {
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          for (let idx = buffer.indexOf("\n\n"); idx >= 0; idx = buffer.indexOf("\n\n")) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let event = "message";
            const data: string[] = [];
            for (const line of raw.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
            }
            if (data.length) events.push({ event, data: data.join("\n") });
          }
        });
        res.on("end", () => resolve());
        res.on("error", () => resolve());
      },
    );
    req.on("error", (err) => ((err as NodeJS.ErrnoException).code === "ECONNRESET" ? resolve() : reject(err)));
    req.end();
  });
  return { events, closed, abort: () => req?.destroy() };
}

async function authenticate(server: LiveViewerServer, url: string) {
  const parsed = new URL(url);
  const auth = await rawRequest({
    port: server.port,
    method: "POST",
    path: `${parsed.pathname}api/auth`,
    headers: { Host: `127.0.0.1:${server.port}`, Origin: server.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ capability: parsed.hash.slice(1) }),
  });
  expect(auth.status).toBe(200);
  const setCookie = auth.headers["set-cookie"]?.[0] ?? "";
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Strict");
  expect(setCookie).toContain("Path=/");
  return { cookie: setCookie.split(";")[0]!, pathname: parsed.pathname };
}

class SafeDomElement {
  children: SafeDomElement[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  clientWidth = 420;
  textContent = "";
  onclick?: () => void;
  constructor(readonly tag: string) {}
  setAttribute(key: string, value: string) {
    if (/^on|href|src/iu.test(key)) throw new Error(`Executable attribute forbidden: ${key}`);
    this.attrs[key] = value;
  }
  set innerHTML(_value: string) {
    throw new Error("innerHTML sink forbidden");
  }
  append(child: SafeDomElement) {
    this.children.push(child);
  }
  replaceChildren() {
    this.children = [];
  }
  remove() {}
  all(): SafeDomElement[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}

describe("capability-gated loopback workflow viewer HTTP+SSE server", () => {
  it("delivers a large verified answer on the first authorized page of its own attempt", async () => {
    const run = runFixture();
    const callId = "long";
    const request = "request".repeat(1800);
    const answer = "verified result".repeat(1600);
    const evidence = run.store.recordAgentEvidence({ callId, name: "review", text: answer, replayed: false });
    run.log("agent_start", { callId });
    run.end(callId, conversation(request) + jsonl(assistant("a", "u")), { answerArtifact: evidence.answer });
    run.settle();
    const server = await startWorkflowViewerServer({ mode: "historical" });
    servers.push(server);
    const url = server.activate({ ...run.input, runDir: run.runDir });
    const { cookie, pathname } = await authenticate(server, url);
    function get(route: string, authorized = true) {
      return rawRequest({
        port: server.port,
        path: pathname + route,
        headers: { Host: "127.0.0.1:" + server.port, ...(authorized ? { Cookie: cookie } : {}) },
      });
    }
    const route = "api/runs/root/calls/long/transcript";
    const denied = await get(route, false);
    expect(denied.status).toBe(401);
    expect(denied.body).not.toContain(answer);
    const state = await get("api/state");
    expect(state.body).not.toContain(answer);
    expect(state.body).not.toContain(request);
    const first = await get(route + "?limit=1");
    expect(JSON.parse(first.body)).toMatchObject({ items: [{ text: request }], resultText: answer, nextCursor: 1 });
    const second = await get(route + "?cursor=1");
    expect(JSON.parse(second.body)).not.toHaveProperty("resultText");
    expect((await get("api/runs/root/calls/other/transcript")).body).not.toContain(answer);
  });

  it("serves an evidence-free bootstrap shell, enforces Host/Origin/cookie gates, and streams SSE updates to settlement", async () => {
    const run = runFixture(
      'export default async function run({ agent }) { return agent("SECRET_PROMPT", { label: "review" }); }',
    );
    const server = await startWorkflowViewerServer({
      lookup: (r, c) =>
        r === run.input.runId && c === "call-0001"
          ? {
              contextTokens: 1200,
              contextWindow: 10000,
              contextPercent: 12,
              executedModel: "test/live",
              thinking: "high",
            }
          : undefined,
      debounceMs: 15,
      reconcileIntervalMs: 80,
    });
    servers.push(server);
    const host = `127.0.0.1:${server.port}`;

    // Pre-activation returns 404 even with valid Host.
    expect((await rawRequest({ port: server.port, path: "/runs/root/", headers: { Host: host } })).status).toBe(404);

    const url = server.activate({ projectRoot: run.input.projectRoot, runId: run.input.runId, runDir: run.runDir });
    const parsed = new URL(url);
    expect(parsed.hostname).toBe("127.0.0.1");
    expect(parsed.pathname).toBe("/runs/root/");
    expect(parsed.hash).toMatch(/^#cap_/u);

    // Fresh unauthenticated browser GET /runs/<runId>/ receives evidence-free bootstrap HTML only.
    const bootstrap = await rawRequest({ port: server.port, path: parsed.pathname, headers: { Host: host } });
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.headers["cache-control"]).toBe("no-store");
    expect(bootstrap.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(bootstrap.headers["content-security-policy"]).toContain("frame-src 'self'");
    expect(bootstrap.body).not.toContain("SECRET_PROMPT");
    expect(bootstrap.body).not.toContain('id="state"');

    // Wrong Host and cross-origin requests are rejected everywhere.
    for (const headers of [
      { Host: `localhost:${server.port}` },
      { Host: `evil.test:${server.port}` },
      { Host: host, Origin: "https://evil.example" },
    ]) {
      expect((await rawRequest({ port: server.port, path: parsed.pathname, headers })).status).toBe(403);
    }

    // Unauthenticated evidence endpoints return 401 with zero workflow evidence.
    for (const evidencePath of [
      "/api/state",
      "/runs/root/api/state",
      "/events",
      "/runs/root/events",
      "/api/runs/root/calls/call-0001/transcript",
      "/runs/root/api/runs/root/calls/call-0001/transcript",
      "/api/runs/root/calls/call-0001/pi.html",
      "/runs/root/api/runs/root/calls/call-0001/pi.html",
    ]) {
      const denied = await rawRequest({ port: server.port, path: evidencePath, headers: { Host: host } });
      expect(denied.status, evidencePath).toBe(401);
      expect(denied.body).not.toContain("SECRET_PROMPT");
    }

    // POST /api/auth rejects missing Origin and wrong capability token without setting a cookie.
    const noOrigin = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/runs/root/api/auth",
      headers: { Host: host, "Content-Type": "application/json" },
      body: JSON.stringify({ capability: parsed.hash.slice(1) }),
    });
    expect(noOrigin.status).toBe(403);
    const wrongCap = await rawRequest({
      port: server.port,
      method: "POST",
      path: "/runs/root/api/auth",
      headers: { Host: host, Origin: server.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ capability: "cap_wrong_token" }),
    });
    expect(wrongCap.status).toBe(403);
    expect(wrongCap.headers["set-cookie"]).toBeUndefined();

    // Exchange capability for run-scoped HttpOnly SameSite=Strict cookie and verify /api/state + SSE.
    const { cookie } = await authenticate(server, url);
    expect(cookie.startsWith(`locus_viewer_${server.port}_root=`)).toBe(true);
    run.log("agent_start", { callId: "call-0001" });
    run.live("call-0001", conversation("live message"));
    const stateRes = await rawRequest({
      port: server.port,
      path: "/runs/root/api/state",
      headers: { Host: host, Cookie: cookie },
    });
    expect(stateRes.status).toBe(200);
    expect(stateRes.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(stateRes.body).calls[0].attempts[0]).toMatchObject({
      executedModel: "test/live",
      thinking: "high",
      telemetry: { contextTokens: 1200, contextWindow: 10000, contextPercent: 12 },
    });

    const sse = openSse({ port: server.port, path: "/runs/root/events", cookie });
    await vi.waitFor(() => expect(sse.events.length).toBeGreaterThanOrEqual(1));
    run.end("call-0001", conversation("final transcript") + jsonl(assistant("a1", "u", "stop", 55)));
    server.notifyChange();
    await vi.waitFor(() =>
      expect(
        sse.events.some((e) => e.event === "state" && JSON.parse(e.data).calls[0].attempts[0].terminal === true),
      ).toBe(true),
    );
    const summary = "Final summary ".repeat(1500);
    run.settle("completed", { result: { decision: "revise", summary } });
    await server.finalize("completed");
    await sse.closed;
    expect(sse.events.at(-1)?.event).toBe("terminal");
    const terminalPayload = JSON.parse(sse.events.at(-1)!.data);
    expect(terminalPayload.status).toBe("completed");
    expect(terminalPayload.outcome).toMatchObject({ decision: "revise", text: summary });
    expect(terminalPayload.excerpts).toHaveLength(1);
    expect(terminalPayload.excerpts[0].items[0].text).toBe("final transcript");
  });

  it("disambiguates mixed-resume parent+child duplicate call-0001 transcripts and rejects unrelated or tampered runs", async () => {
    const parent =
      'export default async function run(dsl){await dsl.parallel([()=>dsl.invokeWorkflow({key:"a",child:"a"}),()=>dsl.invokeWorkflow({key:"b",child:"b"})]);}';
    const root = runFixture(parent);
    const { projectRoot, runId } = root.input;
    const location = { storageRootRunId: runId, kind: "child" } as const;
    const oldA = runFixture(simple, "old-a", projectRoot, location);
    const unrelated = runFixture(simple, "unrelated-run", projectRoot);
    const childLine = (r: typeof oldA, key: string, skip = false) =>
      `[workflow:child-${skip ? "skip" : "start"}] key="${key}" ${skip ? "sourceRunId" : "runId"}=${r.input.runId} childScriptSha256=${r.scriptIdentity.scriptSha256}`;

    oldA.log("agent_start", { callId: "call-0001", slotKey: "s" });
    oldA.end("call-0001", conversation("old-a turn 1") + jsonl(assistant("a1", "u")));
    oldA.settle("completed");
    unrelated.log("agent_start", { callId: "call-0001", slotKey: "s" });
    unrelated.end("call-0001", conversation("secret unrelated transcript"));
    unrelated.settle("completed");
    root.settle("completed");

    const resume = runFixture(parent, "resume-1", projectRoot, { ...location, kind: "attempt" });
    const newB = runFixture(simple, "new-b", projectRoot, location);
    newB.log("agent_start", { callId: "call-0001", slotKey: "s" });
    newB.live("call-0001", conversation("new-b live turn 1") + jsonl(assistant("b1", "u")));
    resume.log("log", { source: "runtime", message: childLine(oldA, "a", true) });
    resume.log("log", { source: "runtime", message: childLine(newB, "b") });

    const server = await startWorkflowViewerServer({ mode: "live" });
    servers.push(server);
    const url = server.activate({ projectRoot, runId: resume.input.runId, runDir: resume.runDir });
    const { cookie, pathname } = await authenticate(server, url);
    const req = (subPath: string) =>
      rawRequest({
        port: server.port,
        path: `${pathname}${subPath}`,
        headers: { Host: `127.0.0.1:${server.port}`, Cookie: cookie },
      });

    const page1 = await req("api/runs/old-a/calls/call-0001/transcript?cursor=0&limit=1");
    expect(page1.status).toBe(200);
    expect(JSON.parse(page1.body)).toMatchObject({
      status: "ready",
      items: [{ kind: "user", text: "old-a turn 1" }],
      nextCursor: 1,
    });
    const page2 = await req("api/runs/old-a/calls/call-0001/transcript?cursor=1&limit=1");
    expect(JSON.parse(page2.body)).toMatchObject({
      status: "ready",
      items: [{ kind: "assistant", text: "answer" }],
      nextCursor: null,
    });

    const newBPage = await req("api/runs/new-b/calls/call-0001/transcript?cursor=0&limit=40");
    expect(newBPage.status).toBe(200);
    expect(JSON.parse(newBPage.body).items[0]).toEqual({ kind: "user", text: "new-b live turn 1" });

    // Unrelated run, path traversal, invalid pagination, and tampered child snapshot are rejected.
    const foreign = await req("api/runs/unrelated-run/calls/call-0001/transcript");
    expect(foreign.status).toBe(403);
    expect(foreign.body).not.toContain("secret unrelated transcript");
    expect((await req("api/runs/..%2Fold-a/calls/call-0001/transcript")).status).toBe(403);
    for (const bad of ["cursor=-1&limit=10", "cursor=0&limit=0", "cursor=0&limit=101"]) {
      expect((await req(`api/runs/old-a/calls/call-0001/transcript?${bad}`)).status).toBe(400);
    }
    chmodSync(newB.scriptIdentity.snapshotPath, 0o600);
    writeFileSync(newB.scriptIdentity.snapshotPath, "tampered");
    expect((await req("api/runs/new-b/calls/call-0001/transcript")).status).toBe(403);
  });

  it("renders hostile payloads purely as inert text across live HTTP+SSE, transcript drawer, and finalized snapshot", async () => {
    const run = runFixture(
      `export default async function run({ agent }) { return agent(${JSON.stringify(hostile)}, { label: "review" }); }`,
    );
    run.log("agent_start", { callId: "call-0001", requestedModel: hostile });
    run.live("call-0001", conversation(hostile) + jsonl(assistant("a1", "u")));

    const server = await startWorkflowViewerServer({ mode: "live", debounceMs: 10 });
    servers.push(server);
    const url = server.activate({ projectRoot: run.input.projectRoot, runId: run.input.runId, runDir: run.runDir });
    const parsed = new URL(url);
    const bootstrap = await rawRequest({
      port: server.port,
      path: parsed.pathname,
      headers: { Host: `127.0.0.1:${server.port}` },
    });
    const ids = new Map<string, SafeDomElement>();
    for (const match of bootstrap.body.matchAll(/ id="([\w-]+)"/gu)) ids.set(match[1]!, new SafeDomElement(match[1]!));
    let cookieJar = "";
    const browserFetch = async (
      rel: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      const target = new URL(rel, `${server.origin}${parsed.pathname}`);
      const res = await rawRequest({
        port: server.port,
        method: init?.method ?? "GET",
        path: `${target.pathname}${target.search}`,
        headers: {
          Host: `127.0.0.1:${server.port}`,
          ...(init?.method === "POST" ? { Origin: server.origin } : {}),
          ...(cookieJar ? { Cookie: cookieJar } : {}),
          ...(init?.headers ?? {}),
        },
        ...(init?.body === undefined ? {} : { body: init.body }),
      });
      if (res.headers["set-cookie"]?.[0]) cookieJar = res.headers["set-cookie"][0].split(";")[0]!;
      return { ok: res.status >= 200 && res.status < 300, json: async () => JSON.parse(res.body) };
    };
    let liveStream: ReturnType<typeof openSse> | undefined;
    class BrowserEventSource {
      onmessage?: (e: { data: string }) => void;
      private readonly listeners = new Map<string, Array<(e: { data: string }) => void>>();
      private flush(): void {
        while (liveStream && liveStream.events.length > 0) {
          const next = liveStream.events.shift()!;
          for (const handler of this.listeners.get(next.event) ?? []) handler({ data: next.data });
          if (next.event === "message") this.onmessage?.({ data: next.data });
        }
      }
      constructor(rel: string) {
        const target = new URL(rel, `${server.origin}${parsed.pathname}`);
        liveStream = openSse({ port: server.port, path: `${target.pathname}${target.search}`, cookie: cookieJar });
        const pump = setInterval(() => this.flush(), 15);
        pump.unref?.();
        void liveStream.closed.finally(() => {
          this.flush();
          clearInterval(pump);
        });
      }
      addEventListener(name: string, fn: (e: { data: string }) => void) {
        this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
        this.flush();
      }
      close() {
        liveStream?.abort();
      }
    }

    await runInNewContext(bootstrap.body.match(/<script>([\s\S]*?)<\/script>/u)![1]!, {
      document: {
        getElementById: (id: string) => ids.get(id)!,
        addEventListener: vi.fn(),
        createElement: (tag: string) => new SafeDomElement(tag),
        createElementNS: (_ns: string, tag: string) => new SafeDomElement(tag),
      },
      fetch: browserFetch,
      history: { replaceState: vi.fn() },
      EventSource: BrowserEventSource,
      location: { hash: parsed.hash, pathname: parsed.pathname },
      setInterval: vi.fn(),
    });

    await vi.waitFor(() => expect(ids.get("map")!.children.length).toBeGreaterThan(0));
    ids.get("map")!.children.find((el) => el.dataset.kind === "agent")!.onclick!();
    await vi.waitFor(() =>
      expect(
        ids
          .get("body")!
          .all()
          .some((el) => el.textContent === hostile),
      ).toBe(true),
    );
    expect(
      ids
        .get("body")!
        .all()
        .some((el) => ["script", "img", "svg"].includes(el.tag)),
    ).toBe(false);

    run.log("error", { callId: "call-0001", message: hostile });
    run.settle("failed");
    const htmlPath = writeWorkflowRunSnapshotHtml({ ...run.input, settledStatus: "failed" });
    await server.finalize("failed");
    await vi.waitFor(() => expect(ids.get("status")!.textContent).toBe("Workflow failed"));
    expect(readFileSync(htmlPath, "utf8")).not.toMatch(/<\/script><script>|<img onerror|<svg onload/u);
    liveStream?.abort();
  });

  it("serves historical runs with terminal SSE completion and auto-closes after idle TTL", async () => {
    const run = runFixture();
    run.log("agent_start", { callId: "call-0001" });
    run.end("call-0001", conversation("historical hello"));
    const reason = "Workflow note ".repeat(2000);
    run.settle("completed", { result: { decision: "accept", reason } });

    const closed = vi.fn();
    const server = await startWorkflowViewerServer({ mode: "historical", idleTimeoutMs: 120, onClose: closed });
    servers.push(server);
    const url = server.activate({ projectRoot: run.input.projectRoot, runId: run.input.runId, runDir: run.runDir });
    const { cookie, pathname } = await authenticate(server, url);

    const initial = await rawRequest({
      port: server.port,
      path: pathname + "api/state",
      headers: { Host: `127.0.0.1:${server.port}`, Cookie: cookie },
    });
    expect(JSON.parse(initial.body).outcomeDeferred).toBe(true);
    expect(initial.body).not.toContain("Workflow note");
    const sse = openSse({ port: server.port, path: `${pathname}events`, cookie });
    await sse.closed;
    expect(sse.events).toHaveLength(1);
    expect(sse.events[0]!.event).toBe("terminal");
    expect(JSON.parse(sse.events[0]!.data).outcome).toMatchObject({ decision: "accept", reason });

    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce(), { timeout: 2000 });
    await expect(
      rawRequest({ port: server.port, path: pathname, headers: { Host: `127.0.0.1:${server.port}` } }),
    ).rejects.toThrow();
  });
});
