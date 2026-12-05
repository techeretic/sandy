import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuditLogger } from "../audit/logger.js";

/**
 * Sandy's MCP server over Streamable HTTP (decision #13) — for clients that
 * can't spawn a stdio child, such as a browser-based MCP tester.
 *
 *  - **Loopback only.** Binding anywhere else is refused (no override).
 *  - **Host check.** The `Host` header must name a loopback address on the
 *    bound port, so a DNS-rebound name can't reach it from a web page.
 *  - **Origin allowlist.** No `Origin` (curl, Node) is accepted; a browser
 *    request only from this server's own origin or an exact `allowedOrigins`
 *    entry. CORS headers go only to allowed origins.
 *  - **Optional bearer token** for shared hosts.
 *  - **Every request audited** (`mcp_ingress`): method, path, origin, the
 *    JSON-RPC method names, status, a hash of the session id. Never params.
 *
 * Egress is unchanged: tool calls run through the same Sandy API — the same
 * allowlist, NetworkGuard and audit log as stdio.
 */
export interface SandyMcpHttpOptions {
  /** Builds one MCP server per session (all share the same Sandy). */
  createServer: () => McpServer;
  audit: AuditLogger;
  /** Loopback host. Default 127.0.0.1. */
  host?: string;
  /** Port; 0 picks a free one. Default 0. */
  port?: number;
  /** Browser origins allowed besides the server's own, matched exactly (e.g. "https://prathamesh.tools"). */
  allowedOrigins?: readonly string[];
  /** If set, every request must carry `Authorization: Bearer <token>`. */
  token?: string;
  /** Most concurrent sessions. Default 32. */
  maxSessions?: number;
  /** Largest request body. Default 4 MiB. */
  maxBodyBytes?: number;
}

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
export const MCP_HTTP_PATH = "/mcp";

/** Fail-closed: asked to bind off-loopback. */
export class McpHttpBindError extends Error {
  override name = "McpHttpBindError";
}

/** Parse `HOST:PORT`, `[::1]:PORT` or `PORT` (host defaults to 127.0.0.1). */
export function parseHttpAddress(value: string): { host: string; port: number } {
  const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value) ?? /^()()(\d+)$/.exec(value);
  const port = Number(m?.[3]);
  if (!m || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new McpHttpBindError(`--http expects HOST:PORT on loopback, e.g. 127.0.0.1:7801 (got "${value}")`);
  }
  const host = m[1] || m[2] || "127.0.0.1";
  assertLoopback(host);
  return { host, port };
}

function assertLoopback(host: string): void {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new McpHttpBindError(
      `refusing to serve MCP over HTTP on "${host}": loopback only (127.0.0.1, localhost or ::1). It must never be network-exposed.`,
    );
  }
}

function hostOnly(hostHeader: string): { name: string; port: string } | undefined {
  const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(hostHeader);
  if (!m) return undefined;
  return { name: (m[1] ?? m[2] ?? "").toLowerCase(), port: m[3] ?? "80" };
}

function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

const sessionHash = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 12);

/** JSON-RPC method names in a body (a response is recorded as "response"). */
function rpcMethods(body: unknown): string[] {
  const items = Array.isArray(body) ? body : [body];
  return items.map((m) => (m && typeof m === "object" && typeof (m as { method?: unknown }).method === "string" ? (m as { method: string }).method : "response"));
}

function isInitialize(body: unknown): boolean {
  return rpcMethods(body).includes("initialize");
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly rpcCode = -32000,
  ) {
    super(message);
  }
}

const ALLOW_HEADERS = "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID";
const EXPOSE_HEADERS = "Mcp-Session-Id, Mcp-Protocol-Version";

