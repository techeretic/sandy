// `sandy mcp --http` (decision #13): Sandy's MCP server over Streamable HTTP —
// loopback only, Host + Origin checks, optional token, every request audited,
// same sandbox check as stdio. Reached here with Sandy's own browser-safe client.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { SandyMcpClient, createHttpTransport, NetworkGuard } from "../src/client.js";
import { startSandyMcpHttpServer, type SandyMcpHttpStartOptions } from "../src/plugin/mcp-server.js";
import { SandyMcpHttpServer, parseHttpAddress } from "../src/plugin/mcp-http.js";
import { InMemoryAuditLogger, SandboxViolationError } from "../src/index.js";
import { runCli } from "../src/cli.js";
import { makeInMemoryServer, instantRetry, type TestServer } from "./helpers/mcp.js";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
afterAll(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function writeConfig(runtime = "custom"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sandy-mcp-http-"));
  dirs.push(dir);
  const manifest = { servers: [{ name: "crm", transport: "stdio", command: ["true"], version: "1.0.0", capabilities: ["read_deals"], allowed_tools: ["read_deals"] }] };
  const main = {
    mode: "plugin",
    llm: { provider: "host" },
    sandbox: { runtime, allowed_paths: [dir], allowed_network: [], max_memory_mb: 512, max_cpu_percent: 25 },
    mcp_servers: "./mcp-servers.json",
    report_output_dir: "./reports",
    policy: { confirmation_required: ["delete", "overwrite"], undo_depth: 5, dry_run_default: false, audit_payload_logging: false, ignore_patterns: [] },
  };
  await writeFile(path.join(dir, "mcp-servers.json"), JSON.stringify(manifest));
  const cfg = path.join(dir, "sandy.json");
  await writeFile(cfg, JSON.stringify(main));
  return cfg;
}

async function serve(options: Partial<SandyMcpHttpStartOptions> = {}, detected: "docker" | "none" = "docker") {
  const crm: TestServer = await makeInMemoryServer("crm", [{ name: "read_deals" }]);
  const served = await startSandyMcpHttpServer(await writeConfig(detected === "none" ? "docker" : "custom"), {
    host: "127.0.0.1",
    port: 0,
    ...options,
    plugin: {
      transportFactory: () => crm.transport,
      detection: () => ({ runtime: detected, evidence: ["test"] }),
    },
  });
  cleanups.push(async () => {
    await served.close();
    await crm.close();
  });
  return { served, audit: served.audit, url: served.http.url, port: served.http.port };
}

function clientFor(url: string, port: number, headers?: Record<string, string>) {
  const c = new SandyMcpClient({
    server: { name: "sandy", allowedTools: ["sandy.status"] },
    transport: () => createHttpTransport({ url, guard: new NetworkGuard([`127.0.0.1:${port}`]), ...(headers ? { headers } : {}) }),
    retry: instantRetry,
  });
  cleanups.push(() => c.close());
  return c;
}

/** A raw request, so tests can set Host and Origin freely. */
function raw(port: number, opts: { method?: string; headers?: Record<string, string>; body?: unknown; path?: string }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: opts.path ?? "/mcp", method: opts.method ?? "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...opts.headers } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(JSON.stringify(opts.body));
    req.end();
  });
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };

