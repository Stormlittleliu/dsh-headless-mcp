# Changelog

## 0.1.0 — 2026-11-29

Initial open-source release.

- MCP server over stdio with `dsh_execute`, `dsh_run_plan`, `dsh_scout`,
  `dsh_sessions`, `dsh_transcript`, `dsh_usage`, `dsh_doctor`.
- One core, many plugin faces: generated Codex, Claude Code, Cursor, and portable
  Agent Plugins manifests plus Codex/Claude/Cursor marketplace catalogs.
- Headless DSH executor: spawns `dsh --profile headless --json`, supports session
  continuation, permissions, timeouts, cancellation, and per-run logs.
- Planner/executor contract: plan schema, strict/adaptive executor prompts, scout
  context pack, independent acceptance command.
- Local usage ledger (JSONL) with task hashes, opt-in redacted previews, and
  per-agent/tool/day summaries.
- Transcript reader for persisted DSH sessions (multi-frame zstd) and run directories.
- CLI (`dsh-headless`) for scripts and CI.
- Codex/Claude/Cursor examples and a `plan-exec` skill.
- Tests with a mock DSH CLI; GitHub Actions CI on Windows and Linux.

Not yet included: HTTP transport, remote authentication, DSH UI session visibility,
plugin-market bundle. See README for the positioning relative to host-based bridges.
