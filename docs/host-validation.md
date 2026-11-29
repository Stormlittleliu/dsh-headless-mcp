# Host validation

## Claude Code 2.1.300 (2026-11-29)

Goal: prove that a real Claude Code process can discover and call the
`dsh-headless` MCP server, including the new auth/model tools and a real
`dsh_execute` run.

Test setup:

- Claude Code `2.1.300` on Windows.
- A throw-away project directory with a local `.mcp.json` loaded via
  `--mcp-config ... --strict-mcp-config`.
- The MCP server was the current repo (`node E:\dsh\dsh-headless-mcp\bin\mcp.mjs`)
  rather than npm 0.2.0, because `dsh_auth` / `dsh_models` are still unreleased.
- No API key in the config; the server read the DeepSeek key from
  `~/.dsh/.credentials.yaml`.
- `--dangerously-skip-permissions` was used only for the non-interactive test.

Commands (abridged):

```powershell
claude -p "Use dsh-headless. Call dsh_models and dsh_auth ..." `
  --mcp-config .\mcp.json --strict-mcp-config `
  --allowedTools "mcp__dsh-headless__dsh_models,mcp__dsh-headless__dsh_auth" `
  --dangerously-skip-permissions --output-format text

claude -p "Call dsh_execute with task: Reply with exactly: CLAUDE-DSH-EXEC-OK ..." `
  --mcp-config .\mcp.json --strict-mcp-config `
  --allowedTools "mcp__dsh-headless__dsh_execute" `
  --dangerously-skip-permissions --output-format text
```

Observed:

```text
DEFAULT=deepseek-official/deepseek-flash; AUTH=true
CLAUDE-DSH-EXEC-OK
```

Ledger evidence:

```json
{
  "ts": "2026-11-29T12:09:37.112Z",
  "tool": "dsh_execute",
  "agent": { "name": "claude-code", "version": "2.1.300" },
  "outcome": "ok",
  "sessionId": "session-9e98c6a1-a408-4681-baea-b8d5d06f540e"
}
```

Notes:

- Claude Code printed `[claude-code:unrecognized_model] {"model":"deepseek-flash[1m]"}` at startup. This is Claude Code's own model-routing warning, not an MCP or DSH failure; tool calls and execution succeeded.
- `dsh_models` reported the stock headless default `deepseek-official / deepseek-flash`.
- `dsh_auth` reported configured, sourced from the local DSH credentials file.
- The MCP server recorded the execution under client identity `claude-code 2.1.300`.

## Claude Code 2.1.300 against npm 0.2.1 (2026-11-29)

Repeated after `0.2.1` was published, using the published package rather than the
local checkout:

```json
{
  "command": "npx",
  "args": ["-y", "dsh-headless-mcp@0.2.1"]
}
```

Observed:

```text
DEFAULT=deepseek-official/deepseek-flash; AUTH=true; AUTH_SOURCE=file:C:\Users\...\.dsh\.credentials.yaml#DEEPSEEK_API_KEY
NPM-021-CLAUDE-OK
```

Ledger:

```json
{
  "ts": "2026-11-29T13:48:31.709Z",
  "tool": "dsh_execute",
  "agent": { "name": "claude-code", "version": "2.1.300" },
  "outcome": "ok",
  "sessionId": "session-1ac22dd9-41d3-494f-8f48-8a8d5465f670"
}
```

This is the release-path validation: Claude Code -> npx npm package -> MCP -> DSH -> DeepSeek -> ledger.
DeepSeek → ledger.


## Codex CLI 0.167.0 against npm 0.2.1 (2026-11-30)

Tested the local command-line Codex against the published package:

```toml
# isolated CODEX_HOME/config.toml
[mcp_servers.dsh_headless]
command = "npx"
args = ["-y", "dsh-headless-mcp@0.2.1"]
startup_timeout_sec = 60
tool_timeout_sec = 600
default_tools_approval_mode = "approve"
```

A temporary `CODEX_HOME` was used so the user's Codex config was untouched; the
existing `auth.json` was copied in for authentication.

Observed tool calls:

```text
dsh_auth   -> configured, source ...\.dsh\.credentials.yaml#DEEPSEEK_API_KEY
dsh_models -> deepseek-official / deepseek-flash
dsh_execute -> CODEX-DSH-EXEC-OK (read-only, 3s, session-0d20e8eb-...)
```

Codex emitted transport reconnect warnings (`Reconnecting... request timed out`)
before falling back to HTTPS; the MCP calls and DSH execution still completed
successfully.

Ledger:

```json
{
  "ts": "2026-11-29T17:56:43.406Z",
  "tool": "dsh_execute",
  "agent": { "name": "codex-mcp-client", "version": "0.167.0" },
  "outcome": "ok",
  "sessionId": "session-0d20e8eb-b604-41b6-a737-3edd70178bbe"
}
```

## Remaining validation

- Cursor and VS Code are editor surfaces, not standalone agent harnesses; they are
  deferred until the agent-host paths are settled.
- VS Code Marketplace install path (the VSIX package itself is validated locally).
