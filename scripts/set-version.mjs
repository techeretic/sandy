#!/usr/bin/env node
// Set Sandy's version everywhere it is pinned (issue #81):
//   node scripts/set-version.mjs 0.4.1
// package.json + package-lock.json (through npm), the plugin and marketplace
// manifests, server.json and its package versions/image tag, the Docker
// launcher, the /sandy:init command, and the MCP server/client identities.
// tests/package.test.ts fails if any of them disagree.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const next = process.argv[2];
if (!next || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(next)) {
  console.error("usage: node scripts/set-version.mjs <major.minor.patch>");
  process.exit(2);
}

const edit = (file, fn) => {
  const abs = path.join(root, file);
  const before = readFileSync(abs, "utf8");
  const after = fn(before);
  if (after === before) throw new Error(`${file}: nothing to change`);
  writeFileSync(abs, after);
  console.log(`  ${file}`);
};
const json = (file, fn) =>
  edit(file, (text) => {
    const data = JSON.parse(text);
    fn(data);
    return `${JSON.stringify(data, null, 2)}\n`;
  });

execFileSync("npm", ["version", next, "--no-git-tag-version", "--allow-same-version"], { cwd: root, stdio: "ignore" });
console.log(`set ${next}:\n  package.json\n  package-lock.json`);

json("plugin/.claude-plugin/plugin.json", (m) => { m.version = next; });
json(".claude-plugin/marketplace.json", (m) => {
  m.metadata.version = next;
  for (const p of m.plugins) p.version = next;
});
json("server.json", (s) => {
  s.version = next;
  for (const p of s.packages) {
    if (p.registryType === "oci") p.identifier = p.identifier.replace(/:[^:/]+$/, `:${next}`);
    else p.version = next;
  }
});
edit("plugin/sandy-docker.sh", (t) => t.replace(/^VERSION=.*$/m, `VERSION=${next}`));
edit("plugin/commands/init.md", (t) => t.replace(/ghcr\.io\/techeretic\/sandy:[^\s`]+/g, `ghcr.io/techeretic/sandy:${next}`));
execFileSync("node", [path.join(root, "scripts/install-links.mjs")], { cwd: root, stdio: "inherit" });
for (const file of ["src/plugin/mcp-server.ts", "src/mcp/client.ts"]) {
  edit(file, (t) => t.replace(/name: "sandy", version: "[^"]+"/, `name: "sandy", version: "${next}"`));
}
