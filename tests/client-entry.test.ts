// The `./client` entry must bundle for a browser: walk its static import
// graph through Sandy's sources and the MCP SDK, and fail on any Node
// built-in, the stdio transport or a child-process spawner.
import { readFileSync, existsSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as client from "../src/client.js";
import { McpClientManager, NetworkGuard, SecretResolver } from "../src/index.js";
import { makeInMemoryServer, instantRetry, serverConfig } from "./helpers/mcp.js";

const KEY = "0123456789abcdef".repeat(4);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sdkDist = path.join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm");

/** Third-party packages the SDK client path pulls in; all run in browsers. */
const BROWSER_SAFE_PACKAGES = new Set(["eventsource", "eventsource-parser", "pkce-challenge", "ajv", "ajv-formats", "zod", "zod-to-json-schema", "json-schema-typed", "content-type"]);
const NODE_ONLY = new Set([...builtinModules, "cross-spawn", "express", "hono", "@hono/node-server", "raw-body", "cors"]);

const SPECIFIER = /(?:^|[\s;])(?:import|export)\s(?:[^'"]*?\sfrom\s)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : (parts[0] as string);
}

function resolveFile(spec: string, from: string): string | undefined {
  if (spec.startsWith(".")) {
    const abs = path.resolve(path.dirname(from), spec);
    const ts = abs.replace(/\.js$/, ".ts");
    if (from.startsWith(path.join(root, "src")) && existsSync(ts)) return ts;
    return abs;
  }
  if (spec.startsWith("@modelcontextprotocol/sdk/")) return path.join(sdkDist, spec.slice("@modelcontextprotocol/sdk/".length));
  return undefined;
}

function walk(entry: string): { files: Set<string>; packages: Set<string>; offenders: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const offenders: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    // Type-only imports are erased at build time: skip them.
    // Comments (usage examples) and type-only imports never load anything.
    const source = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/^\s*(?:import|export)\s+type\s[^;]*;/gm, "");
    for (const m of source.matchAll(SPECIFIER)) {
      const spec = (m[1] ?? m[2]) as string;
      const rel = path.relative(root, file);
      if (spec.startsWith("node:") || NODE_ONLY.has(packageName(spec))) offenders.push(`${rel} -> ${spec}`);
      else if (/stdio/.test(spec)) offenders.push(`${rel} -> ${spec}`);
      const next = resolveFile(spec, file);
      if (next) queue.push(next);
      else if (!spec.startsWith("node:")) packages.add(packageName(spec));
    }
  }
  return { files, packages, offenders };
}

describe("@pshetye/sandy/client (browser-safe entry)", () => {
  const graph = walk(path.join(root, "src/client.ts"));

  it("imports no Node built-in, stdio transport or process spawner anywhere in its graph", () => {
    expect(graph.offenders).toEqual([]);
    expect(graph.files.size).toBeGreaterThan(5);
  });

  it("pulls in only browser-safe third-party packages", () => {
    for (const p of graph.packages) expect(BROWSER_SAFE_PACKAGES.has(p), p).toBe(true);
  });

  it("does not reach the config loader, audit logger or Node transports", () => {
    const rel = [...graph.files].map((f) => path.relative(root, f));
    for (const f of ["src/config/loader.ts", "src/audit/logger.ts", "src/mcp/transports.ts", "src/mcp/managed-server.ts"]) {
      expect(rel, f).not.toContain(f);
    }
  });

  it("the walker does catch a Node-only module (control)", () => {
    expect(walk(path.join(root, "src/mcp/transports.ts")).offenders.length).toBeGreaterThan(0);
  });

  it("is exported as ./client in package.json", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    expect(pkg.exports["./client"]).toEqual({ types: "./dist/client.d.ts", import: "./dist/client.js" });
  });
});

