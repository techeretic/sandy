// Browser-safe: no Node built-ins, no stdio, no config loader. The Node-only
// pieces (stdio spawn, stderr tails, the file audit log) are injected by
// `ManagedServer`; a browser passes its own transport factory and sink.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpCallError, NullAuditSink, type HealthState, type McpAuditSink, type RetryPolicy } from "./types.js";
import { resolveRetryPolicy, withRetry } from "./retry.js";
import { tapTransport, type McpMessageHook } from "./tap.js";

/** Sandy's client identity on the wire. */
export const CLIENT_INFO = { name: "sandy", version: "0.3.0" } as const;

/** What the client needs to know about the server it talks to. */
export interface McpClientTarget {
  name: string;
  /**
   * Tools that may be called (MCP-07). A call to anything else is refused
   * before it reaches the wire. "all" is an explicit caller choice for a
   * general-purpose client (a tester); Sandy's own config never produces it.
   */
  allowedTools: readonly string[] | "all";
}

export interface SandyMcpClientOptions {
  server: McpClientTarget;
  /** Builds a fresh transport for each connection attempt. */
  transport: () => Transport;
  retry?: Partial<RetryPolicy>;
  /** Per-request timeout. Default 30000 ms. */
  requestTimeoutMs?: number;
  /** Audit sink for calls (args by hash only). Default: discard. */
  audit?: McpAuditSink;
  /** Optional observer for every raw JSON-RPC message (see `tapTransport`). */
  onMessage?: McpMessageHook;
  /**
   * Optional: explain a failed connect from the transport that failed (Node
   * uses it for a stdio server's stderr tail). Appended to the error message.
   */
  describeConnectFailure?: (transport: Transport) => Promise<string | undefined>;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** sha256 (hex) of the canonicalized arguments, via Web Crypto (Node 22 + browsers). */
export async function hashArgs(args: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalize(args));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Extract a short human-readable message from a failed tool result. */
function toolResultText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> })?.content;
  if (!Array.isArray(content)) return "tool reported an error";
  const texts = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text);
  return texts.length > 0 ? texts.join(" ") : "tool reported an error";
}

const RETRYABLE_MCP_ERROR_CODES = new Set([
  -32001, // RequestTimeout (MCP extension)
  -32603, // InternalError
]);

