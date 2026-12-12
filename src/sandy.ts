import { ARGS_HASH_ALG, auditKeyId, createArgsHasher, randomAuditKey } from "./audit/args-hash.js";
import { DEFAULT_AUDIT_KEY_FILE, loadOrCreateAuditKey, type LoadedAuditKey } from "./audit/audit-key.js";
import { cpus } from "node:os";
import path from "node:path";
import {
  ConfigError,
  loadSandyConfig,
  SecretResolver,
  type LoadedConfig,
} from "./config/loader.js";
import {
  SandboxEnforcer,
  type SandboxEnforcerOptions,
} from "./sandbox/enforcer.js";
import { NetworkGuard } from "./sandbox/network.js";
import { SandboxViolationError } from "./sandbox/confinement.js";
import {
  InMemoryAuditLogger,
  JsonlAuditLogger,
  mcpAuditSink,
  fileAuditSink,
  type AuditLogger,
} from "./audit/logger.js";
import {
  McpClientManager,
  type ConnectResult,
  type HealthSummary,
} from "./mcp/manager.js";
import { FileManager } from "./files/file-manager.js";
import type { MutationJournal } from "./files/journal.js";
import { createOrchestrator } from "./orchestrator/factory.js";
import { legalToolCatalog } from "./orchestrator/templates.js";
import {
  PolicyApprovalGate,
  ReadOnlyGate,
  type WriteApproval,
  type WriteApprovalGate,
  type WriteTask,
} from "./orchestrator/write-gate.js";
import type { Orchestrator, WriteResult } from "./orchestrator/orchestrator.js";
import { createLlmEngine, threadsForCpuPercent, type EngineStatus, type LlmEngine } from "./engine.js";
import { AutonomousLoop, type LoopResult } from "./standalone/loop.js";
import type {
  OrchestratorRequest,
  OrchestratorResult,
  ProgressEvent,
} from "./orchestrator/orchestrator.js";
import type { RetryPolicy, TransportFactory } from "./mcp/types.js";
import type { RuntimeDetection } from "./sandbox/detect.js";
import type { CapabilityLoss } from "./sandbox/capabilities.js";

export interface SandyDeps {
  /** Path to sandy.json. */
  sandyPath: string;
  /** Environment used for config + secret resolution. Default process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * If set, audit events persist to this JSONL file (append-only, AU-01).
   * If omitted, an in-memory logger is used (no disk side effect).
   */
  auditFile?: string;
  /**
   * The audit key (64 hex characters) for argument hashes (issue #136).
   * Default: read from, or created at, policy.audit_key_file.
   */
  auditKey?: string;
  /**
   * Audit payload logging opt-in (AU-02). Defaults to the value in config
   * policy.audit_payload_logging.
   */
  auditPayloadLogging?: boolean;
  /** Injectable MCP transport factory (tests: in-memory servers). */
  transportFactory?: TransportFactory;
  /** Injectable runtime detection (tests). */
  detection?: () => RuntimeDetection;
  /** Injectable capability probe knobs (tests). */
  probe?: SandboxEnforcerOptions["probe"];
  /** Injectable path-confinement knobs (tests). */
  confinement?: SandboxEnforcerOptions["confinement"];
  /** Injectable LLM engine (tests / Phase 2). Default: from config's llm provider. */
  engine?: LlmEngine;
  /** Injectable fetch for a constructed remote/local engine (tests). */
  engineFetch?: import("@modelcontextprotocol/sdk/shared/transport.js").FetchLike;
  /** Injectable spawn for a constructed local engine (tests). */
  engineSpawn?: (argv: string[], opts: { stdio: ["ignore", "pipe", "pipe"] }) => import("node:child_process").ChildProcess;
  /** Injectable cgroup factory for the local engine's in-service memory bound
   *  (issue #18, tests — the real factory needs cgroup delegation). */
  engineMemoryBoundFactory?: import("./engine.js").LlamaCppEngineOptions["memoryBoundFactory"];
  /** MCP retry policy overrides. */
  retry?: Partial<RetryPolicy>;
  /** Per-request MCP timeout (ms). */
  requestTimeoutMs?: number;
  /** Orchestrator concurrency. Defaults to preferences.max_concurrent_mcp_calls. */
  concurrency?: number;
  /** Progress sink (Q4). */
  onProgress?: (event: ProgressEvent) => void;
  /** Mutation journal for the File Manager (undo, FM-05). */
  journal?: MutationJournal;
}

