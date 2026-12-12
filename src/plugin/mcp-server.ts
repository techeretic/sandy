import { access } from "node:fs/promises";
import { z } from "zod";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  filesDeleteInput,
  filesListInput,
  filesMkdirInput,
  filesReadInput,
  filesRenameInput,
  filesWriteInput,
  gatherToolInput,
  modelUsageShape,
  reportToolInput,
  statusToolInput,
  writeApproveInput,
  writeRevokeInput,
  writeToolInput,
  importToolObject,
  importToolInput,
} from "./tools.js";

/**
 * The Sandy MCP server — how a host (Claude Code / Codex) reaches Sandy in
 * plugin mode (PL-01/PL-02).
 *
 * It is a thin adapter: each `sandy.*` tool is registered with its Zod shape
 * (from plugin/tools.ts — the single source of truth for the tool surface) and
 * its handler delegates to {@link SandyPluginAPI}. All the sandboxing, MCP
 * orchestration, file confinement, and audit logging happen inside Sandy; the
 * host LLM only ever sees provenance + gaps and can act on the declared
 * capabilities (PL-03).
 *
 * The server runs over stdio and is long-lived: one per host session. It binds
 * to exactly one `sandy.json`.
 */
export interface SandyMcpServerOptions {
  api: import("./api.js").SandyPluginAPI;
}

/** Sandy's MCP identity (scripts/set-version.mjs keeps the version in step). */
const SERVER_INFO = { name: "sandy", version: "0.6.0" };


// Wrap a host-facing handler so its result is JSON-encoded into an MCP text
// block, and any error is surfaced in-band (an LLM reads the tool result, so
// a thrown error is lost; a ToolInputError carries field-level issues the
// host can act on).
type ToolContent = { content: Array<{ type: "text"; text: string }> };
const text = (data: unknown): ToolContent => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
});
const wrap =
  (fn: (args: Record<string, unknown>) => Promise<unknown> | unknown): ((args: Record<string, unknown>) => Promise<ToolContent>) =>
  async (args) => {
    try {
      return text(await fn(args));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return text({ error: message, isError: true });
    }
  };

export function createSandyMcpServer(options: SandyMcpServerOptions): McpServer {
  const server = new McpServer(SERVER_INFO);
  registerSandyTools(server, options.api);
  return server;
}

type SandyApi = import("./api.js").SandyPluginAPI;
type LiveSession = import("./live.js").LiveSession;

/**
 * Register the full `sandy.*` tool set on a server (also used when setup mode
 * finishes). Given a {@link LiveSession}, every call first picks up config
 * changes on disk (issue #98), a result notes a reload under `configReload`,
 * and `sandy.reload` is registered too. Given a fixed API, the config is the
 * one it was built with.
 */
