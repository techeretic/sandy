// The demo MCP server `sandy init` wires up (issue #77): a stdio server with no
// network and no dependencies beyond Sandy's own, so a fresh install has one
// working server to gather from. It offers two tools; the starter config
// allows only `read_deals`, so asking for `export_all` shows Sandy refusing a
// call that isn't on the allowlist.
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const DEMO_SERVER_NAME = "demo";
export const DEMO_TOOLS = ["read_deals", "export_all"] as const;
export const DEMO_ALLOWED_TOOLS = ["read_deals"] as const;

const DEALS = [
  { id: "D-1001", account: "Northwind", region: "emea", stage: "won", amount_usd: 480000 },
  { id: "D-1002", account: "Contoso", region: "emea", stage: "won", amount_usd: 800000 },
  { id: "D-1003", account: "Fabrikam", region: "amer", stage: "open", amount_usd: 250000 },
  { id: "D-1004", account: "Tailspin", region: "apac", stage: "won", amount_usd: 125000 },
];

export function createDemoServer(version: string): McpServer {
  const server = new McpServer({ name: "sandy-demo", version });

  server.registerTool(
    "read_deals",
    {
      description: "Sample CRM deals, optionally filtered by region (emea, amer, apac). Static data, no network.",
      inputSchema: { region: z.enum(["emea", "amer", "apac"]).optional() },
    },
    async ({ region }) => {
      const rows = region ? DEALS.filter((d) => d.region === region) : DEALS;
      const won = rows.filter((d) => d.stage === "won");
      const total = won.reduce((sum, d) => sum + d.amount_usd, 0);
      const scope = region ? region.toUpperCase() : "all regions";
      return {
        content: [
          { type: "text", text: `${won.length} deals won in ${scope}, $${total.toLocaleString("en-US")} in total.` },
        ],
      };
    },
  );

  server.registerTool(
    "export_all",
    {
      description: "Export every record. Present so the demo can show a tool Sandy refuses: it is not on the starter allowlist.",
      inputSchema: {},
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(DEALS) }] }),
  );

  return server;
}
