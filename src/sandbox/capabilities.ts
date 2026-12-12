import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { McpServersManifest, SandboxConfig } from "../config/schema.js";
import type { RuntimeDetection } from "./detect.js";

export interface SubprocessNeed {
  /** Command to spawn (stdio MCP server). */
  argv: string[];
  /** Which MCP server it belongs to. */
  server: string;
}

/**
 * The full capability surface Sandy needs, derived from config (SB-04).
 * This is declarative and serializable so the platform team can review it.
 */
export interface CapabilityManifest {
  schema: "sandy.capability-manifest/v1";
  /** The detected runtime (`none` when no detector matched). */
  runtime: string;
  /** The runtime the config declares (`custom` = an operator-managed boundary). */
  declaredRuntime?: string;
  /** Filesystem roots the enforcer will confine to. */
  filesystemRoots: string[];
  /** Network endpoints allowed for egress (all flow via MCP). */
  networkEndpoints: string[];
  /** Subprocesses the sandbox must permit us to spawn. */
  subprocesses: SubprocessNeed[];
}

export interface CapabilityLoss {
  area: "filesystem" | "network" | "subprocess" | "runtime";
  detail: string;
}

/**
 * What the sandbox's own network means for stdio MCP servers (#131). They are
 * separate processes: their sockets never pass through the NetworkGuard, so
 * `allowed_network` governs only Sandy's own connections. What contains them
 * is the sandbox's network, which is reported here rather than assumed.
 */
export interface StdioNetworkNote {
  /** The stdio MCP servers this applies to. */
  servers: string[];
  /**
   * `none`: loopback only. `local`: interfaces but no default route (e.g. a
   * Docker `--internal` network). `open`: a default route out. `unknown`: this
   * platform doesn't expose its routes (not Linux).
   */
  network: "none" | "local" | "open" | "unknown";
  /** One line for people: what it means and, when open, what to do. */
  detail: string;
}

/** The sandbox's network as Linux reports it, or null when it can't be read. */
export interface NetworkState {
  interfaces: string[];
  defaultRoute: boolean;
}

export interface CapabilityReport {
  manifest: CapabilityManifest;
  /** Present when stdio MCP servers are configured (#131). Advisory: not a loss. */
  stdioNetwork?: StdioNetworkNote;
  /** True if anything declared was denied, i.e. we are running reduced. */
  degraded: boolean;
  /** What we lost, explicitly (never opaque). */
  lost: CapabilityLoss[];
  /** Human-readable summary for the startup banner. */
  summary: string;
}

export function buildCapabilityManifest(
  sandbox: SandboxConfig,
  mcp: McpServersManifest,
  detection: RuntimeDetection,
): CapabilityManifest {
  const subprocesses: SubprocessNeed[] = [];
  for (const server of mcp.servers) {
    if (server.transport === "stdio") {
      subprocesses.push({ argv: server.command, server: server.name });
    }
  }
  return {
    schema: "sandy.capability-manifest/v1",
    runtime: detection.runtime,
    declaredRuntime: sandbox.runtime,
    filesystemRoots: sandbox.allowed_paths,
    networkEndpoints: sandbox.allowed_network,
    subprocesses,
  };
}

interface ProbeOptions {
  /** Injectable for tests; defaults to fs.existsSync. */
  fileExists?: (p: string) => boolean;
  /** Injectable for tests; returns resolved path or null if not found. */
  resolveCommand?: (cmd: string) => string | null;
  /** Injectable for tests; defaults to reading /sys/class/net and /proc/net. */
  readNetworkState?: () => NetworkState | null;
}

/**
 * Probe what the running sandbox actually grants (SB-04).
 * Anything declared but unavailable becomes an explicit loss rather than a
 * silent failure. Network is not socket-probed: egress is structurally
 * confined to the MCP transport layer (SB-07), so network endpoints are
 * treated as granted-by-design and recorded, not dialed.
 */
