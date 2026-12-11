import type { JSONRPCMessage, MessageExtraInfo } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  McpClientManager,
  McpCallError,
  NetworkEgressError,
  NetworkGuard,
  SecretResolver,
  guardedFetch,
  withRetry,
  resolveRetryPolicy,
  tapTransport,
  type McpMessageDirection,
  createTransport,
  type McpAuditSink,
  type McpCallRecord,
  type McpServer,
} from "../src/index.js";
import { egressCheckedFetch } from "../src/mcp/http.js";
import {
  makeInMemoryServer,
  serverConfig,
  instantRetry,
  type TestServer,
} from "./helpers/mcp.js";

const resolver = new SecretResolver({ SOME_TOKEN: "tok-123" });

/** Wraps a real transport and fails the first N tools/call sends. */
class FlakyTransport implements Transport {
  private remaining: number;
  attempts = 0;

  constructor(
    private readonly inner: Transport,
    failures: number,
  ) {
    this.remaining = failures;
  }

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;
  sessionId?: string;

  start(): Promise<void> {
    this.inner.onclose = this.onclose;
    this.inner.onerror = this.onerror;
    this.inner.onmessage = this.onmessage;
    this.sessionId = this.inner.sessionId;
    return this.inner.start();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const isCall = "method" in message && message.method === "tools/call";
    if (isCall) {
      this.attempts++;
      if (this.remaining > 0) {
        this.remaining--;
        throw new Error("socket hang up");
      }
    }
    return this.inner.send(message);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

class RecordingAudit implements McpAuditSink {
  entries: McpCallRecord[] = [];
  record(entry: McpCallRecord): void {
    this.entries.push(entry);
  }
}


describe("McpClientManager", () => {
  it("connects multiple servers in one session (MCP-04)", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read_a" }]);
    const b = await makeInMemoryServer("b", [{ name: "read_b" }]);
    const manager = new McpClientManager(
      [serverConfig("a", ["read_a"]), serverConfig("b", ["read_b"])],
      resolver,
      new NetworkGuard([]),
      {
        retry: instantRetry,
        transportFactory: (cfg) => (cfg.name === "a" ? a.transport : b.transport),
      },
    );
    try {
      const result = await manager.connectAll();
      expect(result.ok.sort()).toEqual(["a", "b"]);
      expect(result.failed).toEqual([]);
      const health = manager.health();
      expect(health.connected.sort()).toEqual(["a", "b"]);
      const out = await manager.callTool("b", "read_b", { q: 1 });
      const text = (out as Array<{ text: string }>).at(0)?.text;
      expect(JSON.parse(text ?? "null")).toMatchObject({ q: 1 });
    } finally {
      await manager.close();
      await a.close();
      await b.close();
    }
  });

  it("reports degraded health when an allowed tool is missing on the server (MCP-03/09)", async () => {
    const a = await makeInMemoryServer("a", [{ name: "real_tool" }]);
    const manager = new McpClientManager(
      [serverConfig("a", ["real_tool", "ghost_tool"])],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry, transportFactory: () => a.transport },
    );
    try {
      await manager.connectAll();
      const health = manager.health();
      expect(health.connected).toEqual([]);
      expect(health.degraded).toHaveLength(1);
      expect(health.degraded[0]?.detail).toContain("ghost_tool");
    } finally {
      await manager.close();
      await a.close();
    }
  });

  it("treats a startup connection failure as terminal and explicit (MCP-10)", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read_a" }]);
    const manager = new McpClientManager(
      [serverConfig("a", ["read_a"]), serverConfig("broken", ["x"])],
      resolver,
      new NetworkGuard([]),
      {
        retry: instantRetry,
        transportFactory: (cfg) => {
          if (cfg.name === "broken") {
            const dead: Transport = {
              start: async () => {
                throw new Error("connect ECONNREFUSED 127.0.0.1:9");
              },
              send: async () => {
                throw new Error("closed");
              },
              close: async () => {},
            };
            return dead;
          }
          return a.transport;
        },
      },
    );
    try {
      const result = await manager.connectAll();
      expect(result.ok).toEqual(["a"]);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.server).toBe("broken");
      expect(result.failed[0]?.error).toContain("ECONNREFUSED");
      expect(manager.failedServers[0]?.server).toBe("broken");
      expect(() => manager.getServer("broken")).toThrow(/failed to connect at startup/);
      // The healthy server is still usable.
      await expect(manager.callTool("a", "read_a", {})).resolves.toBeDefined();
    } finally {
      await manager.close();
      await a.close();
    }
  });

  it("refuses calls to tools outside the allowlist before they reach the wire (MCP-07)", async () => {
    const a = await makeInMemoryServer("a", [{ name: "allowed" }, { name: "forbidden" }]);
    const manager = new McpClientManager(
      [serverConfig("a", ["allowed", "forbidden"], { allowed_tools: ["allowed"] })],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry, transportFactory: () => a.transport },
    );
    try {
      await manager.connectAll();
      const err = await manager.callTool("a", "forbidden", {}).catch((e) => e);
      expect(err).toBeInstanceOf(McpCallError);
      expect((err as McpCallError).reason).toBe("tool-not-allowed");
      expect(a.calls.get("forbidden")).toBeUndefined();
      await expect(manager.callTool("a", "allowed", {})).resolves.toBeDefined();
      expect(a.calls.get("allowed")).toBe(1);
    } finally {
      await manager.close();
      await a.close();
    }
  });

  it("retries transient failures with backoff then succeeds (MCP-11)", async () => {
    const server = await makeInMemoryServer("a", [{ name: "read_a" }]);
    const flaky = new FlakyTransport(server.transport, 2);
    const manager = new McpClientManager(
      [serverConfig("a", ["read_a"])],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry, transportFactory: () => flaky },
    );
    try {
      await manager.connectAll();
      await expect(manager.callTool("a", "read_a", {})).resolves.toBeDefined();
      expect(flaky.attempts).toBe(3);
    } finally {
      await manager.close();
      await server.close();
    }
  });

  it("gives up after max retries and reports degraded health (MCP-09)", async () => {
    const server = await makeInMemoryServer("a", [{ name: "read_a" }]);
    const flaky = new FlakyTransport(server.transport, 99);
    const manager = new McpClientManager(
      [serverConfig("a", ["read_a"])],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry, transportFactory: () => flaky },
    );
    try {
      await manager.connectAll();
      const err = await manager.callTool("a", "read_a", {}).catch((e) => e);
      expect(err).toBeInstanceOf(McpCallError);
      expect((err as McpCallError).reason).toBe("transport");
      expect(flaky.attempts).toBe(3);
      expect(server.calls.get("read_a")).toBeUndefined();
      expect(manager.getServer("a").getHealth().state).toBe("degraded");
    } finally {
      await manager.close();
      await server.close();
    }
  });

  it("does not retry protocol-level errors (single attempt)", async () => {
    const server = await makeInMemoryServer("a", [{ name: "boom", fail: true }]);
    const flaky = new FlakyTransport(server.transport, 0);
    const manager = new McpClientManager(
      [serverConfig("a", ["boom"])],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry, transportFactory: () => flaky },
    );
    try {
      await manager.connectAll();
      const err = await manager.callTool("a", "boom", {}).catch((e) => e);
      expect(err).toBeInstanceOf(McpCallError);
      expect((err as McpCallError).reason).toBe("protocol");
      expect(flaky.attempts).toBe(1);
    } finally {
      await manager.close();
      await server.close();
    }
  });

  it("audits every call with args-by-hash only, never raw values (AU-02/MCP-12)", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read_a" }]);
    const audit = new RecordingAudit();
    const manager = new McpClientManager(
      [serverConfig("a", ["read_a"])],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry, audit, transportFactory: () => a.transport },
    );
    try {
      await manager.connectAll();
      await manager.callTool("a", "read_a", { secret: "hunter2" });
      expect(audit.entries).toHaveLength(1);
      const entry = audit.entries[0] as { server: string; tool: string; argsHash: string; outcome: string };
      expect(entry.server).toBe("a");
      expect(entry.tool).toBe("read_a");
      expect(entry.outcome).toBe("ok");
      expect(entry.argsHash).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(audit.entries)).not.toContain("hunter2");
    } finally {
      await manager.close();
      await a.close();
    }
  });

  it("close() is idempotent and disables further calls", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read_a" }]);
    const manager = new McpClientManager(
      [serverConfig("a", ["read_a"])],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry, transportFactory: () => a.transport },
    );
    await manager.connectAll();
    await manager.close();
    await manager.close();
    expect(manager.connectedNames).toEqual([]);
    expect(() => manager.getServer("a")).toThrow(/unknown MCP server/);
    await a.close();
  });
});