function isRetryableError(err: unknown): boolean {
  if (err instanceof McpCallError) return err.retryable;
  // SDK protocol errors (McpError): retry only transient-looking codes,
  // never parse/validation/method errors.
  if (err instanceof Error && err.name === "McpError") {
    const code = (err as { code?: number }).code;
    return typeof code === "number" && RETRYABLE_MCP_ERROR_CODES.has(code);
  }
  const message = err instanceof Error ? err.message : String(err);
  return /timeout|ECONN|ECONNRESET|EAI_AGAIN|socket|fetch failed|network/i.test(message);
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Sandy's MCP client for one server. Runs in Node and in browsers.
 *
 * Enforces the tool allowlist (MCP-07), retries with backoff (MCP-11),
 * explicit health (MCP-09) and audits every call with args by hash (AU-01/02).
 */
export class SandyMcpClient {
  readonly name: string;

  protected readonly options: SandyMcpClientOptions;
  protected readonly retry: RetryPolicy;
  protected readonly timeoutMs: number;
  protected readonly audit: McpAuditSink;
  protected client: Client | null = null;
  private health: HealthState = { state: "disconnected", detail: "not connected", at: new Date().toISOString() };
  private closed = false;

  constructor(options: SandyMcpClientOptions) {
    this.name = options.server.name;
    this.options = options;
    this.retry = resolveRetryPolicy(options.retry);
    this.timeoutMs = options.requestTimeoutMs ?? 30_000;
    this.audit = options.audit ?? new NullAuditSink();
  }

  /** Is `tool` callable under the allowlist? */
  allows(tool: string): boolean {
    const allowed = this.options.server.allowedTools;
    return allowed === "all" || allowed.includes(tool);
  }

  get isHealthy(): boolean {
    return this.health.state === "connected";
  }

  getHealth(): HealthState {
    return this.health;
  }

  protected setHealth(state: HealthState["state"], detail: string): void {
    this.health = { state, detail, at: new Date().toISOString() };
  }

  /** The server's identity and capabilities from `initialize`, once connected. */
  get serverInfo(): { name: string; version: string } | undefined {
    return this.client?.getServerVersion();
  }

  get serverCapabilities(): ReturnType<Client["getServerCapabilities"]> {
    return this.client?.getServerCapabilities();
  }

  /** Open a transport and run `initialize`. Releases everything on failure. */
  protected async open(): Promise<Client> {
    const client = new Client({ ...CLIENT_INFO });
    const raw = this.options.transport();
    const transport = this.options.onMessage ? tapTransport(raw, this.options.onMessage) : raw;
    try {
      await client.connect(transport);
      return client;
    } catch (err) {
      // A failed connect can leave the transport holding OS handles or an
      // in-flight socket: release it, so nothing is orphaned (MCP-10).
      try {
        await transport.close();
      } catch {
        // transport may already be torn down
      }
      try {
        await client.close();
      } catch {
        // client never fully connected
      }
      const why = await this.options.describeConnectFailure?.(raw);
      if (why !== undefined && err instanceof Error) err.message = `${err.message} (${why})`;
      throw err;
    }
  }

  /**
   * Connect and validate (MCP-03). Throws on failure — the caller treats that
   * as a terminal, explicit state for this server (MCP-10).
   */
  async connect(): Promise<void> {
    if (this.closed) throw new McpCallError(this.name, "*", "server-unhealthy", "server is closed", false);
    let client: Client;
    try {
      client = await this.open();
    } catch (err) {
      this.setHealth("unreachable", `connect failed: ${errorText(err)}`);
      throw err;
    }

    // Confirm every allowed tool exists on the server. A missing tool is
    // "degraded", not a silent gap.
    const allowed = this.options.server.allowedTools;
    let available: Set<string>;
    try {
      const { tools } = await client.listTools();
      available = new Set(tools.map((t) => t.name));
    } catch (err) {
      // Some servers do not implement tools/list; we still connected.
      this.setHealth("degraded", `connected but tools/list failed: ${errorText(err)}`);
      this.client = client;
      return;
    }
    this.client = client;
    const missing = allowed === "all" ? [] : allowed.filter((t) => !available.has(t));
    const count = allowed === "all" ? available.size : allowed.length;
    if (missing.length > 0) {
      this.setHealth("degraded", `connected; allowed tool(s) missing on server: ${missing.join(", ")}`);
    } else {
      this.setHealth("connected", `connected; ${count} tool(s) available`);
    }
  }

  /** The live client, or an explicit refusal naming the operation. */
  protected requireClient(operation: string): Client {
    if (this.closed) throw new McpCallError(this.name, operation, "server-unhealthy", "server is closed", false);
    if (!this.client) throw new McpCallError(this.name, operation, "server-unreachable", "not connected", false);
    return this.client;
  }

  /**
   * Call a tool and return the full result. Enforces the allowlist, retries
   * transient failures, and audits the call (args by hash — AU-02). A tool
   * that reports `isError` is a protocol failure: thrown, never retried.
   */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const client = this.requireClient(name);
    // MCP-07: refused before anything hits the wire.
    if (!this.allows(name)) {
      throw new McpCallError(this.name, name, "tool-not-allowed", `tool "${name}" is not in the allowlist for server "${this.name}"`, false);
    }

    const argsHash = await hashArgs(args);
    const record = (outcome: "ok" | "error", durationMs: number, error?: string): void => {
      this.audit.record({ server: this.name, tool: name, argsHash, at: new Date().toISOString(), durationMs, outcome, error });
    };

    try {
      const result = await withRetry(
        this.retry,
        async () => {
          const started = Date.now();
          try {
            const res = await client.callTool({ name, arguments: args }, undefined, { timeout: this.timeoutMs });
            if ((res as { isError?: boolean }).isError) {
              const detail = toolResultText(res);
              record("error", Date.now() - started, detail);
              throw new McpCallError(this.name, name, "protocol", `tool "${this.name}/${name}" reported an error: ${detail}`, false);
            }
            record("ok", Date.now() - started);
            return res as Record<string, unknown>;
          } catch (err) {
            if (err instanceof McpCallError) throw err;
            record("error", Date.now() - started, errorText(err));
            throw new McpCallError(
              this.name,
              name,
              /timeout/i.test(errorText(err)) ? "timeout" : "transport",
              `call to "${this.name}/${name}" failed: ${errorText(err)}`,
              isRetryableError(err),
            );
          }
        },
        (err) => err instanceof McpCallError && err.retryable,
      );
      if (this.health.state !== "connected") this.setHealth("connected", "recovered");
      return result;
    } catch (err) {
      if (err instanceof McpCallError && err.reason !== "tool-not-allowed") {
        this.setHealth("degraded", `last call to "${name}" failed: ${err.message}`);
      }
      throw err;
    }
  }

  /** Disconnect and release resources. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const client = this.client;
    this.client = null;
    this.setHealth("disconnected", "closed");
    if (client) {
      try {
        await client.close();
      } catch {
        // closing an already-dead transport is not an error worth surfacing
      }
    }
  }
}
