# syntax=docker/dockerfile:1
#
# Sandy's published image: ghcr.io/techeretic/sandy (decision #14).
# The Claude Code plugin launches it with plugin/sandy-docker.sh, so the
# container is the sandbox boundary Sandy requires (detected as `docker`).
#
#   docker run -i --rm -v "$PWD:$PWD" -w "$PWD" ghcr.io/techeretic/sandy:<version>            # stdio MCP server
#   docker run --rm -v "$PWD:$PWD" -w "$PWD" ghcr.io/techeretic/sandy:<version> sandy init   # starter sandy.json
#
# Node stays in the image so stdio MCP servers declared with `npx` can run
# inside the same boundary.

FROM node:22-trixie-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json README.md LICENSE ./
COPY src ./src
COPY bin ./bin
COPY plugin ./plugin
COPY scripts ./scripts
RUN npm run build && npm pack --ignore-scripts && mv pshetye-sandy-*.tgz /sandy.tgz

FROM node:22-trixie-slim
ARG VERSION=dev
LABEL org.opencontainers.image.title="Sandy" \
      org.opencontainers.image.description="Run and test MCP servers inside a real sandbox: allowlisted tools, no egress, full audit log." \
      org.opencontainers.image.source="https://github.com/techeretic/sandy" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      io.modelcontextprotocol.server.name="io.github.techeretic/sandy"
RUN --mount=type=bind,from=build,source=/sandy.tgz,target=/tmp/sandy.tgz \
    npm install -g --omit=dev /tmp/sandy.tgz && npm cache clean --force
ENV NODE_ENV=production \
    HOME=/tmp \
    npm_config_update_notifier=false
USER node
WORKDIR /workspace
CMD ["sandy-mcp"]
