# Providing a DeepSeek API key

`dsh-headless-mcp` does **not** ship a key and never asks for one automatically.
The first executor call needs a user-supplied key; without it, the server returns:

```json
{
  "ok": false,
  "code": "MISSING_API_KEY",
  "needs_api_key": true,
  "next_action": "Call dsh_auth, ask the user for their DeepSeek API key, configure it, then retry."
}
```

In MCP clients, the agent should call `dsh_auth` and ask the user. The server also
writes a one-line warning to stderr at startup when no key is found.

## Source order

1. `DEEPSEEK_API_KEY` in the process environment.
2. `DEEPSEEK_API_KEY` under `refs:` in `$DSH_HOME/.credentials.yaml`
   (default `~/.dsh/.credentials.yaml`).

The key is never printed by `dsh_auth`, `dsh_doctor`, the ledger, or transcripts.

## Recommended: DSH credentials file

If DSH is already logged in, the file normally has:

```yaml
refs:
  DEEPSEEK_API_KEY: sk-...
```

Nothing else is needed. This avoids putting the key in MCP JSON/TOML or shell
history.

Custom location:

```powershell
$env:DSH_HOME = "D:\my-dsh-home"
```

## Environment variable

PowerShell:

```powershell
$env:DEEPSEEK_API_KEY = "sk-..."
npx -y -p dsh-headless-mcp dsh-headless auth status
```

Bash:

```bash
export DEEPSEEK_API_KEY="sk-..."
npx -y -p dsh-headless-mcp dsh-headless auth status
```

## MCP client env

Use this when the client does not inherit your shell environment.

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.dsh_headless]
command = "npx"
args = ["-y", "dsh-headless-mcp"]
tool_timeout_sec = 3600
startup_timeout_sec = 30
default_tools_approval_mode = "approve"

[mcp_servers.dsh_headless.env]
DEEPSEEK_API_KEY = "sk-..."
```

### Claude Code / Cursor

```json
{
  "mcpServers": {
    "dsh-headless": {
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "sk-..."
      }
    }
  }
}
```

### VS Code `.vscode/mcp.json`

```json
{
  "servers": {
    "dsh-headless": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "sk-..."
      }
    }
  }
}
```

VS Code extension settings alternative:

```json
{
  "dshHeadless.env": {
    "DEEPSEEK_API_KEY": "sk-..."
  }
}
```

## Check

```powershell
npx -y -p dsh-headless-mcp dsh-headless auth status
npx -y -p dsh-headless-mcp dsh-headless doctor
```

`auth status` is safe to share: it reports the source (`env:...` or `file:...`),
not the key.

## Security

- Prefer the DSH credentials file or a secret environment variable over committing
  keys to `.mcp.json`, `.vscode/mcp.json`, or `config.toml`.
- If a client config must contain the key, treat that file as a secret and do not
  commit it.
- The bridge injects `DEEPSEEK_API_KEY` only into the DSH child process.
- Proxy variables must reach the child process; MCP clients often sanitize envs.
