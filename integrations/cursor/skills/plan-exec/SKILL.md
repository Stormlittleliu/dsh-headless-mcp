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

- `dsh_scout` — read-only reconnaissance; returns a bounded context pack.
- `dsh_run_plan` — validate and execute a structured plan; optionally runs acceptance.
- `dsh_execute` — execute one self-contained task; `session_id` continues a session.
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
3. If `dsh_execute`/`dsh_scout` reports a missing DSH CLI, call `dsh_runtime` with
   `action: "bootstrap"` once, then retry.
4. For a large or unfamiliar repository, call `dsh_scout` with the task and absolute
   `cwd`. Use the returned context pack instead of reading the whole repository.
3. Inspect only what the plan needs. Stay read-only.
4. Produce a plan object with `goal`, ordered `steps` (each with a concrete `action`
   and exact workspace-relative `files`), `acceptance` commands, and `risks`.
   Leave no design decision to the executor.
5. Call `dsh_run_plan` with the plan, absolute `cwd`, `mode: "strict"`, and `verify`
   set to the acceptance command. For one isolated step, `dsh_execute` is fine.
6. Read the returned `report`, `verify`, `usage`, and `runDir`. Then run the acceptance
   command yourself and inspect the diff. The executor's self-report is not proof.
7. If acceptance fails, call `dsh_transcript` with the returned `sessionId` to see the
   executor's tool calls, adjust the plan minimally, and call again. Do not take over
   editing unless the executor fails twice on the same step or the user asks.
8. Report files changed, acceptance results, deviations, and residual risk.

## Constraints

- Default `permission` is `workspace-write`; use `danger-full-access` only when the
  sandbox blocks the workspace.
- Pass absolute `cwd`; the executor does not see this conversation.
- Use `timeout_sec` for long tasks; the default is 1800 seconds.
- Keep each executor task self-contained: plan steps, acceptance, and constraints.
