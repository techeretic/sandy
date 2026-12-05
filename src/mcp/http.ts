// Browser-safe: no Node built-ins, no stdio. Imported by the `./client` entry.
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/** Resolves `${ENV_REF}` secret references. `SecretResolver` satisfies it. */
export interface SecretSource {
  resolve(ref: string): string;
}

/** The egress check every request goes through. `NetworkGuard` satisfies it. */
export interface EgressGuard {
  assert(target: string): void;
}

/** Auth as declared in a server's config (`McpServer.auth`). */
export type HttpAuth =
  | { type: "bearer" | "api_key"; token?: string | undefined }
  | { type: "oauth" | "mtls"; [key: string]: unknown };

/**
 * Wrap a fetch so every request is checked against the egress guard first
 * (SB-07, VPN-02). `onBlocked` runs before the refusal is rethrown.
 */
export function egressCheckedFetch(
  guard: EgressGuard,
  inner: FetchLike = globalThis.fetch as FetchLike,
  onBlocked?: (target: string, err: unknown) => void,
): FetchLike {
  return async (url: string | URL, init?: RequestInit) => {
    const target = typeof url === "string" ? url : url.toString();
    try {
      guard.assert(target);
    } catch (err) {
      onBlocked?.(target, err);
      throw err;
    }
    return inner(url, init);
  };
}

/**
 * The Authorization header for a declared auth block, with the secret
 * resolved now and never stored. oauth/mtls fail closed (MCP-10;
 * GHSA-38wj-6mjh-2jf9): a config that validates must not produce a weaker
 * runtime guarantee than it declares.
 */
export function authHeaders(
  serverName: string,
  auth: HttpAuth | undefined,
  resolver: SecretSource | undefined,
): Record<string, string> | undefined {
  if (!auth) return undefined;
  if (auth.type === "bearer" || auth.type === "api_key") {
    const ref = (auth as { token?: string }).token;
    if (!ref || !resolver) return undefined;
    return { Authorization: `Bearer ${resolver.resolve(ref)}` };
  }
  throw new Error(
    `MCP server "${serverName}": auth.type "${auth.type}" is not yet implemented ` +
      `(oauth/mtls require the transport's own authProvider/certificate machinery). ` +
      `Refusing to connect unauthenticated. Use "bearer" or "api_key" auth today, or omit auth.`,
  );
}

export interface HttpTransportOptions {
  /** The server's MCP endpoint. */
  url: string | URL;
  /** "http" = Streamable HTTP (default); "sse" = the older HTTP+SSE transport. */
  kind?: "http" | "sse";
  /** Required: every request is checked against it, so there is no unguarded path. */
  guard: EgressGuard;
  /** Server name, for error messages. */
  name?: string;
  /** Declared auth; secrets are `${ENV_REF}`s resolved through `resolver`. */
  auth?: HttpAuth;
  resolver?: SecretSource;
  /** Extra request headers (sent as given). */
  headers?: Record<string, string>;
  /** Fetch to wrap (default: global fetch). */
  fetch?: FetchLike;
}

/**
 * A Streamable HTTP or SSE client transport whose every request passes the
 * egress guard. Runs in Node and in browsers.
 */
export function createHttpTransport(options: HttpTransportOptions): Transport {
  const url = new URL(options.url);
  const headers = {
    ...(options.headers ?? {}),
    ...(authHeaders(options.name ?? url.host, options.auth, options.resolver) ?? {}),
  };
  const fetch = egressCheckedFetch(options.guard, options.fetch);
  const requestInit = Object.keys(headers).length > 0 ? { headers } : undefined;
  if (options.kind === "sse") return new SSEClientTransport(url, { fetch, requestInit });
  return new StreamableHTTPClientTransport(url, { fetch, requestInit });
}
