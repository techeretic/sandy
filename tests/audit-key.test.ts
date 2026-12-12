// Issue #136: argument hashes in the audit log and in reports are keyed
// (HMAC-SHA256) with a per-project secret, so a hash can't be rebuilt from a
// guessed argument by anyone who holds the log or a report without the key.
import { createHash, createHmac } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDemoServer } from "../src/demo/server.js";
import { runInit } from "../src/init.js";
import { auditKeyId } from "../src/audit/args-hash.js";
import { ConfigError, createSandy } from "../src/index.js";
import type { SandyPluginOptions } from "../src/plugin/state.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const fleet: SandyPluginOptions = {
  detection: () => ({ runtime: "docker", evidence: ["test"] }),
  transportFactory: () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const demo = createDemoServer("test");
    void demo.connect(serverSide);
    cleanups.push(() => demo.close());
    return clientSide;
  },
};

async function initProject(): Promise<{ dir: string; config: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-audit-key-"));
  cleanups.push(async () => {
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const config = path.join(dir, "sandy.json");
  await runInit({ configPath: config, version: "1.0.0", runtime: "docker" });
  return { dir, config };
}

type Event = { session: string; type: string; data: Record<string, unknown> };
const events = async (file: string): Promise<Event[]> =>
  (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Event);

const ARGS = { region: "emea" };
const CANONICAL = '{"region":"emea"}';
const plainSha = createHash("sha256").update(CANONICAL).digest("hex");

async function runDemo(config: string): Promise<{ report: string | undefined }> {
  const sandy = await createSandy({ sandyPath: config, ...fleet });
  try {
    const res = await sandy.run({
      goal: "EMEA deals",
      gather: [{ id: "deals", server: "demo", tool: "read_deals", args: ARGS }],
      report: { title: "EMEA", file: "emea.md" },
    });
    return { report: res.reportPath ? await readFile(res.reportPath, "utf8") : undefined };
  } finally {
    await sandy.close();
  }
}

describe("argument hashes are keyed with a per-project secret (#136)", () => {
  it("creates .sandy-audit-key (0600) on first run, and every hash in the log and the report is HMAC-SHA256 under it", async () => {
    const { dir, config } = await initProject();
    const { report } = await runDemo(config);

    const keyFile = path.join(dir, ".sandy-audit-key");
    const key = (await readFile(keyFile, "utf8")).trim();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(keyFile)).mode & 0o777).toBe(0o600);

    const expected = createHmac("sha256", key).update(CANONICAL).digest("hex");
    expect(expected).not.toBe(plainSha);

    const log = await events(path.join(dir, "audit.jsonl"));
    const raw = JSON.stringify(log);
    expect(raw).not.toContain(key);
    expect(raw).not.toContain(plainSha);
    expect(log.find((e) => e.type === "mcp_call")?.data["argsHash"]).toBe(expected);
    expect(log.find((e) => e.type === "orchestrator_task")?.data["argsHash"]).toBe(expected);

    const keyId = await auditKeyId(key);
    expect(log.find((e) => e.type === "audit_key")?.data).toMatchObject({ alg: "hmac-sha256", keyId, file: ".sandy-audit-key", created: true });
    expect(log.find((e) => e.type === "session_start")?.data["argsHash"]).toEqual({ alg: "hmac-sha256", keyId });

    expect(report).toContain(expected);
    expect(report).toContain("HMAC-SHA256");
    expect(report).not.toContain(plainSha);
    expect(report).not.toContain(key);
  });

  it("reuses the key on later runs, so the same arguments give the same hash", async () => {
    const { dir, config } = await initProject();
    await runDemo(config);
    const key = await readFile(path.join(dir, ".sandy-audit-key"), "utf8");
    await runDemo(config);
    expect(await readFile(path.join(dir, ".sandy-audit-key"), "utf8")).toBe(key);
    const log = await events(path.join(dir, "audit.jsonl"));
    const hashes = log.filter((e) => e.type === "mcp_call").map((e) => e.data["argsHash"]);
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).toBe(hashes[1]);
    expect(log.filter((e) => e.type === "audit_key").map((e) => e.data["created"])).toEqual([true, false]);
  });

  it("refuses to start on a damaged key file, and leaves it as it is", async () => {
    const { dir, config } = await initProject();
    const keyFile = path.join(dir, ".sandy-audit-key");
    await writeFile(keyFile, "not a key\n");
    const attempt = createSandy({ sandyPath: config, ...fleet });
    await expect(attempt).rejects.toBeInstanceOf(ConfigError);
    await expect(attempt).rejects.toThrow(/not a valid audit key/);
    expect(await readFile(keyFile, "utf8")).toBe("not a key\n");
  });

  it("refuses an audit_key_file outside sandbox.allowed_paths", async () => {
    const { config } = await initProject();
    const cfg = JSON.parse(await readFile(config, "utf8")) as { policy: Record<string, unknown> };
    cfg.policy["audit_key_file"] = path.join(os.tmpdir(), "sandy-key-elsewhere");
    await writeFile(config, JSON.stringify(cfg, null, 2));
    const attempt = createSandy({ sandyPath: config, ...fleet });
    await expect(attempt).rejects.toBeInstanceOf(ConfigError);
    await expect(attempt).rejects.toThrow(/policy\.audit_key_file .* must be inside sandbox\.allowed_paths/);
  });

  it.skipIf(process.getuid?.() === 0)("a key that can't be saved falls back to a session-only key, still unguessable, and says so", async () => {
    const { dir, config } = await initProject();
    // A read-only project folder: the key can't be created. Log to elsewhere.
    const logDir = await mkdtemp(path.join(os.tmpdir(), "sandy-audit-key-log-"));
    cleanups.push(() => rm(logDir, { recursive: true, force: true }));
    await chmod(dir, 0o500);
    const sandy = await createSandy({ sandyPath: config, auditFile: path.join(logDir, "audit.jsonl"), ...fleet });
    await sandy.run({ goal: "g", gather: [{ id: "deals", server: "demo", tool: "read_deals", args: ARGS }] });
    await sandy.close();

    const log = await events(path.join(logDir, "audit.jsonl"));
    const note = log.find((e) => e.type === "audit_key")?.data;
    expect(note).toMatchObject({ keyId: "session-only", created: true });
    expect(String(note?.["note"])).toMatch(/can't be checked later/);
    expect(log.find((e) => e.type === "mcp_call")?.data["argsHash"]).not.toBe(plainSha);
  });
});

