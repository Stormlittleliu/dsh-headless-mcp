# dsh-headless-mcp 0.2.1

**Provider-aware credentials, model discovery, and default flash.**

## Highlights

- **`dsh_auth` / `dsh-headless auth status`** — explicit setup checks for the
  model provider credential. Missing credentials return `needs_api_key: true`
  with environment, DSH credentials file, and MCP env instructions. The MCP
  server also warns on stderr at startup. Keys are never returned or logged.
- **Third-party model providers** — DSH is no longer assumed to be DeepSeek-only.
  The bridge passes the active profile and environment to DSH; it detects
  `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, Moonshot/Kimi,
  Z.AI/GLM, Gemini, credentials-file refs, and custom `apiKeyEnv` providers.
- **`dsh_models` / `dsh-headless models`** — list the active profile's default
  provider/model and configured model ids. The stock headless profile defaults
  to **`deepseek-official` / `deepseek-flash`**.
- **Model override** — `DSH_MODEL` (and `DSH_PROVIDER` when not the default)
  applies a temporary `agent-default-model` patch for one process; the profile is
  not rewritten.
- **Profile isolation** — `DSH_HEADLESS_PROFILE` selects the profile (default
  `headless`) without inheriting a host's `DSH_PROFILE=desktop`.
- **VS Code extension** — `integrations/vscode` provides MCP server registration,
  Execute Task, Runtime Status, Bootstrap Runtime, and List Models commands.
- **Host validation** — real Claude Code 2.1.300 test: `dsh_models`,
  `dsh_auth`, and a read-only `dsh_execute` all succeeded; see
  `docs/host-validation.md`.

## Install

```json
{
  "mcpServers": {
    "dsh-headless": {
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp@0.2.1"]
    }
  }
}
```

CLI:

```powershell
npx -y -p dsh-headless-mcp@0.2.1 dsh-headless auth status
npx -y -p dsh-headless-mcp@0.2.1 dsh-headless models
npx -y -p dsh-headless-mcp@0.2.1 dsh-headless execute --task "fix the test" --cwd .
```

VS Code:

```powershell
cd integrations/vscode
npx --yes @vscode/vsce package --no-dependencies
code --install-extension dsh-headless-mcp-0.2.1.vsix
```

## Requirements

- Node >= 22.19 for the bridge; npx DSH bootstrap needs Node >= 24.9.
- A user-supplied model provider credential: DSH credentials file, environment
  variable, or MCP client env. The stock profile uses DeepSeek flash.
- Optional `DSH_HEADLESS_PROFILE` when the configured profile is not `headless`.

## Verification

```powershell
npm test
npm run check
node scripts/check-budget.mjs
npm view dsh-headless-mcp@0.2.1 version
npx -y -p dsh-headless-mcp@0.2.1 dsh-headless models
```

## Notes

- `dsh_models` reports the default plus models declared in the active DSH
  profile. Built-in provider catalogs not declared in the profile are not fully
  enumerated by `dsh --dump-config`.
- The bridge does not choose a provider/model; DSH does. `DSH_MODEL` /
  `DSH_PROVIDER` are convenience overrides.
- No prebuilt runtime artifacts; npx/local DSH remains the path.
