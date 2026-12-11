// Browser-safe: no Node built-ins, no stdio, no config loader. The Node-only
// pieces (stdio spawn, stderr tails, the file audit log) are injected by
// `ManagedServer`; a browser passes its own transport factory and sink.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  LoggingMessageNotificationSchema,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  ToolListChangedNotificationSchema,
  type GetPromptResult,
  type LoggingLevel,
  type Progress,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplate,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { McpCallError, NullAuditSink, type HealthState, type McpAuditSink, type RetryPolicy } from "./types.js";
import { resolveRetryPolicy, withRetry } from "./retry.js";
import { tapTransport, type McpMessageHook } from "./tap.js";

/** Sandy's client identity on the wire. */
export const CLIENT_INFO = { name: "sandy", version: "0.4.2" } as const;

/** What the client needs to know about the server it talks to. */
export interface McpClientTarget {
  name: string;
  /**
   * Tools that may be called (MCP-07). A call to anything else is refused
   * before it reaches the wire. "all" is an explicit caller choice for a
   * general-purpose client (a tester); Sandy's own config never produces it.
   */
  allowedTools: readonly string[] | "all";
  /**
   * Resources that may be read or subscribed to: exact URIs, or a prefix
   * ending in "*". Default: none (fail closed). Listing is always allowed.
   */
  allowedResources?: readonly string[] | "all";
  /** Prompts that may be fetched with prompts/get. Default: none. */
  allowedPrompts?: readonly string[] | "all";
}

/** A server log message (notifications/message). */
export interface McpLogEntry {
  level: LoggingLevel;
  logger?: string | undefined;
  data: unknown;
}

/** Per-request options for calls that can run long. */
export interface McpRequestOptions {
  /** Abort to cancel: the server is sent notifications/cancelled. */
  signal?: AbortSignal;
  /** Progress notifications for this request. */
  onProgress?: (progress: Progress) => void;
  /** Override the client's request timeout. */
  timeoutMs?: number;
  /** Restart the timeout on each progress notification. */
  resetTimeoutOnProgress?: boolean;
}

export type { GetPromptResult, LoggingLevel, Progress, Prompt, ReadResourceResult, Resource, ResourceTemplate, Tool };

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
  /** Server log messages (after `setLoggingLevel`). */
  onLog?: (entry: McpLogEntry) => void;
  /** The server's tool / resource / prompt list changed. */
  onListChanged?: (kind: "tools" | "resources" | "prompts") => void;
  /** A subscribed resource changed. */
  onResourceUpdated?: (uri: string) => void;
  /** The session expired (HTTP 404) and the client re-initialized. */
  onReinitialized?: () => void;
}

/** Most pages a list call will follow before calling the server broken. */
export const MAX_PAGES = 1000;

/** Does a gate admit `id`? Entries are exact, or a prefix ending in "*". */
function admits(gate: readonly string[] | "all" | undefined, id: string): boolean {
  if (gate === "all") return true;
  return (gate ?? []).some((entry) => (entry.endsWith("*") ? id.startsWith(entry.slice(0, -1)) : entry === id));
}

/** A Streamable HTTP 404 on a request that carried a session id: the session expired. */
function isSessionExpired(err: unknown): boolean {
  return (err as { code?: unknown })?.code === 404 && /Streamable HTTP error/.test(errorText(err));
}

