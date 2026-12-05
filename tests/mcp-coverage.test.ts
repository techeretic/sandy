// SandyMcpClient beyond tools/call: pagination, resources, prompts, progress,
// cancellation, logging, list_changed, and re-initializing an expired session.
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { SandyMcpClient, createHttpTransport, NetworkGuard, type McpCallRecord, type McpClientTarget, type McpLogEntry } from "../src/client.js";
import { instantRetry } from "./helpers/mcp.js";

const TOOLS = Array.from({ length: 7 }, (_, i) => ({ name: `t${i}`, inputSchema: { type: "object" as const } }));

/** A low-level server with paged lists, resources, prompts, progress, logging. */
function buildServer(state: { cancelled: number; tools: typeof TOOLS }): Server {
  const server = new Server(
    { name: "cov", version: "1.0.0" },
    { capabilities: { tools: { listChanged: true }, resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true }, logging: {} } },
  );
  const page = <T>(items: T[], cursor: string | undefined, size = 3) => {
    const start = cursor ? Number(cursor) : 0;
    const next = start + size < items.length ? String(start + size) : undefined;
    return { items: items.slice(start, start + size), nextCursor: next };
  };
  server.setRequestHandler(ListToolsRequestSchema, (req) => {
    const p = page(state.tools, req.params?.cursor);
    return { tools: p.items, ...(p.nextCursor ? { nextCursor: p.nextCursor } : {}) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    if (req.params.name === "slow") {
      const token = req.params._meta?.progressToken;
      for (let i = 1; i <= 3; i++) {
        if (token !== undefined) await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i, total: 3 } });
      }
      return { content: [{ type: "text", text: "done" }] };
    }
    if (req.params.name === "hang") {
      await new Promise<void>((resolve) => extra.signal.addEventListener("abort", () => resolve()));
      state.cancelled++;
      return { content: [] };
    }
    if (req.params.name === "noisy") {
      await server.sendLoggingMessage({ level: "warning", logger: "cov", data: "careful" });
      await server.sendToolListChanged();
      await server.sendResourceUpdated({ uri: "mem://a" });
    }
    return { content: [{ type: "text", text: req.params.name }] };
  });
  const resources = Array.from({ length: 5 }, (_, i) => ({ uri: `mem://${String.fromCharCode(97 + i)}`, name: `r${i}` }));
  server.setRequestHandler(ListResourcesRequestSchema, (req) => {
    const p = page(resources, req.params?.cursor, 2);
    return { resources: p.items, ...(p.nextCursor ? { nextCursor: p.nextCursor } : {}) };
  });
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates: [{ uriTemplate: "mem://{id}", name: "byId" }] }));
  server.setRequestHandler(ReadResourceRequestSchema, (req) => ({ contents: [{ uri: req.params.uri, text: `body of ${req.params.uri}` }] }));
  server.setRequestHandler(SubscribeRequestSchema, () => ({}));
  server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [{ name: "greet", arguments: [{ name: "who" }] }, { name: "secret" }] }));
  server.setRequestHandler(GetPromptRequestSchema, (req) => ({
    messages: [{ role: "user", content: { type: "text", text: `hello ${req.params.arguments?.["who"] ?? "?"}` } }],
  }));
  server.setRequestHandler(SetLevelRequestSchema, () => ({}));
  return server;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function inMemory(target: Partial<McpClientTarget>, extra: Partial<ConstructorParameters<typeof SandyMcpClient>[0]> = {}) {
  const state = { cancelled: 0, tools: [...TOOLS, { name: "slow", inputSchema: { type: "object" as const } }, { name: "hang", inputSchema: { type: "object" as const } }, { name: "noisy", inputSchema: { type: "object" as const } }] };
  const server = buildServer(state);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const audit: McpCallRecord[] = [];
  const client = new SandyMcpClient({
    server: { name: "cov", allowedTools: "all", ...target },
    transport: () => clientT,
    retry: instantRetry,
    audit: { record: (e) => audit.push(e) },
    ...extra,
  });
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  await client.connect();
  return { client, state, audit };
}

describe("pagination", () => {
  it("follows nextCursor to the end for tools and resources", async () => {
    const { client } = await inMemory({});
    expect((await client.listTools()).map((t) => t.name)).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6", "slow", "hang", "noisy"]);
    expect((await client.listResources()).map((r) => r.uri)).toEqual(["mem://a", "mem://b", "mem://c", "mem://d", "mem://e"]);
    expect(await client.listResourceTemplates()).toEqual([{ uriTemplate: "mem://{id}", name: "byId" }]);
  });

  it("connect validates the allowlist against every page, not just the first", async () => {
    const { client } = await inMemory({ allowedTools: ["t6", "noisy"] });
    expect(client.getHealth().state).toBe("connected");
  });
});

