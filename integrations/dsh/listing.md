# DSH ecosystem listing

This project is part of the DSH ecosystem but is intentionally **not** a
`dsh plugin add` bundle: DSH needs no plugin to run a headless executor, and a
host plugin would defeat the "no desktop/web host" design.

The DSH-side face is:

- the `dsh-headless` CLI / `dsh-headless-mcp` MCP server in this repository;
- the `dsh` CLI dependency (`dsh --profile headless`);
- an entry in DSH community lists so users looking for a headless DeepSeek
  executor find it.

Suggested listing text for `awesome-deepseek-harness-plugins` or a DSH ecosystem
page:

> **dsh-headless-mcp** — Headless DeepSeek Harness executor over MCP. Gives Codex,
> Claude Code, Cursor, or any MCP agent a DeepSeek executor without a DSH
> desktop/web host. Structured plans, independent acceptance, transcripts, and a
> local usage ledger. CLI: `dsh-headless`.

Do not tag it as an installable DSH plugin in the plugin marketplace unless a real
Cordis bundle is added later.
