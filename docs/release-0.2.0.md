# dsh-headless-mcp 0.2.0

**Give any agent a DeepSeek executor - now with zero-manual-install DSH bootstrap.**

`dsh-headless-mcp` is a small MCP server that delegates coding tasks to DeepSeek
Harness (DSH) headless sessions. It does not need the DSH desktop app or a web host.
If no local `dsh` CLI is present, it fetches the pinned official
`@deepseek-ai/dsh@0.2.2-rc.5` runtime through `npm exec` on first use.

## Highlights

- **Local DSH or npx bootstrap**: local `dsh` / `DSH_CLI` first, then the pinned npm
  runtime. No manual DSH install required (Node >= 24.9 for the npx path).
- **Planner/executor contract**: `dsh_execute`, `dsh_run_plan`, `dsh_scout`,
  independent acceptance, and readable transcripts.
- **Local usage ledger**: which agents used DSH, what they ran, success rate, wall
  time, and token usage; task text is hashed by default.
- **One core, many plugin faces**: generated Codex, Claude Code, Cursor, and
  portable Agent Plugins manifests, plus marketplace catalogs. (The VS Code
  extension is available from the repository after this release.)
- **Contracts and gates**: RuntimeBackend/RuntimeManifest/RunResult docs, version
  axes, import-boundary gate, CLI integration tests, CI matrix (Windows/Linux/macOS
  x Node 22/24), dependency/size/telemetry budgets.
- **Measured runtime decision**: the official DSH closure is 1,145.87 MB raw /
  569.60 MB after an honest prune, so custom prebuilt runtime artifacts are
  **NO-GO under the 250 MB gate**. npx remains the default; the builder is kept as
  a dev/measurement tool.

## Install

MCP config:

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

Codex plugin marketplace:

```bash
codex plugin marketplace add Stormlittleliu/dsh-headless-mcp
codex plugin add dsh-headless-mcp@dsh-headless
```

Claude Code plugin marketplace:

```bash
claude plugin marketplace add Stormlittleliu/dsh-headless-mcp
claude plugin install dsh-headless-mcp@dsh-headless
```

Cursor: submit `integrations/cursor` at https://cursor.com/marketplace/publish.

Plugin faces are generated and validated; see `integrations/README.md`.

## Requirements

- Node >= 22.19 for the bridge; the automatic DSH bootstrap needs Node >= 24.9.
- DeepSeek API key: `DEEPSEEK_API_KEY` or `refs.DEEPSEEK_API_KEY` in
  `~/.dsh/.credentials.yaml`.
- Optional local DSH CLI; set `DSH_CLI` to override.

## Verify the release

```bash
npm test                       # 39 tests + contract/integration/runtime gates
npm run check
node scripts/check-budget.mjs
claude plugin validate . --strict
claude plugin validate integrations/claude --strict
npx -y --package=dsh-headless-mcp dsh-headless runtime status
```

## Known limits

- No visible DSH UI session; use a host-based bridge (`dsh-as-mcp`,
  `harness-relay-mcp`, `dsh-exec`) when the session must appear in the DSH sidebar.
- No prebuilt runtime artifacts in this release; see `docs/runtime-builder-spike.md`.
- The npx bootstrap downloads the official DSH npm closure on first use; cached
  afterwards. Offline installations need a local DSH or a mirrored tarball.
- Proxy variables must reach the MCP child explicitly; Codex sanitizes MCP envs.
- DSH is MIT; this project is a community integration, not an official DeepSeek
  product.

## Links

- Repository: https://github.com/Stormlittleliu/dsh-headless-mcp
- npm: https://www.npmjs.com/package/dsh-headless-mcp
- Execution plan: `EXECUTION-PLAN.md`
- Runtime strategy: `RUNTIME-STRATEGY.md`
- Stage 2 outcome: `docs/runtime-builder-spike.md`
