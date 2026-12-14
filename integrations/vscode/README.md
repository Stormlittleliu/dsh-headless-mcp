# DSH Headless Executor for VS Code

Delegate coding tasks to **DeepSeek Harness (DSH)** headless sessions from
VS Code / Copilot Chat.

The extension is a thin client over [`dsh-headless-mcp`](https://www.npmjs.com/package/dsh-headless-mcp):

- registers the `dsh-headless` MCP server with VS Code's MCP provider API;
- adds command-palette commands for executing a task, checking runtime status,
  and bootstrapping the pinned DSH runtime;
- uses the same `dsh-headless` CLI and DSH permissions as the other integrations.

## Requirements

- VS Code **1.102+** (MCP server definition API).
- Node >= 22.19 for the bridge; the automatic DSH bootstrap needs Node >= 24.9.
- A model provider credential: `DEEPSEEK_API_KEY` by default, or another provider
  configured in the DSH profile (`DSH_HEADLESS_PROFILE`, default `headless`).
  If it is missing, the first executor call returns `needs_api_key: true`; run
  **DSH: Runtime Status** or `dsh-headless auth status` for setup steps.

No DSH desktop app is required. A local `dsh` is used when present; otherwise the
extension starts the pinned npm runtime on first use.

## Install from a VSIX

```powershell
cd integrations/vscode
npx --yes @vscode/vsce package --no-dependencies
code --install-extension dsh-headless-mcp-0.2.6.vsix
```

Or, while developing, open this folder in VS Code and press **F5** to launch an
Extension Development Host.

## Use

Command Palette (`Ctrl+Shift+P`):

- **DSH: Execute Task with DeepSeek**
- **DSH: Runtime Status**
- **DSH: Bootstrap Runtime**
- **DSH: List Models**

For Copilot Chat, open Agent mode and enable the `dsh-headless` MCP server. The
extension registers it automatically after activation. The tools are the same as
the other faces: `dsh_execute`, `dsh_sessions`, `dsh_transcript`, `dsh_usage`,
`dsh_auth`, `dsh_models`, `dsh_runtime`, `dsh_doctor`. Use `dsh_execute` with
`scout: true` for task context or `mode: "strict"` for plans; acceptance is
verified separately, not by the bridge.

If your VS Code build does not offer the MCP provider API, copy `mcp.json` into
`.vscode/mcp.json` in the workspace and start the server from there.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `dshHeadless.cliCommand` | `npx` | CLI launcher |
| `dshHeadless.cliArgs` | `["-y","-p","dsh-headless-mcp","dsh-headless"]` | CLI prefix |
| `dshHeadless.mcpCommand` | `npx` | MCP server launcher |
| `dshHeadless.mcpArgs` | `["-y","dsh-headless-mcp"]` | MCP server args |
| `dshHeadless.permission` | `workspace-write` | Execute Task permission |
| `dshHeadless.env` | `{}` | Extra env vars, e.g. API key/proxy |

To use a local checkout instead of npm:

```json
{
  "dshHeadless.cliCommand": "node",
  "dshHeadless.cliArgs": ["E:/dsh/dsh-headless-mcp/bin/cli.mjs"],
  "dshHeadless.mcpCommand": "node",
  "dshHeadless.mcpArgs": ["E:/dsh/dsh-headless-mcp/bin/mcp.mjs"]
}
```

## Publish to the VS Code Marketplace

1. Create a publisher at https://marketplace.visualstudio.com/manage and set
   `publisher` in `package.json` to that ID.
2. Get a Personal Access Token with **Marketplace: Manage** scope.
3. Run:

```powershell
cd integrations/vscode
npx --yes @vscode/vsce publish --no-dependencies
```

The extension contains no bundled runtime; the npm package remains the source of
truth for the executor and is fetched on demand.

## License

MIT. Community project, not an official DeepSeek product.