describe("resources and prompts stay behind their own allowlists", () => {
  it("reads an allowed resource (exact and prefix*), refuses others before the wire, and audits by hash", async () => {
    const { client, audit } = await inMemory({ allowedResources: ["mem://a", "mem://c*"] });
    expect((await client.readResource("mem://a")).contents[0]).toMatchObject({ text: "body of mem://a" });
    expect((await client.readResource("mem://cat")).contents[0]).toMatchObject({ text: "body of mem://cat" });
    await expect(client.readResource("mem://b")).rejects.toMatchObject({ reason: "tool-not-allowed" });
    await expect(client.subscribeResource("mem://b")).rejects.toMatchObject({ reason: "tool-not-allowed" });
    expect(audit.map((e) => e.tool)).toEqual(["resources/read", "resources/read"]);
    expect(JSON.stringify(audit)).not.toContain("mem://");
  });

  it("denies resources and prompts by default (fail closed); listing is still allowed", async () => {
    const { client } = await inMemory({});
    await expect(client.readResource("mem://a")).rejects.toMatchObject({ reason: "tool-not-allowed" });
    await expect(client.getPrompt("greet")).rejects.toMatchObject({ reason: "tool-not-allowed" });
    expect((await client.listPrompts()).map((p) => p.name)).toEqual(["greet", "secret"]);
  });

  it("gets an allowed prompt with arguments", async () => {
    const { client } = await inMemory({ allowedPrompts: ["greet"] });
    const r = await client.getPrompt("greet", { who: "sandy" });
    expect(r.messages[0]!.content).toEqual({ type: "text", text: "hello sandy" });
    await expect(client.getPrompt("secret")).rejects.toMatchObject({ reason: "tool-not-allowed" });
  });
});

describe("progress, cancellation, logging, list_changed", () => {
  it("delivers progress notifications for a call", async () => {
    const { client } = await inMemory({});
    const seen: number[] = [];
    await client.callTool("slow", {}, { onProgress: (p) => seen.push(p.progress) });
    expect(seen).toEqual([1, 2, 3]);
  });

  it("cancelling sends notifications/cancelled, is not retried, and does not mark the server degraded", async () => {
    const { client, state } = await inMemory({});
    const ac = new AbortController();
    const call = client.callTool("hang", {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(call).rejects.toMatchObject({ reason: "cancelled", retryable: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(state.cancelled).toBe(1);
    expect(client.getHealth().state).toBe("connected");
  });

  it("sets the log level and surfaces log messages, list changes and resource updates", async () => {
    const logs: McpLogEntry[] = [];
    const changed: string[] = [];
    const updated: string[] = [];
    const { client } = await inMemory(
      { allowedResources: ["mem://a"] },
      { onLog: (e) => logs.push(e), onListChanged: (k) => changed.push(k), onResourceUpdated: (u) => updated.push(u) },
    );
    await client.setLoggingLevel("debug");
    await client.subscribeResource("mem://a");
    await client.callTool("noisy");
    await client.ping();
    expect(logs).toEqual([{ level: "warning", logger: "cov", data: "careful" }]);
    expect(changed).toEqual(["tools"]);
    expect(updated).toEqual(["mem://a"]);
  });
});

describe("expired session (Streamable HTTP 404)", () => {
  it("re-initializes once and retries the request, without running it twice", async () => {
    const sessions = new Map<string, StreamableHTTPServerTransport>();
    let toolCalls = 0;
    const http: HttpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const id = req.headers["mcp-session-id"] as string | undefined;
      let transport = id ? sessions.get(id) : undefined;
      if (id && !transport) {
        res.writeHead(404).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }));
        return;
      }
      if (!transport) {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: (sid) => void sessions.set(sid, transport!) });
        const server = buildServer({ cancelled: 0, tools: TOOLS });
        server.setRequestHandler(CallToolRequestSchema, () => {
          toolCalls++;
          return { content: [{ type: "text", text: "ok" }] };
        });
        await server.connect(transport);
      }
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const port = (http.address() as AddressInfo).port;
    let reinits = 0;
    const client = new SandyMcpClient({
      server: { name: "h", allowedTools: ["t1"] },
      transport: () => createHttpTransport({ url: `http://127.0.0.1:${port}/mcp`, guard: new NetworkGuard([`127.0.0.1:${port}`]) }),
      retry: { ...instantRetry, maxRetries: 0 },
      onReinitialized: () => reinits++,
    });
    cleanups.push(async () => {
      await client.close();
      for (const t of sessions.values()) await t.close();
      await new Promise<void>((r) => http.close(() => r()));
    });
    await client.connect();
    expect(sessions.size).toBe(1);
    sessions.clear(); // the server forgets the session
    await expect(client.callTool("t1")).resolves.toMatchObject({ content: [{ type: "text", text: "ok" }] });
    expect(reinits).toBe(1);
    expect(toolCalls).toBe(1);
    expect(sessions.size).toBe(1);
  });
});
