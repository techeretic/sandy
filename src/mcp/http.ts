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
 * (SB-07, VPN-02), including each hop of a redirect, which fetch would
 * otherwise follow unchecked. `onBlocked` runs before the refusal is rethrown.
 */
export function egressCheckedFetch(
  guard: EgressGuard,
  inner: FetchLike = globalThis.fetch as FetchLike,
  onBlocked?: (target: string, err: unknown) => void,
): FetchLike {
  const check = (target: string): void => {
    try {
      guard.assert(target);
    } catch (err) {
      onBlocked?.(target, err);
      throw err;
    }
  };
  return async (url: string | URL, init?: RequestInit) => {
    let target = typeof url === "string" ? url : url.toString();
    check(target);
    // fetch follows redirects inside one call, out of the guard's sight: a
    // server on the allowlist could send Sandy anywhere (security review #66).
    // So redirects are taken one hop at a time, and every hop is checked.
    let current: RequestInit = { ...init, redirect: "manual" };
    for (let hop = 0; ; hop++) {
      const res = await inner(target, current);
      const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get("location") : null;
      if (location === null || init?.redirect === "manual") return res;
      if (init?.redirect === "error") throw new TypeError(`redirect ${res.status} from ${target} (redirect: "error")`);
      if (hop >= MAX_REDIRECTS) throw new TypeError(`too many redirects (max ${MAX_REDIRECTS}) from ${target}`);
      await res.body?.cancel().catch(() => {});
      const next = new URL(location, target);
      check(next.toString());
      current = redirectedInit(current, res.status, new URL(target).origin !== next.origin);
      target = next.toString();
    }
  };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * The request for the next hop, as fetch itself would make it: 303 (and 301/302
 * after a POST) becomes a GET without a body; a hop to another origin drops the
 * credentials, so a token for the allowed server never reaches the next one.
 */
function redirectedInit(init: RequestInit, status: number, crossOrigin: boolean): RequestInit {
  const method = (init.method ?? "GET").toUpperCase();
  const toGet = status === 303 ? method !== "HEAD" : (status === 301 || status === 302) && method === "POST";
  const headers = new Headers(init.headers);
  if (toGet) {
    for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(h);
  }
  if (crossOrigin) {
    for (const h of ["authorization", "proxy-authorization", "cookie"]) headers.delete(h);
  }
  const next: RequestInit = { ...init, headers };
  if (toGet) {
    next.method = "GET";
    delete next.body;
  }
  return next;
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