export class SandyMcpHttpServer {
  private readonly options: SandyMcpHttpOptions;
  private readonly host: string;
  private readonly origins: ReadonlySet<string>;
  private readonly sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer }>();
  private http: Server | null = null;

  constructor(options: SandyMcpHttpOptions) {
    this.options = options;
    this.host = options.host ?? "127.0.0.1";
    assertLoopback(this.host);
    for (const o of options.allowedOrigins ?? []) {
      if (o === "*" || new URL(o).origin !== o) throw new McpHttpBindError(`--allow-origin expects an exact origin like https://example.com (got "${o}")`);
    }
    this.origins = new Set(options.allowedOrigins ?? []);
  }

  get port(): number {
    const addr = this.http?.address() as AddressInfo | null | undefined;
    return addr?.port ?? this.options.port ?? 0;
  }

  get url(): string {
    const h = this.host.includes(":") ? `[${this.host}]` : this.host;
    return `http://${h}:${this.port}${MCP_HTTP_PATH}`;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  async start(): Promise<void> {
    if (this.http) return;
    const http = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(this.options.port ?? 0, this.host, () => resolve());
    });
    this.http = http;
  }

  async close(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of sessions) {
      try {
        await s.server.close();
      } catch {
        // already closed
      }
    }
    const http = this.http;
    this.http = null;
    if (http) {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  }

  /** An allowed browser origin, or undefined if the request is not from a browser. Throws 403 otherwise. */
  private checkOrigin(req: IncomingMessage): string | undefined {
    const origin = req.headers.origin;
    if (origin === undefined) return undefined;
    if (origin === `http://${req.headers.host ?? ""}` || this.origins.has(origin)) return origin;
    throw new HttpError(403, `origin ${origin} is not allowed (start Sandy with --allow-origin ${origin} to allow it)`);
  }

  private checkHost(req: IncomingMessage): void {
    const h = hostOnly(req.headers.host ?? "");
    if (!h || !LOOPBACK_HOSTS.has(h.name.replace(/^\[|\]$/g, "")) || h.port !== String(this.port)) {
      throw new HttpError(403, `host ${req.headers.host ?? "(none)"} is not this loopback server`);
    }
  }

  private checkToken(req: IncomingMessage): void {
    const token = this.options.token;
    if (token === undefined) return;
    const got = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (got === undefined || !sameSecret(got, token)) throw new HttpError(401, "missing or wrong bearer token");
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    const max = this.options.maxBodyBytes ?? 4 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > max) throw new HttpError(413, `request body exceeds ${max} bytes`);
      chunks.push(chunk as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new HttpError(400, "body is not valid JSON", -32700);
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = req.method ?? "GET";
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const origin = req.headers.origin ?? null;
    let rpc: string[] = [];
    let session = req.headers["mcp-session-id"] as string | undefined;
    res.on("close", () => {
      this.options.audit.append("mcp_ingress", {
        method,
        path,
        origin,
        rpc,
        status: res.statusCode,
        session: session ? sessionHash(session) : null,
        durationMs: Date.now() - started,
      });
    });

    let allowedOrigin: string | undefined;
    try {
      this.checkHost(req);
      allowedOrigin = this.checkOrigin(req);
      if (allowedOrigin !== undefined) {
        res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Expose-Headers", EXPOSE_HEADERS);
      }
      if (path !== MCP_HTTP_PATH) throw new HttpError(404, `not found; the MCP endpoint is ${MCP_HTTP_PATH}`);
      if (method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", ALLOW_HEADERS);
        res.setHeader("Access-Control-Max-Age", "600");
        // Chrome's Private Network Access: a public page asking for loopback.
        if (allowedOrigin !== undefined && req.headers["access-control-request-private-network"] === "true") {
          res.setHeader("Access-Control-Allow-Private-Network", "true");
        }
        res.writeHead(204).end();
        return;
      }
      this.checkToken(req);

      const body = method === "POST" ? await this.readBody(req) : undefined;
      if (body !== undefined) rpc = rpcMethods(body);

      let entry = session ? this.sessions.get(session) : undefined;
      if (session && !entry) throw new HttpError(404, "session not found (it expired or the server restarted); initialize again", -32001);
      if (!entry) {
        if (method !== "POST" || !isInitialize(body)) throw new HttpError(400, "no session: send initialize first (without Mcp-Session-Id)");
        if (this.sessions.size >= (this.options.maxSessions ?? 32)) throw new HttpError(503, "too many open sessions; close one (DELETE) and retry");
        const server = this.options.createServer();
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (id) => {
            session = id;
            this.sessions.set(id, { transport, server });
          },
          onsessionclosed: (id) => {
            this.sessions.delete(id);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) this.sessions.delete(transport.sessionId);
        };
        await server.connect(transport);
        entry = { transport, server };
      }
      await entry.transport.handleRequest(req, res, body);
    } catch (err) {
      const e = err instanceof HttpError ? err : new HttpError(500, err instanceof Error ? err.message : String(err), -32603);
      if (!res.headersSent) {
        res.writeHead(e.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: e.rpcCode, message: e.message }, id: null }));
      } else {
        res.end();
      }
    }
  }
}
