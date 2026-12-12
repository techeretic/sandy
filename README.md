<p align="center">
  <img src="docs/assets/readme/sandy-icon.svg" alt="Sandy icon: a chat bubble inside a dashed sandbox boundary" width="96" height="96">
</p>

<h1 align="center">Sandy</h1>

<p align="center">
  <strong>An AI assistant that can't leave its sandbox.</strong><br>
  It reaches your systems only through the MCP servers you declare, keeps files inside one folder,<br>
  footnotes every claim back to the call it came from, and logs everything it does.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@pshetye/sandy"><img src="https://img.shields.io/npm/v/@pshetye/sandy?color=4fd1c5&label=npm" alt="npm version"></a>
  <a href="https://github.com/techeretic/sandy/actions/workflows/ci.yml"><img src="https://github.com/techeretic/sandy/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-fbbf24" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522-4fd1c5" alt="Node 22 or newer">
  <a href="https://glama.ai/mcp/servers/techeretic/sandy"><img src="https://glama.ai/mcp/servers/techeretic/sandy/badges/score.svg" alt="Sandy on Glama" height="20"></a>
  <a href="https://m8ven.ai/mcp/techeretic-sandy-ewvp7g?s=readme"><img src="https://m8ven.ai/badge/mcp/techeretic-sandy-ewvp7g?variant=verified&v=bf067417f08e8575cc2b163125ff03db" alt="M8ven Verified"></a>
</p>

<p align="center">
  <a href="https://sandy.prathamesh.dev/">Website</a> ·
  <a href="https://prathamesh.dev/2026/09/01/sandy-sandboxable-ai-assistant/">Why I built it</a> ·
  <a href="https://prathamesh.dev/2026/09/26/sandboxed-ai-1918-flu-sandbox-bug/">The bug a field test found</a> ·
  <a href="https://prathamesh.dev/projects/#sandy">Project page</a> ·
  <a href="guide/README.md">User guide</a> ·
  <a href="https://tinybench.tools/tools/mcp-tester/">Try it in a browser</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

Hosted AI assistants are great until the data lives behind a VPN. Then the assistant wants to ship that data somewhere you're not allowed to send it, and the answer is "no." Sandy is the version you're allowed to run: it does the gathering and the report writing, but it physically cannot talk to anything you didn't list, and it won't even start outside a sandbox.

<p align="center">
  <img src="docs/assets/readme/sandy-check.png" alt="Terminal: 'sandy check' refuses to start outside a sandbox, then reports RESULT: OK under Firejail with one MCP server connected and no network egress declared" width="820">
</p>

## What it does

- **Pulls from systems that don't talk to each other** (CRM, Jira, databases, wikis, observability) through MCP servers, and turns the results into one report.
- **Shows its work.** Every statement in a report is footnoted to the tool call that produced it, with a hash of the arguments and a timestamp. A source that failed shows up as a named gap, never as made-up filler.
- **Writes Markdown, HTML, DOCX, XLSX or PDF**, all from the same tracked claims.
- **Manages files**, but only inside the folders you configure, with confirmation for deletes and overwrites.
- **Runs inside Docker, Firejail, gVisor, WSL, macOS Seatbelt** and others. CI checks that the same config behaves identically under Docker and Firejail.

## How it works

Sandy sits between whatever is doing the thinking and your internal systems. Everything it can reach is decided by config before it starts.

```mermaid
flowchart LR
    host["Claude Code / Codex<br/>or the bundled local model"]

    subgraph box["Your sandbox (Docker, Firejail, Seatbelt, ...)"]
        direction LR
        sandy["Sandy<br/>allowlists · egress guard<br/>file root · audit log"]
        mcp["Declared MCP servers"]
        files[("Working folder<br/>reports/")]
        sandy -->|"allowed tools only"| mcp
        sandy -->|"inside the root only"| files
    end

    host -->|"sandy.* tools over MCP"| sandy
    mcp --> internal["Internal services<br/>behind your VPN"]

    sandy -. "raw HTTP, SSH, undeclared hosts" .-x nope(("refused"))

    classDef refused fill:#2a1515,stroke:#f87171,color:#f87171
    class nope refused
```