/** The capability/health snapshot surfaced by `sandy check`. */
export interface SandyCheckReport {
  /**
   * True only when the boundary is intact, nothing was lost, and every MCP
   * server connected. False is a *reported* degraded state, not a crash —
   * the details are in the fields below.
   */
  ok: boolean;
  config: {
    mode: string;
    configDir: string;
    manifestPath: string;
    reportOutputDir: string;
  };
  sandbox: {
    /** Declared runtime (from config). */
    declaredRuntime: string;
    /** Detected runtime (SB-03). */
    runtime: string;
    /** Evidence for the detection. */
    evidence: string[];
    /** Running reduced: a declared capability was denied. */
    degraded: boolean;
    /** What was lost, explicitly (never opaque). */
    lost: string[];
    /** One-line summary. */
    summary: string;
    allowedPaths: string[];
    allowedNetwork: string[];
    /** Stdio MCP servers and the sandbox's own network (#131); absent with none. */
    stdioNetwork?: import("./sandbox/capabilities.js").StdioNetworkNote;
  };
  mcp: {
    /** Servers that connected. */
    connected: string[];
    /** Servers that failed at startup (terminal, MCP-10). */
    failed: Array<{ server: string; error: string }>;
    /** Per-server health (MCP-09). */
    health: HealthSummary;
  };
  /** Reasoning-layer health (PRD §7). `not-started` is not a failure; only a
   *  `degraded` engine flips `ok`. */
  engine: EngineStatus;
  /**
   * Write-back posture (issue #16 / Q6). `enabled` is true only when an admin
   * `write_allowlist` is configured; the allowlist lists the (server, tool)
   * pairs a write may target (each optionally constrained on its args, issue
   * #16 v2). `approvalTtlSeconds` is the default window an approval is usable
   * (approvals are time-bound; there is no standing consent). When the
   * allowlist is absent, writes are refused (read-only).
   */
  write: {
    enabled: boolean;
    allowlist: Array<{ server: string; tool: string; args?: Record<string, unknown> }>;
    /** The default per-write approval TTL in seconds (issue #16 v2). */
    approvalTtlSeconds: number;
  };
}

/**
 * A fully-wired Sandy session: config → sandbox boundary → audit log → MCP
 * fleet → file manager → orchestrator. This is the spine the CLI and the
 * plugin both attach to.
 */
export interface Sandy {
  loaded: LoadedConfig;
  enforcer: SandboxEnforcer;
  audit: AuditLogger;
  /** The reasoning layer (PRD §7). Host engine in plugin mode; bundled in Phase 2. */
  engine: LlmEngine;
  manager: McpClientManager;
  files: FileManager;
  orchestrator: Orchestrator;
  /**
   * The autonomous reasoning loop (Phase 2, design §2.1): a natural-language
   * goal → model-planned gather tasks → report → optional model narrative.
   * The deterministic core is the same `orchestrator`; only the planning and
   * narrating move to the bundled `engine`.
   */
  loop: AutonomousLoop;
  /** The gate every write task must pass (issue #16 / Q6). */
  writeGate: WriteApprovalGate;
  /** Startup MCP connection result (ok / failed). */
  connectResult: ConnectResult;
  /** Capability + MCP health snapshot. */
  check(): SandyCheckReport;
  /** Execute an orchestrator request end-to-end (gather → report). */
  run(request: OrchestratorRequest): Promise<OrchestratorResult>;
  /**
   * Execute write-back tasks (issue #16 / Q6). Each task must pass the write
   * gate — the admin write allowlist AND an explicit per-write approval —
   * before it reaches a server. Refused writes are terminal, audited
   * rejections, never retried.
   */
  write(tasks: WriteTask[], approvals?: Record<string, WriteApproval>): Promise<WriteResult[]>;
  /**
   * Ask the bundled model to do the whole job (standalone, design §2.1):
   * plan → gather → report → narrate. Delegates to {@link loop}.
   */
  ask(goal: string): Promise<LoopResult>;
  /** Close MCP connections and flush the audit log. Idempotent-safe. */
  close(): Promise<void>;
}

