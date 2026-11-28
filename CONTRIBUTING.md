# Contributing

Thanks for helping. This project stays small on purpose: one package, no build step,
two runtime dependencies.

## Development

```bash
npm install
npm test
npm run check
npm run pack:check
```

Tests use a mock `dsh` CLI (`test/fixtures/mock-dsh.mjs`), so no API key or network is
required. The MCP test spawns the real server over stdio and calls the tools.

## Layout

```
bin/            executable entry points
src/core.mjs    dsh discovery, spawning, plan/execute/scout, doctor
src/ledger.mjs  usage ledger (JSONL)
src/transcript.mjs  session/run transcript rendering
src/mcp.mjs     MCP tool definitions
src/cli.mjs     CLI
test/           unit + MCP tests and the mock dsh
skills/         planner/executor skill
examples/       client configs
docs/           ledger schema and notes
```

## Adding a tool

1. Add the tool in `src/mcp.mjs` with a description that includes when to use it and
   the exact trigger phrases an agent would search for.
2. Add a CLI equivalent in `src/cli.mjs` when the operation is useful from scripts.
3. Log execution calls through `recordAndAppend` in `src/ledger.mjs`; queries should not
   pollute the ledger.
4. Add tests (mock `dsh` where possible).
5. Update README, README.zh.md, and llms.txt if the tool is user-visible.

## Compatibility

- Node >= 22.19 (DSH requirement).
- Only use the public `dsh` CLI surface; do not import DSH private modules.
- Test on Windows and Linux (CI does both).

## Commits and releases

- Keep commits focused and describe behavior, not just files.
- Update `CHANGELOG.md` and `package.json` version together.
- Publishing steps are in [PUBLISHING.md](PUBLISHING.md).
