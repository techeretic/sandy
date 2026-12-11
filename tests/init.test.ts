// `sandy init` (issue #77) and the demo MCP server it configures.
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadSandyConfig } from "../src/config/loader.js";
import { InitError, runInit } from "../src/init.js";
import { createDemoServer, DEMO_ALLOWED_TOOLS, DEMO_TOOLS } from "../src/demo/server.js";
import { runCli, VERSION } from "../src/cli.js";

const tmp = () => mkdtemp(path.join(os.tmpdir(), "sandy-init-"));
const none = () => ({ runtime: "none" });

describe("sandy init", () => {
  it("writes a config that loads, with the demo server allowlisted to one of its two tools", async () => {
    const dir = await tmp();
    const result = await runInit({ configPath: path.join(dir, "sandy.json"), version: VERSION, detect: none });
    expect(result.written.map((f) => path.basename(f))).toEqual(["sandy.json", "mcp-servers.json", "demo-request.json"]);
    expect(result.runtime).toBe("docker");
    expect(result.runtimeSource).toBe("default");

    const loaded = await loadSandyConfig(path.join(dir, "sandy.json"), {});
    expect(loaded.config.sandbox.runtime).toBe("docker");
    expect(loaded.config.sandbox.allowed_paths).toEqual([dir]);
    expect(loaded.config.sandbox.allowed_network).toEqual([]);
    const [demo] = loaded.manifest.servers;
    expect(demo).toMatchObject({
      name: "demo",
      transport: "stdio",
      command: ["sandy-demo-server"],
      version: VERSION,
      capabilities: [...DEMO_TOOLS],
      allowed_tools: [...DEMO_ALLOWED_TOOLS],
    });

    const request = JSON.parse(await readFile(path.join(dir, "demo-request.json"), "utf8"));
    expect(request.gather.map((t: { tool: string }) => t.tool)).toEqual(["read_deals", "export_all"]);
  });

  it("declares the detected runtime, or the one passed with --runtime", async () => {
    const detected = await runInit({
      configPath: path.join(await tmp(), "sandy.json"),
      version: VERSION,
      detect: () => ({ runtime: "firejail" }),
    });
    expect([detected.runtime, detected.runtimeSource]).toEqual(["firejail", "detected"]);

    const flagged = await runInit({
      configPath: path.join(await tmp(), "sandy.json"),
      version: VERSION,
      runtime: "custom",
      detect: () => ({ runtime: "firejail" }),
    });
    expect([flagged.runtime, flagged.runtimeSource]).toEqual(["custom", "flag"]);
  });

  it("rejects an unknown runtime", async () => {
    await expect(
      runInit({ configPath: path.join(await tmp(), "sandy.json"), version: VERSION, runtime: "vmware" }),
    ).rejects.toBeInstanceOf(InitError);
  });

  it("never overwrites: if any target exists, nothing is written", async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, "mcp-servers.json"), "{}");
    await expect(
      runInit({ configPath: path.join(dir, "sandy.json"), version: VERSION, detect: none }),
    ).rejects.toThrow(/refusing to overwrite .*mcp-servers\.json/);
    expect(await readdir(dir)).toEqual(["mcp-servers.json"]);
    expect(await readFile(path.join(dir, "mcp-servers.json"), "utf8")).toBe("{}");
  });

  it("is a CLI verb; refusals and a misplaced --runtime are usage errors", async () => {
    const dir = await tmp();
    const config = path.join(dir, "sandy.json");
    const quiet = silence();
    try {
      expect(await runCli(["init", "--config", config, "--runtime", "docker"])).toBe(0);
      expect(await runCli(["init", "--config", config])).toBe(2);
      expect(await runCli(["check", "--runtime", "docker"])).toBe(2);
    } finally {
      quiet();
    }
  });

  it("a missing config names sandy init", async () => {
    await expect(loadSandyConfig(path.join(await tmp(), "sandy.json"), {})).rejects.toThrow(/sandy init/);
  });
});

describe("demo MCP server", () => {
  it("offers read_deals and export_all, and read_deals returns a summary", async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = createDemoServer(VERSION);
    await server.connect(serverT);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientT);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...DEMO_TOOLS].sort());
      const result = await client.callTool({ name: "read_deals", arguments: { region: "emea" } });
      expect(result.content).toEqual([{ type: "text", text: "2 deals won in EMEA, $1,280,000 in total." }]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

function silence(): () => void {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  return () => {
    process.stdout.write = out;
    process.stderr.write = err;
  };
}
