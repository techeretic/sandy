# Plugin Guide (Claude Code / Codex)

In plugin mode the **host LLM is the reasoner** — Claude Code or GitHub Codex. You install the Sandy plugin, which registers `sandy` as a **stdio MCP server** exposing a small set of sandboxed capabilities. The host LLM does the reasoning and calls the `sandy.*` tools; Sandy executes them deterministically inside the sandbox and returns structured results.

This is the "the host LLM plans, Sandy does the sandboxed work" split: the model never touches the network or filesystem directly — it can only go through Sandy, and only what the policy allows.

## Install

### From the marketplace (Claude Code, Docker)

```text
/plugin install sandy --marketplace techeretic/sandy     # Claude Code 2.1.275+
# older: /plugin marketplace add techeretic/sandy, then /plugin install sandy@sandy
/sandy:init                                             # starter sandy.json + demo MCP server, tools turn on in place
```

The plugin starts Sandy with `plugin/sandy-docker.sh`, which runs the pinned image `ghcr.io/techeretic/sandy:<version>` (decision #14). The container is the sandbox, so Sandy starts on any machine with Docker. The script:

- mounts the project folder at the **same path** inside the container and works there, so paths in `sandy.json` mean the same thing on both sides;
- runs as your user ID, so reports and audit logs are yours;
- passes **no** host environment variables except `SANDY_CONFIG` and the names you list in `SANDY_PASS_ENV` (for example `SANDY_PASS_ENV="CRM_API_KEY JIRA_TOKEN"` for the tokens your `mcp-servers.json` references);
- exits with the next step if Docker is missing or not running.

**First run (setup mode).** With no `sandy.json` in the folder, Sandy still starts, inside its container, and offers two tools: `sandy.init` and `sandy.status`. `sandy.init` (which `/sandy:init` calls) writes the starter config, loads it with the usual sandbox check, then swaps in the full `sandy.*` tool set in the same session with one `tools/list_changed`, so there is nothing to reconnect. If the config can't start (a runtime mismatch, a bad manifest), `sandy.init` returns the error and stays available; fix the file and call it again. Setup mode only starts where a sandbox is detected: on a bare host Sandy still refuses to start. It applies to stdio; `--http` still needs a config.

**Config changes apply without a reconnect.** Before each tool call, the stdio server compares a hash of `sandy.json`, its MCP manifest and its template registry with what it loaded. If they changed (for example after `sandy.import` or `sandy import <server> --apply`), it composes Sandy again from the new files, with the same validation, sandbox check and MCP fleet as a start, and the call's result carries `configReload: { outcome: "reloaded", servers }`. A config that can't start is refused: the previous one keeps serving and the result carries `configReload: { outcome: "refused", error }`, once per change. Each reload is a `config_reload` audit event (file hashes only). The previous session closes when the calls running on it finish. `--http` keeps the config it started with.

`SANDY_IMAGE` overrides the image (for a mirror, or a locally built `docker build -t sandy:local .`). The first start pulls the image from `ghcr.io`, so it needs network once. With no network, load the image from a file (`docker save` on a connected machine, `docker load` on this one) and set `SANDY_IMAGE` to it, or use the manual install below.

Stdio MCP servers you declare run inside the same container. The image has Node, so `npx`-launched servers work. Anything else they need must be in the image or on the mounted folder.

### Other MCP clients (VS Code, Claude Desktop, ...)

The README's **Install in VS Code** button and JSON snippet run the same image directly: `docker run -i --rm --init -v <project>:<project> -w <project> ghcr.io/techeretic/sandy:<version> sandy-mcp`. VS Code fills in `${workspaceFolder}`; for Claude Desktop and others, put your project's absolute path in. Setup mode and config reload work the same as in the plugin.

Without the plugin's launcher, the container runs as the image's user (uid 1000), not as you. On most single-user Linux machines and on Docker Desktop that makes no difference. If your uid isn't 1000 and Sandy can't write to the folder, add `"--user", "<uid>:<gid>"` (from `id -u` and `id -g`) after `"--init"`. To pass tokens your `mcp-servers.json` references, add `"-e", "NAME"` pairs and set them in the client's `env`.

### Without Docker: npx, for a host that is already sandboxed

If Claude Code itself runs inside a sandbox (a devcontainer, Firejail, macOS Seatbelt), skip Docker and register the server directly:

```bash
claude mcp add sandy -- npx -y -p @pshetye/sandy sandy-mcp
```

This downloads the package from npm at first start; pin a version (`@pshetye/sandy@0.5.2`) if you need a fixed one.

### Manual install (no registry, air-gapped)

Git repo + copy, no registry dependency — deliberate for locked-down environments. The copied manifest runs the local build with `node`, not Docker:

```bash
git clone https://github.com/techeretic/sandy.git sandy && cd sandy
npm ci          # also builds dist/ (prepare)
./scripts/install-plugin.sh --dir ~/.claude/plugins        # Claude Code (default)
# or, for a Codex config dir:
./scripts/install-plugin.sh --host codex --dir <your-codex-plugin-dir>
```

With the npm package installed (`npm install -g @pshetye/sandy`), the same stdio server is also a command — `sandy-mcp [sandy.json]` (or `$SANDY_CONFIG`, default `./sandy.json`) — for any other MCP host.

### Over HTTP (browser and remote-process clients)

A client that can't spawn a stdio child — a browser-based MCP tester, a process in another container on the same host — can reach the same server over **Streamable HTTP**:

```bash
sandy-mcp sandy.json --http 127.0.0.1:7801 --allow-origin https://tinybench.tools
# or: sandy mcp -c sandy.json --http 127.0.0.1:7801 --allow-origin https://tinybench.tools
```

The endpoint is `http://127.0.0.1:7801/mcp`. The rules (decision #13 in `docs/DECISIONS.md`):

- **Loopback only.** `127.0.0.1`, `localhost` or `::1`; anything else exits 2. The `Host` header must name that loopback address and port (DNS-rebinding guard).
- **Browsers need an allowed origin.** Requests without an `Origin` (curl, Node, Sandy's own client) are accepted. A web page can connect only from an origin given with `--allow-origin` (exact, repeatable); others get 403 and no CORS headers. Allowed origins get `Access-Control-Expose-Headers: Mcp-Session-Id` and Chrome's Private Network Access header.
- **Optional token.** `--token-env SANDY_MCP_TOKEN` requires `Authorization: Bearer $SANDY_MCP_TOKEN` on every request. Without it, any process on this machine can connect — Sandy says so at startup.
- **Same startup, same tools.** The sandbox check, MCP fleet, allowlists, egress guard and audit log are exactly those of stdio mode; HTTP only changes how the host reaches Sandy.
- **Audited.** Every request is an `mcp_ingress` audit event: method, path, origin, the JSON-RPC method names, status and a hash of the session id — never params or bodies (`-o audit.jsonl` to keep them).
- Up to 32 concurrent sessions, 4 MiB per request. Stop with Ctrl-C (SIGINT) or SIGTERM.
- **Where the browser can reach it.** Loopback means the loopback of the network namespace Sandy runs in. Under Firejail (default networking) or a `custom` boundary that shares the host's network, that is the host's `127.0.0.1` and a browser on the same machine connects directly. Inside a Docker container it is the container's own loopback, which `-p` port publishing does not forward to; run the container with host networking (`--network host`, Linux) or put a forwarder in front, and weigh that against the container's network isolation (Sandy's egress guard applies either way).

### As a library in a browser

`@pshetye/sandy/client` is Sandy's MCP client without Node built-ins: the same allowlist, retries, health and audit-by-hash, plus paginated lists, resources, prompts, progress, cancellation, logging, `list_changed`, re-initialization of an expired session, and an `onMessage` hook for every raw JSON-RPC message.

```ts
import { SandyMcpClient, createHttpTransport, NetworkGuard } from "@pshetye/sandy/client";
const client = new SandyMcpClient({
  server: { name: "sandy", allowedTools: ["sandy.status"] },
  transport: () => createHttpTransport({ url: "http://127.0.0.1:7801/mcp", guard: new NetworkGuard(["127.0.0.1:7801"]) }),
  onMessage: (direction, message) => console.log(direction, message),
});
await client.connect();
```

The installer copies the plugin manifest, the built `dist/`, `bin/` and the runtime dependencies (offline: the checkout's `node_modules`, pruned) into your host's plugin directory, and points the copied manifest at `node <dir>/dist/plugin/mcp-server.js`, which reads `sandy.json` from the working directory (or `$SANDY_CONFIG`).

Then, **inside your sandbox**, make sure `sandy.json` (and its manifest) are reachable from the working directory and the MCP servers it declares are reachable. Run `sandy check` from the same sandbox to confirm before relying on the plugin.

> The host (Claude Code / Codex) runs wherever it runs; the **Sandy MCP server process** is what must be inside the sandbox. Sandy refuses to start without a boundary, so the plugin will report a sandbox violation (exit `4`) if it's started unsandboxed.

## The tools

All tools are namespaced `sandy.*`. Every tool body is validated against a strict schema; a malformed body returns a structured error, not a crash. File and write tools that need user confirmation return `needsConfirmation` / `needsApproval` rather than acting — **Sandy never decides for itself** (FM-04 / Q6).

### Read-and-report

| Tool | Purpose |
|------|---------|
| `sandy.gather` | Fan out gather tasks; return provenance-tracked **claims** + explicit **gaps** + progress. No report file. |
| `sandy.report` | Gather and produce a report written inside the sandbox. Returns the report path, content (or `reportArtifactB64` for binary formats), claims, and gaps. If the report can't be written (for example, `report_output_dir` is outside `allowed_paths`), the claims and gaps still come back, with no `reportPath`, plus `reportError` (why) and `isError: true`. A `report.file` whose extension doesn't fit the configured format is refused before anything is gathered. |

`gather` and `report` take a `goal` and `gather` (an array of `{ id, server, tool, args }` tasks; `report` adds an optional `{ title, file, summary }`). Only `server`/`tool` pairs in the policy's legal catalog are legal — the host can only plan what the policy already allows.

`summary` is an optional **host-LLM narrative** for the report. It is clearly labeled in the output as model prose; the claims remain the independently traceable source of truth.

### Status + model usage

| Tool | Purpose |
|------|---------|
| `sandy.status` | The capability/health report (same shape as `sandy check --json`): sandbox runtime + reduced-mode capability, MCP connectivity, engine health, write posture. |
| `sandy.import` | Add an MCP server from inside the session (stdio plugin server). Step 1, `source` (an https URL or a file in the sandbox) and `tools` (the allowlist per server): validate, stage content-pinned, return the review. Step 2, `staged` (the returned hash): apply with the CLI's checks (no overwrites, full re-validation), then reload. A URL is fetched only after the user picks "Yes, fetch it once" in the client's own dialog (MCP elicitation; "No" is preselected); a client that can't show one is refused and pointed at the CLI. Each answer is an `import_consent` audit event. |
| `sandy.reload` | Pick up config changes now (stdio plugin server). Every other call already does this first, so it's only needed to check: returns `reloaded`, `unchanged` or `refused` (with the error), and the servers now served. |
| `sandy.model.usage` | The **host LLM reports its own token usage** so it lands in Sandy's audit log (AU-01). The host is the engine in plugin mode; it knows its token counts, Sandy records them. Returns the audit `seq` as a receipt. |

### File management

| Tool | Purpose |
|------|---------|
| `sandy.files.read` | Read a text file inside the working root. |
| `sandy.files.list` | List a directory (optionally recursive). |
| `sandy.files.write` | Create/overwrite a file. Confirmation-gated ops return `needsConfirmation`. |
| `sandy.files.delete` | Delete a file or directory. Confirmation-gated. |
| `sandy.files.mkdir` | Create a directory. Confirmation-gated by policy. |
| `sandy.files.rename` | Rename/move. Confirmation-gated (a rename-onto-existing also requires the overwrite confirmation). |

Mutating file tools return `{ applied, path, dryRun, needsConfirmation?, error? }`. When `needsConfirmation` is set, surface the prompt to the user and re-invoke with `confirmed: true`. `dryRun: true` plans without touching the filesystem.

### Write-back (approval-gated, Q6)

| Tool | Purpose |
|------|---------|
| `sandy.write` | Write back to an internal system via an MCP tool. **Approval-gated**: each task must be on the admin `write_allowlist` **and** carry an explicit per-write approval. Tasks without a valid approval are refused, never auto-approved. |
| `sandy.write.approve` | Record a per-write approval ahead of time (the user's consent). Returns the computed `expiresAt`. Single-use and time-bound. |
| `sandy.write.revoke` | Withdraw a pending approval before it's used (task-scoped, optionally approver-scoped). A revoked pair can never approve again. |

**The consent flow.** If `sandy.write` is called for legal-but-unapproved tasks, the result's `needsApproval` lists exactly those tasks (with their `approvalTtlSeconds`) so the host can put them to the user. A *policy* refusal (not allowlisted / args out of bounds / read-only gate) is deliberately **not** listed — asking the user could not make it legal. The host then either re-invokes `sandy.write` with inline `approvals`, or records consent via `sandy.write.approve` first.

Write-back is **off by default**: with no `write_allowlist` in config, the default gate refuses every write. See [Security model → Write-back](security.md#write-back-q6).

## A worked example

User (to the host LLM): *"Summarize the EMEA deals and save it."*

1. Host LLM calls `sandy.report` with `{ goal: "Summarize EMEA deals", gather: [{ id: "deals", server: "crm", tool: "read_deals", args: { region: "emea" } }], report: { title: "EMEA Deals" } }`.
2. Sandy validates the request against the schema + legal catalog, runs it, and returns the claims, gaps, `reportPath`, and `reportContent`.
3. Host LLM (optionally) calls `sandy.model.usage` to log its own token counts.
4. The user gets a provenance-tracked `EMEA Deals` report inside the sandbox, and the audit trail records the whole thing.

## Error handling

Every tool returns a **structured** result. Failures are data (`{ error: { reason, detail } }`, `isError: true`) rather than thrown exceptions, because an LLM reads the result — a thrown error would be lost. Confirmation gates surface as `needsConfirmation` / `needsApproval` so the host can complete the human-in-the-loop step.
