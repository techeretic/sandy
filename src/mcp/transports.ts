import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServer } from "../config/schema.js";
import type { SecretResolver } from "../config/loader.js";
import type { AuditLogger } from "../audit/logger.js";
import { NetworkEgressError, type NetworkGuard } from "../sandbox/network.js";
import { createHttpTransport, egressCheckedFetch, type HttpAuth } from "./http.js";

/**
 * Wrap any fetch implementation so that every request is checked against the
 * egress allowlist (SB-07, VPN-02). This is the only path by which the MCP
 * client can touch the network. When an `audit` logger is supplied, a refused
 * dial is recorded as an `egress_blocked` event (AU-01) — a block is a fact
 * that should be in the audit trail, not a silent throw.
 */
export function guardedFetch(
  guard: NetworkGuard,
  inner: FetchLike = globalThis.fetch as FetchLike,
  audit?: AuditLogger,
): FetchLike {
  return egressCheckedFetch(guard, inner, (target, err) => {
    if (err instanceof NetworkEgressError && audit) {
      audit.append("egress_blocked", { target, reason: err.reason });
    }
  });
}

const STDERR_TAIL_CHARS = 2048;
const stderrTails = new WeakMap<Transport, () => string>();

/** Lines that state a failure, as opposed to banners, notices and stack frames. */
const ERROR_LINE = /error|denied|not permitted|cannot|EROFS|ENOENT|EACCES/i;

/**
 * The last few lines a stdio server wrote to stderr, folded onto one line, or
 * undefined (not a stdio transport, or nothing written). Error-looking lines
 * are preferred when there are any, so the cause is not crowded out by a
 * stack trace or an update notice.
 */
export function stderrTail(transport: Transport, maxLines = 5): string | undefined {
  const lines = (stderrTails.get(transport)?.() ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const errors = lines.filter((l) => ERROR_LINE.test(l));
  const picked = errors.length > 0 ? errors : lines;
  return picked.length > 0 ? picked.slice(-maxLines).join(" | ") : undefined;
}

/**
 * Build the transport for a configured server (MCP-02/05).
 *
 * Secrets are resolved from the SecretResolver at construction time and never
 * stored; network transports route all fetch traffic through the NetworkGuard.
 */
export function createTransport(
  server: McpServer,
  resolver: SecretResolver,
  guard: NetworkGuard,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
): Transport {
  if (server.transport === "stdio") {
    const [command, ...args] = server.command;
    const env: Record<string, string> = {};
    for (const [key, ref] of Object.entries(server.env ?? {})) {
      env[key] = resolver.resolve(ref);
    }
    const transport = new StdioClientTransport({
      command: command as string,
      args,
      env,
      stderr: "pipe",
    });
    // Drain the child's stderr: an unread pipe fills (~64 KB) and blocks a
    // chatty server mid-write. Keep only a bounded tail, so a server that dies
    // at startup can say why (see `stderrTail`).
    let tail = "";
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      tail = (tail + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });
    stderrTails.set(transport, () => tail);
    return transport;
  }

  // "sse" | "http": browser-safe, shared with the `./client` entry.
  return createHttpTransport({
    url: server.url,
    kind: server.transport,
    name: server.name,
    guard,
    fetch: fetchImpl,
    resolver,
    ...(server.auth ? { auth: server.auth as HttpAuth } : {}),
  });
}

export type { NetworkEgressError };
