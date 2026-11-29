# Providing a model provider key

`dsh-headless-mcp` does **not** bundle a model provider key and never asks for one
automatically. DSH can use DeepSeek or another configured provider; the provider
and model are selected by the **active DSH profile** (`DSH_HEADLESS_PROFILE`, default
`headless`). This bridge does not hardcode a model.

Without a detected credential, the first executor call returns:

```json
{
  "ok": false,
  "code": "MISSING_API_KEY",
  "needs_api_key": true,
  "next_action": "Call dsh_auth, ask the user for their model provider key, configure it, then retry."
}
```

In MCP clients, the agent should call `dsh_auth` and ask the user. The server also
writes a one-line warning to stderr at startup when no credential is found.

## What is detected

The bridge checks, in order:

1. Common provider environment variables:
   `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
   `MOONSHOT_API_KEY` / `KIMI_API_KEY`, `ZAI_API_KEY` / `GLM_API_KEY`,
   `GEMINI_API_KEY` / `GOOGLE_API_KEY`.
2. `refs:` entries in `$DSH_HOME/.credentials.yaml` (for example
   `DEEPSEEK_API_KEY` or `ANTHROPIC_API_KEY`).
3. `apiKeyEnv` names declared by the active profile
   (`$DSH_HOME/profiles/<profile>/cordis.patch.yml` or
   `$DSH_HOME/cordis.patch.yml`), and any provider block in that profile
   (for account/OAuth providers whose credential the bridge cannot see).

The key is never printed by `dsh_auth`, `dsh_doctor`, the ledger, or transcripts.

## See models and the default

The stock headless profile defaults to provider `deepseek-official` and model
`deepseek-flash`. List the active profile's default and configured models:

```powershell
npx -y -p dsh-headless-mcp dsh-headless models
```

MCP agents can call `dsh_models`. The result includes:

```json
{
  "profile": "headless",
  "default": { "provider": "deepseek-official", "model": "deepseek-flash" },
  "models": [
    { "id": "deepseek-flash", "provider": "deepseek-official", "default": true }
  ]
}
```

The model list comes from `dsh --profile <profile> --dump-config`: the
`agent-default-model` entry and any provider `models` declared in the profile.

To override the model for one process:

```powershell
$env:DSH_MODEL = "deepseek-flash"
$env:DSH_PROVIDER = "deepseek-official"   # only needed when not the default provider
```

The bridge writes a temporary `agent-default-model` patch and passes it to DSH with
`--patch`; it does not rewrite your profile. Leave both unset to use the profile
default.

## Provider examples

| Provider | Typical env | Notes |
|---|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` | default path; also saved by DSH login |
| Anthropic | `ANTHROPIC_API_KEY` | configure `anthropic` in DSH profile |
| OpenAI | `OPENAI_API_KEY` | configure `openai` in DSH profile |
| Kimi/Moonshot | `MOONSHOT_API_KEY` or `KIMI_API_KEY` | configure the provider id |
| Z.AI/GLM | `ZAI_API_KEY` or `GLM_API_KEY` | configure the provider id |
| Gemini | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | configure `google-generative-ai` |
| Custom gateway | `apiKeyEnv: YOUR_KEY_ENV` in profile | any OpenAI/Anthropic/Gemini-compatible gateway |

## DSH credentials file

If DSH is already logged in, the file normally contains provider references:

```yaml
refs:
  DEEPSEEK_API_KEY: sk-...
  # ANTHROPIC_API_KEY: sk-ant-...
```

This avoids putting keys in MCP JSON/TOML or shell history.

## Environment variable

PowerShell:

```powershell
$env:DEEPSEEK_API_KEY = "sk-..."
npx -y -p dsh-headless-mcp dsh-headless auth status
```

Bash:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
npx -y -p dsh-headless-mcp dsh-headless auth status
```

## Custom provider in the DSH profile

The provider catalog and model defaults live in DSH. For a headless profile, add a
provider patch such as:

```yaml
# $DSH_HOME/profiles/headless/cordis.patch.yml
- id: llm-pi-ai
  config:
    providers:
      my-gateway:
        apiKeyEnv: GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.example/v1
        models:
          - id: my-model
```

Then set `GATEWAY_API_KEY` in the environment or add it under `refs:` in
`~/.dsh/.credentials.yaml`.

If the configured profile is not `headless`, set:

```powershell
$env:DSH_HEADLESS_PROFILE = "my-profile"
```

The bridge passes `--profile $DSH_HEADLESS_PROFILE` to DSH; it does not override the
provider or model.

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
# or ANTHROPIC_API_KEY = "sk-ant-..."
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

`auth status` is safe to share: it reports sources (`env:...`, `file:...`,
`profile:...`) and configured provider ids, not the key.

## Security

- Prefer the DSH credentials file or a secret environment variable over committing
  keys to `.mcp.json`, `.vscode/mcp.json`, or `config.toml`.
- If a client config must contain the key, treat that file as a secret and do not
  commit it.
- The bridge injects `DEEPSEEK_API_KEY` only when a DeepSeek key is present; other
  provider keys stay in the inherited environment/profile.
- Proxy variables must reach the child process; MCP clients often sanitize envs.
