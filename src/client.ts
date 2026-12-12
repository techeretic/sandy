/**
 * `@pshetye/sandy/client` — Sandy's MCP client, safe to bundle for a
 * browser. No Node built-ins, no stdio, no config loader, no file audit log:
 * the transport, audit sink and secret resolver are injected. The Node entry
 * (`@pshetye/sandy`) adds stdio servers, config-driven fleets and the
 * JSONL audit log on top of the same client.
 *
 *   import { SandyMcpClient, createHttpTransport, NetworkGuard } from "@pshetye/sandy/client";
 *   const url = "http://127.0.0.1:7801/mcp";
 *   const client = new SandyMcpClient({
 *     server: { name: "local", allowedTools: ["sandy.status"] },
 *     transport: () => createHttpTransport({ url, guard: new NetworkGuard(["127.0.0.1:7801"]) }),
 *   });
 *   await client.connect();
 */
export {
  SandyMcpClient,
  CLIENT_INFO,
  MAX_PAGES,
  hashArgs,
  createArgsHasher,
  randomAuditKey,
  auditKeyId,
  ARGS_HASH_ALG,
  type ArgsHasher,
  type McpClientTarget,
  type McpLogEntry,
  type McpRequestOptions,
  type SandyMcpClientOptions,
  type GetPromptResult,
  type LoggingLevel,
  type Progress,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplate,
  type Tool,
} from "./mcp/client.js";
export {
  createHttpTransport,
  egressCheckedFetch,
  authHeaders,
  type EgressGuard,
  type HttpAuth,
  type HttpTransportOptions,
  type SecretSource,
} from "./mcp/http.js";
export { tapTransport, untapped, type McpMessageDirection, type McpMessageHook } from "./mcp/tap.js";
export { NetworkGuard, NetworkEgressError, endpointMatches } from "./sandbox/network.js";
export { DEFAULT_RETRY, resolveRetryPolicy, withRetry } from "./mcp/retry.js";
export {
  McpCallError,
  NullAuditSink,
  type HealthState,
  type McpAuditSink,
  type McpCallFailureReason,
  type McpCallRecord,
  type RetryPolicy,
  type ServerHealth,
} from "./mcp/types.js";
