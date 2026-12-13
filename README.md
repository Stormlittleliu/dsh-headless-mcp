# dsh-headless-mcp

**Give any agent a DeepSeek executor.**

English | [中文](README.zh.md)

A small MCP server that delegates coding tasks to **DeepSeek Harness (DSH)** headless sessions.
No DSH desktop, no web host, no plugin install - just Node and a model provider credential
(DeepSeek by default; DSH can also be configured for Anthropic, OpenAI, or a custom gateway).

[![CI](https://github.com/Stormlittleliu/dsh-headless-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Stormlittleliu/dsh-headless-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-headless-mcp.svg)](https://www.npmjs.com/package/dsh-headless-mcp)
[![license](https://img.shields.io/npm/l/dsh-headless-mcp.svg)](LICENSE)
[![node](https://img.shields.io/node/v/dsh-headless-mcp.svg)](package.json)

> Community project, not an official DeepSeek Harness product. It uses DSH's public
> headless profile; the agent, tools, skills, and permissions are DSH's, not reimplemented here.
> Runtime strategy (self-build / prebuilt / embedded fallback):
> [RUNTIME-STRATEGY.md](https://github.com/Stormlittleliu/dsh-headless-mcp/blob/main/RUNTIME-STRATEGY.md).
> Staged execution plan:
> [EXECUTION-PLAN.md](https://github.com/Stormlittleliu/dsh-headless-mcp/blob/main/EXECUTION-PLAN.md).

## Why this exists

DSH already has excellent MCP bridges such as
[`dsh-as-mcp`](https://github.com/xiseliuli/dsh-as-mcp),
[`harness-relay-mcp`](https://github.com/tonytanglab/deepseek-harness-relay-mcp), and
[`deepseek-harness-for-codex`](https://github.com/Seann0824/deepseek-harness-for-codex).
They run a DSH **host** and surface **visible sessions** in the UI.
That is the right tool when a human is watching.

`dsh-headless-mcp` is for the other case: a planner or agent needs a DeepSeek
executor in CI, on a server, in a container, or in any environment where no DSH
desktop/web host is running.

- **Headless** - spawns `dsh --profile headless` per call, persisted session optional.
- **Small** - one npm package, two runtime dependencies, no build step.
- **Planner/executor contract** - plan JSON schema, scout context pack, independent acceptance.
- **Observable** - local usage ledger records which agents use DSH, how, and what it cost.
- **Auditable** - transcripts of reasoning, tool calls, and results are readable.
- **Proxy-aware** - DSH's own proxy policy applies when proxy variables reach it.

## Quick start

```bash
npx -y dsh-headless-mcp
```

That starts the MCP server on stdio. Point any MCP client at it:

The first executor call may download the pinned DSH runtime once (npm cache); later
calls reuse it. Run `npx -y --package=dsh-headless-mcp dsh-headless runtime status`
to see which backend is selected.

### Codex

```toml
# ~/.codex/config.toml
[mcp_servers.dsh_headless]
command = "npx"
args = ["-y", "dsh-headless-mcp"]
tool_timeout_sec = 3600
startup_timeout_sec = 30
default_tools_approval_mode = "approve"
```

Then restart Codex (MCP servers are read at process start) and ask it to
"delegate implementation to DeepSeek via dsh-headless-mcp".

### Claude Code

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

### Cursor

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

### VS Code

Install the extension from `integrations/vscode`:

```powershell
cd integrations/vscode
npx --yes @vscode/vsce package --no-dependencies
code --install-extension dsh-headless-mcp-0.2.4.vsix
```

It registers the `dsh-headless` MCP server with VS Code's MCP provider API and adds
`DSH: Execute Task with DeepSeek`, `DSH: Runtime Status`,
`DSH: List Models`, and `DSH: Bootstrap Runtime` commands. If your VS Code build does not expose the MCP
provider API, copy `integrations/vscode/mcp.json` to `.vscode/mcp.json`.

More examples: [examples/](examples/). The `skills/` directory contains:

- `plan-exec` — planner/executor handoff to a headless DSH session;
- `staged-parallel-plan` — staged modular plans, dependency audits, and
  contract-first parallel subagent execution (re-splits long tasks when needed).

## One core, many plugin ecosystems

The same MCP server ships a generated face for each plugin system, so an agent
browsing Codex, Claude Code, Cursor, VS Code, or the portable Agent Plugins format
can find and install it without knowing the npm name.

| Ecosystem | Install |
|---|---|
| Codex plugin | `codex plugin marketplace add Stormlittleliu/dsh-headless-mcp`<br>`codex plugin add dsh-headless-mcp@dsh-headless` |
| Claude Code plugin | `claude plugin marketplace add Stormlittleliu/dsh-headless-mcp`<br>`claude plugin install dsh-headless-mcp@dsh-headless` |
| Cursor | submit the repo at <https://cursor.com/marketplace/publish>, or load `integrations/cursor` locally |
| VS Code extension | package `integrations/vscode` as a VSIX, or copy `integrations/vscode/mcp.json` to `.vscode/mcp.json` |
| Portable Agent Plugins | point a compatible client at `integrations/agent-plugins` |
| Any MCP client | use the `mcpServers` config above |
| DSH ecosystem | no plugin needed; use the `dsh-headless` CLI / MCP config |

Marketplace catalogs live at the repository root (`.agents/plugins/`,
`.claude-plugin/`, `.cursor-plugin/`). The Codex, Claude, Cursor, and portable
faces are generated from one metadata source; the VS Code extension is a
hand-maintained package:

```bash
npm run integrations:build
npm run integrations:check
```

See [integrations/README.md](integrations/README.md) for the layout and how to add
another ecosystem.

## Tools

| Tool | What it does |
|---|---|
| `dsh_execute` | Run one self-contained task; optional `session_id` to continue. |
| `dsh_run_plan` | Validate a plan, execute it, optionally run an independent `verify` command. |
| `dsh_scout` | Read-only reconnaissance; returns a bounded `CONTEXT.md` context pack. |
| `dsh_sessions` | List persisted headless DSH sessions. |
| `dsh_transcript` | Render a session or run directory as readable markdown. |
| `dsh_usage` | Query the local usage ledger (by agent, tool, day). |
| `dsh_auth` | Explain/check model provider credential setup; never returns the key. |
| `dsh_models` | List the active profile's default and configured models. |
| `dsh_runtime` | Report the DSH backend or bootstrap the pinned runtime. |
| `dsh_doctor` | Check `dsh`, credentials, permissions, proxy, ledger. |

Tool descriptions include the phrases a planner searches for: *delegate implementation
to DeepSeek*, *planner needs an executor*, *headless DSH*.

## Execution preview (opt-in)

`dsh-headless-mcp@0.2.4` also ships the opt-in stdio binary
`dsh-headless-execution`:

```bash
npm exec --yes --package=dsh-headless-mcp@0.2.4 -- dsh-headless-execution
```

It takes an owner-written `DSH_EXECUTION_CONFIG` and exposes supervised job tools
(`dsh_start`, `dsh_status`, `dsh_cancel`, `dsh_resume`), `dsh_batch`,
`dsh_program`, and plan-only `dsh_allocate`, with fixed verification, bounded
deadlines, at most one repair after a definite verification failure, and opt-in
native PTC. The default server/CLI and existing
tools are unchanged, and neither the default install nor the preview needs the
DSH desktop. The optional desktop executor (`dsh_desktop_send` /
`dsh_desktop_execute` / `dsh_desktop_result`) is registered only when
`DSH_DESKTOP_URL` and a valid `DSH_DESKTOP_TOKEN` are set, and requires the opt-in
0.1.1 desktop host (0.1.0 is send-only). See
[docs/execution-preview.md](docs/execution-preview.md).

## Plan -> execute -> verify

`dsh_run_plan` takes the same JSON shape a planner produces:

```json
{
  "goal": "Add pagination to the list endpoint without changing the response shape.",
  "steps": [
    { "id": 1, "title": "Update handler", "action": "Read src/list.ts and add offset/limit parsing...", "files": ["src/list.ts"] },
    { "id": 2, "title": "Add tests", "action": "Cover default, limit-only, offset-only, and out-of-range cases.", "files": ["test/list.test.ts"] }
  ],
  "acceptance": ["npm test -- list"],
  "risks": ["Existing callers may rely on the full response body."]
}
```

The executor treats the plan as authoritative and reports deviations; `acceptance`
is given to it as guidance. To get an independent check, pass `verify`: the server
runs that command after a successful run and does not run `plan.acceptance` itself.

## Usage ledger

Every executor/scout call appends one line to `~/.dsh-headless/ledger.jsonl`:

```json
{
  "schema": "dsh-headless-mcp/ledger/v1",
  "ts": "2026-11-29T...Z",
  "agent": { "name": "Codex", "version": "0.167.0" },
  "tool": "dsh_run_plan",
  "cwd": "E:\\repo",
  "permission": "workspace-write",
  "taskHash": "sha256:...",
  "taskChars": 4200,
  "sessionId": "session-...",
  "outcome": "ok",
  "wallSeconds": 99,
  "usage": { "inputTokens": 0, "outputTokens": 0 },
  "verify": { "ok": true, "exitCode": 0 },
  "runDir": "~/.dsh-headless/runs/..."
}
```

Ask an agent to call `dsh_usage` to answer "which agents use this DSH instance,
what do they run, what is the success rate, and where do tokens go?". The CLI has
the same view:

```bash
npx -y --package=dsh-headless-mcp dsh-headless usage summary
npx -y --package=dsh-headless-mcp dsh-headless usage events --limit 20
```

Privacy defaults:

- Task text is **not** stored; only a SHA-256 hash and length.
- Set `DSH_HEADLESS_LOG_TASKS=1` to store a 500-character redacted preview.
- The ledger is local-only. No telemetry is sent.
- Credentials are never written.

The ledger format is documented in [docs/ledger.md](docs/ledger.md) and published as
an open JSON Schema so other DSH tools can emit compatible events.

## Requirements

- Node.js **>= 22.19** for the bridge. The automatic npm bootstrap needs
  **>= 24.9** because that is the engine range of `@deepseek-ai/dsh`; with an older
  Node, point `DSH_CLI` at a locally installed DSH instead.
- No manual DSH install is required: local `dsh` is used when present, otherwise the
  pinned npm runtime is fetched on first use. Set `DSH_CLI` to override.
- A **model provider credential**: DeepSeek by default, or another provider
  configured in the active DSH profile. See [API key](#api-key).

The server resolves the backend in this order: `--dsh-cli` / `DSH_CLI` -> common
install paths -> `dsh` on `PATH` -> pinned npm bootstrap.

## API key

This package **does not bundle any model provider key**. DSH itself supports
DeepSeek plus third-party providers (Anthropic, OpenAI, Moonshot/Kimi, Z.AI/GLM,
Gemini, and custom OpenAI-compatible/Anthropic/Gemini gateways). The provider and
model are chosen by the **active DSH profile** (`DSH_HEADLESS_PROFILE`, default `headless`);
this bridge does not hardcode a model.

Before the first executor call, the user must provide the key for the provider DSH
will use. If none is detected, `dsh_execute`, `dsh_run_plan`, and `dsh_scout` return
`needs_api_key: true` with setup steps, and the agent should call `dsh_auth` and ask
the user. The MCP server also prints a one-line warning to stderr.

Common conventions:

1. **DSH credentials file** (recommended for DeepSeek and saved provider keys):
   `~/.dsh/.credentials.yaml` with a `refs:` entry, for example
   `DEEPSEEK_API_KEY: sk-...` or `ANTHROPIC_API_KEY: sk-ant-...`.
2. **Provider environment variable**:
   ```powershell
   $env:DEEPSEEK_API_KEY = "sk-..."      # DeepSeek
   $env:ANTHROPIC_API_KEY = "sk-ant-..." # Anthropic
   $env:OPENAI_API_KEY = "sk-..."        # OpenAI
   ```
   Linux/macOS: `export ...`.
3. **Custom provider in the DSH profile**: add a provider with
   `apiKeyEnv: YOUR_KEY_ENV` to
   `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, then set that env variable.
   Use `DSH_HEADLESS_PROFILE` if the configured profile is not `headless`.
4. **MCP client env** when the client does not inherit the shell (Codex
   `[mcp_servers.dsh_headless.env]`, Claude/Cursor `env`, VS Code
   `dshHeadless.env`).

Check without revealing a key:

```powershell
npx -y -p dsh-headless-mcp dsh-headless auth status
npx -y -p dsh-headless-mcp dsh-headless models
```

The stock headless profile defaults to **`deepseek-official` / `deepseek-flash`**.
`dsh_models` / `dsh-headless models` reads the composed DSH profile and lists the
default plus any provider models configured in it. To override the model for a run,
set `DSH_MODEL` (and `DSH_PROVIDER` when it is not `deepseek-official`); the bridge
passes a temporary `agent-default-model` patch to DSH.

The key is injected only into the DSH child process (the DeepSeek key when present);
it is never logged, written to the ledger, or returned by `dsh_auth`. See
[docs/api-key.md](docs/api-key.md) for per-provider and per-client examples.

## Configuration

| Environment variable | Default | Meaning |
|---|---|---|
| `DSH_CLI` | auto | Path to `dsh`/`dsh.cmd` |
| `DSH_HOME` | `~/.dsh` | DSH home (credentials, sessions) |
| `DSH_HEADLESS_PROFILE` | `headless` | DSH profile whose provider/model config is used |
| `DSH_MODEL` | DSH default (`deepseek-flash`) | Override the model for one process |
| `DSH_PROVIDER` | `deepseek-official` when `DSH_MODEL` is set | Provider for `DSH_MODEL` |
| `DEEPSEEK_API_KEY` | from DSH credentials | DeepSeek credential; see [API key](#api-key) |
| `DSH_HEADLESS_HOME` | `~/.dsh-headless` | Runs and ledger root |
| `DSH_HEADLESS_RUNS` | `$DSH_HEADLESS_HOME/runs` | Per-run logs |
| `DSH_HEADLESS_LEDGER` | `$DSH_HEADLESS_HOME/ledger.jsonl` | Usage ledger |
| `DSH_HEADLESS_LOG_TASKS` | unset | `1` stores redacted task previews |
| `DSH_HEADLESS_CLIENT` | auto | Fallback caller name outside MCP |
| `DSH_HEADLESS_BOOTSTRAP` | enabled | `0` disables the npm runtime bootstrap |
| `DSH_HEADLESS_FORCE_NPX` | unset | `1` ignores local `dsh` and forces the npm backend |
| `DSH_HEADLESS_RUNTIME_DIR` | `~/.dsh-headless/runtime` | Cache for prebuilt runtimes |

Proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`) are honored by DSH when
they reach the child process. MCP clients often sanitize child environments; set
them explicitly in the server config if needed.

## Security

DSH runs with the permission preset you pass (`workspace-write` by default). The
executor is an autonomous agent inside that workspace: it can edit files and run
commands. Do not point it at a workspace you would not let an agent modify.

The server injects `DEEPSEEK_API_KEY` only into the child process when a DeepSeek
credential is present; other provider keys stay in the inherited environment or
DSH profile. None are logged, written to the ledger, or returned by `dsh_auth`. The
bridge binds no network port (stdio only). See [SECURITY.md](SECURITY.md).

## Compatibility

- DSH 0.2.x headless profile.
- Windows, macOS, Linux.
- Host validation: Claude Code 2.1.300 and Codex CLI 0.167.0.
  See [docs/host-validation.md](docs/host-validation.md).
- MCP clients that support stdio servers (Codex, Claude Code, Cursor, VS Code Copilot, custom).
- The default headless path uses no DSH plugin API or private service, only the
  public `dsh` CLI; the optional desktop bridge uses a local Cordis host.

## How it compares

| | dsh-headless-mcp | dsh-as-mcp | harness-relay-mcp | dsh-exec |
|---|---|---|---|---|
| Needs DSH host | **no** | yes | yes | desktop |
| MCP server | **yes** | yes | yes | no (CLI/HTTP) |
| Visible session in DSH UI | no | yes | yes | yes |
| Usage ledger across agents | **yes** | per-session | partial | no |
| Best for | CI, remote, headless agents | local visible work | control plane | terminal + sidebar |

## Development

```bash
npm install
npm test
npm run check
npm run pack:check
```

Tests use a mock `dsh` CLI, so they need no API key and no network.

## License

MIT. Not affiliated with DeepSeek. "DeepSeek Harness" and "DSH" refer to the
upstream project at <https://github.com/deepseek-ai/deepseek-harness>.

