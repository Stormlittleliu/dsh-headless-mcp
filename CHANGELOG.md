# Changelog

## 0.2.7 - 2026-12-14

- `dsh_execute` scheduling: same-cwd read-only calls share; disjoint `write_files`
  writes run in parallel; conflicting writes queue; `verify_lock` reserves the
  cwd. Scoped proposals validate under shared leases with process boundary and
  cleanup behavior unchanged.

## 0.2.6 - 2026-12-14

- Published the owner-configured execution surface: compact `dsh_workspace`,
  `dsh_task`, `dsh_job`, `dsh_program`; hot project registration with
  `node bin/dsh-workspace.mjs --config <abs> put <abs-project.json>`; and
  `dsh_execute` supervised by default.
- Migration: legacy `dsh_run_plan`/`dsh_scout` and pre-compact execution names now
  require `DSH_LEGACY_TOOLS=1`; owner projects stay opt-in via
  `DSH_EXECUTION_CONFIG`.

## 0.2.5 - 2026-12-13

- Fixed PTC path handling for Windows short paths and macOS temporary-directory aliases.
- Fixed workspace-overlap detection when nested workspaces do not exist yet.

## 0.2.4 - 2026-12-13

- Added the opt-in preview npm binary `dsh-headless-execution`. Run it with
  `npm exec --yes --package=dsh-headless-mcp@0.2.4 -- dsh-headless-execution`.
  The default `dsh-headless-mcp` server, `dsh-headless` CLI, and existing tools
  are unchanged; the default package and preview add no desktop dependency.
  See `docs/execution-preview.md`.
- Preview execution: owner-configured named roots and fixed verification command
  IDs, bounded deadlines, at most one automatic same-session repair after a
  definite verification failure, batches of 1-8 items, bounded read/search
  `dsh_program`, opt-in native PTC, and plan-only `dsh_allocate`.
- Verification and cleanup are conservative: timeouts, aborts, spawn failures,
  missing exit codes, and unconfirmed cleanup are uncertain, do not trigger
  repair, and can quarantine the scope instead of being reported as success.
  Detached descendants cannot be proven stopped.
- Added opt-in desktop executor tools `dsh_desktop_execute` and
  `dsh_desktop_result` alongside `dsh_desktop_send`. They register only when
  `DSH_DESKTOP_URL` and a valid `DSH_DESKTOP_TOKEN` are set, and need the
  opt-in `dsh-desktop-session-host@0.1.1`; the published 0.1.0 host remains
  send-only.

## 0.2.3 - 2026-12-01

- Windows subprocesses resolve `ComSpec` with a `SystemRoot`/`cmd.exe` fallback; child processes use `windowsHide`.
- Removed the UTF-8 BOM from the integration build script.
- Added the opt-in independent `dsh-desktop-session-host@0.1.0` package and optional `dsh_desktop_send` MCP tool; final desktop background report delivery is out of scope.

## 0.2.2 - 2026-11-30

- New `staged-parallel-plan` skill: contract-first staged plans, dependency
  audits, parallel subagent execution, and explicit re-splitting of long tasks.
  Copied into every plugin face by `npm run integrations:build`.

## 0.2.1 - 2026-11-29

- Explicit API-key onboarding: new `dsh_auth` MCP tool and
  `dsh-headless auth status` CLI; missing-key errors now return
  `needs_api_key: true` with environment/credentials/MCP setup steps, and the MCP
  server prints a startup warning. See `docs/api-key.md`.
- Provider-agnostic auth: DSH can use DeepSeek or third-party providers
  (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, custom `apiKeyEnv`, or a configured
  profile); new `DSH_HEADLESS_PROFILE` selection and per-provider detection.
- Model discovery/defaults: `dsh_models` MCP tool and `dsh-headless models` CLI
  read `dsh --dump-config`; stock headless defaults to `deepseek-official` /
  `deepseek-flash`. `DSH_MODEL` / `DSH_PROVIDER` override per process through a
  temporary `agent-default-model` patch.
- VS Code extension face (`integrations/vscode`): MCP server definition provider,
  four command-palette commands, settings, VSIX packaging and validation.

## 0.2.0 — 2026-11-29

- Automatic DSH runtime bootstrap: when no local `dsh` exists, the server invokes
  the pinned `@deepseek-ai/dsh` npm package through `npm exec` (Node >= 24.9).
  Users no longer need to install the DSH desktop app or CLI manually.
- Backend resolution: local `dsh` (`DSH_CLI`) → npx bootstrap → clear error.
- `dsh_runtime` MCP tool and `dsh-headless runtime status|bootstrap` CLI.
- `runtimes/manifest.json` pins the tested DSH version; `runtime:check` validates it.
- Stage 0 contracts: RuntimeBackend/RuntimeManifest/RunResult docs, version axes,
  JSON schema, and `scripts/check-contracts.mjs` import-boundary gate.
- CLI integration tests for runtime status, execute, usage, sessions, transcript.
- Stage 5 CI matrix (Windows/Linux/macOS × Node 22/24), dependency/size budget,
  runtime-blob and secret gates.
- Stage 2 measurement: builder prototype works, but the official closure is
  1,145.87 MB raw / 569.60 MB pruned; prebuilt artifacts are NO-GO under the
  250 MB gate. npx plus a mirrored official tarball remains the path.
- Conditional Node requirement documented: bridge >= 22.19; npx bootstrap needs
  >= 24.9; local DSH can be used on older Node.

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
