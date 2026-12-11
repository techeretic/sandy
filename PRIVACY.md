# Privacy

Sandy is software you run yourself. It has no service of its own: it collects nothing, sends nothing to its authors, and has no telemetry or analytics.

**What Sandy stores, and where.** Everything stays in the folder you run it in, on your machine:

- `sandy.json` and the MCP server manifest it points at, which you write (or `sandy init` writes for you).
- The audit log. By default it records, for every MCP call, the server, the tool, a hash of the arguments, how long it took and the outcome; not the arguments or the data returned. Turning on `policy.audit_payload_logging` adds the raw data, so the log then holds whatever your MCP servers return: treat it like that data.
- Reports, written where your config says (`./reports` by default).

Nothing is kept anywhere else, and deleting those files removes it. Sandy has no account and nothing to sign in to.

**What Sandy contacts.** Only the MCP servers you declare in your config, and only their allowlisted tools; outbound network is limited to the endpoints you list. When you add an MCP server from a URL, Sandy fetches that one URL, only after you confirm it, and records the fetch in the audit log. The Claude Code plugin also has Docker download Sandy's image from GitHub's container registry (`ghcr.io/techeretic/sandy`) the first time it starts, and the npm package comes from the npm registry. Those downloads are covered by GitHub's and npm's own privacy policies.

**Your MCP servers and your AI client** see what you send them, under their own policies. Sandy passes credentials to an MCP server only when your config names them, as references to environment variables (plus `SANDY_PASS_ENV` for the plugin's container); the config holds the names, not the values.

Sandy is not meant for anyone under 18.

Questions: open an issue at https://github.com/techeretic/sandy/issues.