/**
 * `policy.audit_file` (#129), resolved against sandy.json's folder and confined
 * to the sandbox's roots: the log is the sandbox's record, so it lives inside
 * the sandbox. A path outside them refuses to start (fail-closed), naming why.
 */
async function configuredAuditFile(
  loaded: Awaited<ReturnType<typeof loadSandyConfig>>,
  enforcer: SandboxEnforcer,
): Promise<string | undefined> {
  const declared = loaded.config.policy.audit_file;
  if (declared === undefined) return undefined;
  const lexical = path.isAbsolute(declared) ? declared : path.resolve(loaded.configDir, declared);
  try {
    return await enforcer.paths.resolve(lexical);
  } catch (err) {
    if (err instanceof SandboxViolationError) {
      throw new ConfigError(
        `policy.audit_file "${declared}" must be inside sandbox.allowed_paths (${err.message}). Refusing to start (fail-closed).`,
      );
    }
    throw err;
  }
}

/**
 * The project's audit key (issue #136): `policy.audit_key_file`, default
 * `.sandy-audit-key` next to sandy.json, confined to sandbox.allowed_paths like
 * the audit log. A declared path outside them refuses to start; the default
 * path outside them falls back to a key for this session only.
 */
async function configuredAuditKey(
  loaded: Awaited<ReturnType<typeof loadSandyConfig>>,
  enforcer: SandboxEnforcer,
): Promise<LoadedAuditKey> {
  const declared = loaded.config.policy.audit_key_file;
  const relative = declared ?? DEFAULT_AUDIT_KEY_FILE;
  const lexical = path.isAbsolute(relative) ? relative : path.resolve(loaded.configDir, relative);
  let file: string;
  try {
    file = await enforcer.paths.resolve(lexical);
  } catch (err) {
    if (!(err instanceof SandboxViolationError)) throw err;
    if (declared !== undefined) {
      throw new ConfigError(
        `policy.audit_key_file "${declared}" must be inside sandbox.allowed_paths (${err.message}). Refusing to start (fail-closed).`,
      );
    }
    return {
      key: randomAuditKey(),
      created: true,
      note: `${lexical} is outside sandbox.allowed_paths; this session's argument hashes can't be checked later`,
    };
  }
  try {
    return await loadOrCreateAuditKey(file);
  } catch (err) {
    throw new ConfigError(`${(err as Error).message} Refusing to start (fail-closed).`);
  }
}

/**
 * Compose the modules into a runnable Sandy (the startup sequence).
 *
 * Fail-closed contract:
 *  - invalid config            → ConfigError (thrown)
 *  - no sandbox / runtime mismatch → SandboxViolationError (thrown)
 * A *degraded* but sandboxed state (a lost capability, a failed MCP server)
 * is NOT thrown — it is recorded and surfaced via {@link Sandy.check}.
 */
