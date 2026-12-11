// Issue #100: `sandy.import`, adding an MCP server from inside the session.
// Stage (from a sandbox file or a URL) → review → apply by hash → the server is
// usable on the next call, no reconnect. A URL is fetched only after the user
// says yes in the client's dialog (MCP elicitation); the model can't answer it.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { startSandyMcpServer } from "../src/plugin/mcp-server.js";
import type { SandyPluginOptions } from "../src/plugin/state.js";
import { createDemoServer } from "../src/demo/server.js";
import { runInit } from "../src/init.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Every MCP server, the starter demo and imported ones, is the in-process demo server. */
const fleet: SandyPluginOptions = {
  detection: () => ({ runtime: "docker", evidence: ["test"] }),
  transportFactory: () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const demo = createDemoServer("test");
    void demo.connect(serverSide);
    cleanups.push(() => demo.close());
    return clientSide;
  },
};

/** A second server for the demo's tools, as an mcp-servers.json would describe it. */
const crmManifest = JSON.stringify({
  servers: [
    {
      name: "crm",
      transport: "stdio",
      command: ["crm-server"],
      version: "1.2.0",
      capabilities: ["read_deals", "export_all"],
      allowed_tools: ["read_deals", "export_all"],
    },
  ],
});

type Answer = "allow" | "deny" | "cancel";

async function start(opts: { elicitation?: Answer } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-import-tool-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, "sandy.json");
  await runInit({ configPath: config, version: "1.0.0", runtime: "docker" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = await startSandyMcpServer(config, serverT, fleet);
  cleanups.push(() => server.close());
  const asked: string[] = [];
  const client = new Client(
    { name: "test", version: "1.0.0" },
    opts.elicitation ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  if (opts.elicitation) {
    const answer = opts.elicitation;
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(String(req.params.message));
      if (answer === "cancel") return { action: "cancel" };
      // The form offers the two answers as a choice, with "No" preselected (#100 follow-up).
      const decision = (req.params as unknown as { requestedSchema: { properties: { decision: { enum: string[]; default: string } } } }).requestedSchema.properties.decision;
      expect(decision.default).toBe("No, don't fetch");
      expect(decision.enum).toEqual(["No, don't fetch", "Yes, fetch it once"]);
      return { action: "accept", content: { decision: answer === "allow" ? "Yes, fetch it once" : "No, don't fetch" } };
    });
  }
  await client.connect(clientT);
  cleanups.push(() => client.close());
  return { dir, config, client, asked };
}

/** Serve one manifest over http on localhost, counting the fetches. */
async function serve(body: string): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const srv: Server = createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp-servers.json`, hits: () => hits };
}

const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  return JSON.parse((r.content as Array<{ text: string }>)[0]!.text);
};

describe("sandy.import (issue #100)", () => {
  it("stages a sandbox file, applies it by hash, and the new server works on the next call", async () => {
    const { dir, client } = await start();
    await writeFile(path.join(dir, "crm.json"), crmManifest);

    const staged = await call(client, "sandy.import", { source: "crm.json", tools: { crm: ["read_deals"] } });
    expect(staged.staged).toMatch(/^[0-9a-f]{64}$/);
    expect(staged.review.servers).toEqual([{ name: "crm", transport: "stdio", runs: "crm-server", allowedTools: ["read_deals"], exposedCount: 2 }]);
    expect(staged.next).toContain(staged.staged);
    // Staging changes nothing live.
    expect(JSON.parse(await readFile(path.join(dir, "mcp-servers.json"), "utf8")).servers.map((s: { name: string }) => s.name)).toEqual(["demo"]);

    const applied = await call(client, "sandy.import", { staged: staged.staged });
    expect(applied).toMatchObject({ applied: true, reload: "reloaded", servers: ["demo", "crm"] });

    const gathered = await call(client, "sandy.gather", {
      goal: "t",
      gather: [
        { id: "deals", server: "crm", tool: "read_deals", args: { region: "emea" } },
        { id: "export", server: "crm", tool: "export_all", args: {} },
      ],
    });
    expect(gathered.claims.map((c: { text: string }) => c.text)).toEqual(["2 deals won in EMEA, $1,280,000 in total."]);
    // The allowlist the user picked holds: export_all was left out.
    expect(gathered.gaps.map((g: { tool: string }) => g.tool)).toEqual(["export_all"]);
  });

  it("fetches a URL only after the user allows it in the client's dialog", async () => {
    const { client, asked } = await start({ elicitation: "allow" });
    const { url, hits } = await serve(crmManifest);
    const staged = await call(client, "sandy.import", { source: url, tools: { crm: ["read_deals"] } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(url);
    expect(asked[0]).toContain('Choose "Yes, fetch it once" to allow it');
    expect(hits()).toBe(1);
    expect(staged.staged).toMatch(/^[0-9a-f]{64}$/);
    expect(staged.source).toBe(url);
  });

  it.each(["deny", "cancel"] as const)("doesn't fetch when the user says no (%s)", async (answer) => {
    const { client, asked } = await start({ elicitation: answer });
    const { url, hits } = await serve(crmManifest);
    const r = await call(client, "sandy.import", { source: url, tools: { crm: ["read_deals"] } });
    expect(asked).toHaveLength(1);
    expect(hits()).toBe(0);
    expect(r).toMatchObject({ imported: false, isError: true });
    expect(r.error).toMatch(/not confirmed/);
  });

  it("refuses a URL when the client can't ask the user, and fetches nothing", async () => {
    const { client } = await start();
    const { url, hits } = await serve(crmManifest);
    const r = await call(client, "sandy.import", { source: url, tools: { crm: ["read_deals"] } });
    expect(hits()).toBe(0);
    expect(r).toMatchObject({ imported: false, isError: true });
    expect(r.error).toMatch(/can't show the confirmation dialog/);
  });

  it("refuses a file outside the sandbox", async () => {
    const { client } = await start();
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), "sandy-outside-"));
    cleanups.push(() => rm(elsewhere, { recursive: true, force: true }));
    await writeFile(path.join(elsewhere, "crm.json"), crmManifest);
    const r = await call(client, "sandy.import", { source: path.join(elsewhere, "crm.json"), tools: { crm: ["read_deals"] } });
    expect(r.isError).toBe(true);
    expect(r.error).toMatch(/sandbox violation/);
  });

  it("refuses to overwrite a server that already exists", async () => {
    const { dir, client } = await start();
    await writeFile(path.join(dir, "again.json"), crmManifest.replace('"crm"', '"demo"'));
    const staged = await call(client, "sandy.import", { source: "again.json" });
    const r = await call(client, "sandy.import", { staged: staged.staged });
    expect(r).toMatchObject({ imported: false, isError: true });
    expect(r.error).toMatch(/already exists/);
  });

  it("needs exactly one of source or staged", async () => {
    const { client } = await start();
    const r = await call(client, "sandy.import", {});
    expect(r.isError).toBe(true);
    expect(r.error).toMatch(/exactly one of source/);
  });
});
