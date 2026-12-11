---
description: Write a starter Sandy config (sandy.json + a demo MCP server) in this project
allowed-tools: Bash(docker run:*)
---

Set up Sandy in the current project folder.

1. Check that `sandy.json`, `mcp-servers.json` and `demo-request.json` don't already exist here. If any does, stop and say so: `sandy init` never overwrites.
2. Run, from the project folder:

   ```sh
   docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:$PWD" -w "$PWD" ghcr.io/techeretic/sandy:0.4.0 sandy init
   ```

3. Tell the user what was written and that they should run `/mcp` to reconnect the `sandy` server. Then offer to try the demo: call `sandy.gather` with the tasks in `demo-request.json`. One call succeeds and one, `export_all`, is refused because it isn't on the allowlist.
4. To test their own MCP server next, they add it with `sandy import <server.json|url> --tools <name>=<tool,...> --apply`, run through the same `docker run ... ghcr.io/techeretic/sandy:0.4.0` prefix.
