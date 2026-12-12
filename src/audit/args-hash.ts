/**
 * Argument hashes for the audit log and report provenance (issue #136).
 *
 * Sandy never records a tool call's arguments, only a hash of them. A plain
 * SHA-256 of the arguments can be rebuilt from a guess (`{"region":"emea"}`
 * always hashes the same), so short or predictable arguments could be
 * recovered by anyone holding a log or a report. The hash is therefore an
 * HMAC-SHA256 keyed with a secret that is kept apart from the log: without the
 * key a hash can't be checked against a guess; with it, the owner can still
 * prove what a call was asked:
 *
 *   printf '%s' '<canonical JSON>' | openssl dgst -sha256 -hmac "$(cat .sandy-audit-key)"
 *
 * The key's text (64 hex characters) is the HMAC key, byte for byte, so the
 * command above reproduces it. Browser-safe: Web Crypto only.
 */

/** Hashes a tool call's arguments for the audit log and reports. */
export type ArgsHasher = (args: unknown) => Promise<string>;

/** The algorithm Sandy names in the audit log's `session_start`. */
export const ARGS_HASH_ALG = "hmac-sha256";

/** An audit key: 64 lowercase hex characters (32 random bytes). */
export const AUDIT_KEY_PATTERN = /^[0-9a-f]{64}$/;

/** Canonical JSON: object keys sorted at every depth, no whitespace. */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A fresh random audit key (32 bytes, hex). */
export function randomAuditKey(): string {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

function assertKey(key: string): void {
  if (!AUDIT_KEY_PATTERN.test(key)) {
    throw new Error("an audit key must be 64 lowercase hex characters (32 random bytes)");
  }
}

/**
 * HMAC-SHA256 (hex) of the canonical JSON of `args`, keyed with `key`.
 * Prefer {@link createArgsHasher}, which imports the key once.
 */
export async function hashArgs(args: unknown, key: string): Promise<string> {
  return createArgsHasher(key)(args);
}

/** An {@link ArgsHasher} keyed with `key` (see the module comment). */
export function createArgsHasher(key: string): ArgsHasher {
  assertKey(key);
  const encoder = new TextEncoder();
  const imported = globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return async (args: unknown) => {
    const mac = await globalThis.crypto.subtle.sign("HMAC", await imported, encoder.encode(canonicalize(args)));
    return toHex(mac);
  };
}

/**
 * A short public name for a key, so a log or report can say which key made its
 * hashes without revealing it: the first 12 hex characters of SHA-256 over a
 * fixed label and the key.
 */
export async function auditKeyId(key: string): Promise<string> {
  assertKey(key);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(`sandy-audit-key-id:${key}`));
  return toHex(digest).slice(0, 12);
}
