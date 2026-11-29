# One core, many plugin ecosystems

`dsh-headless-mcp` is a single MCP server. The `integrations/` directory holds
"faces" for the plugin systems agents actually browse. Most are generated from
`package.json` and `skills/plan-exec/SKILL.md`; the VS Code extension is a
hand-maintained package because it includes extension code.

| Ecosystem | Directory | Entry |
|---|---|---|
| Portable Agent Plugins | `integrations/agent-plugins` | root `plugin.json` + `mcp.json` + `skills/` |
| Cursor | `integrations/cursor` | `.cursor-plugin/plugin.json` + `mcp.json` + `skills/` |
| Claude Code | `integrations/claude` | `.claude-plugin/plugin.json` + `.mcp.json` + `skills/` |
| Codex | `integrations/codex` | `.codex-plugin/plugin.json` + `.mcp.json` + `skills/` |
| VS Code | `integrations/vscode` | extension `package.json` + `src/extension.js` + `mcp.json` |
| Skills | `integrations/*/skills/` | `plan-exec` and `staged-parallel-plan` |
| DSH ecosystem | `integrations/dsh` | listing entry, not a `dsh plugin add` bundle |
| Any MCP client | `integrations/mcp` | config snippet |

Marketplace catalogs live at the repository root:

- `.agents/plugins/marketplace.json` (Codex)
- `.claude-plugin/marketplace.json` (Claude Code)
- `.cursor-plugin/marketplace.json` (Cursor)

## Install by ecosystem

Codex:

```bash
codex plugin marketplace add Stormlittleliu/dsh-headless-mcp
codex plugin add dsh-headless-mcp@dsh-headless
```

Claude Code:

```bash
claude plugin marketplace add Stormlittleliu/dsh-headless-mcp
claude plugin install dsh-headless-mcp@dsh-headless
```

Cursor: submit the repository at <https://cursor.com/marketplace/publish>, or load
`integrations/cursor` locally while developing.

VS Code:

```powershell
cd integrations/vscode
npx --yes @vscode/vsce package --no-dependencies
code --install-extension dsh-headless-mcp-0.2.2.vsix
```

The extension registers the MCP server through `vscode.lm.registerMcpServerDefinitionProvider`
and adds three command-palette commands. VS Code 1.102+ is required for the MCP
provider API; older builds can use `integrations/vscode/mcp.json` as
`.vscode/mcp.json`.

Portable Agent Plugins: point a compatible client at `integrations/agent-plugins`.

DSH itself does not need a plugin for this workflow; use the `dsh-headless` CLI or
the MCP config. The DSH-ecosystem face is the listing copy in
`integrations/dsh/listing.md`.

## Regenerate

```bash
npm run integrations:build
npm run integrations:check
```

CI runs `integrations:check`; a stale or malformed face fails the build. The VS
Code extension's version, commands, provider id, and MCP config are validated too;
run `npx --yes @vscode/vsce package --no-dependencies` in `integrations/vscode` to
test packaging.

## Add a new ecosystem

1. Add a branch to `scripts/build-integrations.mjs` that writes the new manifest
   and copies the skill.
2. Add assertions to `scripts/check-integrations.mjs` (required fields, paths,
   version consistency).
3. Add a row to this table and to `README.md`.
4. Run build/check and commit the generated files.