A request is a list of gather tasks. Each one is checked against the server's allowlist before anything leaves the process, so a task the policy doesn't allow becomes a gap in the report instead of a call:

```mermaid
sequenceDiagram
    autonumber
    participant H as Host or CLI
    participant S as Sandy
    participant C as crm MCP server
    participant R as Report + audit log

    H->>S: gather: crm/read_deals, crm/export_all
    S->>S: read_deals is on the allowlist
    S->>C: tools/call read_deals {region: "EMEA"}
    C-->>S: 14 deals, $1.28M
    S->>S: export_all is not on the allowlist
    Note over S: no call is made
    S->>R: claim [1] with source + args hash
    S->>R: gap: export_all refused
    S-->>H: claims, gaps, report path
```

That run looks like this from the terminal, and this is the report it writes (hashes shortened for the picture):

<p align="center">
  <img src="docs/assets/readme/sandy-run.png" alt="Terminal: a sandy run with two allowed calls succeeding and a third, export_all, refused because it is not in the allowlist; the run finishes with 2 claims and 1 gap" width="820">
</p>

<p align="center">
  <img src="docs/assets/readme/report.png" alt="The generated Markdown report: findings with footnotes [1] and [2], a Gaps section naming the refused export_all call, and a Provenance table listing server, tool, argument hash and time for each claim" width="760">
</p>

## Get started

