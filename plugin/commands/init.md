---
description: Set Sandy up in this project (starter sandy.json + a demo MCP server)
---

Set Sandy up in the current project folder.

1. Call Sandy's `sandy.init` tool with no arguments. It writes `sandy.json`, `mcp-servers.json` and `demo-request.json` (never overwriting), then turns on Sandy's full tool set in this session. If a `sandy.json` already exists, it loads that instead.
2. Tell the user which files were written, in one or two lines.
3. Offer to run the demo: call `sandy.gather` with the `goal` and `gather` tasks from `demo-request.json`. One call returns a claim; `export_all` comes back as a gap because it isn't on the allowlist. That refusal is Sandy working as intended.
4. To test their own MCP server next, use Sandy's `sandy.import` tool. No terminal command is needed:
   - Call it with `source` (an https URL, or a file in this project, holding an `mcp-servers.json` or an MCP Registry `server.json`) and `tools`, the tools Sandy may call on each server. Ask the user which tools; don't pick for them.
   - A URL is fetched only after the user says yes in a confirmation dialog Sandy shows them.
   - The result is a review: the servers, their allowed tools, and any network lines or environment variables they need. Show it to the user. If they agree, call `sandy.import` again with `staged` set to the returned hash.
   - The server is then usable on the next `sandy.*` call, with nothing to reconnect.

If the `sandy.init` tool isn't available, the `sandy` MCP server didn't start: check that Docker is installed and running, then reconnect it with `/mcp`.
