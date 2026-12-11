#!/bin/sh
# Starts Sandy's MCP server inside Docker for the Claude Code plugin
# (decision #14). The container is the sandbox Sandy requires; the project
# folder is mounted at the same path, so paths in sandy.json mean the same
# thing inside and outside the container.
#
# Environment:
#   SANDY_CONFIG    config path, relative to the project folder (default sandy.json)
#   SANDY_IMAGE     image to run (default: this plugin's pinned version)
#   SANDY_PASS_ENV  space-separated names of env vars to pass into the
#                   container, e.g. the tokens your mcp-servers.json references
set -eu

VERSION=0.4.0
IMAGE="${SANDY_IMAGE:-ghcr.io/techeretic/sandy:${VERSION}}"
DIR="${CLAUDE_PROJECT_DIR:-$(pwd -P)}"
CONFIG="${SANDY_CONFIG:-sandy.json}"
GUIDE="https://github.com/techeretic/sandy/blob/master/guide/plugin.md"

cd "$DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "sandy: Docker is required. The Sandy plugin runs Sandy inside a container, which is its sandbox. Install Docker, or see ${GUIDE} for other ways to run it." >&2
  exit 1
fi

if [ ! -f "$CONFIG" ]; then
  echo "sandy: no ${CONFIG} in ${DIR}. Run /sandy:init in Claude Code, or:" >&2
  echo "  docker run --rm --user \"\$(id -u):\$(id -g)\" -v \"${DIR}:${DIR}\" -w \"${DIR}\" ${IMAGE} sandy init" >&2
  exit 3
fi

set -- run -i --rm --init \
  --user "$(id -u):$(id -g)" \
  -v "${DIR}:${DIR}" -w "${DIR}" \
  -e "SANDY_CONFIG=${CONFIG}"
for name in ${SANDY_PASS_ENV:-}; do
  set -- "$@" -e "$name"
done

exec docker "$@" "$IMAGE" sandy-mcp