describe("sandy init keeps the audit key out of git (#136)", () => {
  it("creates a .gitignore listing the key, and sets policy.audit_key_file", async () => {
    const { dir, config } = await initProject();
    expect(await readFile(path.join(dir, ".gitignore"), "utf8")).toMatch(/^\/\.sandy-audit-key$/m);
    const cfg = JSON.parse(await readFile(config, "utf8")) as { policy: { audit_key_file?: string } };
    expect(cfg.policy.audit_key_file).toBe("./.sandy-audit-key");
  });

  it("adds the key to an existing .gitignore once, keeping what was there", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-audit-key-gi-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, ".gitignore"), "node_modules/");
    const first = await runInit({ configPath: path.join(dir, "sandy.json"), version: "1.0.0", runtime: "docker" });
    expect(first.gitignore).toBe("updated");
    const text = await readFile(path.join(dir, ".gitignore"), "utf8");
    expect(text.startsWith("node_modules/\n")).toBe(true);
    expect(text.match(/\/\.sandy-audit-key/g)).toHaveLength(1);
  });

  it("leaves a .gitignore that already lists the key alone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "sandy-audit-key-gi-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, ".gitignore"), ".sandy-audit-key\n");
    const result = await runInit({ configPath: path.join(dir, "sandy.json"), version: "1.0.0", runtime: "docker" });
    expect(result.gitignore).toBe("unchanged");
    expect(await readFile(path.join(dir, ".gitignore"), "utf8")).toBe(".sandy-audit-key\n");
  });
});
