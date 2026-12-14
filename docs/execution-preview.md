# Execution owner guide (local source)

**Source only.** Next source tree, not published `dsh-headless-mcp@0.2.5`;
one owner, one config/state tree.

## Base config

Fields `stateDir`, `cli`, `roots`, `commands`, `ptc`, `judge`; paths absolute,
canonical, outside roots, disjoint; `stateDir` private.

```json
{"stateDir":"C:\\owner\\state","cli":"C:\\dsh\\dsh.cmd","roots":{"app":"C:\\work\\app"},"commands":{"check":{"file":"C:\\node\\node.exe","args":["C:\\trusted\\verify.mjs"]}},"ptc":false,"judge":false}
```

`cli` = absolute DSH launcher (`.cmd` on Windows). Verifier `file` = real
executable, not `.cmd`/`.bat`; fixed argv, `shell:false`, workspace cwd, no root
paths in argv; writes outside roots. `ptc`/`judge` are required booleans
(recommend false); base reads once; CLI never rewrites.

## Projects and owner CLI

```json
{"id":"pay","root":"C:\\work\\pay","commands":{"check":{"file":"C:\\node\\node.exe","args":["C:\\trusted\\verify.mjs"]}},"defaultVerifyId":"check"}
```

Root exists, link/junction free, disjoint from state/projects.
`defaultVerifyId` names a command (first if omitted); ids namespace as
`pay.check`; API uses local names.

```powershell
$w = "bin/dsh-workspace.mjs"; $c = "C:\owner\execution.json"
node $w --config $c put C:\owner\pay.project.json
node $w --config $c remove pay
```

`put` adds/replaces. `remove ID [ID ...]` atomically deletes all named projects;
any unknown/duplicate id fails the batch, to recover multiple vanished roots
together. `list` shows id, root, checks, defaultVerifyId, revision; never argv.

Sidecar `<base>.projects.json` is atomic/private, re-read each request; revision
hashes effective content (argv included); projects hot, base not. A project
attaches roots/checks, not capability.

## MCP surface

Set `DSH_EXECUTION_CONFIG=C:\owner\execution.json`; run `node bin/mcp.mjs`.

`dsh_workspace`: `list`,`use`,`clear`; `use` optional `root`/`verifyId`.
`dsh_task`: `run` (task or two disjoint `items`; selection if no `root`;
`read-only` default; supervised), `advice` (stateless), `plan`.
`dsh_job`: `status`,`cancel`,`verify`,`restart`,`continue`. `dsh_program`: 1-16
`read`/`search`; command/shell/script/eval/code fail before I/O; 3 s/32 KiB
caps.

```json
{"action":"run","task":"Fix test","root":"pay","permission":"workspace-write"}
```

`supervise:false` = raw batch (1-8; no `verifyId`/pause/repair). Supervised runs
use the fixed check and repair once after a definite nonzero with confirmed
cleanup; timeout/abort/spawn failure/missing exit/unconfirmed cleanup is
uncertain: no repair, never success. PTC is explicit opt-in; advice never
switches it automatically.

Limits: task <=100k chars; timeout 1-86,400 s (default 1,800); groups <=2;
batches <=8; `read-only`/`workspace-write`; no `danger-full-access`.

## Pause, resume, stale

`verify` needs a configured check + last success. `restart` starts fresh with
original/optional `task`; `continue` needs `task` + recorded runtime session
(none => rejected).

`pauseBeforeVerify` stops the first successful run in `waiting`; prefer `verify`
(`restart`/`continue` work too). Don't change PTC on a paused job; finish/cancel,
start fresh.

`put`/`remove` changes revision only when effective content changes: selection
stale; prepared start/batch fails stale before launch. A paused job keeps its old
revision/check; resume is rejected, not retargeted; `status`/`cancel` still work.

## Quarantine and trust

Unconfirmed cleanup quarantines the scope (writes blocked); no repair, resume,
or unquarantine. Stop the server, inspect job/processes, clear only after
proving no run/writer remains. Keep config/verifier/projects/state private; do
not share state or run two servers. Paths, links, markers, revisions are checked;
OS ownership, ACLs, detached descendants are not.

## Unconfigured bridge and legacy names

Unconfigured `bin/mcp.mjs` is the bridge: `dsh_execute` takes `task` or `plan`; `scout:true` (task only) is read-only; supervision default,
`supervise:false` direct; no fixed command, trusted verification, or auto-repair.

`DSH_LEGACY_TOOLS=1` restores hidden `dsh_scout`/`dsh_run_plan` and, on a
configured server, seven pre-compact names: `dsh_start`, `dsh_status`,
`dsh_cancel`, `dsh_resume`, `dsh_batch`, `dsh_program`, `dsh_allocate`.
Compatibility only; prefer compact.
