import { promises as fs } from "node:fs";
import { AUDIT_KEY_PATTERN, randomAuditKey } from "./args-hash.js";

/** Default name of the audit key file, next to `sandy.json` (issue #136). */
export const DEFAULT_AUDIT_KEY_FILE = ".sandy-audit-key";

export interface LoadedAuditKey {
  key: string;
  /** Where the key lives, or undefined when it couldn't be saved (see `note`). */
  file?: string;
  /** True when the key was created on this call. */
  created: boolean;
  /** Why the key is for this session only, when it is. */
  note?: string;
}

/**
 * Read the project's audit key, creating it (mode 0600) on first use.
 *
 * A key file that exists but isn't a valid key is an error: replacing it would
 * silently orphan every hash made with the old key. A key that can't be saved
 * (a read-only project folder) falls back to a key for this session only. Its
 * hashes are just as hard to guess, but nobody can check them later, and the
 * caller records that in the audit log.
 */
export async function loadOrCreateAuditKey(file: string): Promise<LoadedAuditKey> {
  const existing = await readKey(file);
  if (existing !== undefined) return { key: existing, file, created: false };
  const key = randomAuditKey();
  try {
    // "wx": never overwrite a key another process created in the meantime.
    await fs.writeFile(file, `${key}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return { key, file, created: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      const raced = await readKey(file);
      if (raced !== undefined) return { key: raced, file, created: false };
    }
    return {
      key,
      created: true,
      note: `could not save the audit key to ${file} (${code ?? "error"}); this session's argument hashes can't be checked later`,
    };
  }
}

async function readKey(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read the audit key ${file}: ${(err as Error).message}`);
  }
  const key = text.trim();
  if (!AUDIT_KEY_PATTERN.test(key)) {
    throw new Error(
      `${file} is not a valid audit key (expected 64 lowercase hex characters). Restore it, or delete it to start a new key; hashes made with the old key can then no longer be checked.`,
    );
  }
  return key;
}
