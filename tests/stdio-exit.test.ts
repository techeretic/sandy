// Issue #104: `sandy-mcp` over stdio exits when the client closes stdin, even
// with a connected MCP server child (which would otherwise keep Node alive).
// Spawns the built server (dist/), like the package test.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runInit } from "../src/init.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("sandy-mcp over stdio", () => {
  it("exits after stdin closes, with a connected MCP server", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-eof-"));
    try {
      const config = path.join(dir, "sandy.json");
      // `custom` is the operator-declared boundary, so this runs on a bare CI host.
      await runInit({ configPath: config, version: "1.0.0", runtime: "custom" });
      // Run the demo server by path, so it connects without being on PATH.
      await writeFile(
        path.join(dir, "mcp-servers.json"),
        JSON.stringify({
          servers: [
            {
              name: "demo",
              transport: "stdio",
              command: [process.execPath, path.join(root, "bin/sandy-demo-server.js")],
              version: "1.0.0",
              capabilities: ["read_deals", "export_all"],
              allowed_tools: ["read_deals"],
            },
          ],
        }),
      );

      const child = spawn(process.execPath, [path.join(root, "bin/sandy-mcp.js"), config], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

      let out = "";
      const status = new Promise<string>((resolve) => {
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString();
          if (out.includes('"id":2')) resolve(out);
        });
      });
      const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sandy.status", arguments: {} } });
      expect(await status).toContain("demo");
      expect(out).toMatch(/\\"connected\\": \[\\n\s*\\"demo\\"/);

      const started = Date.now();
      child.stdin.end();
      const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 8000))]);
      if (code === "timeout") child.kill("SIGKILL");
      expect(code, "exited after stdin closed").toBe(0);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