describe("sandy mcp --http", () => {
  it("Sandy's own client connects, lists Sandy's tools and calls one; every request is audited without params", async () => {
    const { url, port, audit } = await serve();
    const c = clientFor(url, port);
    await c.connect();
    expect(c.serverInfo?.name).toBe("sandy");
    const names = (await c.listTools()).map((t) => t.name);
    expect(names).toContain("sandy.status");
    expect(names).toContain("sandy.gather");
    const res = await c.callTool("sandy.status", {});
    expect(JSON.stringify(res)).toContain("crm");
    const ingress = audit.events().filter((e) => e.type === "mcp_ingress");
    const rpc = ingress.flatMap((e) => e.data["rpc"] as string[]);
    expect(rpc).toEqual(expect.arrayContaining(["initialize", "notifications/initialized", "tools/list", "tools/call"]));
    for (const e of ingress) {
      expect(Object.keys(e.data).sort()).toEqual(["durationMs", "method", "origin", "path", "rpc", "session", "status"]);
    }
    expect(ingress.some((e) => typeof e.data["session"] === "string" && /^[a-f0-9]{12}$/.test(e.data["session"] as string))).toBe(true);
  });

  it("refuses to bind off loopback (no override)", () => {
    expect(() => parseHttpAddress("0.0.0.0:7801")).toThrow(/loopback only/);
    expect(() => parseHttpAddress("192.168.1.2:7801")).toThrow(/loopback only/);
    expect(parseHttpAddress("7801")).toEqual({ host: "127.0.0.1", port: 7801 });
    expect(parseHttpAddress("[::1]:7801")).toEqual({ host: "::1", port: 7801 });
    expect(() => new SandyMcpHttpServer({ host: "0.0.0.0", audit: new InMemoryAuditLogger(), createServer: () => { throw new Error("unused"); } })).toThrow(/loopback only/);
    expect(() => new SandyMcpHttpServer({ allowedOrigins: ["*"], audit: new InMemoryAuditLogger(), createServer: () => { throw new Error("unused"); } })).toThrow(/exact origin/);
  });

  it("refuses a browser origin that is not allowed, and sends it no CORS headers", async () => {
    const { port, audit } = await serve();
    const r = await raw(port, { headers: { origin: "https://evil.example" }, body: INIT });
    expect(r.status).toBe(403);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    const pre = await raw(port, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(pre.status).toBe(403);
    expect(audit.events().filter((e) => e.type === "mcp_ingress").map((e) => e.data["status"])).toEqual([403, 403]);
  });

  it("an allowed origin gets a preflight with Mcp-Session-Id exposed and Private Network Access, then a session", async () => {
    const origin = "https://tools.example";
    const { port } = await serve({ allowedOrigins: [origin] });
    const pre = await raw(port, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST", "access-control-request-private-network": "true" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe(origin);
    expect(pre.headers["access-control-expose-headers"]).toMatch(/Mcp-Session-Id/);
    expect(pre.headers["access-control-allow-headers"]).toMatch(/Mcp-Session-Id/);
    expect(pre.headers["access-control-allow-private-network"]).toBe("true");
    const init = await raw(port, { headers: { origin }, body: INIT });
    expect(init.status).toBe(200);
    expect(init.headers["mcp-session-id"]).toMatch(/[0-9a-f-]{36}/);
    expect(init.headers["access-control-allow-origin"]).toBe(origin);
  });

  it("refuses a Host that is not this loopback server (DNS rebinding)", async () => {
    const { port } = await serve();
    expect((await raw(port, { headers: { host: `rebind.example:${port}` }, body: INIT })).status).toBe(403);
    expect((await raw(port, { headers: { host: `127.0.0.1:${port + 1}` }, body: INIT })).status).toBe(403);
    expect((await raw(port, { headers: { host: `localhost:${port}` }, body: INIT })).status).toBe(200);
  });

  it("requires the bearer token when one is set", async () => {
    const { url, port } = await serve({ token: "t0ken" });
    expect((await raw(port, { body: INIT })).status).toBe(401);
    expect((await raw(port, { headers: { authorization: "Bearer nope" }, body: INIT })).status).toBe(401);
    const c = clientFor(url, port, { Authorization: "Bearer t0ken" });
    await c.connect();
    expect(c.getHealth().state).toBe("connected");
  });

  it("answers 404 for an unknown session, 400 without one, 404 off the endpoint", async () => {
    const { port } = await serve();
    expect((await raw(port, { headers: { "mcp-session-id": "nope" }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).status).toBe(404);
    expect((await raw(port, { body: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).status).toBe(400);
    expect((await raw(port, { path: "/other", body: INIT })).status).toBe(404);
  });

  it("runs the same sandbox check as stdio: an unsandboxed start is refused", async () => {
    await expect(serve({}, "none")).rejects.toBeInstanceOf(SandboxViolationError);
  });

  it("CLI: off-loopback is a usage error; the flags belong to `mcp`", async () => {
    const err = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(await runCli(["mcp", "--http", "0.0.0.0:7801", "-c", await writeConfig()])).toBe(2);
      expect(await runCli(["check", "--http", "127.0.0.1:1"])).toBe(2);
      expect(await runCli(["mcp", "--allow-origin", "https://x.example"])).toBe(2);
      expect(await runCli(["mcp", "--http", "127.0.0.1:0", "--token-env", "SANDY_TEST_UNSET_VAR"])).toBe(2);
    } finally {
      process.stderr.write = err;
    }
  });
});