export function probeCapabilities(manifest: CapabilityManifest, options: ProbeOptions = {}): CapabilityReport {
  const fileExists = options.fileExists ?? existsSync;
  const resolveCommand = options.resolveCommand ?? defaultResolveCommand;
  const lost: CapabilityLoss[] = [];

  if (manifest.runtime === "none") {
    // Only a `custom` declaration gets past the enforcer with no detected
    // runtime, so say what is true there: Sandy is running, and the boundary
    // is the operator's — trusted, not verified.
    lost.push({
      area: "runtime",
      detail:
        manifest.declaredRuntime === "custom"
          ? 'no sandbox runtime detected; continuing under the declared "custom" boundary, which the operator manages — Sandy cannot verify it'
          : "no sandbox runtime detected; running unsandboxed is a policy violation — refusing to continue without a boundary",
    });
  }

  for (const root of manifest.filesystemRoots) {
    if (!fileExists(root)) {
      lost.push({ area: "filesystem", detail: `root not accessible: ${root}` });
    }
  }

  for (const sub of manifest.subprocesses) {
    const exe = path.basename(sub.argv[0] ?? "");
    if (exe && !sub.argv[0]?.includes("/") && resolveCommand(exe) === null) {
      lost.push({
        area: "subprocess",
        detail: `command not resolvable for MCP server "${sub.server}": ${sub.argv.join(" ")}`,
      });
    }
  }

  const stdioNetwork =
    manifest.subprocesses.length > 0
      ? assessStdioNetwork(
          [...new Set(manifest.subprocesses.map((sub) => sub.server))],
          (options.readNetworkState ?? defaultReadNetworkState)(),
        )
      : undefined;

  const degraded = lost.length > 0;
  return {
    manifest,
    ...(stdioNetwork ? { stdioNetwork } : {}),
    degraded,
    lost,
    summary: degraded
      ? `reduced mode: ${lost.length} capability loss(es) — ${lost.map((l) => l.detail).join("; ")}`
      : `all declared capabilities granted (${manifest.filesystemRoots.length} root(s), ${manifest.networkEndpoints.length} endpoint(s), ${manifest.subprocesses.length} subprocess(es))`,
  };
}

export function assessStdioNetwork(servers: string[], state: NetworkState | null): StdioNetworkNote {
  const who = `stdio MCP server${servers.length === 1 ? "" : "s"} ${servers.map((s) => `"${s}"`).join(", ")}`;
  const outside = state?.interfaces.filter((i) => i !== "lo") ?? [];
  const one = servers.length === 1;
  const its = one ? "its" : "their";
  if (state === null) {
    return {
      servers,
      network: "unknown",
      detail: `${who}: allowed_network doesn't apply to ${its} own connections, and Sandy can't read this sandbox's network here; contain ${one ? "it" : "them"} with the sandbox's network rules`,
    };
  }
  if (outside.length === 0) {
    return { servers, network: "none", detail: `${who}: no network (the sandbox has loopback only)` };
  }
  if (!state.defaultRoute) {
    return {
      servers,
      network: "local",
      detail: `${who}: local network only (${outside.join(", ")}, no default route); allowed_network doesn't apply to ${its} own connections`,
    };
  }
  return {
    servers,
    network: "open",
    detail: `${who} can reach any host this sandbox can (${outside.join(", ")} has a route out): allowed_network covers only Sandy's own connections. To contain ${one ? "it" : "them"}, run the sandbox with no route out (Docker: --network none, or an --internal network)`,
  };
}

/** Linux: interfaces from /sys/class/net, a default route from /proc/net. */
function defaultReadNetworkState(): NetworkState | null {
  let interfaces: string[];
  try {
    interfaces = readdirSync("/sys/class/net");
  } catch {
    return null;
  }
  const lines = (file: string): string[] => {
    try {
      return readFileSync(file, "utf8").split("\n").slice(0, -1);
    } catch {
      return [];
    }
  };
  const v4 = lines("/proc/net/route")
    .slice(1)
    .some((l) => l.trim().split(/\s+/)[1] === "00000000");
  const v6 = lines("/proc/net/ipv6_route").some((l) => {
    const f = l.trim().split(/\s+/);
    return f[0] === "0".repeat(32) && f[1] === "00" && f[9] !== "lo";
  });
  return { interfaces, defaultRoute: v4 || v6 };
}

function defaultResolveCommand(cmd: string): string | null {
  const PATH = process.env["PATH"] ?? "";
  for (const dir of PATH.split(path.delimiter)) {
    if (!dir) continue;
    if (existsSync(path.join(dir, cmd))) return path.join(dir, cmd);
  }
  return null;
}