describe("SandyMcpClient", () => {
  it("connects with an injected transport, enforces the allowlist and audits by hash", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read" }, { name: "drop" }]);
    const entries: client.McpCallRecord[] = [];
    const c = new client.SandyMcpClient({
      server: { name: "a", allowedTools: ["read"] },
      transport: () => a.transport,
      retry: instantRetry,
      audit: { record: (e) => entries.push(e) },
      argsHasher: client.createArgsHasher(KEY),
    });
    try {
      await c.connect();
      expect(c.getHealth().state).toBe("connected");
      expect(c.serverInfo?.name).toBe("test-a");
      const res = await c.callTool("read", { secret: "hunter2" });
      expect(res["content"]).toEqual([{ type: "text", text: JSON.stringify({ secret: "hunter2" }) }]);
      await expect(c.callTool("drop")).rejects.toMatchObject({ reason: "tool-not-allowed" });
      expect(a.calls.get("drop")).toBeUndefined();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.argsHash).toBe(await client.hashArgs({ secret: "hunter2" }, KEY));
      expect(JSON.stringify(entries)).not.toContain("hunter2");
    } finally {
      await c.close();
      await a.close();
    }
  });

  it("hashArgs is canonical (key order does not matter) and is HMAC-SHA256 of the canonical form under the key (#136)", async () => {
    const { createHash, createHmac } = await import("node:crypto");
    expect(await client.hashArgs({ b: 1, a: [2, { d: 3, c: 4 }] }, KEY)).toBe(await client.hashArgs({ a: [2, { c: 4, d: 3 }], b: 1 }, KEY));
    const hash = await client.hashArgs({ b: 1, a: 2 }, KEY);
    // What `openssl dgst -sha256 -hmac "$(cat .sandy-audit-key)"` prints for the canonical form.
    expect(hash).toBe(createHmac("sha256", KEY).update('{"a":2,"b":1}').digest("hex"));
    // Not the plain sha256 that anyone could rebuild from a guess.
    expect(hash).not.toBe(createHash("sha256").update('{"a":2,"b":1}').digest("hex"));
    // A different key gives a different hash.
    expect(await client.hashArgs({ b: 1, a: 2 }, client.randomAuditKey())).not.toBe(hash);
    await expect(client.hashArgs({ a: 1 }, "not-a-key")).rejects.toThrow(/64 lowercase hex/);
  });

  it("without a hasher, a client hashes with its own random key: unguessable, and different from another client's (#136)", async () => {
    const { createHash } = await import("node:crypto");
    const hashes: string[] = [];
    for (let i = 0; i < 2; i++) {
      const a = await makeInMemoryServer("a", [{ name: "read" }]);
      const entries: client.McpCallRecord[] = [];
      const c = new client.SandyMcpClient({ server: { name: "a", allowedTools: ["read"] }, transport: () => a.transport, retry: instantRetry, audit: { record: (e) => entries.push(e) } });
      try {
        await c.connect();
        await c.callTool("read", { region: "emea" });
        hashes.push(entries[0]!.argsHash);
      } finally {
        await c.close();
        await a.close();
      }
    }
    expect(hashes[0]).not.toBe(createHash("sha256").update('{"region":"emea"}').digest("hex"));
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it('"all" is an explicit caller choice: every tool callable, health counts the server\'s tools', async () => {
    const a = await makeInMemoryServer("a", [{ name: "x" }, { name: "y" }]);
    const c = new client.SandyMcpClient({ server: { name: "a", allowedTools: "all" }, transport: () => a.transport, retry: instantRetry });
    try {
      await c.connect();
      expect(c.getHealth().detail).toMatch(/2 tool\(s\)/);
      await c.callTool("y");
      expect(a.calls.get("y")).toBe(1);
    } finally {
      await c.close();
      await a.close();
    }
  });

  it("the Node fleet runs on the same client (one gate)", async () => {
    const a = await makeInMemoryServer("a", [{ name: "read" }]);
    const m = new McpClientManager([serverConfig("a", ["read"])], new SecretResolver({}), new NetworkGuard([]), {
      retry: instantRetry,
      transportFactory: () => a.transport,
    });
    try {
      await m.connectAll();
      expect(m.getServer("a").client).toBeInstanceOf(client.SandyMcpClient);
    } finally {
      await m.close();
      await a.close();
    }
  });

  it("createHttpTransport refuses an undeclared endpoint before any request, and fails closed on oauth", async () => {
    let fetched = 0;
    const fetch = async () => {
      fetched++;
      return new Response("{}");
    };
    const t = client.createHttpTransport({ url: "http://evil.example/mcp", guard: new client.NetworkGuard(["127.0.0.1:7801"]), fetch });
    const c = new client.SandyMcpClient({ server: { name: "x", allowedTools: [] }, transport: () => t, retry: instantRetry });
    await expect(c.connect()).rejects.toThrow(/not declared|endpoint/i);
    expect(fetched).toBe(0);
    expect(c.getHealth().state).toBe("unreachable");
    expect(() =>
      client.createHttpTransport({ url: "http://127.0.0.1:7801/mcp", guard: new client.NetworkGuard(["127.0.0.1:7801"]), auth: { type: "oauth" } }),
    ).toThrow(/not yet implemented/);
  });

  it("resolves a ${ENV_REF} bearer token through the injected resolver", async () => {
    let auth: string | null = null;
    const fetch = async (_url: string | URL, init?: RequestInit) => {
      auth = new Headers(init?.headers).get("authorization");
      return new Response("nope", { status: 500 });
    };
    const t = client.createHttpTransport({
      url: "http://127.0.0.1:7801/mcp",
      guard: new client.NetworkGuard(["127.0.0.1:7801"]),
      auth: { type: "bearer", token: "${TOKEN}" },
      resolver: { resolve: (ref) => (ref === "${TOKEN}" ? "s3cret" : "") },
      fetch,
    });
    const c = new client.SandyMcpClient({ server: { name: "x", allowedTools: [] }, transport: () => t, retry: instantRetry });
    await expect(c.connect()).rejects.toThrow();
    expect(auth).toBe("Bearer s3cret");
  });
});
