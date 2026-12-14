# Execution owner guide

**Released in `dsh-headless-mcp@0.2.7`.** One owner, one config/state tree.

## Base config

Fields `stateDir`, `cli`, `roots` (name->dir), `commands` (id->`{file,args}`), `ptc`, `judge`; paths absolute, canonical, outside roots, disjoint; `stateDir` private.

`cli`: absolute DSH launcher (`.cmd` on Windows). Verifier `file`: real executable, not `.cmd`/`.bat`; fixed `shell:false` argv, workspace cwd, no root paths in argv, writes outside roots. `ptc`/`judge`: required booleans (false recommended); base read once, CLI never rewrites.

## Projects and owner CLI

Project: `id`, `root`, `commands`, optional `defaultVerifyId` (else first); ids use `pay.check`; API local names. Root exists, link/junction free, disjoint from state/projects.

`dsh-workspace.mjs --config <base> put <project.json>` adds/replaces; `remove ID...` atomically deletes named projects; unknown/duplicate ids fail the batch.

Sidecar `<base>.projects.json` is atomic/private, re-read per request; revision hashes content (argv included); projects hot, base not. Projects add roots/checks, not capability.

## MCP surface

Set `DSH_EXECUTION_CONFIG=C:\owner\execution.json`; run `node bin/mcp.mjs`.

`dsh_workspace`: `list`,`use`,`clear` (`use` optional `root`/`verifyId`). `dsh_task`: `run` (task or two disjoint `items`; select if no `root`; `read-only` default; supervised), `advice` (stateless), `plan`. `dsh_job`: `status`,`cancel`,`verify`,`restart`,`continue`. `dsh_program`: 1-16 `read`/`search`; command/shell/script/eval/code fail before I/O; 3 s/32 KiB caps.

`supervise:false` = raw batch (1-8; no `verifyId`/pause/repair). Supervised runs use the fixed check and repair once after a definite nonzero with confirmed cleanup; timeout/abort/spawn failure/missing exit/unconfirmed cleanup is uncertain: no repair, never success. PTC opt-in; advice never switches it.

Limits: task <=100k chars; timeout 1-86,400 s (default 1,800); groups <=2; batches <=8; `read-only`/`workspace-write`; no `danger-full-access`.

## Pause, resume, stale

`verify` needs a check + last success. `restart` starts fresh with original/optional `task`; `continue` needs `task` + recorded session (none rejected).

`pauseBeforeVerify` stops the first success in `waiting`; prefer `verify` (`restart`/`continue` work). Don't change PTC on a paused job; finish/cancel, start fresh.

`put`/`remove` change revision only on content change: selection stale; prepared start/batch fails stale before launch. A paused job keeps old revision/check; resume rejected, not retargeted; `status`/`cancel` work.

## Quarantine and trust

Unconfirmed cleanup quarantines the scope: writes blocked, no repair/resume/unquarantine. Stop the server; clear only after proving no run/writer remains. Keep config/verifier/projects/state private; don't share state or run two servers. Paths, links, markers, revisions checked; OS ownership, ACLs, detached descendants are not.

## Unconfigured bridge and legacy names

Unconfigured `bin/mcp.mjs`: `dsh_execute` takes `task` or `plan`; `scout:true` (task only) read-only; supervision default, `supervise:false` direct; no fixed command, trusted verification, or auto-repair.

`DSH_LEGACY_TOOLS=1` restores hidden `dsh_scout`/`dsh_run_plan` and seven pre-compact names (compatibility; prefer compact).

## `dsh_execute` scheduling (0.2.7)

0.2.7 adds opt-in scheduling. Read-only calls on the same `cwd` share reads and overlap; write calls overlap only when their `write_files` are disjoint. Send concurrently:

```json
{"task":"edit A","cwd":"C:\\work\\app","write_files":["src/a.js"]}
{"task":"edit B","cwd":"C:\\work\\app","write_files":["src/b.js","test/b.test.js"]}
{"task":"edit C","cwd":"C:\\work\\app","write_files":["docs/c.md"],"lock_wait_ms":0}
```

Same `cwd`, distinct explicit `write_files` (1–16 UTF-8 relative): requires `task`, no `plan` or `verify_lock`; default `workspace-write`; no broad `permission`, `session_id`, PTC, or `scout`. With `write_files`, DSH generates a read-only proposed edit, validated and applied only after a clean run (create/overwrite only, no delete; avoid `.git`). `lock_dir` is a relative directory widening the claim (must contain the files). `lock_wait_ms` defaults to 30000; `0` fails fast. `verify_lock:true` is a separate exclusive cwd claim; no acceptance run.

Both modes lock, coordinating per process; acceptance is separate, so external races and the configured server stay separate. `danger-full-access` or `plan.steps.files` alone cannot narrow a claim. Contention returns `WORKSPACE_BUSY`/`WORKSPACE_WAIT_TIMEOUT` with `conflict{holderId, holderRunId, resource, reason, retryAfterMs}`; `conflict.holderRunId` is set when known (else null), `retryAfterMs` 1000 ms (null for quarantine).
