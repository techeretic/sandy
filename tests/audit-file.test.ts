// Issue #129: the plugin (stdio) keeps a lasting audit log. `policy.audit_file`
// names it, `sandy init` writes it by default, it must sit inside the sandbox's
// roots, a config reload keeps appending to it, and an explicit --audit wins.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startSandyMcpServer } from "../src/plugin/mcp-server.js";
import type { SandyPluginOptions } from "../src/plugin/state.js";
import { createDemoServer } from "../src/demo/server.js";
import { runInit } from "../src/init.js";
import { ConfigError, createSandy } from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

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

async function initProject(): Promise<{ dir: string; config: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-audit-file-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, "sandy.json");
  await runInit({ configPath: config, version: "1.0.0", runtime: "docker" });
  return { dir, config };
}

const gather = (client: Client) =>
  client.callTool({
    name: "sandy.gather",
    arguments: { goal: "EMEA deals", gather: [{ id: "deals", server: "demo", tool: "read_deals", args: { region: "emea" } }] },
  });

const events = async (file: string) =>
  (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { session: string; type: string; data: Record<string, unknown> });

describe("a lasting audit log for the plugin (#129)", () => {
  it("sandy init writes policy.audit_file, and a plugin session writes the log there", async () => {
    const { dir, config } = await initProject();
    const written = JSON.parse(await readFile(config, "utf8")) as { policy: { audit_file?: string } };
    expect(written.policy.audit_file).toBe("./audit.jsonl");

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = await startSandyMcpServer(config, serverT, fleet);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientT);
    await gather(client);
    await client.close();
    await server.close();

    const log = await events(path.join(dir, "audit.jsonl"));
    const call = log.find((e) => e.type === "mcp_call");
    expect(call?.data).toMatchObject({ server: "demo", tool: "read_deals", outcome: "ok" });
    expect(call?.data["argsHash"]).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps appending to the same file across a config reload", async () => {
    const { dir, config } = await initProject();
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = await startSandyMcpServer(config, serverT, fleet);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientT);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    await gather(client);
    // Any change to sandy.json makes the next call compose a fresh session.
    const cfg = JSON.parse(await readFile(config, "utf8")) as { policy: { ignore_patterns: string[] } };
    cfg.policy.ignore_patterns.push("*.tmp");
    await writeFile(config, JSON.stringify(cfg, null, 2));
    await gather(client);
    await client.close();
    await server.close();

    const log = await events(path.join(dir, "audit.jsonl"));
    expect(log.filter((e) => e.type === "mcp_call")).toHaveLength(2);
    expect(log.find((e) => e.type === "config_reload")?.data["outcome"]).toBe("reloaded");
    expect(new Set(log.map((e) => e.session)).size).toBe(2);
  });

  it("refuses an audit_file outside sandbox.allowed_paths", async () => {
    const { config } = await initProject();
    const cfg = JSON.parse(await readFile(config, "utf8")) as { policy: Record<string, unknown> };
    cfg.policy["audit_file"] = path.join(os.tmpdir(), "sandy-audit-elsewhere.jsonl");
    await writeFile(config, JSON.stringify(cfg, null, 2));
    const attempt = createSandy({ sandyPath: config, ...fleet });
    await expect(attempt).rejects.toBeInstanceOf(ConfigError);
    await expect(attempt).rejects.toThrow(/policy\.audit_file .* must be inside sandbox\.allowed_paths/);
  });

  it("an explicit --audit file wins over policy.audit_file", async () => {
    const { dir, config } = await initProject();
    const explicit = path.join(dir, "explicit.jsonl");
    const sandy = await createSandy({ sandyPath: config, auditFile: explicit, ...fleet });
    await sandy.run({ goal: "g", gather: [{ id: "d", server: "demo", tool: "read_deals", args: { region: "emea" } }] });
    await sandy.close();
    expect((await events(explicit)).some((e) => e.type === "mcp_call")).toBe(true);
    await expect(readFile(path.join(dir, "audit.jsonl"), "utf8")).rejects.toThrow(/ENOENT/);
  });
});
