---
description: Set Sandy up in this project (starter sandy.json + a demo MCP server)
---

Set Sandy up in the current project folder.

1. Call Sandy's `sandy.init` tool with no arguments. It writes `sandy.json`, `mcp-servers.json` and `demo-request.json` (never overwriting), then turns on Sandy's full tool set in this session. If a `sandy.json` already exists, it loads that instead.
2. Tell the user which files were written, in one or two lines.
3. Offer to run the demo: call `sandy.gather` with the `goal` and `gather` tasks from `demo-request.json`. One call returns a claim; `export_all` comes back as a gap because it isn't on the allowlist. That refusal is Sandy working as intended.
4. To test their own MCP server next, they add it with `sandy import <server.json|url> --tools <name>=<tool,...> --apply`, run inside the sandbox:

   ```sh
   docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:$PWD" -w "$PWD" ghcr.io/techeretic/sandy:0.4.5 sandy import <source> --tools <name>=<tool,...> --apply
   ```

   The next `sandy.*` call picks the new server up on its own (its result shows `configReload: reloaded`); there is nothing to reconnect.

If the `sandy.init` tool isn't available, the `sandy` MCP server didn't start: check that Docker is installed and running, then reconnect it with `/mcp`.