describe("onMessage raw JSON-RPC hook", () => {
  it("sees every request, response and notification in order, both directions", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read_a" }]);
    const seen: Array<[McpMessageDirection, string]> = [];
    const manager = new McpClientManager([serverConfig("a", ["read_a"])], resolver, new NetworkGuard([]), {
      retry: instantRetry,
      transportFactory: () => a.transport,
      onMessage: (dir, msg) => {
        const m = msg as { method?: string; id?: number };
        seen.push([dir, m.method ?? `result#${m.id}`]);
      },
    });
    try {
      await manager.connectAll();
      await manager.callTool("a", "read_a", { q: 1 });
      expect(seen).toEqual([
        ["send", "initialize"],
        ["receive", "result#0"],
        ["send", "notifications/initialized"],
        ["send", "tools/list"],
        ["receive", "result#1"],
        ["send", "tools/call"],
        ["receive", "result#2"],
      ]);
    } finally {
      await manager.close();
      await a.close();
    }
  });

  it("never reaches the wire for a refused call, and a throwing hook cannot break the connection", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read_a" }, { name: "secret_b" }]);
    const methods: string[] = [];
    const manager = new McpClientManager([serverConfig("a", ["read_a"])], resolver, new NetworkGuard([]), {
      retry: instantRetry,
      transportFactory: () => a.transport,
      onMessage: (_dir, msg) => {
        if ("method" in msg) methods.push(msg.method);
        throw new Error("observer bug");
      },
    });
    try {
      await manager.connectAll();
      await expect(manager.callTool("a", "secret_b")).rejects.toMatchObject({ reason: "tool-not-allowed" });
      expect(methods).not.toContain("tools/call");
      await expect(manager.callTool("a", "read_a", { ok: true })).resolves.toBeDefined();
      expect(methods.filter((m) => m === "tools/call")).toHaveLength(1);
    } finally {
      await manager.close();
      await a.close();
    }
  });

  it("tapTransport is transparent: session id and close pass through", async () => {
    let closed = false;
    const inner: Transport = {
      sessionId: "sess-1",
      start: async () => {},
      send: async () => {},
      close: async () => {
        closed = true;
      },
    };
    const tapped = tapTransport(inner, () => {});
    expect(tapped.sessionId).toBe("sess-1");
    await tapped.close();
    expect(closed).toBe(true);
  });
});

