#!/usr/bin/env bash
#
# Manual install for the Sandy plugin (DECISIONS Q3: git repo + manual install,
# no registry dependency). Copies the plugin into the host's plugin directory
# and launches Sandy with the local node build, not Docker (decision #14): use
# it on hosts already inside a sandbox, or air-gapped.
#
# Usage:
#   ./install.sh [--host claude] [--dir <plugin-dir>]
#
# Defaults: --host claude, --dir ~/.claude/plugins
# Set --dir to the plugin directory your host loads from (e.g. a Codex config
# dir) if you are not using Claude Code.

set -euo pipefail

HOST="claude"
PLUGIN_DIR="${HOME}/.claude/plugins"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --dir)  PLUGIN_DIR="$2"; shift 2 ;;
    -h|--help)
      grep '^#' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# The plugin needs a built dist/ (the MCP server runs from it).
if [[ ! -f "${REPO_ROOT}/dist/plugin/mcp-server.js" ]]; then
  echo "dist/ not built — running 'npm ci && npm run build' first."
  (cd "$REPO_ROOT" && npm ci && npm run build)
fi

DEST="${PLUGIN_DIR}/sandy"
echo "Installing Sandy ${HOST} plugin -> ${DEST}"
mkdir -p "$DEST"
rm -rf "$DEST/plugin" "$DEST/dist" "$DEST/bin" "$DEST/commands" "$DEST/.claude-plugin"
cp -R "${REPO_ROOT}/plugin/.claude-plugin" "$DEST/.claude-plugin"
cp -R "${REPO_ROOT}/plugin/commands" "$DEST/commands"
cp -R "${REPO_ROOT}/dist" "$DEST/dist"
cp -R "${REPO_ROOT}/bin" "$DEST/bin"
cp "${REPO_ROOT}/package.json" "${REPO_ROOT}/package-lock.json" "$DEST/"
# Runtime dependencies, offline: copy the checkout's node_modules and drop
# the dev-only packages (npm prune needs no network).
rm -rf "$DEST/node_modules"
cp -R "${REPO_ROOT}/node_modules" "$DEST/node_modules"
(cd "$DEST" && npm prune --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)

# The published manifest launches Sandy in Docker (decision #14). This manual
# install is for hosts that are already inside a sandbox, or air-gapped: point
# the copied manifest at the local build instead, by absolute path.
node -e '
  const fs = require("fs");
  const [file, server] = process.argv.slice(1);
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  m.mcpServers = { sandy: { type: "stdio", command: "node", args: [server], env: { SANDY_CONFIG: "sandy.json" } } };
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + "\n");
' "$DEST/.claude-plugin/plugin.json" "$DEST/dist/plugin/mcp-server.js"
echo ""
echo "Installed. Next:"
echo "  1. Put your config in the project working directory as 'sandy.json'"
echo "     ('sandy init' writes a starter one; or point SANDY_CONFIG at yours)."
echo "  2. Ensure the MCP servers it declares are reachable from the sandbox"
echo "     (the starter config's demo server is ${DEST}/bin/sandy-demo-server.js;"
echo "     put ${DEST}/bin on PATH or 'npm link' the checkout)."
echo "  3. In your host, add the plugin from '${DEST}' and run it INSIDE your"
echo "     sandbox (Sandy refuses to start without a boundary)."
echo ""
echo "Verify: node ${DEST}/dist/plugin/mcp-server.js <sandy.json>  (lists tools over stdio)"
