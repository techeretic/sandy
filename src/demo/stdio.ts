// Entry for `sandy-demo-server`: the demo MCP server over stdio.
import { createRequire } from "node:module";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDemoServer } from "./server.js";

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };
await createDemoServer(version).connect(new StdioServerTransport());
