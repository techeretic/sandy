#!/usr/bin/env node
// Sandy's stdio MCP server (plugin mode) as an installed command:
//   sandy-mcp [sandy.json]   (or SANDY_CONFIG; defaults to ./sandy.json)
// Same entry as `node dist/plugin/mcp-server.js`, which the plugin manifest uses.
import path from "node:path";
import { startSandyMcpServer } from "../dist/plugin/mcp-server.js";

const configPath = path.resolve(process.argv[2] ?? process.env["SANDY_CONFIG"] ?? "sandy.json");
startSandyMcpServer(configPath).catch((err) => {
  process.stderr.write(`sandy-mcp: ${err.message}\n`);
  process.exitCode = 1;
});