export function registerSandyTools(server: McpServer, source: SandyApi | LiveSession): void {
  const live = "use" in source ? source : undefined;
  const call =
    (handler: (args: Record<string, unknown>) => (api: SandyApi) => Promise<unknown> | unknown) =>
    async (args: Record<string, unknown>): Promise<ToolContent> => {
      try {
        if (!live) return text(await handler(args)(source as SandyApi));
        const { SandyPluginAPI } = await import("./api.js");
        const { value, notice } = await live.use((session) => handler(args)(new SandyPluginAPI(session)));
        if (!notice) return text(value);
        return text(value !== null && typeof value === "object" && !Array.isArray(value) ? { ...value, configReload: notice } : { result: value, configReload: notice });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return text({ error: message, isError: true });
      }
    };

  if (live) {
    server.registerTool(
      "sandy.reload",
      {
        title: "Reload Sandy's config",
        annotations: { title: "Reload Sandy's config", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description:
          "Pick up changes to sandy.json or its MCP server manifest now, e.g. after you edited it, or `sandy import --apply` ran in a terminal. " +
          "Every other sandy.* call also does this first, so this is only needed to check. A config that can't start is refused and the previous one keeps serving.",
        inputSchema: {},
      },
      wrap(async () => {
        const notice = await live.refresh();
        const servers = live.session.sandy.loaded.manifest.servers.map((s) => s.name);
        return { outcome: notice?.outcome ?? "unchanged", servers, ...(notice?.error ? { error: notice.error, isError: true } : {}) };
      }),
    );

    server.registerTool(
      "sandy.import",
      {
        title: "Add an MCP server",
        annotations: { title: "Add an MCP server", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description:
          "Add an MCP server to Sandy, in two steps. 1) Call with `source` (an https URL or a file in the sandbox holding an mcp-servers.json or MCP Registry server.json) and `tools` (the allowlist per server; ask the user which tools): " +
          "Sandy validates it, stages it and returns the review. A URL is fetched only after the user confirms in a dialog Sandy shows them. " +
          "2) Show the user the review; if they agree, call with `staged` (the returned hash) to apply it. The new server is usable on the next call, with no reconnect.",
        inputSchema: importToolObject.shape,
      },
      wrap((args) => importTool(server, live, args)),
    );
  }

  server.registerTool(
    "sandy.gather",
    {
      title: "Gather from MCP servers",
      annotations: { title: "Gather from MCP servers", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Gather data from declared internal services via MCP servers. Returns provenance-tracked claims and explicit gaps (never fabricated).",
      inputSchema: gatherToolInput.shape,
    },
    call((args) => (api) => api.gather(args)),
  );

  server.registerTool(
    "sandy.report",
    {
      title: "Gather and write a report",
      annotations: { title: "Gather and write a report", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Gather data and produce a provenance-tracked Markdown report written inside the sandbox. Returns the report path, content, claims, and gaps.",
      inputSchema: reportToolInput.shape,
    },
    call((args) => (api) => api.report(args)),
  );

  server.registerTool(
    "sandy.status",
    {
      title: "Sandy status",
      annotations: { title: "Sandy status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "Report Sandy's health: sandbox runtime + capability (reduced-mode) report and MCP server connectivity.",
      inputSchema: statusToolInput.shape,
    },
    call((args) => (api) => api.status(args)),
  );

  server.registerTool(
    "sandy.model.usage",
    {
      title: "Log model usage",
      annotations: { title: "Log model usage", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Report this host LLM's own model usage (token counts) so it is recorded in Sandy's audit log (AU-01). " +
        "The host is the engine (PL-03); call this after a turn to log its model invocation. Returns the audit seq.",
      inputSchema: modelUsageShape,
    },
    call((args) => (api) => api.modelUsage(args)),
  );

  server.registerTool(
    "sandy.write",
    {
      title: "Approved write-back",
      annotations: { title: "Approved write-back", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description:
        "Write back to an internal system via an MCP tool. Approval-gated (Q6): each task must be on the admin write allowlist AND carry an explicit per-write approval " +
        "(ask the user first; approvals are single-use, time-bound, and audited). Tasks without a valid approval are refused, never auto-approved — " +
        "the result's needsApproval lists the legal-but-unapproved tasks for you to put to the user.",
      inputSchema: writeToolInput.shape,
    },
    call((args) => (api) => api.write(args)),
  );

  server.registerTool(
    "sandy.write.approve",
    {
      title: "Approve a write",
      annotations: { title: "Approve a write", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Record a per-write approval ahead of time (the user's consent, Q6). A later sandy.write for the same task then proceeds on it. Approvals are single-use and time-bound; the result's expiresAt says how long the consent lasts.",
      inputSchema: writeApproveInput.shape,
    },
    call((args) => (api) => api.writeApprove(args)),
  );

  server.registerTool(
    "sandy.write.revoke",
    {
      title: "Revoke a write approval",
      annotations: { title: "Revoke a write approval", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "Revoke a pending write approval before it is used (the user withdraws consent). With approver given, only that approver's approval is revoked; without it, every pending approval for the task. A revoked pair can never approve a write again.",
      inputSchema: writeRevokeInput.shape,
    },
    call((args) => (api) => api.writeRevoke(args)),
  );

  server.registerTool(
    "sandy.files.read",
    {
      title: "Read a sandbox file",
      annotations: { title: "Read a sandbox file", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: "Read a text file inside the sandbox working root.",
      inputSchema: filesReadInput.shape,
    },
    call((args) => (api) => api.filesRead(args)),
  );

  server.registerTool(
    "sandy.files.list",
    {
      title: "List sandbox files",
      annotations: { title: "List sandbox files", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: "List entries under a directory inside the sandbox.",
      inputSchema: filesListInput.shape,
    },
    call((args) => (api) => api.filesList(args)),
  );

  server.registerTool(
    "sandy.files.write",
    {
      title: "Write a sandbox file",
      annotations: { title: "Write a sandbox file", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Create or overwrite a file inside the sandbox. Confirmation-gated ops return needsConfirmation.",
      inputSchema: filesWriteInput.shape,
    },
    call((args) => (api) => api.filesWrite(args)),
  );

  server.registerTool(
    "sandy.files.delete",
    {
      title: "Delete a sandbox file",
      annotations: { title: "Delete a sandbox file", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: "Delete a file or directory inside the sandbox. Confirmation-gated.",
      inputSchema: filesDeleteInput.shape,
    },
    call((args) => (api) => api.filesDelete(args)),
  );

  server.registerTool(
    "sandy.files.mkdir",
    {
      title: "Make a sandbox folder",
      annotations: { title: "Make a sandbox folder", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: "Create a directory inside the sandbox. Confirmation-gated by policy.",
      inputSchema: filesMkdirInput.shape,
    },
    call((args) => (api) => api.filesMkdir(args)),
  );

  server.registerTool(
    "sandy.files.rename",
    {
      title: "Rename a sandbox file",
      annotations: { title: "Rename a sandbox file", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description: "Rename/move a file or directory inside the sandbox. Confirmation-gated.",
      inputSchema: filesRenameInput.shape,
    },
    call((args) => (api) => api.filesRename(args)),
  );
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

const SETUP_INSTRUCTIONS =
  "Sandy is running inside its sandbox but this folder has no sandy.json yet, so only setup tools are available. " +
  "Call sandy.init to write a starter config (a demo MCP server and demo-request.json); Sandy's full tool set " +
  "(sandy.gather, sandy.report, sandy.files.*, ...) then appears in this same session, with no reconnect.";

/**
 * Setup mode (issue #96): the server for a folder with no config yet. Instead
 * of exiting (which a host shows as a failed server until someone reconnects
 * it), it offers `sandy.init` and `sandy.status`. `sandy.init` writes the
 * starter config, composes Sandy from it exactly as a normal start does
 * (sandbox check, MCP fleet, audit), then swaps in the full tool set and
 * notifies the host (`tools/list_changed`).
 *
 * The sandbox rule holds: setup mode starts only when a boundary is detected;
 * a bare host gets the same refusal as before, just with a setup hint.
 */
export async function startSandySetupServer(
  configPath: string,
  transport: Transport,
  options: import("./state.js").SandyPluginOptions = {},
): Promise<McpServer> {
  const { detectRuntime } = await import("../sandbox/detect.js");
  const { SANDBOX_RUNTIMES } = await import("../config/schema.js");
  const { runInit } = await import("../init.js");
  const { LiveSession } = await import("./live.js");

  const detection = (options.detection ?? detectRuntime)();
  if (detection.runtime === "none") {
    throw new Error(
      `no config at ${configPath} and no sandbox detected. Sandy only starts inside a sandbox: ` +
        "run it in Docker (the Claude Code plugin does this for you), or write a config with `sandy init --runtime <rt>` inside your sandbox.",
    );
  }

  const server = new McpServer(SERVER_INFO, { instructions: SETUP_INSTRUCTIONS });
  let live: LiveSession | undefined;
  const setupTools: RegisteredTool[] = [];

  setupTools.push(
    server.registerTool(
      "sandy.status",
      {
        title: "Sandy status",
        annotations: { title: "Sandy status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: "Report Sandy's state. Before setup: not configured yet; call sandy.init.",
        inputSchema: {},
      },
      wrap(async () => ({
        configured: false,
        config: configPath,
        sandbox: detection.runtime,
        next: "Call sandy.init to write a starter config and turn on Sandy's tools.",
      })),
    ),
  );

  setupTools.push(
    server.registerTool(
      "sandy.init",
      {
        title: "Set Sandy up in this folder",
        annotations: { title: "Set Sandy up in this folder", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description:
          "Set Sandy up in this folder: write a starter sandy.json (with a demo MCP server and demo-request.json; never overwrites), " +
          "then turn on Sandy's full tool set in this session. If a sandy.json already exists, it is loaded instead.",
        inputSchema: {
          runtime: z
            .enum(SANDBOX_RUNTIMES)
            .optional()
            .describe(`Sandbox runtime to declare. Default: the detected one (${detection.runtime}).`),
        },
      },
      wrap(async (args) => {
        let written: string[] = [];
        if (!(await exists(configPath))) {
          const result = await runInit({
            configPath,
            runtime: args["runtime"] as string | undefined,
            version: SERVER_INFO.version,
            detect: () => detection,
          });
          written = result.written;
        }
        try {
          live = await LiveSession.open(configPath, options);
        } catch (err) {
          return {
            configured: false,
            written,
            error: `${configPath} exists but Sandy could not start from it: ${(err as Error).message}`,
            next: "Fix the config, then call sandy.init again to load it.",
            isError: true,
          };
        }
        // Swap the tool set with one tools/list_changed, not one per tool.
        const notify = server.sendToolListChanged.bind(server);
        server.sendToolListChanged = () => {};
        try {
          for (const tool of setupTools.splice(0)) tool.remove();
          registerSandyTools(server, live);
        } finally {
          server.sendToolListChanged = notify;
        }
        notify();
        return {
          configured: true,
          written,
          config: configPath,
          sandbox: detection.runtime,
          next:
            "Sandy is ready; its tools are now available. Try the demo: call sandy.gather with the goal and gather " +
            "tasks from demo-request.json. One call succeeds; export_all is refused because it is not on the allowlist.",
        };
      }),
    ),
  );

  closeSessionWithServer(server, () => live?.close());
  await server.connect(transport);
  return server;
}

/**
 * Closing the server closes the session too, and waits for it, so the audit log
 * is flushed before `close()` resolves (#129). A transport that closes on its
 * own (the client went away) still closes the session.
 */
function closeSessionWithServer(server: McpServer, closeSession: () => Promise<void> | undefined): void {
  server.server.onclose = () => {
    void closeSession();
  };
  const closeServer = server.close.bind(server);
  server.close = async () => {
    await closeServer();
    await closeSession();
  };
}

/**
 * Build and start the stdio Sandy MCP server for a config path. Intended as a
 * module entry point: `node dist/plugin/mcp-server.js <sandy.json>`.
 */
export async function startSandyMcpServer(
  configPath: string,
  transport: Transport = new StdioServerTransport(),
  options: import("./state.js").SandyPluginOptions = {},
): Promise<McpServer> {
  const server = (await exists(configPath))
    ? await startConfiguredServer(configPath, transport, options)
    : // No config yet: start in setup mode rather than exit (issue #96).
      await startSandySetupServer(configPath, transport, options);
  if (transport instanceof StdioServerTransport) exitWhenStdinEnds(server);
  return server;
}

/**
 * The SDK's stdio transport doesn't react to stdin ending, and connected MCP
 * server children keep Node alive, so a client that closes stdin would leave
 * Sandy (and its container) running (issue #104). Close the server, which
 * closes the session and every MCP child, then exit.
 */
function exitWhenStdinEnds(server: McpServer): void {
  process.stdin.once("end", () => {
    void server.close().finally(() => {
      setTimeout(() => process.exit(0), 2000).unref();
    });
  });
}

async function startConfiguredServer(
  configPath: string,
  transport: Transport,
  options: import("./state.js").SandyPluginOptions,
): Promise<McpServer> {
  // Follow the config on disk: a change is picked up before the next call (issue #98).
  const { LiveSession } = await import("./live.js");
  const live = await LiveSession.open(configPath, options);
  const server = new McpServer(SERVER_INFO);
  registerSandyTools(server, live);
  closeSessionWithServer(server, () => live.close());
  await server.connect(transport);
  return server;
}

export interface SandyMcpHttpStartOptions {
  host: string;
  port: number;
  allowedOrigins?: readonly string[];
  token?: string;
  /** Composition overrides (audit file, test doubles). */
  plugin?: import("./state.js").SandyPluginOptions;
}

/**
 * Build and start Sandy's MCP server over Streamable HTTP (decision #13).
 * Same startup as stdio — `createSandy` runs the sandbox check and connects
 * the fleet — then one MCP server per HTTP session over the shared API.
 */
export async function startSandyMcpHttpServer(
  configPath: string,
  options: SandyMcpHttpStartOptions,
): Promise<{ http: import("./mcp-http.js").SandyMcpHttpServer; audit: import("../audit/logger.js").AuditLogger; close: () => Promise<void> }> {
  const { SessionCache } = await import("./state.js");
  const { SandyPluginAPI } = await import("./api.js");
  const { SandyMcpHttpServer } = await import("./mcp-http.js");
  const cache = new SessionCache(options.plugin ?? {});
  const session = await cache.get(configPath);
  const api = new SandyPluginAPI(session);
  const http = new SandyMcpHttpServer({
    createServer: () => createSandyMcpServer({ api }),
    audit: session.sandy.audit,
    host: options.host,
    port: options.port,
    ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
    ...(options.token !== undefined ? { token: options.token } : {}),
  });
  try {
    await http.start();
  } catch (err) {
    await cache.closeAll();
    throw err;
  }
  return {
    http,
    audit: session.sandy.audit,
    close: async () => {
      await http.close();
      await cache.closeAll();
    },
  };
}

// Entry point: `node dist/plugin/mcp-server.js <sandy.json>`.
// Guarded so importing this module (tests) never starts a server.
import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const entry = process.argv[1];
const isDirectRun = !!entry && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entry);
if (isDirectRun) {
  const configPath = path.resolve(process.argv[2] ?? process.env["SANDY_CONFIG"] ?? "sandy.json");
  startSandyMcpServer(configPath).catch((err) => {
    process.stderr.write(`sandy mcp-server: ${(err as Error).message}\n`);
    process.exitCode = 1;
  });
}

/**
 * `sandy.import` (issue #100): stage an MCP server from a URL or a sandbox
 * file, or apply a staged one. The trust model is the CLI's: a URL is the one
 * human-confirmed egress exception, so the user confirms it in the client's
 * own dialog (MCP elicitation). The model can't answer that dialog, and a
 * client that can't show one gets no fetch.
 */
/** The two answers the import dialog offers: the values are the labels, so any client shows them readably. */
const FETCH_YES = "Yes, fetch it once";
const FETCH_NO = "No, don't fetch";

async function importTool(server: McpServer, live: import("./live.js").LiveSession, args: Record<string, unknown>): Promise<unknown> {
  const parsed = importToolInput.safeParse(args);
  if (!parsed.success) throw new Error(`invalid sandy.import input: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  const body = parsed.data;
  const { applyStagedImport, runImport, ImportError } = await import("../import.js");
  const configPath = live.configFile;
  const run = await live.use(async (session) => {
    const audit = session.sandy.audit;
    try {
      if (body.staged !== undefined) {
        return { result: await applyStagedImport(body.staged, { configPath, audit }) };
      }
      const source = body.source!;
      const common = { configPath, audit, ...(body.tools ? { tools: body.tools } : {}), ...(body.registrySource ? { registrySource: body.registrySource } : {}) };
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
        if (!/^https?:\/\//i.test(source)) return { refused: `only http(s) URLs can be imported, not ${source}` };
        if (server.server.getClientCapabilities()?.elicitation === undefined) {
          return {
            refused:
              "This client can't show the confirmation dialog Sandy needs before it fetches a URL, so nothing was fetched. " +
              "Save the manifest into the project and import that file, or run `sandy import <url>` in a terminal.",
          };
        }
        const confirm = async (): Promise<boolean> => {
          const answer = await server.server.elicitInput(
            {
              mode: "form",
              message:
                `Sandy wants to fetch ${source} once, to read an MCP server's manifest. ` +
                "It's the only network access Sandy makes outside your allowlist, and it's recorded in the audit log. Nothing is added until you review it. " +
                `Choose "${FETCH_YES}" to allow it, or "${FETCH_NO}" to stop.`,
              requestedSchema: {
                type: "object",
                properties: {
                  decision: {
                    type: "string",
                    title: "Allow this fetch?",
                    description: `Pick "${FETCH_YES}" and submit to allow it. Anything else fetches nothing.`,
                    enum: [FETCH_NO, FETCH_YES],
                    default: FETCH_NO,
                  },
                },
                required: ["decision"],
              },
            },
            { timeout: 10 * 60_000 },
          );
          const allowed = answer.action === "accept" && answer.content?.["decision"] === FETCH_YES;
          audit.append("import_consent", { url: source, decision: allowed ? "allowed" : answer.action === "accept" ? "declined" : answer.action, via: "elicitation" });
          return allowed;
        };
        return { result: await runImport({ url: source }, { ...common, confirm }) };
      }
      // A file: inside the sandbox only, by the same real-path check as sandy.files.*.
      const file = await session.sandy.enforcer.paths.resolve(path.resolve(path.dirname(configPath), source));
      return { result: await runImport({ file }, common) };
    } catch (err) {
      if (err instanceof ImportError) return { refused: err.message };
      throw err;
    }
  });
  const outcome = run.value;
  if ("refused" in outcome) return { imported: false, error: outcome.refused, isError: true };
  const r = outcome.result!;
  if (!r.applied) {
    return {
      staged: r.hash,
      source: r.source,
      format: r.format,
      review: r.review,
      next: `Show the user this review: the servers, the exact command or URL each runs, the tools each may use, any network lines and env vars. If they agree, call sandy.import with staged: "${r.hash}".`,
    };
  }
  // Applied: load the new config now, so the next call can use the server.
  const notice = await live.refresh();
  return {
    applied: true,
    review: r.review,
    reload: notice?.outcome ?? "unchanged",
    servers: live.session.sandy.loaded.manifest.servers.map((s) => s.name),
    ...(notice?.error ? { error: notice.error, isError: true } : {}),
  };
}
