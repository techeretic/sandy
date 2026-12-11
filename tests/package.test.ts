// The npm package: installable from the registry or from git (prepare builds
// dist/), both commands shipped and runnable, and one version everywhere.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCli, VERSION } from "../src/cli.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

describe("npm package", () => {
  it("is publishable under its scoped name", () => {
    expect(pkg.name).toBe("@pshetye/sandy");
    expect(pkg.private).toBeUndefined();
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.license).toBe("Apache-2.0");
    expect(pkg.repository.url).toBe("git+https://github.com/techeretic/sandy.git");
  });

  it("builds dist/ on install from git (prepare)", () => {
    expect(pkg.scripts.prepare).toBe("npm run build");
  });

  it("ships executable commands with a node shebang", () => {
    expect(Object.keys(pkg.bin).sort()).toEqual(["sandy", "sandy-demo-server", "sandy-mcp"]);
    for (const file of Object.values<string>(pkg.bin)) {
      const abs = path.join(root, file);
      expect(readFileSync(abs, "utf8").startsWith("#!/usr/bin/env node\n"), file).toBe(true);
      expect(statSync(abs).mode & 0o111, `${file} is executable`).not.toBe(0);
    }
  });

  it("packs dist, bin and the plugin, and leaves sources, tests and reviews out", () => {
    const [packed] = JSON.parse(
      execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }),
    );
    const files = new Set<string>(packed.files.map((f: { path: string }) => f.path));
    for (const f of [
      "package.json", "README.md", "LICENSE",
      "bin/sandy.js", "bin/sandy-mcp.js",
      "dist/index.js", "dist/index.d.ts", "dist/client.js", "dist/client.d.ts", "dist/cli.js", "dist/plugin/mcp-server.js",
      "plugin/.claude-plugin/plugin.json",
    ]) {
      expect(files.has(f), `${f} is packed (run npm run build first if dist/ is missing)`).toBe(true);
    }
    for (const f of files) expect(f, "nothing outside the published folders").toMatch(/^(dist|bin|plugin|scripts)\/|^(package\.json|README\.md|LICENSE)$/);
  }, 30_000); // runs `npm pack`, which can take more than vitest's 5 s default on CI runners

  it("has one version everywhere it is pinned (scripts/set-version.mjs sets them all)", () => {
    const read = (f: string) => readFileSync(path.join(root, f), "utf8");
    const plugin = JSON.parse(read("plugin/.claude-plugin/plugin.json"));
    expect(plugin.version).toBe(pkg.version);
    const lock = JSON.parse(read("package-lock.json"));
    expect(lock.version).toBe(pkg.version);
    const market = JSON.parse(read(".claude-plugin/marketplace.json"));
    expect(market.metadata.version).toBe(pkg.version);
    for (const p of market.plugins) expect(p.version, `marketplace ${p.name}`).toBe(pkg.version);
    const server = JSON.parse(read("server.json"));
    expect(server.version).toBe(pkg.version);
    for (const p of server.packages) {
      const v = p.registryType === "oci" ? p.identifier.split(":").pop() : p.version;
      expect(v, `server.json ${p.registryType} package`).toBe(pkg.version);
    }
    expect(read("plugin/sandy-docker.sh").match(/^VERSION=(.*)$/m)?.[1], "Docker launcher").toBe(pkg.version);
    const tags = [...read("plugin/commands/init.md").matchAll(/ghcr\.io\/techeretic\/sandy:([^\s`]+)/g)].map((m) => m[1]);
    for (const t of tags) expect(t, "/sandy:init image tag").toBe(pkg.version);
    // README one-click installs (scripts/install-links.mjs).
    const block = read("README.md").match(/<!-- install-links:start[\s\S]*?<!-- install-links:end -->/)?.[0] ?? "";
    const vscode = block.match(/\(https:\/\/vscode\.dev\/redirect\?url=([^)\s]+)\)/)?.[1];
    expect(vscode, "VS Code install link").toBeDefined();
    const config = JSON.parse(decodeURIComponent(decodeURIComponent(vscode!).replace(/^vscode:mcp\/install\?/, "")));
    expect(config.args, "VS Code link image").toContain(`ghcr.io/techeretic/sandy:${pkg.version}`);
    expect(block, "Claude Desktop snippet image").toContain(`"ghcr.io/techeretic/sandy:${pkg.version}"`);
    for (const t of tags) expect(t, "/sandy:init image tag").toBe(pkg.version);
    for (const src of ["src/plugin/mcp-server.ts", "src/mcp/client.ts"]) {
      const m = readFileSync(path.join(root, src), "utf8").match(/name: "sandy", version: "([^"]+)"/);
      expect(m?.[1], src).toBe(pkg.version);
    }
  });

  it("names one MCP Registry server everywhere it is verified (issue #78)", () => {
    const server = JSON.parse(readFileSync(path.join(root, "server.json"), "utf8"));
    expect(server.name).toBe("io.github.techeretic/sandy");
    expect(pkg.mcpName, "npm ownership check").toBe(server.name);
    const label = readFileSync(path.join(root, "Dockerfile"), "utf8").match(/io\.modelcontextprotocol\.server\.name="([^"]+)"/);
    expect(label?.[1], "OCI ownership label").toBe(server.name);
    expect(server.description.length).toBeLessThanOrEqual(100);
    const npm = server.packages.find((p: { registryType: string }) => p.registryType === "npm");
    expect(npm.identifier).toBe(pkg.name);
    const oci = server.packages.find((p: { registryType: string }) => p.registryType === "oci");
    expect(oci.identifier).toMatch(/^ghcr\.io\/techeretic\/sandy:/);
  });

  it("--version prints the package version", async () => {
    expect(VERSION).toBe(pkg.version);
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => (out.push(String(s)), true)) as typeof process.stdout.write;
    try {
      expect(await runCli(["--version"])).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(out.join("")).toContain(`sandy ${pkg.version}`);
  });
});
