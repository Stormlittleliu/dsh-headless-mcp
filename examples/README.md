# Client examples

- `codex.config.toml` — append to `~/.codex/config.toml`; restart Codex.
- `claude-code.json` — merge into Claude Code's MCP configuration.
- `cursor.json` — merge into `.cursor/mcp.json`.
- `plan.json` — a `dsh_run_plan` argument example.

The server speaks MCP over stdio and prints nothing on stdout except protocol messages,
so it works with any stdio-capable client:

```json
{
  "mcpServers": {
    "dsh-headless": {
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp"]
    }
  }
}
```

Set `DSH_CLI` if `dsh` is not on `PATH`, and `DEEPSEEK_API_KEY` if it is not in
DSH's credential store.
