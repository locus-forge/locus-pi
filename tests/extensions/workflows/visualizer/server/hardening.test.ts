import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  startWorkflowViewerServer,
  type LiveViewerServer,
} from "../../../../../extensions/workflows/visualizer/index.js";
import { assistant, conversation, jsonl, roots, runFixture } from "../fixtures.js";

const servers: LiveViewerServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

async function authenticateIntoJar(server: LiveViewerServer, url: string, jar: Map<string, string>) {
  const parsed = new URL(url);
  const auth = await rawRequest({
    port: server.port,
    method: "POST",
    path: `${parsed.pathname}api/auth`,
    headers: { Host: `127.0.0.1:${server.port}`, Origin: server.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ capability: parsed.hash.slice(1) }),
  });
  expect(auth.status).toBe(200);
  const pair = auth.headers["set-cookie"]![0]!.split(";")[0]!;
  const eq = pair.indexOf("=");
  const name = pair.slice(0, eq);
  const value = pair.slice(eq + 1);
  jar.set(name, value);
  return { name, value, pair, pathname: parsed.pathname };
}

describe("workflow viewer server hardening (M-8a & L-5b)", () => {
  it("scopes auth cookies by loopback port so two servers for the same runId do not collide (M-8a)", async () => {
    const run = runFixture();
    const serverA = await startWorkflowViewerServer({ mode: "historical" });
    const serverB = await startWorkflowViewerServer({ mode: "historical" });
    servers.push(serverA, serverB);
    expect(serverA.port).not.toBe(serverB.port);

    const urlA = serverA.activate({ projectRoot: run.input.projectRoot, runId: run.input.runId, runDir: run.runDir });
    const urlB = serverB.activate({ projectRoot: run.input.projectRoot, runId: run.input.runId, runDir: run.runDir });

    // Simulate a browser's RFC 6265 §8.5 port-blind cookie jar for host 127.0.0.1.
    const sharedJar = new Map<string, string>();
    const authA = await authenticateIntoJar(serverA, urlA, sharedJar);
    const authB = await authenticateIntoJar(serverB, urlB, sharedJar);

    expect(authA.name).toBe(`locus_viewer_${serverA.port}_${run.input.runId}`);
    expect(authB.name).toBe(`locus_viewer_${serverB.port}_${run.input.runId}`);
    expect(sharedJar.size).toBe(2);

    const combinedCookie = [...sharedJar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const stateA = await rawRequest({
      port: serverA.port,
      path: `${authA.pathname}api/state`,
      headers: { Host: `127.0.0.1:${serverA.port}`, Cookie: combinedCookie },
    });
    const stateB = await rawRequest({
      port: serverB.port,
      path: `${authB.pathname}api/state`,
      headers: { Host: `127.0.0.1:${serverB.port}`, Cookie: combinedCookie },
    });
    expect(stateA.status).toBe(200);
    expect(stateB.status).toBe(200);
  });

  it("isolates throwing SSE client writes and prunes dead sockets so healthy clients still receive broadcasts (L-5b)", async () => {
    const run = runFixture();
    run.log("agent_start", { callId: "call-0001" });
    run.live("call-0001", conversation("initial turn"));

    const server = await startWorkflowViewerServer({ mode: "live", debounceMs: 10, reconcileIntervalMs: 5_000 });
    servers.push(server);
    const url = server.activate({ projectRoot: run.input.projectRoot, runId: run.input.runId, runDir: run.runDir });
    const jar = new Map<string, string>();
    const { pair: cookie, pathname } = await authenticateIntoJar(server, url, jar);

    const client1 = openSse({ port: server.port, path: `${pathname}events`, cookie });
    await vi.waitFor(() => expect(client1.events.length).toBeGreaterThanOrEqual(1));

    const client2 = openSse({ port: server.port, path: `${pathname}events`, cookie });
    await vi.waitFor(() => expect(client2.events.length).toBeGreaterThanOrEqual(1));

    let failedClient: http.ServerResponse | undefined;
    let failedClientWriteAttempts = 0;
    const originalWrite = http.ServerResponse.prototype.write;
    vi.spyOn(http.ServerResponse.prototype, "write").mockImplementation(function (
      this: http.ServerResponse,
      chunk: unknown,
      ...rest: unknown[]
    ) {
      if (typeof chunk === "string" && chunk.startsWith("event: state\n")) {
        if (failedClient === undefined) failedClient = this;
        if (this === failedClient) {
          failedClientWriteAttempts += 1;
          throw new Error("EPIPE: simulated dead SSE socket");
        }
      }
      return (originalWrite as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
    });

    // First state transition: client1 throws, client2 must still receive it, and client1 must be pruned.
    run.end("call-0001", conversation("done turn 1") + jsonl(assistant("a1", "u", "stop", 10)));
    server.notifyChange();
    await vi.waitFor(() =>
      expect(
        client2.events.some((e) => e.event === "state" && JSON.parse(e.data).calls[0]?.attempts[0]?.terminal === true),
      ).toBe(true),
    );
    expect(failedClientWriteAttempts).toBe(1);

    // Second state transition: pruned client1 is never written to again; client2 still receives updates.
    run.log("agent_start", { callId: "call-0002" });
    run.live("call-0002", conversation("turn 2"));
    server.notifyChange();
    await vi.waitFor(() =>
      expect(client2.events.some((e) => e.event === "state" && JSON.parse(e.data).calls.length >= 2)).toBe(true),
    );
    expect(failedClientWriteAttempts).toBe(1);

    client1.abort();
    client2.abort();
  });
});
