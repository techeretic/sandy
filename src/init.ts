// `sandy init` (issue #77): write a starter config that loads and runs as is.
//
// Three files next to the config path: sandy.json, mcp-servers.json (the demo
// server, one tool allowed of two) and demo-request.json (one allowed call and
// one refused call), so `sandy check` then `sandy run demo-request.json` work
// offline on a fresh install. Nothing is ever overwritten: if any target
// exists, nothing is written.
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { SANDBOX_RUNTIMES, type SandboxRuntime } from "./config/schema.js";
import { detectRuntime } from "./sandbox/detect.js";
import { DEMO_ALLOWED_TOOLS, DEMO_SERVER_NAME, DEMO_TOOLS } from "./demo/server.js";

export class InitError extends Error {}

export interface InitOptions {
  /** Where sandy.json goes; the other two files go beside it. */
  configPath: string;
  /** The sandbox runtime to declare. Default: the detected one, else `docker`. */
  runtime?: string;
  /** Sandy's version, pinned as the demo server's version. */
  version: string;
  /** Injected for tests. */
  detect?: () => { runtime: string };
}

export interface InitResult {
  written: string[];
  runtime: SandboxRuntime;
  /** How the runtime was chosen. */
  runtimeSource: "flag" | "detected" | "default";
  workingRoot: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function isRuntime(value: string): value is SandboxRuntime {
  return (SANDBOX_RUNTIMES as readonly string[]).includes(value);
}

function chooseRuntime(opts: InitOptions): Pick<InitResult, "runtime" | "runtimeSource"> {
  if (opts.runtime !== undefined) {
    if (!isRuntime(opts.runtime)) {
      throw new InitError(`unknown runtime "${opts.runtime}" (expected one of: ${SANDBOX_RUNTIMES.join(", ")})`);
    }
    return { runtime: opts.runtime, runtimeSource: "flag" };
  }
  const detected = (opts.detect ?? detectRuntime)().runtime;
  if (isRuntime(detected)) return { runtime: detected, runtimeSource: "detected" };
  return { runtime: "docker", runtimeSource: "default" };
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const configPath = path.resolve(opts.configPath);
  const dir = path.dirname(configPath);
  const manifestPath = path.join(dir, "mcp-servers.json");
  const requestPath = path.join(dir, "demo-request.json");

  const targets = [configPath, manifestPath, requestPath];
  const present: string[] = [];
  for (const t of targets) if (await exists(t)) present.push(t);
  if (present.length > 0) {
    throw new InitError(`refusing to overwrite ${present.join(", ")} (nothing was written)`);
  }

  const { runtime, runtimeSource } = chooseRuntime(opts);
  const config = {
    mode: "plugin",
    llm: { provider: "host" },
    sandbox: {
      runtime,
      allowed_paths: [dir],
      allowed_network: [],
      max_memory_mb: 2048,
      max_cpu_percent: 50,
    },
    mcp_servers: "./mcp-servers.json",
    report_output_dir: "./reports",
    policy: {
      confirmation_required: ["delete", "overwrite"],
      audit_payload_logging: false,
      audit_file: "./audit.jsonl",
      ignore_patterns: ["node_modules/", ".git/", "*.env"],
    },
    preferences: { default_report_format: "markdown" },
  };
  const manifest = {
    servers: [
      {
        name: DEMO_SERVER_NAME,
        transport: "stdio",
        command: ["sandy-demo-server"],
        version: opts.version,
        capabilities: [...DEMO_TOOLS],
        allowed_tools: [...DEMO_ALLOWED_TOOLS],
      },
    ],
  };
  // A request file, not a template: templates are checked against the
  // allowlist when the config loads, and this one deliberately asks for a
  // tool that isn't allowed so the run shows it as a gap.
  const request = {
    goal: "Summarize won deals in EMEA, and try an export that is not allowed",
    gather: [
      { id: "deals", server: DEMO_SERVER_NAME, tool: "read_deals", args: { region: "emea" } },
      { id: "export", server: DEMO_SERVER_NAME, tool: "export_all", args: {} },
    ],
    report: { title: "Demo: EMEA deals", file: "demo.md" },
  };

  await mkdir(dir, { recursive: true });
  // `wx`: fail rather than overwrite if a file appeared since the check.
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx" });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  await writeFile(requestPath, `${JSON.stringify(request, null, 2)}\n`, { flag: "wx" });
  return { written: targets, runtime, runtimeSource, workingRoot: dir };
}