export async function createSandy(deps: SandyDeps): Promise<Sandy> {
  const env = deps.env ?? process.env;

  // 1. Config (CP-04): validate both files, cross-check egress, pre-flight
  //    secrets. Throws fail-closed on any problem.
  const loaded = await loadSandyConfig(deps.sandyPath, env);

  // 2. Sandbox boundary (SB-03/04/05): refuse unsandboxed / mismatch, then
  //    probe what the sandbox actually grants and report any loss.
  const enforcer = await SandboxEnforcer.create(loaded.config.sandbox, loaded.manifest, {
    detection: deps.detection,
    probe: deps.probe,
    confinement: deps.confinement,
  });

  // 3. Audit log (AU-01/02). Payload logging is opt-in and centralized here.
  const payloadLogging = deps.auditPayloadLogging ?? loaded.config.policy.audit_payload_logging;
  const auditFile = deps.auditFile ?? (await configuredAuditFile(loaded, enforcer));
  const audit: AuditLogger = auditFile
    ? new JsonlAuditLogger(auditFile, { auditPayloadLogging: payloadLogging })
    : new InMemoryAuditLogger({ auditPayloadLogging: payloadLogging });

  // Reduced mode is an audited fact, never a silent state (SB-04).
  if (enforcer.degraded) {
    audit.append("sandbox_violation", {
      detail: enforcer.report.summary,
      lost: enforcer.report.lost.map((l: CapabilityLoss) => `${l.area}: ${l.detail}`),
    });
  }

  // 3a. Argument hashes are keyed (issue #136): a plain hash of a call's
  //     arguments could be rebuilt from a guess by anyone holding the log or
  //     a report. The key stays in its own file, never in the log.
  const auditKey: LoadedAuditKey =
    deps.auditKey !== undefined
      ? { key: deps.auditKey, created: false }
      : await configuredAuditKey(loaded, enforcer);
  const argsHasher = createArgsHasher(auditKey.key);
  const argsHashKeyId = auditKey.note === undefined ? await auditKeyId(auditKey.key) : undefined;
  audit.append("audit_key", {
    alg: ARGS_HASH_ALG,
    keyId: argsHashKeyId ?? "session-only",
    ...(auditKey.file ? { file: path.relative(loaded.configDir, auditKey.file) || auditKey.file } : {}),
    created: auditKey.created,
    ...(auditKey.note ? { note: auditKey.note } : {}),
  });

  const mcpSink = mcpAuditSink(audit);
  const fileSink = fileAuditSink(audit);

  // 3b. Egress gate + secrets. All egress (MCP and any remote model) is confined
  //     to the declared endpoints via the NetworkGuard.
  const guard = new NetworkGuard(loaded.config.sandbox.allowed_network);
  const resolver = new SecretResolver(env);

  // 3c. Reasoning layer (PRD §7). Host engine in plugin mode; a bundled/remote
  //     engine (Phase 2, SD-02/04) drops in behind the same LlmEngine seam.
  //     A remote endpoint's auth token is resolved at point of use (never stored).
  const llm = loaded.config.llm;
  const bearerToken =
    llm.provider === "remote" && llm.api_key ? resolver.resolve(llm.api_key) : undefined;
  // §4.5: the declared sandbox CPU cap is a real lever on the bundled model —
  // map max_cpu_percent to a `--threads` budget. Only the LOCAL (bundled) engine
  // consumes it. A cap of 100% means "no effective limit", so no flag is passed
  // (llama.cpp keeps its own smart default) — the cap only ever REDUCES the
  // budget, never forces one that isn't a cap (tighten-never-loosen).
  const cpuPercent = loaded.config.sandbox.max_cpu_percent;
  const modelMaxThreads =
    llm.provider === "local" && cpuPercent < 100
      ? threadsForCpuPercent(cpuPercent, cpus().length)
      : undefined;
  // §4.5 / issue #18: the OPT-IN in-service hard memory bound. Only the LOCAL
  // (bundled) engine has a process group to wrap; the declared max_memory_mb is
  // the ceiling. Default (flag unset/false) leaves the hard ceiling with the
  // service manager's cgroup — the behavior is unchanged.
  const enforceMemoryLimit =
    llm.provider === "local" && loaded.config.sandbox.enforce_memory_limit === true;
  const modelMaxMemoryMb = enforceMemoryLimit ? loaded.config.sandbox.max_memory_mb : undefined;
  const engine =
    deps.engine ??
    createLlmEngine(llm, audit, {
      guard,
      bearerToken,
      maxThreads: modelMaxThreads,
      enforceMemoryLimit,
      maxMemoryMb: modelMaxMemoryMb,
      fetchImpl: deps.engineFetch,
      spawnFactory: deps.engineSpawn,
      memoryBoundFactory: deps.engineMemoryBoundFactory,
    });

  // 4. MCP fleet (MCP-03/04/10).
  const manager = new McpClientManager(loaded.manifest.servers, resolver, guard, {
    retry: deps.retry,
    requestTimeoutMs: deps.requestTimeoutMs,
    audit: mcpSink,
    argsHasher,
    transportFactory: deps.transportFactory,
  });
  const connectResult = await manager.connectAll();

  // 5. Confined file operations (FM-*).
  const files = new FileManager({
    confinement: enforcer.paths,
    policy: loaded.config.policy,
    journal: deps.journal,
    audit: fileSink,
  });

  // 6. Orchestrator (RG-*), writing reports through the File Manager. The
  //    report format comes from preferences.default_report_format (issue #14);
  //    loadSandyConfig has already refused an unimplemented format fail-closed,
  //    so loaded.reportFormat is a format the renderer can actually produce.
  const preferences = loaded.config.preferences;
  // Write-back gate (issue #16 / Q6). When the admin configured a
  // write_allowlist, a PolicyApprovalGate enforces it (each write still
  // needs an explicit, per-write approval — time-bound by the policy's
  // approval TTL, revocable before use). Otherwise the default ReadOnlyGate
  // refuses every write — fail closed, read-and-report.
  const writeGate: WriteApprovalGate = loaded.writeAllowlist
    ? new PolicyApprovalGate({
        allowlist: loaded.writeAllowlist,
        approvalTtlSeconds: loaded.config.policy.approval_ttl_seconds,
      })
    : new ReadOnlyGate();
  const orchestrator = createOrchestrator({
    manager,
    audit,
    files,
    reportDir: loaded.reportOutputDir,
    reportFormat: loaded.reportFormat,
    concurrency: deps.concurrency ?? preferences?.max_concurrent_mcp_calls,
    onProgress: deps.onProgress,
    writeGate,
    argsHasher,
    argsHashKeyId,
  });

  // 7. Autonomous loop (Phase 2, design §2.1). The legal tool catalog is the
  //    manifest's allowed_tools — the model can only plan what the policy
  //    already allows (the allowlist is enforced twice: at planning and at the
  //    MCP layer). The same catalog is the shared legality check for
  //    templates and ad-hoc requests (issue #15).
  const toolCatalog = legalToolCatalog(loaded.manifest);
  const loop = new AutonomousLoop({
    engine,
    orchestrator,
    audit,
    files,
    reportDir: loaded.reportOutputDir,
    reportFormat: loaded.reportFormat,
    tools: toolCatalog,
    onProgress: deps.onProgress,
    // Multi-round planning (issue #19): 1 (default) keeps the single
    // gather→report pass; >1 lets the model re-plan from the results.
    maxPlanningRounds: preferences?.max_planning_rounds,
  });

  return {
    loaded,
    enforcer,
    audit,
    engine,
    manager,
    files,
    orchestrator,
    loop,
    writeGate,
    connectResult,
    check(): SandyCheckReport {
      const report = enforcer.report;
      const engineStatus = engine.status();
      return {
        ok:
          !enforcer.degraded &&
          connectResult.failed.length === 0 &&
          engineStatus.status !== "degraded",
        config: {
          mode: loaded.config.mode,
          configDir: loaded.configDir,
          manifestPath: loaded.manifestPath,
          reportOutputDir: loaded.reportOutputDir,
        },
        sandbox: {
          declaredRuntime: loaded.config.sandbox.runtime,
          runtime: enforcer.detection.runtime,
          evidence: enforcer.detection.evidence,
          degraded: report.degraded,
          lost: report.lost.map((l) => `${l.area}: ${l.detail}`),
          summary: report.summary,
          allowedPaths: loaded.config.sandbox.allowed_paths,
          allowedNetwork: loaded.config.sandbox.allowed_network,
          ...(report.stdioNetwork ? { stdioNetwork: report.stdioNetwork } : {}),
        },
        mcp: {
          connected: connectResult.ok,
          failed: connectResult.failed,
          health: manager.health(),
        },
        engine: engineStatus,
        write: {
          enabled: loaded.writeAllowlist !== undefined,
          allowlist: loaded.writeAllowlist ?? [],
          approvalTtlSeconds: loaded.config.policy.approval_ttl_seconds,
        },
      };
    },
    run(request: OrchestratorRequest): Promise<OrchestratorResult> {
      return orchestrator.run(request);
    },
    write(tasks: WriteTask[], approvals?: Record<string, WriteApproval>): Promise<WriteResult[]> {
      return orchestrator.write(tasks, approvals);
    },
    ask(goal: string): Promise<LoopResult> {
      return loop.run(goal);
    },
    async close(): Promise<void> {
      // Stop the model backend first so a model process is never orphaned,
      // then the MCP fleet, then flush the audit log.
      await engine.close();
      await manager.close();
      await audit.close();
    },
  };
}
