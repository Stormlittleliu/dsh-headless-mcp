---
name: plan-exec
description: Plan a coding task read-only, then hand implementation to a headless DeepSeek Harness executor through the dsh-headless MCP tools. Use when the user asks for a planner/executor split, asks to delegate implementation to DeepSeek, or wants to conserve the planner's context and quota.
---

# Plan / execute with a DeepSeek executor

You are the planner. A separate headless DSH session (DeepSeek) does the edits and
commands. Delegate every mutation through the `dsh-headless` MCP tools; do not implement
the task yourself while this skill is active.

## Tools

Names may be prefixed with `mcp__dsh_headless__` depending on the client:

- `dsh_execute` — run one task or plan; `scout: true` (task only) is read-only and
  `mode: "strict"` is the plan default; `session_id` continues a session.
- `dsh_sessions` — list persisted headless sessions.
- `dsh_transcript` — read reasoning/tool calls/results after a run.
- `dsh_usage` — see which agents used DSH and what it cost.
- `dsh_auth` — check/explain DeepSeek API key setup; never returns the key.
- `dsh_runtime` — check the DSH backend; `bootstrap` fetches the pinned runtime.
- `dsh_doctor` — diagnose environment failures.

## Procedure

1. Obey the repository's `AGENTS.md` and the user's constraints.
2. If an executor tool returns `needs_api_key: true`, call `dsh_auth` and ask the
   user to provide `DEEPSEEK_API_KEY` or add `refs.DEEPSEEK_API_KEY` to
   `~/.dsh/.credentials.yaml`. Never invent or hardcode a key.
3. If `dsh_execute` reports a missing DSH CLI, call `dsh_runtime` with
   `action: "bootstrap"` once, then retry.
4. For a large or unfamiliar repository, call `dsh_execute` with `task`,
   `scout: true`, and absolute `cwd`. Use the returned context pack instead of
   reading the whole repository.
5. Inspect only what the plan needs. Stay read-only. Produce a plan object with
   `goal`, ordered `steps` (each with a concrete `action` and exact
   workspace-relative `files`), `acceptance` commands, and `risks`. Leave no
   design decision to the executor.
6. Call `dsh_execute` with the plan, absolute `cwd`, and `mode: "strict"`. For one
   isolated task, call `dsh_execute` with `task` and `cwd` instead.
7. Read the returned `report`, `usage`, and `runDir`. Acceptance is not automatic:
   `dsh_execute` takes no top-level `verify` argument, so run the acceptance
   commands yourself and inspect the diff. The executor's self-report is not proof.
8. If acceptance fails, call `dsh_transcript` with the returned `sessionId` to see the
   executor's tool calls, adjust the plan minimally, and call again. Do not take over
   editing unless the executor fails twice on the same step or the user asks.
9. Report files changed, acceptance results, deviations, and residual risk.

## Constraints

- Default `permission` is `workspace-write`; use `danger-full-access` only when the
  sandbox blocks the workspace.
- Pass absolute `cwd`; the executor does not see this conversation.
- Parallel edits in one cwd: separate `task` + disjoint `write_files`, no plan/scout/session/PTC/verify_lock.
- Use `timeout_sec` for long tasks; the default is 1800 seconds.
- Keep each executor task self-contained: plan steps, acceptance, and constraints.
