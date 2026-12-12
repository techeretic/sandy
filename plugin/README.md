# Sandy for Claude Code

Sandy runs and tests MCP servers inside a real sandbox. You declare which MCP servers Sandy may start and which of their tools it may call; it refuses everything else, connects to no endpoint you haven't listed, and writes an audit log of every call to `audit.jsonl` in your project. Local (stdio) MCP servers are separate programs that use the container's network, which in this plugin is Docker's default; `sandy.status` tells you when they have a route out. Its reports footnote each claim to the call it came from, and anything it couldn't get is reported as a gap, never filled in.

Use it to try an MCP server before you trust it, to check what a server's tools really return, or to gather facts from internal systems with a record of where each one came from.

## Get started

Sandy needs [Docker](https://docs.docker.com/get-docker/). In Claude Code:

```
/plugin install sandy --marketplace techeretic/sandy
/sandy:init
```

`/sandy:init` writes a starter `sandy.json` in your project with a small demo MCP server, so you can see Sandy work before you point it at your own servers.

## Things to ask Claude

- "Use Sandy to run the demo request in demo-request.json and tell me what came back and what was refused."
- "With Sandy, call the demo server's `read_deals` for EMEA and APAC and its `export_all`, then show me what the allowlist let through and what it refused."
- "Use Sandy to gather this quarter's open incidents from our `tickets` MCP server and write a report where every number links to the call it came from."
- "Add the MCP server described at https://example.com/server.json to Sandy, allowing only its read tools, then call one and show me the audit log." (Sandy asks you before it fetches the URL.)
- "Check Sandy's status: is the sandbox real, and which MCP servers are connected?"

## What the plugin runs, downloads and sends

- **Runs:** `sandy-docker.sh`, a short shell script in this folder. It checks that Docker is available and starts Sandy's container with `docker run`: `ghcr.io/techeretic/sandy:<version>`, pinned to this plugin's version, running as your user, with only your project folder mounted (at the same path). Sandy refuses to start outside a sandbox.
- **Downloads:** that image, from GitHub's container registry (`ghcr.io`, served via `pkg-containers.githubusercontent.com`), the first time it starts and after an update. The image is built in this repo's public CI, signed with cosign, and ships an SBOM and build provenance.
- **Sends:** nothing to the plugin's authors; there is no telemetry. Inside the container Sandy talks only to the MCP servers you declare in `sandy.json`, and only calls their allowlisted tools. A stdio MCP server you add is its own program with the container's network, so it can make its own connections; add only servers you'd run anyway, or see [the egress guide](https://sandy.prathamesh.dev/guides/mcp-server-docker-egress-allowlist/) to take its network away. Environment variables reach the container only if you name them in `SANDY_PASS_ENV`.
- **Fetches, only when you say yes:** when you ask Sandy to add an MCP server from a URL, `sandy.import` shows you a confirmation dialog first and fetches that one URL only if you allow it. The fetch is recorded in the audit log, and nothing is added until you've reviewed it.
- **Writes:** `sandy.json` and related files when you run `sandy.init` or add a server with `sandy.import`, the audit log, and reports, all in your project folder.

The source for everything in the image is this repository: [github.com/techeretic/sandy](https://github.com/techeretic/sandy).

## More

- [Plugin guide](https://github.com/techeretic/sandy/blob/master/guide/plugin.md): configuration, config reload, passing tokens, running without Docker
- [Privacy](https://github.com/techeretic/sandy/blob/master/PRIVACY.md) · [Security policy](https://github.com/techeretic/sandy/blob/master/SECURITY.md) · [Issues](https://github.com/techeretic/sandy/issues)
- License: Apache-2.0
