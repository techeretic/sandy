# Privacy

Sandy is software you run yourself. It has no service of its own: it collects nothing, sends nothing to its authors, and has no telemetry or analytics.

**What Sandy stores, and where.** Everything stays in the folder you run it in, on your machine:

- `sandy.json` and the MCP server manifest it points at, which you write (or `sandy init` writes for you).
- The audit log. For every MCP call it records the server, the tool, a hash of the arguments, how long it took and the outcome; never the arguments or the data returned. The hash is keyed with a secret in `.sandy-audit-key`, next to your `sandy.json`, so nobody without that file can test guesses against it; keep that file private (`sandy init` adds it to `.gitignore`). Turning on `policy.audit_payload_logging` adds one thing: the prompt and completion of each call to the local model (standalone mode). Those can quote data your MCP servers returned, so treat the log like that data. It is written to the file `policy.audit_file` names (`./audit.jsonl` in a config from `sandy init`), inside your project, or kept in memory only if that is unset.
- Reports, written where your config says (`./reports` by default).

Nothing is kept anywhere else, and deleting those files removes it. Sandy has no account and nothing to sign in to.

**What Sandy contacts.** Only the MCP servers you declare in your config, and only their allowlisted tools; Sandy's own connections are limited to the endpoints you list. A local (stdio) MCP server is a separate program that uses the sandbox's network, so what it can reach depends on that network; `sandy check` and `sandy.status` report it. When you add an MCP server from a URL, Sandy fetches that one URL, only after you confirm it, and records the fetch in the audit log. The Claude Code plugin also has Docker download Sandy's image from GitHub's container registry (`ghcr.io/techeretic/sandy`) the first time it starts, and the npm package comes from the npm registry. Those downloads are covered by GitHub's and npm's own privacy policies.

**Your MCP servers and your AI client** see what you send them, under their own policies. Sandy passes credentials to an MCP server only when your config names them, as references to environment variables (plus `SANDY_PASS_ENV` for the plugin's container); the config holds the names, not the values.

Sandy is not meant for anyone under 18.

Questions: open an issue at https://github.com/techeretic/sandy/issues.