**In Claude Code** (needs Docker, which becomes Sandy's sandbox):

```text
/plugin install sandy --marketplace techeretic/sandy
/sandy:init
```

On Claude Code older than 2.1.275, add the marketplace first: `/plugin marketplace add techeretic/sandy`, then `/plugin install sandy@sandy`. `/sandy:init` writes a starter `sandy.json` with a demo MCP server: one tool allowed, one not, so the first gather shows a refused call. To test your own MCP server, ask Claude to add it: the `sandy.import` tool stages it for you to review, asks you before it fetches a URL, and the server works on the next call, with no reconnect. The [plugin guide](guide/plugin.md) covers running it without Docker.

<!-- install-links:start (generated by scripts/install-links.mjs; don't edit by hand) -->
**Other MCP clients** (Sandy runs in Docker, `ghcr.io/techeretic/sandy:0.5.4`):

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Sandy-0098FF?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522sandy%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522docker%2522%252C%2522args%2522%253A%255B%2522run%2522%252C%2522-i%2522%252C%2522--rm%2522%252C%2522--init%2522%252C%2522-v%2522%252C%2522%2524%257BworkspaceFolder%257D%253A%2524%257BworkspaceFolder%257D%2522%252C%2522-w%2522%252C%2522%2524%257BworkspaceFolder%257D%2522%252C%2522ghcr.io%252Ftecheretic%252Fsandy%253A0.5.4%2522%252C%2522sandy-mcp%2522%255D%257D)

For Claude Desktop or any client that takes JSON, add this to its MCP config, with your project folder's absolute path in all three places:

```json
{
  "mcpServers": {
    "sandy": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "--init",
        "-v",
        "/absolute/path/to/your/project:/absolute/path/to/your/project",
        "-w",
        "/absolute/path/to/your/project",
        "ghcr.io/techeretic/sandy:0.5.4",
        "sandy-mcp"
      ]
    }
  }
}
```

The first start, with no `sandy.json` in the folder, offers `sandy.init` to write one.
<!-- install-links:end -->

**Listings:** Sandy is in the official [MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.techeretic/sandy) as `io.github.techeretic/sandy`. A [pull request to add it to Docker's MCP Catalog](https://github.com/docker/mcp-registry/pull/8666) is open and waiting for review; once it's merged, Sandy will be in Docker Desktop's MCP Toolkit too.

**As a CLI**, Sandy needs Node 22 or newer:

```bash
npm install -g @pshetye/sandy
```

That gives you three commands: `sandy` (the CLI), `sandy-mcp` (the MCP server, over stdio or HTTP) and `sandy-demo-server` (the small demo MCP server that `sandy init` configures). The bare npm name `sandy` belongs to an unrelated package. To work from source instead: `git clone https://github.com/techeretic/sandy && cd sandy && npm ci && npm link`.

Then, from inside a sandbox:

```bash
sandy init                                       # starter sandy.json + a demo MCP server (never overwrites)
sandy check --config sandy.json                  # is the config valid, is the sandbox real, are the servers up?
sandy run report.json --config sandy.json        # gather, then write a provenance-tracked report
sandy run deals-emea --config sandy.json         # re-run a saved template
sandy import <url|file|-> --config sandy.json    # stage an MCP server from a manifest (--apply to promote)
```

The [quickstart](guide/quickstart.md) walks through a first config, and [configuration](guide/configuration.md) covers every field.

## Ways to run it

| Mode | Who does the thinking | How you start it |
|------|------------------------|------------------|
| **Plugin** | The host model in Claude Code or Codex. Sandy does the sandboxed work as `sandy.*` tools, and picks up config changes without a reconnect. | `/plugin install sandy --marketplace techeretic/sandy`, which runs `sandy-mcp` in Docker; or `./scripts/install-plugin.sh` where the host is already sandboxed. [Plugin guide](guide/plugin.md) |
| **Standalone** | A small local model (Qwen3-4B) that runs inside the sandbox on loopback, for air-gapped use. | `bash scripts/provision-model.sh`, then `sandy ask "..."` or `sandy serve`. [Standalone guide](guide/standalone.md) |
| **Over HTTP** | Any MCP client that can't spawn a process, such as a browser page. | `sandy-mcp sandy.json --http 127.0.0.1:7801 --allow-origin <origin>`. [Details](guide/plugin.md#over-http-browser-and-remote-process-clients) |

## Test it from your browser

Since v0.4.0, `sandy-mcp` can serve MCP over HTTP on your own machine. That means the [MCP Server Tester](https://tinybench.tools/tools/mcp-tester/) on TinyBench.Tools can connect to it directly: list Sandy's tools, call them through generated forms, and watch every JSON-RPC message go by.

```bash
sandy-mcp sandy.json --http 127.0.0.1:7801 --allow-origin https://tinybench.tools
# then connect the tester to http://127.0.0.1:7801/mcp
```

<p align="center">
  <img src="docs/assets/readme/mcp-tester.png" alt="The MCP Server Tester connected to sandy v0.4.0 over HTTP, listing 13 sandy tools; a sandy.gather call returned one claim and one gap because export_all is not on the allowlist" width="560">
</p>

The HTTP server only binds to loopback and checks the Host header, so a DNS-rebound name can't reach it. It answers browsers only from origins you list exactly, can require a bearer token (`--token-env`), and audits every request. Recent Chrome versions ask once for permission before a public page can talk to localhost; allow it for the tester. Inside Docker, loopback is the container's own, so use host networking or run the server outside the container.

## Reuse the client

The MCP client Sandy uses internally is published on its own as `@pshetye/sandy/client`. It has no Node built-ins, so it runs in a browser, and it brings Sandy's rules along: tool, resource and prompt allowlists that fail closed, every request checked by an egress guard, retries, health tracking, and audit by hash.

```ts
import { SandyMcpClient, createHttpTransport, NetworkGuard } from "@pshetye/sandy/client";

const client = new SandyMcpClient({
  server: { name: "sandy", allowedTools: ["sandy.status"] },
  transport: () =>
    createHttpTransport({
      url: "http://127.0.0.1:7801/mcp",
      guard: new NetworkGuard(["127.0.0.1:7801"]),
    }),
  onMessage: (direction, message) => console.log(direction, message),
});

await client.connect();
console.log(await client.callTool("sandy.status", {}));
```

It also handles paged lists, resources, prompts, progress, cancellation, logging, list-change notifications, and re-initializing an expired session.

## The rules Sandy keeps

- **MCP or nothing.** Every outside interaction goes through a declared MCP server. No raw HTTP, gRPC or SSH. The one exception is importing a server from a URL (`sandy import`, or the `sandy.import` tool in Claude Code): a single fetch you confirm yourself, capped and audited.
- **No sandbox, no start.** Sandy detects its boundary at launch and refuses to run on a bare host.
- **Least privilege.** Only the paths, network endpoints, servers and tools you list. Tool allowlists are never expanded automatically. The network allowlist covers Sandy's own connections; stdio MCP servers are separate processes, contained by the sandbox's network (`sandy check` tells you whether they have a route out).
- **Read-only by default.** Writing back to a system needs an admin allowlist entry plus a one-time, time-limited, audited approval for each write.
- **Everything is logged.** An append-only JSONL audit log records every operation. MCP call arguments are stored as hashes, never their values.
- **Portable.** The sandbox guarantees are expressed as a capability manifest, not per-platform code.

The [security model](guide/security.md) has the full threat model, including the accepted limits.

## Read more

**On the blog**

- [Sandy: An AI Assistant That Can't Leave the Sandbox](https://prathamesh.dev/2026/09/01/sandy-sandboxable-ai-assistant/): why it exists and how it's put together.
- [Testing My Sandboxed AI on the 1918 Flu Found a Hole in the Sandbox](https://prathamesh.dev/2026/09/26/sandboxed-ai-1918-flu-sandbox-bug/): a real-world field test, and the Docker detection bug it turned up (fixed in v0.3.0).
- [Sandy on the Projects page](https://prathamesh.dev/projects/#sandy), alongside the other things I've built.

**In this repo**

| Document | What's in it |
|----------|--------------|
| [User guide](guide/README.md) | Quickstart, architecture, configuration, CLI, plugin, standalone, security, reports, troubleshooting |
| [Product post](blog/sandy.md) | The plain-English pitch |
| [Field test: Library of Congress](blog/library-of-congress.md) | A v0.2.1 walkthrough with `sandy import`, a macOS Seatbelt boundary and templates |
| [Changelog](CHANGELOG.md) | What each release changed, in detail |
| [Decisions](docs/DECISIONS.md) | Settled design decisions and resolved PRD questions |
| [PRD](docs/PRD_Final.md) | The product requirements ([original](docs/PRD.md), [Claude's draft](docs/PRD_Claude.md)) |
| [Phase 2 design](docs/PHASE2_DESIGN.md) | The standalone service and bundled model |
| [Model provisioning](docs/MODEL.md) | Installing `llama-server` and the pinned default model |
| [Import design](docs/IMPORT_DESIGN.md) | How `sandy import` stages and pins a server manifest |
| [Next steps](docs/NEXT_STEPS.md) | What's built, and the roadmap |
| [Work diary](docs/DIARY.md) | The day-by-day history |

## Status

**v0.5.4** is the latest release ([notes](https://github.com/techeretic/sandy/releases/tag/v0.5.4)). The Claude Code plugin now writes its audit log to `audit.jsonl` in your project (`policy.audit_file`), instead of keeping it in memory. v0.5.3 made `sandy check` and `sandy.status` report whether stdio MCP servers, which use the sandbox's own network, have a route out, and warn when they do. v0.5.2 fixed the November and December security reviews: redirects can no longer get around the network allowlist, and an imported package can't slip flags into its command. v0.5.0 added `sandy.import`, so you can add an MCP server from inside Claude Code, with a confirmation dialog before any URL is fetched. Both modes are built, all 494 tests pass, and the egress guard is proven in-process and at the network level in Docker. Older releases are in the [changelog](CHANGELOG.md).

Running the conformance suite yourself:

```bash
npm run conformance          # in-process, Docker egress, and the Docker/Firejail sandbox matrix
npm run test:conformance     # in-process only, no Docker needed
```

## License

[Apache 2.0](LICENSE). The bundled default model (Qwen3-4B-Instruct) is also Apache 2.0, and the `llama.cpp` runtime it uses is MIT. Both are compatible; [`docs/MODEL.md`](docs/MODEL.md) has the exact license and provenance.
