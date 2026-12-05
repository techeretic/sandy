#!/usr/bin/env node
// Sandy's MCP server (plugin mode) as an installed command:
//   sandy-mcp [sandy.json]                      stdio (what a host spawns)
//   sandy-mcp [sandy.json] --http 127.0.0.1:7801 [--allow-origin <o>] [--token-env VAR]
// (SANDY_CONFIG or ./sandy.json when no path is given). Same as `sandy mcp …`;
// stdio is the same entry as `node dist/plugin/mcp-server.js`.
import path from "node:path";

const args = process.argv.slice(2);
if (args.some((a) => a.startsWith("-"))) {
  const { runCli } = await import("../dist/cli.js");
  process.exitCode = await runCli(["mcp", ...args]);
} else {
  const { startSandyMcpServer } = await import("../dist/plugin/mcp-server.js");
  const configPath = path.resolve(args[0] ?? process.env["SANDY_CONFIG"] ?? "sandy.json");
  startSandyMcpServer(configPath).catch((err) => {
    process.stderr.write(`sandy-mcp: ${err.message}\n`);
    process.exitCode = 1;
  });
}
