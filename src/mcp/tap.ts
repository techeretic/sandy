import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, MessageExtraInfo } from "@modelcontextprotocol/sdk/types.js";

/** Which way a raw JSON-RPC message travelled, seen from the client. */
export type McpMessageDirection = "send" | "receive";

/**
 * Observer for every raw JSON-RPC message on a connection: requests,
 * responses and notifications, in both directions. Opt-in and caller-owned:
 * Sandy never logs what it sees (the audit log keeps args by hash only,
 * AU-02), so a caller that records messages owns what it stores.
 */
export type McpMessageHook = (direction: McpMessageDirection, message: JSONRPCMessage) => void;

/** The transport a tapped transport wraps (for stderr tails and the like). */
const innerOf = new WeakMap<Transport, Transport>();

/** The transport `tapTransport` wrapped, or the transport itself. */
export function untapped(transport: Transport): Transport {
  return innerOf.get(transport) ?? transport;
}

function observe(hook: McpMessageHook, direction: McpMessageDirection, message: JSONRPCMessage): void {
  try {
    hook(direction, message);
  } catch {
    // An observer must never break the protocol it observes.
  }
}

/**
 * Wrap a transport so `hook` sees every message it sends and receives. The
 * wrapper is otherwise transparent: same session id, protocol version and
 * lifecycle callbacks. A hook that throws is ignored.
 */
export function tapTransport(inner: Transport, hook: McpMessageHook): Transport {
  const tapped: Transport = {
    async start() {
      inner.onmessage = (message: JSONRPCMessage, extra?: MessageExtraInfo) => {
        observe(hook, "receive", message);
        tapped.onmessage?.(message, extra);
      };
      inner.onclose = () => tapped.onclose?.();
      inner.onerror = (error: Error) => tapped.onerror?.(error);
      await inner.start();
    },
    async send(message: JSONRPCMessage, options?: TransportSendOptions) {
      observe(hook, "send", message);
      await inner.send(message, options);
    },
    close: () => inner.close(),
    get sessionId() {
      return inner.sessionId;
    },
    setProtocolVersion: (version: string) => inner.setProtocolVersion?.(version),
  };
  innerOf.set(tapped, inner);
  return tapped;
}