describe("guardedFetch", () => {
  const guard = new NetworkGuard(["api.internal:8443"]);
  const seen: string[] = [];
  const inner: typeof globalThis.fetch = async (input) => {
    seen.push(String(input));
    return new Response("ok");
  };

  it("allows declared endpoints and passes through to the inner fetch", async () => {
    const fetchWithGuard = guardedFetch(guard, inner);
    const res = await fetchWithGuard("https://api.internal:8443/mcp");
    expect(res.status).toBe(200);
    expect(seen).toEqual(["https://api.internal:8443/mcp"]);
  });

  it("blocks undeclared endpoints with NetworkEgressError (VPN-02)", async () => {
    const fetchWithGuard = guardedFetch(guard, inner);
    await expect(fetchWithGuard("https://evil.example.com:8443")).rejects.toThrow(NetworkEgressError);
  });
});

describe("guardedFetch: redirects (security review #66)", () => {
  // Two real local servers: "allowed" is in the allowlist and redirects;
  // "internal" stands in for a host the allowlist leaves out (a metadata
  // endpoint, an internal service). Node's fetch follows redirects inside one
  // call, so only a per-hop check keeps "internal" unreachable.
  async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
    const srv = createServer(handler);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    return { port, close: () => new Promise<void>((r) => srv.close(() => r())) };
  }

  it("refuses a redirect to a host the allowlist leaves out, and never contacts it", async () => {
    const hits: string[] = [];
    const internal = await serve((req, res) => {
      hits.push(String(req.headers.authorization));
      res.end("secret metadata");
    });
    const allowed = await serve((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.2:${internal.port}/latest/meta-data/` });
      res.end();
    });
    const blocked: string[] = [];
    try {
      const guard = new NetworkGuard([`127.0.0.1:${allowed.port}`]);
      const f = egressCheckedFetch(guard, globalThis.fetch as FetchLike, (target) => blocked.push(target));
      await expect(
        f(`http://127.0.0.1:${allowed.port}/mcp`, { headers: { Authorization: "Bearer tok" } }),
      ).rejects.toThrow(NetworkEgressError);
      expect(hits, "the redirect target was contacted").toEqual([]);
      expect(blocked).toEqual([`http://127.0.0.2:${internal.port}/latest/meta-data/`]);
    } finally {
      await allowed.close();
      await internal.close();
    }
  });

  it("follows a redirect to an allowed target, and drops credentials when the origin changes", async () => {
    const seen: Array<{ path: string; auth: string | undefined }> = [];
    const second = await serve((req, res) => {
      seen.push({ path: req.url!, auth: req.headers.authorization });
      res.end("ok");
    });
    const first = await serve((req, res) => {
      seen.push({ path: req.url!, auth: req.headers.authorization });
      if (req.url === "/mcp") {
        res.writeHead(307, { location: "/mcp/" }); // same origin: credentials kept
      } else {
        res.writeHead(308, { location: `http://127.0.0.1:${second.port}/mcp` }); // new origin
      }
      res.end();
    });
    try {
      const guard = new NetworkGuard([`127.0.0.1:${first.port}`, `127.0.0.1:${second.port}`]);
      const f = egressCheckedFetch(guard);
      const res = await f(`http://127.0.0.1:${first.port}/mcp`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "content-type": "application/json" },
        body: "{}",
      });
      expect(await res.text()).toBe("ok");
      expect(seen).toEqual([
        { path: "/mcp", auth: "Bearer tok" },
        { path: "/mcp/", auth: "Bearer tok" },
        { path: "/mcp", auth: undefined },
      ]);
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("withRetry backoff math", () => {
  it("applies exponential backoff capped at maxDelayMs", async () => {
    const delays: number[] = [];
    const policy = resolveRetryPolicy({
      maxRetries: 3,
      baseDelayMs: 100,
      factor: 10,
      maxDelayMs: 150,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    let calls = 0;
    await expect(
      withRetry(policy, async () => {
        calls++;
        throw new Error("transient");
      }, () => true),
    ).rejects.toThrow("transient");
    expect(calls).toBe(4);
    expect(delays).toEqual([100, 150, 150]);
  });

  it("stops immediately on a non-retryable error", async () => {
    const delays: number[] = [];
    const policy = resolveRetryPolicy({
      maxRetries: 3,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    let calls = 0;
    await expect(
      withRetry(policy, async () => {
        calls++;
        throw new Error("fatal");
      }, () => false),
    ).rejects.toThrow("fatal");
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });
});

describe("createTransport auth fail-closed (GHSA-38wj-6mjh-2jf9)", () => {
  it("throws for oauth auth (not yet implemented, fail closed)", () => {
    const server: McpServer = {
      name: "oauth-server",
      transport: "http",
      url: "https://internal.example.com/mcp",
      auth: {
        type: "oauth",
        client_id: "sandy-client",
        token_url: "https://internal.example.com/oauth/token",
      },
      version: "1.0.0",
      capabilities: ["read"],
      allowed_tools: ["read"],
    };
    const resolver = new SecretResolver({});
    const guard = new NetworkGuard(["internal.example.com"]);
    expect(() => createTransport(server, resolver, guard)).toThrow(/auth\.type "oauth" is not yet implemented/);
  });

  it("throws for mtls auth (not yet implemented, fail closed)", () => {
    const server: McpServer = {
      name: "mtls-server",
      transport: "http",
      url: "https://internal.example.com/mcp",
      auth: {
        type: "mtls",
        ca_bundle_path: "/etc/sandy/ca.pem",
        client_cert_path: "/etc/sandy/client.pem",
        client_key_path: "/etc/sandy/client.key",
      },
      version: "1.0.0",
      capabilities: ["read"],
      allowed_tools: ["read"],
    };
    const resolver = new SecretResolver({});
    const guard = new NetworkGuard(["internal.example.com"]);
    expect(() => createTransport(server, resolver, guard)).toThrow(/auth\.type "mtls" is not yet implemented/);
  });
});

describe("stdio server stderr", () => {
  const fixture = new URL("./fixtures/stdio-mcp-server.mjs", import.meta.url).href;

  it("a server that dies at startup reports its own stderr, not just 'Connection closed'", async () => {
    const script = "console.error('npm error enoent'); console.error(\"ENOENT: mkdir '/home/node/.npm'\"); process.exit(1)";
    const manager = new McpClientManager(
      [serverConfig("dies", ["read_deals"], { command: ["node", "-e", script] })],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry },
    );
    try {
      await manager.connectAll();
      const failed = manager.failedServers;
      expect(failed).toHaveLength(1);
      expect(failed[0]?.error).toContain("server stderr: npm error enoent | ENOENT: mkdir '/home/node/.npm'");
    } finally {
      await manager.close();
    }
  });

  it("prefers the error line over the stack trace that follows it", async () => {
    const script =
      "console.error(\"Error: Cannot find module '/srv/missing.js'\");" +
      "for (let i = 0; i < 8; i++) console.error('    at frame' + i + ' (node:internal/x:1:1)');" +
      "process.exit(1)";
    const manager = new McpClientManager(
      [serverConfig("missing", ["read_deals"], { command: ["node", "-e", script] })],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry },
    );
    try {
      await manager.connectAll();
      const error = manager.failedServers[0]?.error ?? "";
      expect(error).toContain("server stderr: Error: Cannot find module '/srv/missing.js'");
      expect(error).not.toContain("frame7");
    } finally {
      await manager.close();
    }
  });

  it("drains a chatty server's stderr, so a full pipe cannot block its startup", async () => {
    // 1 MiB to stderr before serving, with a blocking write (a non-Node
    // server — Python, Go — writes stderr synchronously): an undrained pipe
    // (~64 KiB) blocks it forever and it never answers `initialize`.
    const script = `head -c 1048576 /dev/zero >&2; exec node '${fileURLToPath(fixture)}'`;
    const manager = new McpClientManager(
      [serverConfig("chatty", ["read_deals"], { command: ["sh", "-c", script] })],
      resolver,
      new NetworkGuard([]),
      { retry: instantRetry },
    );
    try {
      await manager.connectAll();
      expect(manager.failedServers).toEqual([]);
      expect(manager.connectedNames).toEqual(["chatty"]);
    } finally {
      await manager.close();
    }
  }, 15_000);
});
