import type { ArgsHasher } from "../audit/args-hash.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServer } from "../config/schema.js";
import type { SecretResolver } from "../config/loader.js";
import { NullAuditSink, type HealthState, type McpAuditSink, type RetryPolicy } from "./types.js";
import { createTransport, stderrTail } from "./transports.js";
import { SandyMcpClient } from "./client.js";
import type { McpMessageHook } from "./tap.js";
import type { NetworkGuard } from "../sandbox/network.js";

export interface ManagedServerOptions {
  resolver: SecretResolver;
  guard: NetworkGuard;
  retry: RetryPolicy;
  requestTimeoutMs: number;
  audit: McpAuditSink;
  /** Keyed hash of a call's arguments for the audit sink (issue #136). */
  argsHasher?: ArgsHasher;
  /** Injectable for tests: build a transport without touching the network. */
  transportFactory?: (server: McpServer, resolver: SecretResolver) => Transport;
  /** Optional observer for every raw JSON-RPC message (see `tapTransport`). */
  onMessage?: McpMessageHook;
}

/**
 * A single configured MCP server under Sandy's management (Node).
 *
 * The policy — allowlist (MCP-07), retries (MCP-11), health (MCP-09), audit
 * by hash (AU-01/02) — lives in the browser-safe {@link SandyMcpClient}; this
 * class supplies what only Node has: the config-driven transport (stdio spawn
 * or a guarded HTTP/SSE fetch) and a stdio server's stderr tail on a failed
 * start. `callTool` returns the result's `content`.
 */
export class ManagedServer {
  readonly name: string;
  readonly allowedTools: ReadonlySet<string>;
  /** The browser-safe client that holds the policy. */
  readonly client: SandyMcpClient;

  constructor(server: McpServer, options: ManagedServerOptions) {
    this.name = server.name;
    this.allowedTools = new Set(server.allowed_tools);
    const factory =
      options.transportFactory ??
      ((s: McpServer, r: SecretResolver) => createTransport(s, r, options.guard, globalThis.fetch));
    this.client = new SandyMcpClient({
      server: { name: server.name, allowedTools: [...server.allowed_tools] },
      transport: () => factory(server, options.resolver),
      retry: options.retry,
      requestTimeoutMs: options.requestTimeoutMs,
      audit: options.audit,
      ...(options.argsHasher ? { argsHasher: options.argsHasher } : {}),
      ...(options.onMessage ? { onMessage: options.onMessage } : {}),
      // A stdio server that died at startup usually said why on stderr (e.g.
      // an EROFS/ENOENT from a read-only boundary): without it the operator
      // sees only "Connection closed". Read after close, once the pipe has
      // drained. Startup output only — never a call's (it could echo data).
      describeConnectFailure: async (transport) => {
        await new Promise((resolve) => setImmediate(resolve));
        const tail = stderrTail(transport);
        return tail === undefined ? undefined : `server stderr: ${tail}`;
      },
    });
  }

  get isHealthy(): boolean {
    return this.client.isHealthy;
  }

  getHealth(): HealthState {
    return this.client.getHealth();
  }

  /** Connect and validate (MCP-03). Throws on failure (terminal, MCP-10). */
  connect(): Promise<void> {
    return this.client.connect();
  }

  /** Call an allowed tool; returns the result's `content` (or the result). */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const result = await this.client.callTool(name, args);
    return result["content"] ?? result;
  }

  /** Disconnect and release resources. Idempotent. */
  close(): Promise<void> {
    return this.client.close();
  }
}

export { NullAuditSink };