function swallow<A extends unknown[]>(fn: ((...args: A) => void) | undefined): (...args: A) => void {
  return (...args) => {
    try {
      fn?.(...args);
    } catch {
      // A caller's observer must not break the connection.
    }
  };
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
  private transport: Transport | null = null;
  private reinit: Promise<void> | null = null;
  protected health: HealthState = { state: "disconnected", detail: "not connected", at: new Date().toISOString() };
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
    const o = this.options;
    const log = swallow(o.onLog);
    const changed = swallow(o.onListChanged);
    const updated = swallow(o.onResourceUpdated);
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => log({ level: n.params.level, logger: n.params.logger, data: n.params.data }));
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed("tools"));
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => changed("resources"));
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => changed("prompts"));
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => updated(n.params.uri));
    const raw = this.options.transport();
    const transport = this.options.onMessage ? tapTransport(raw, this.options.onMessage) : raw;
    try {
      await client.connect(transport);
      this.transport = transport;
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
      this.client = client;
      available = new Set((await this.listTools()).map((t) => t.name));
    } catch (err) {
      // Some servers do not implement tools/list; we still connected.
      this.setHealth("degraded", `connected but tools/list failed: ${errorText(err)}`);
      return;
    }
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
   * Run `fn` on the live client; if the session expired (HTTP 404 on a
   * request with a session id), re-initialize once and run it again. The
   * server rejected the request unseen, so nothing runs twice.
   */
  protected async withSession<T>(operation: string, fn: (client: Client) => Promise<T>): Promise<T> {
    const client = this.requireClient(operation);
    const hadSession = this.transport?.sessionId !== undefined;
    try {
      return await fn(client);
    } catch (err) {
      if (!hadSession || !isSessionExpired(err) || this.closed) throw err;
      await this.reinitialize(client);
      return fn(this.requireClient(operation));
    }
  }

  /** Replace an expired session with a fresh `initialize` (shared by concurrent callers). */
  private async reinitialize(stale: Client): Promise<void> {
    if (this.client !== stale) return; // someone already replaced it
    this.reinit ??= (async () => {
      try {
        await stale.close();
      } catch {
        // the old session is gone anyway
      }
      try {
        this.client = await this.open();
        swallow(this.options.onReinitialized)();
      } catch (err) {
        this.client = null;
        this.setHealth("unreachable", `re-initialize after session expiry failed: ${errorText(err)}`);
        throw err;
      }
    })().finally(() => {
      this.reinit = null;
    });
    await this.reinit;
  }

  /** Follow `nextCursor` to the end (bounded, and a repeated cursor is an error). */
  protected async paginate<T>(
    operation: string,
    page: (client: Client, cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string | undefined }>,
  ): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const result = await this.withSession(operation, (c) => page(c, cursor));
      items.push(...result.items);
      if (!result.nextCursor) return items;
      if (seen.has(result.nextCursor)) {
        throw new McpCallError(this.name, operation, "protocol", `${operation}: server repeated cursor "${result.nextCursor}"`, false);
      }
      seen.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new McpCallError(this.name, operation, "protocol", `${operation}: more than ${MAX_PAGES} pages`, false);
  }

  /** Every tool the server lists (all pages). Listing is not gated; calling is. */
  listTools(): Promise<Tool[]> {
    return this.paginate("tools/list", async (c, cursor) => {
      const r = await c.listTools(cursor ? { cursor } : undefined, { timeout: this.timeoutMs });
      return { items: r.tools, nextCursor: r.nextCursor };
    });
  }

  listResources(): Promise<Resource[]> {
    return this.paginate("resources/list", async (c, cursor) => {
      const r = await c.listResources(cursor ? { cursor } : undefined, { timeout: this.timeoutMs });
      return { items: r.resources, nextCursor: r.nextCursor };
    });
  }

  listResourceTemplates(): Promise<ResourceTemplate[]> {
    return this.paginate("resources/templates/list", async (c, cursor) => {
      const r = await c.listResourceTemplates(cursor ? { cursor } : undefined, { timeout: this.timeoutMs });
      return { items: r.resourceTemplates, nextCursor: r.nextCursor };
    });
  }

  listPrompts(): Promise<Prompt[]> {
    return this.paginate("prompts/list", async (c, cursor) => {
      const r = await c.listPrompts(cursor ? { cursor } : undefined, { timeout: this.timeoutMs });
      return { items: r.prompts, nextCursor: r.nextCursor };
    });
  }

  /** May this resource be read / subscribed to? */
  allowsResource(uri: string): boolean {
    return admits(this.options.server.allowedResources, uri);
  }

  /** May this prompt be fetched? */
  allowsPrompt(name: string): boolean {
    return admits(this.options.server.allowedPrompts, name);
  }

  /**
   * Run a gated, audited, retried request. `label` is what the audit log
   * names (a tool name, or "resources/read" …); args go in by hash only.
   */
  protected async invoke<T>(
    label: string,
    args: unknown,
    run: (client: Client) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.requireClient(label);
    const argsHash = await hashArgs(args);
    const record = (outcome: "ok" | "error", durationMs: number, error?: string): void => {
      this.audit.record({ server: this.name, tool: label, argsHash, at: new Date().toISOString(), durationMs, outcome, error });
    };
    try {
      const result = await withRetry(
        this.retry,
        async () => {
          const started = Date.now();
          try {
            const res = await this.withSession(label, run);
            record("ok", Date.now() - started);
            return res;
          } catch (err) {
            if (err instanceof McpCallError) {
              if (err.reason === "protocol") record("error", Date.now() - started, err.message);
              throw err;
            }
            record("error", Date.now() - started, errorText(err));
            if (signal?.aborted) {
              throw new McpCallError(this.name, label, "cancelled", `call to "${this.name}/${label}" was cancelled`, false);
            }
            throw new McpCallError(
              this.name,
              label,
              /timeout/i.test(errorText(err)) ? "timeout" : "transport",
              `call to "${this.name}/${label}" failed: ${errorText(err)}`,
              isRetryableError(err),
            );
          }
        },
        (err) => err instanceof McpCallError && err.retryable,
      );
      if (this.health.state !== "connected") this.setHealth("connected", "recovered");
      return result;
    } catch (err) {
      if (err instanceof McpCallError && err.reason !== "cancelled") {
        this.setHealth("degraded", `last call to "${label}" failed: ${err.message}`);
      }
      throw err;
    }
  }

  private requestOptions(options: McpRequestOptions = {}) {
    return {
      timeout: options.timeoutMs ?? this.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onprogress: swallow(options.onProgress) } : {}),
      ...(options.resetTimeoutOnProgress ? { resetTimeoutOnProgress: true } : {}),
    };
  }

  /**
   * Call a tool and return the full result. Enforces the allowlist, retries
   * transient failures, and audits the call (args by hash — AU-02). A tool
   * that reports `isError` is a protocol failure: thrown, never retried.
   * Pass `signal` to cancel and `onProgress` for progress notifications.
   */
  async callTool(name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<Record<string, unknown>> {
    this.requireClient(name);
    // MCP-07: refused before anything hits the wire.
    if (!this.allows(name)) {
      throw new McpCallError(this.name, name, "tool-not-allowed", `tool "${name}" is not in the allowlist for server "${this.name}"`, false);
    }
    return this.invoke(
      name,
      args,
      async (c) => {
        const res = (await c.callTool({ name, arguments: args }, undefined, this.requestOptions(options))) as Record<string, unknown>;
        if (res["isError"]) {
          throw new McpCallError(this.name, name, "protocol", `tool "${this.name}/${name}" reported an error: ${toolResultText(res)}`, false);
        }
        return res;
      },
      options.signal,
    );
  }

  /** resources/read, behind `allowedResources`. */
  async readResource(uri: string, options: McpRequestOptions = {}): Promise<ReadResourceResult> {
    this.requireClient("resources/read");
    if (!this.allowsResource(uri)) {
      throw new McpCallError(this.name, "resources/read", "tool-not-allowed", `resource "${uri}" is not in the allowlist for server "${this.name}"`, false);
    }
    return this.invoke("resources/read", { uri }, (c) => c.readResource({ uri }, this.requestOptions(options)), options.signal);
  }

  /** resources/subscribe, behind `allowedResources`; updates arrive via `onResourceUpdated`. */
  async subscribeResource(uri: string): Promise<void> {
    this.requireClient("resources/subscribe");
    if (!this.allowsResource(uri)) {
      throw new McpCallError(this.name, "resources/subscribe", "tool-not-allowed", `resource "${uri}" is not in the allowlist for server "${this.name}"`, false);
    }
    await this.invoke("resources/subscribe", { uri }, (c) => c.subscribeResource({ uri }, { timeout: this.timeoutMs }));
  }

  /** prompts/get, behind `allowedPrompts`. */
  async getPrompt(name: string, args: Record<string, string> = {}, options: McpRequestOptions = {}): Promise<GetPromptResult> {
    this.requireClient("prompts/get");
    if (!this.allowsPrompt(name)) {
      throw new McpCallError(this.name, "prompts/get", "tool-not-allowed", `prompt "${name}" is not in the allowlist for server "${this.name}"`, false);
    }
    return this.invoke(`prompts/get:${name}`, args, (c) => c.getPrompt({ name, arguments: args }, this.requestOptions(options)), options.signal);
  }

  /** logging/setLevel; messages arrive via `onLog`. */
  async setLoggingLevel(level: LoggingLevel): Promise<void> {
    await this.withSession("logging/setLevel", (c) => c.setLoggingLevel(level, { timeout: this.timeoutMs }));
  }

  /** ping: is the server alive? */
  async ping(): Promise<void> {
    await this.withSession("ping", (c) => c.ping({ timeout: this.timeoutMs }));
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
