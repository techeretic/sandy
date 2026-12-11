// Config reload (issue #98): the plugin server picks up config changes on disk
// before the next call, so a server added with `sandy import --apply` works in
// the same session; a config that can't start is refused and the previous one
// keeps serving.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startSandyMcpServer } from "../src/plugin/mcp-server.js";
import { configFingerprint } from "../src/plugin/live.js";
import type { SandyPluginOptions } from "../src/plugin/state.js";
import { createDemoServer } from "../src/demo/server.js";
import { runInit } from "../src/init.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const docker = () => ({ runtime: "docker" as const, evidence: ["test"] });

/** Every declared server is the in-process demo server. */
function demoFleet(): SandyPluginOptions {
  return {
    detection: docker,
    transportFactory: () => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const demo = createDemoServer("test");
      void demo.connect(serverSide);
      cleanups.push(() => demo.close());
      return clientSide;
    },
  };
}

async function start(): Promise<{ dir: string; client: Client }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-reload-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, "sandy.json");
  await runInit({ configPath: config, version: "1.0.0", detect: docker });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server: McpServer = await startSandyMcpServer(config, serverT, demoFleet());
  cleanups.push(() => server.close());
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientT);
  cleanups.push(() => client.close());
  return { dir, client };
}

const json = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  JSON.parse((result.content as Array<{ text: string }>)[0]!.text);

const gather = (client: Client, server: string) =>
  client
    .callTool({
      name: "sandy.gather",
      arguments: { goal: "t", gather: [{ id: "d", server, tool: "read_deals", args: { region: "emea" } }] },
    })
    .then(json);

/** Add a second server, as `sandy import --apply` would. */
async function addServer(dir: string, name: string): Promise<void> {
  const file = path.join(dir, "mcp-servers.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  manifest.servers.push({ ...manifest.servers[0], name });
  await writeFile(file, JSON.stringify(manifest, null, 2));
}

describe("config reload (plugin stdio server)", () => {
  it("offers sandy.reload, which reports an unchanged config", async () => {
    const { client } = await start();
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("sandy.reload");
    expect(json(await client.callTool({ name: "sandy.reload", arguments: {} }))).toEqual({
      outcome: "unchanged",
      servers: ["demo"],
    });
  });

  it("a server added on disk is usable on the next call, and the result says it reloaded", async () => {
    const { dir, client } = await start();
    const before = await gather(client, "crm");
    expect(before.gaps).toHaveLength(1);
    expect(before.configReload).toBeUndefined();

    await addServer(dir, "crm");
    const after = await gather(client, "crm");
    expect(after.claims.map((c: { text: string }) => c.text)).toEqual(["2 deals won in EMEA, $1,280,000 in total."]);
    expect(after.configReload).toEqual({ outcome: "reloaded", servers: ["demo", "crm"] });

    // Reported once per change.
    expect((await gather(client, "crm")).configReload).toBeUndefined();
  });

  it("a config that can't start is refused once; the previous one keeps serving until it is fixed", async () => {
    const { dir, client } = await start();
    const manifest = path.join(dir, "mcp-servers.json");
    const good = await readFile(manifest, "utf8");
    await writeFile(manifest, "{ not json");

    const refused = await gather(client, "demo");
    expect(refused.claims).toHaveLength(1);
    expect(refused.configReload.outcome).toBe("refused");
    expect(refused.configReload.error).toMatch(/not valid JSON/);
    expect((await gather(client, "demo")).configReload).toBeUndefined();

    const fixed = JSON.parse(good);
    fixed.servers.push({ ...fixed.servers[0], name: "crm" });
    await writeFile(manifest, JSON.stringify(fixed));
    const reload = json(await client.callTool({ name: "sandy.reload", arguments: {} }));
    expect(reload).toEqual({ outcome: "reloaded", servers: ["demo", "crm"] });
  });

  it("fingerprints the manifest the config points to, not just sandy.json", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-fp-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = path.join(dir, "sandy.json");
    await runInit({ configPath: config, version: "1.0.0", detect: docker });
    const a = await configFingerprint(config);
    expect(await configFingerprint(config)).toBe(a);
    await addServer(dir, "crm");
    expect(await configFingerprint(config)).not.toBe(a);
  });
});
