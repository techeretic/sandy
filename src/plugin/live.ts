// A plugin session that follows its config on disk (issue #98).
//
// Before each tool call the MCP server asks `use()` for the session. If
// sandy.json, its MCP manifest or its template registry changed since they
// were loaded, Sandy is composed again from the new files, through the same
// path as a start: fail-closed validation, the sandbox check, the MCP fleet
// and a fresh audit session. The new session serves the call, and the
// previous one is closed once the calls already running on it finish.
//
// A config that changed but can't start (invalid, a runtime mismatch) is
// refused: the previous, valid session keeps serving and the call's result
// says why. Nothing changes silently, and nothing runs on an unvalidated
// config.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { SessionCache, type PluginSession, type SandyPluginOptions } from "./state.js";

/** What happened to the config before a call, when anything did. */
export interface ReloadNotice {
  /** `reloaded`: the new config is live. `refused`: it can't start; the previous one is still serving. */
  outcome: "reloaded" | "refused";
  /** The MCP servers the session now serves (after a reload). */
  servers?: string[];
  /** Why the new config was refused. */
  error?: string;
}

interface Generation {
  session: PluginSession;
  cache: SessionCache;
  fingerprint: string;
  inflight: number;
  retired: boolean;
}

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * A hash over the files a config is made of: sandy.json, plus the manifest
 * and template registry it points to (paths relative to the config's folder,
 * as the loader resolves them). An unreadable or unparsable sandy.json still
 * hashes (its raw bytes), so a broken edit is noticed and refused, not ignored.
 */
export async function configFingerprint(configPath: string): Promise<string> {
  const hash = createHash("sha256");
  const raw = await readOrNull(configPath);
  hash.update(`sandy.json\0${raw ?? "<missing>"}\0`);
  if (raw !== null) {
    let refs: string[] = [];
    try {
      const json = JSON.parse(raw) as { mcp_servers?: unknown; templates?: { path?: unknown } };
      refs = [json.mcp_servers, json.templates?.path].filter((p): p is string => typeof p === "string");
    } catch {
      refs = [];
    }
    const dir = path.dirname(configPath);
    for (const ref of refs) {
      const file = path.isAbsolute(ref) ? ref : path.resolve(dir, ref);
      hash.update(`${ref}\0${(await readOrNull(file)) ?? "<missing>"}\0`);
    }
  }
  return hash.digest("hex");
}

export class LiveSession {
  private current: Generation;
  private refreshing: Promise<ReloadNotice | undefined> | undefined;

  private constructor(
    private readonly configPath: string,
    private readonly options: SandyPluginOptions,
    first: Generation,
  ) {
    this.current = first;
  }

  /** Compose the first session (throws exactly as a normal start does). */
  static async open(configPath: string, options: SandyPluginOptions = {}): Promise<LiveSession> {
    const resolved = path.resolve(configPath);
    const fingerprint = await configFingerprint(resolved);
    const cache = new SessionCache(options);
    const session = await cache.get(resolved);
    return new LiveSession(resolved, options, { session, cache, fingerprint, inflight: 0, retired: false });
  }

  /** The absolute path of the config this session follows. */
  get configFile(): string {
    return this.configPath;
  }

  /** The session serving calls right now. */
  get session(): PluginSession {
    return this.current.session;
  }

  /**
   * Reload if the config changed on disk. Concurrent callers share one
   * check. Resolves to a notice when something happened, else undefined.
   */
  refresh(): Promise<ReloadNotice | undefined> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<ReloadNotice | undefined> {
    const fingerprint = await configFingerprint(this.configPath);
    const old = this.current;
    if (fingerprint === old.fingerprint) return undefined;

    const cache = new SessionCache(this.options);
    let session: PluginSession;
    try {
      session = await cache.get(this.configPath);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      old.session.sandy.audit.append("config_reload", {
        outcome: "refused",
        config: this.configPath,
        from: old.fingerprint,
        to: fingerprint,
        error,
      });
      // Remember the refused hash so an unchanged broken file is reported
      // once per change, not re-composed on every call.
      old.fingerprint = fingerprint;
      return { outcome: "refused", error };
    }

    session.sandy.audit.append("config_reload", {
      outcome: "reloaded",
      config: this.configPath,
      from: old.fingerprint,
      to: fingerprint,
    });
    this.current = { session, cache, fingerprint, inflight: 0, retired: false };
    old.retired = true;
    if (old.inflight === 0) await old.cache.closeAll();
    return { outcome: "reloaded", servers: session.sandy.loaded.manifest.servers.map((s) => s.name) };
  }

  /**
   * Run one tool call: refresh first, then run `fn` on the session that is
   * current, keeping it open until `fn` settles even if a reload retires it.
   */
  async use<T>(fn: (session: PluginSession) => Promise<T> | T): Promise<{ value: T; notice?: ReloadNotice }> {
    const notice = await this.refresh();
    const gen = this.current;
    gen.inflight++;
    try {
      const value = await fn(gen.session);
      return notice ? { value, notice } : { value };
    } finally {
      gen.inflight--;
      if (gen.retired && gen.inflight === 0) await gen.cache.closeAll();
    }
  }

  private closing: Promise<void> | undefined;

  /** Close the session: MCP children, then the audit log is flushed. Idempotent. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.current.retired = true;
      await this.current.cache.closeAll();
    })();
    return this.closing;
  }
}
