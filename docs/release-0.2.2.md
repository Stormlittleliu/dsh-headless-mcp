# dsh-headless-mcp 0.2.2

**Built-in staged/parallel planning skill.**

## Highlights

- New **`staged-parallel-plan`** skill:
  - staged, modular execution plans with objectives, deliverables, dependencies,
    acceptance criteria, and gates;
  - dependency/cycle/shared-write audit before parallel work;
  - contract-first parallelization;
  - batched parallel subagent assignment (instead of serial calls);
  - explicit re-splitting of a subagent task that is clearly too long;
  - final integration and independent acceptance.
- The skill is copied into every plugin face by `npm run integrations:build`:
  Codex, Claude Code, Cursor, and portable Agent Plugins.
- `integrations:check` now validates every skill copy, not only `plan-exec`.
- No bridge API changes; `dsh_auth`, `dsh_models`, provider-aware credentials,
  default `deepseek-flash`, and the VS Code extension remain as in 0.2.1.

## Install

```json
{
  "mcpServers": {
    "dsh-headless": {
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp@0.2.2"]
    }
  }
}
```

Plugin faces:

```bash
codex plugin marketplace add Stormlittleliu/dsh-headless-mcp
codex plugin add dsh-headless-mcp@dsh-headless
```

```bash
claude plugin marketplace add Stormlittleliu/dsh-headless-mcp
claude plugin install dsh-headless-mcp@dsh-headless
```

VS Code:

```powershell
cd integrations/vscode
npx --yes @vscode/vsce package --no-dependencies
code --install-extension dsh-headless-mcp-0.2.2.vsix
```

## Verify

```powershell
npm test
npm run check
node scripts/check-budget.mjs
npm view dsh-headless-mcp@0.2.2 version
npx -y -p dsh-headless-mcp@0.2.2 dsh-headless models
```

Expected: 49 tests pass, budget pass, `models` reports
`deepseek-official / deepseek-flash`.

## Notes

- The skill is an instruction/orchestration protocol, not a new MCP function.
  It is surfaced by hosts that load plugin skills.
- Existing 0.2.1 users can upgrade without changing their MCP config.
- No prebuilt runtime artifacts; local/npx DSH remains the path.
