// Setup mode (issue #96): with no sandy.json, the MCP server starts anyway with
// sandy.init + sandy.status, and sandy.init turns on the full tool set in the
// same session (tools/list_changed), so a fresh plugin install never shows a
// failed server or needs a reconnect.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startSandyMcpServer } from "../src/plugin/mcp-server.js";
import type { SandyPluginOptions } from "../src/plugin/state.js";
import { createDemoServer } from "../src/demo/server.js";
import { runInit } from "../src/init.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const docker = () => ({ runtime: "docker" as const, evidence: ["test"] });

/** Plugin options whose MCP fleet is the in-process demo server (no `sandy-demo-server` on PATH needed). */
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

async function start(options: SandyPluginOptions): Promise<{ dir: string; config: string; client: Client; changes: () => number }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-setup-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, "sandy.json");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server: McpServer = await startSandyMcpServer(config, serverT, options);
  cleanups.push(() => server.close());
  const client = new Client({ name: "test", version: "1.0.0" });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changed++;
  });
  await client.connect(clientT);
  cleanups.push(() => client.close());
  return { dir, config, client, changes: () => changed };
}

const toolNames = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();
const json = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  JSON.parse((result.content as Array<{ text: string }>)[0]!.text);

describe("setup mode (no sandy.json)", () => {
  it("starts with only sandy.init and sandy.status, and says what to do", async () => {
    const { client } = await start(demoFleet());
    expect(await toolNames(client)).toEqual(["sandy.init", "sandy.status"]);
    expect(client.getInstructions()).toMatch(/call sandy\.init/i);
    const status = json(await client.callTool({ name: "sandy.status", arguments: {} }));
    expect(status).toMatchObject({ configured: false, sandbox: "docker" });
  });

  it("sandy.init writes the starter config and turns on the full tool set in the same session", async () => {
    const { dir, client, changes } = await start(demoFleet());
    const init = json(await client.callTool({ name: "sandy.init", arguments: {} }));
    expect(init.configured).toBe(true);
    expect(init.written.map((f: string) => path.basename(f))).toEqual(["sandy.json", "mcp-servers.json", "demo-request.json"]);
    // Plus the session's audit log, its audit key (#136), and a .gitignore that keeps the key out of git.
    expect((await readdir(dir)).sort()).toEqual([".gitignore", ".sandy-audit-key", "audit.jsonl", "demo-request.json", "mcp-servers.json", "sandy.json"]);
    expect(await readFile(path.join(dir, ".gitignore"), "utf8")).toContain("/.sandy-audit-key");

    const tools = await toolNames(client);
    expect(tools).toContain("sandy.gather");
    expect(tools).toContain("sandy.files.read");
    expect(tools).not.toContain("sandy.init");
    expect(changes(), "one tools/list_changed for the whole swap").toBe(1);

    // The demo works right away: one claim, export_all refused as a gap.
    const gathered = json(
      await client.callTool({
        name: "sandy.gather",
        arguments: {
          goal: "demo",
          gather: [
            { id: "deals", server: "demo", tool: "read_deals", args: { region: "emea" } },
            { id: "export", server: "demo", tool: "export_all", args: {} },
          ],
        },
      }),
    );
    expect(gathered.claims.map((c: { text: string }) => c.text)).toEqual(["2 deals won in EMEA, $1,280,000 in total."]);
    expect(gathered.gaps.map((g: { tool: string }) => g.tool)).toEqual(["export_all"]);
  });

  it("gives every tool, before and after setup, a title and annotations (directory policy, #86)", async () => {
    const { client } = await start(demoFleet());
    const check = async () => {
      const { tools } = await client.listTools();
      for (const t of tools) {
        expect(t.title, `${t.name} title`).toBeTruthy();
        // All four hints, as explicit booleans: OpenAI's directory rejects a tool missing any (#110).
        for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
          expect(t.annotations?.[hint], `${t.name} ${hint}`).toBeTypeOf("boolean");
        }
        if (t.annotations?.readOnlyHint) expect(t.annotations.destructiveHint, `${t.name}: read-only can't be destructive`).toBe(false);
      }
      return tools;
    };
    expect(await check()).toHaveLength(2);
    await client.callTool({ name: "sandy.init", arguments: {} });
    const full = await check();
    expect(full).toHaveLength(15);
    const byName = Object.fromEntries(full.map((t) => [t.name, t.annotations]));
    expect(byName["sandy.files.read"]?.readOnlyHint).toBe(true);
    expect(byName["sandy.files.delete"]?.destructiveHint).toBe(true);
    expect(byName["sandy.write"]?.destructiveHint).toBe(true);
    // sandy.reload is registered only with a live config; it's in this list too.
    expect(byName["sandy.reload"]?.readOnlyHint).toBe(true);
  });

  it("writes every tool's hints in its registerTool call, where source scanners can see them (#110)", async () => {
    const src = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/plugin/mcp-server.ts"), "utf8");
    const calls = src.split("registerTool(").slice(1).map((c) => c.slice(0, c.indexOf("description")));
    expect(calls.length).toBe(17);
    for (const c of calls) {
      const name = c.match(/"(sandy\.[a-z.]+)"/)?.[1];
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        expect(c, `${name} ${hint}`).toMatch(new RegExp(`${hint}: (true|false)`));
      }
    }
  });

  it("loads a config that appeared meanwhile instead of writing one", async () => {
    const { config, client } = await start(demoFleet());
    await runInit({ configPath: config, version: "1.0.0", detect: docker });
    const init = json(await client.callTool({ name: "sandy.init", arguments: {} }));
    expect(init).toMatchObject({ configured: true, written: [] });
    expect(await toolNames(client)).toContain("sandy.gather");
  });

  it("keeps the setup tools and reports the error when the config can't start", async () => {
    const { config, client } = await start(demoFleet());
    // Declares a runtime that doesn't match the detected boundary: Sandy refuses to start.
    await runInit({ configPath: config, version: "1.0.0", runtime: "firejail", detect: docker });
    const init = json(await client.callTool({ name: "sandy.init", arguments: {} }));
    expect(init).toMatchObject({ configured: false, isError: true });
    expect(init.error).toMatch(/could not start/);
    expect(await toolNames(client)).toEqual(["sandy.init", "sandy.status"]);
  });

  it("still refuses to start on a bare host", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-setup-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const [, serverT] = InMemoryTransport.createLinkedPair();
    await expect(
      startSandyMcpServer(path.join(dir, "sandy.json"), serverT, { detection: () => ({ runtime: "none", evidence: [] }) }),
    ).rejects.toThrow(/no sandbox detected/);
    expect(await readdir(dir)).toEqual([]);
  });
});
