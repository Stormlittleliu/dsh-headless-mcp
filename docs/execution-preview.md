# Execution preview (repository-only)

Status: **opt-in preview, repository/source-checkout only.** It is not the
default `dsh-headless-mcp` entry, and it is not in the npm package file
allowlist. Default `bin/mcp.mjs` / `bin/cli.mjs` mappings, existing tools, and
baseline behavior are unchanged. The preview and this document must stay out of
the package: the baseline package has only **19 bytes** of headroom under its
250 KiB unpacked budget.

The preview adds a separate stdio MCP entry, `bin/mcp-execution.mjs`, started
from a checkout with `npm run execution:preview`. Do not expect it in an
installed npm package.

## Setup

Requirements: Node.js `>=22.19.0`, an existing owner-protected private state
directory, exactly two existing work roots (`a` and `b`), a pre-existing
DSH-compatible CLI (an absolute `.cmd` file on Windows), and at least one fixed
verification command.

Point `DSH_EXECUTION_CONFIG` at the absolute path of a private JSON config:

```json
{
  "stateDir": "C:\\work\\dsh-execution\\state",
  "cli": "C:\\tools\\dsh\\bin\\dsh.cmd",
  "roots": { "a": "C:\\work\\repo-a", "b": "C:\\work\\repo-b" },
  "commands": {
    "check": {
      "file": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["--test", "test/example.test.mjs"]
    }
  },
  "ptc": false,
  "judge": false
}
```

- The config must contain exactly `stateDir`, `cli`, `roots`, `commands`, `ptc`,
  and `judge`. Unknown fields are rejected.
- `DSH_EXECUTION_CONFIG` and every configured path must be absolute,
  pre-existing, and canonical. `stateDir`, `roots.a`, and `roots.b` must be
  directories. `cli` and `commands.*.file` must be regular files.
- `stateDir` must be a private, non-symlinked directory owned by the operator.
  It must be disjoint from both roots. It may be empty (the execution state
  marker is created) or already contain that marker; an unowned non-empty
  directory is refused.
- `roots` must contain exactly `a` and `b`. Tools select a root name, never an
  arbitrary path.
- `commands` must contain at least one id. Each id maps to a fixed absolute
  executable and bounded literal argument strings. Callers select only the id;
  they cannot supply an executable, shell string, or different arguments.
- Keep the state tree, CLI, verifier executable, and verifier arguments outside
  the work roots. The implementation checks state/root separation; it does not
  prove the CLI or verifier is outside a root, so that placement is an owner
  responsibility.
- `ptc` and `judge` are booleans. Both default to `false` in this contract.

Start it from the checkout:

```powershell
cd C:\work\dsh-headless-mcp
npm install
$env:DSH_EXECUTION_CONFIG = "C:\work\dsh-execution\execution.json"
npm run execution:preview
# equivalent: node bin/mcp-execution.mjs
```

MCP clients should launch `node` with the absolute checkout path of
`bin/mcp-execution.mjs` and pass `DSH_EXECUTION_CONFIG` in the environment. Do
not rely on the client's working directory.

`prepareExecution()` validates the config synchronously, removes
`DSH_EXECUTION_CONFIG` from the environment so children cannot re-read it, and
pins the process to the private state tree. It sets `DSH_HOME`,
`DSH_HEADLESS_HOME`, `DSH_HEADLESS_RUNS`, `DSH_HEADLESS_JOBS`, and
`DSH_HEADLESS_LEDGER` under `stateDir`, sets `DSH_CLI`, forces
`DSH_HEADLESS_BOOTSTRAP=0`, and removes desktop-session and npm/npx bootstrap
overrides. There is no npm/npx fallback.

## Tools

All tools return one JSON text block. Invalid input, unknown fields, or a failed
contract check returns `isError: true`. Permission is `read-only` (default) or
`workspace-write`; `danger-full-access` is rejected.

| Tool | Input | Result |
|---|---|---|
| `dsh_start` | `{ root, task, verifyId, timeoutSec?, permission? }` | `{ jobId }` |
| `dsh_status` | `{ jobId }` | supervisor snapshot |
| `dsh_cancel` | `{ jobId }` | supervisor snapshot |
| `dsh_resume` | `{ jobId, action, task? }` | supervisor snapshot |
| `dsh_batch` | `{ items: [{ id, root, task, timeoutSec?, permission? }] }` | `{ receipts }` |
| `dsh_program` | `{ root, operations }` | bounded program receipt |
| `dsh_allocate` | `{ request }` | allocation plan or `needs_decision` |

- `dsh_start` starts one supervised job in a configured root. `verifyId` must
  name a configured command. `timeoutSec` is an integer from 1 through 86400;
  the default is 1800. The supervisor allows one automatic repair.
- `dsh_status` returns a detached JSON snapshot. `dsh_cancel` requests terminal
  cancellation and is idempotent.
- `dsh_resume` accepts `verify`, `restart`, `continue`, or `cancel`. `task` is
  required for `continue` and should not be sent for the other actions. Unsafe
  resumes are rejected, never replayed.
- `dsh_batch` accepts 1-8 items with unique ids. Each item names a configured
  root. Receipts are returned in input order and include cleanup/quarantine
  status; an unconfirmed cleanup blocks future writes.
- `dsh_program` performs declared `read` and `search` operations only. Each of
  the 1-16 operations must declare exactly one of `op`/`type`/`kind`/`action`;
  the canonical forms are `read` and `search`. Read/search aliases and path,
  query, case, and size aliases are normalized. `command`, shell, script,
  eval/code, and arbitrary execution operations are rejected before I/O. Paths
  must stay inside the selected canonical root and are preflighted. The program
  runs in a worker with a 3-second limit and a bounded receipt; results report
  measured bytes and truncation.
- `dsh_allocate` returns an immutable plan only. It does not dispatch work,
  spawn a process, or execute a plan. Invalid requests return `isError: true`;
  an ambiguous decision returns `needs_decision` (or is handled by the optional
  judge described below).

## Native PTC opt-in (`ptc: true`)

Native PTC is an explicit opt-in and defaults to `false`. When enabled for a
run, the core writes a fixed, run-owned `ptc-profile.patch.yml` that enables
`tool-executor-ptc` and disables `tool-executor-native`, then passes that patch
to DSH. Callers cannot provide a patch path or patch contents.

The native `ptc: true` path has been tested only against a **locally installed
DSH 0.2.2-rc.1** fixture. There is no fallback and no compatibility or support
assurance for other DSH versions or profiles. If the CLI rejects the patch or
does not support the profile, the run fails; it must not silently fall back to a
different profile or bootstrap. This native profile is separate from
`dsh_program`, which is always the bounded read/search surface and does not
enable native PTC.

## Judge opt-in (`judge: true`)

`judge` defaults to `false`. When enabled, it is used only for an ambiguous
allocation decision (`kind: "decision"`). The judge is an independent,
**read-only** DSH run in a configured root, bounded to 60 seconds. It returns
one JSON decision descriptor, which the allocation layer validates like any
other untrusted request.

The judge never auto-dispatches work and never executes an arbitrary plan. Its
descriptor becomes at most an immutable allocation plan (or `needs_decision` /
an error) returned by `dsh_allocate`; it does not start supervisor jobs, batch
items, programs, or verification commands. Judge timeout, failure, malformed
output, or invalid output is an error, not a fallback execution.

## Verification and cleanup limits

Verification uses only the fixed descriptor:

```js
verifyFixed(
  { verification: { command: "check" }, cwd, signal, timeoutSec },
  config,
);
// -> { ok, exitCode, summary, cleanupConfirmed }
```

The command runs with `shell: false` in a canonical directory inside one of the
two roots. The caller cannot choose another executable or add arguments. The
summary is bounded and redacts common credential patterns; raw stdout and
stderr are not returned as the summary. A nonzero exit with confirmed cleanup
is a definite failure; a timeout, abort, spawn failure, missing exit code, or
unconfirmed cleanup is uncertain and cannot trigger automatic repair.

On Windows, subprocesses are hidden and process-tree cleanup uses `taskkill`
without a shell. POSIX cleanup targets the process group. Cleanup covers only
the owned process tree that the lifecycle can observe: **detached descendants
cannot be proven stopped**. Do not configure daemons, detached children, or
commands that escape the tree. An unconfirmed stop reports
`cleanupConfirmed: false`, blocks future writes where applicable, and is not
turned into success or an automatic replay.

## Trust, ownership, and recovery

This is a trusted-owner local feature, not a multi-tenant service. Use a single
owner and one foreground stdio server per private state tree. Do not run
concurrent servers, share the state tree, or assume stronger isolation than the
process environment and directory layout provide.

- The state tree is private and owner-protected. The preview does not change
  ACLs, operating-system security settings, global Git config, npm globals, or
  production profiles.
- DSH permission modes are not an OS sandbox or an ACL guarantee.
- Keep the CLI, verifier executable, and verifier arguments outside the work
  roots and trusted. A malicious or replaced CLI/verifier is outside this
  preview's threat model.
- A previous process may leave a recovery lock or cleanup quarantine. A stale
  lock is not broken automatically. Stop the server, inspect the recorded state
  and owned processes, manually verify that no run or writer remains, and clear
  the lock/quarantine only as an explicit owner action. Do not resume, replay,
  or delete the state blindly.

## Local testing

`npm test` and `npm run check` run through the repository's source verifier.
Preview tests use a temporary mock CLI and independent
`DSH_HOME` / `DSH_HEADLESS_RUNS` / `DSH_HEADLESS_LEDGER` directories with
`DSH_HEADLESS_BOOTSTRAP=0`. They make no live provider requests and do not fall
back to npm/npx bootstrap. The optional native `ptc: true` fixture is local-only
and version-pinned as described above; it is not a claim that native PTC works
on an arbitrary installed DSH.

## Packaging

The npm `files` allowlist is explicit. It contains only the legacy
`bin/cli.mjs` and `bin/mcp.mjs`, the existing baseline `src` filenames, plus
`src/run-lifecycle.mjs` and `src/ptc-profile.mjs`, and the existing
integration/data assets. The preview modules
(`src/execution-config.mjs`, `src/batch.mjs`, `src/ptc.mjs`,
`src/allocation.mjs`, `src/supervisor.mjs`,
`src/execution-program-worker.mjs`, `src/mcp-execution.mjs`), the entry
`bin/mcp-execution.mjs`, the preview tests, and this document are deliberately
**not shipped**. That keeps the baseline package inside its 250 KiB budget and
avoids adding a new package entry.

`npm run execution:preview` therefore works only from a checkout that contains
the preview files. The installed package's script entry exists in
`package.json`, but the installed package lacks the entry and modules, so it
does not provide a working preview.

`docs/contracts/`, `docs/hardening.md`, and `docs/release-0.2.3.md` also remain
repository-only and are not on the npm `files` list.

## Limitations and non-goals

- Repository/source-checkout preview only; no supported npm-package preview and
  no new default entry.
- Experimental and pre-release: tool names, inputs, schemas, and module
  filenames may change.
- No `danger-full-access`; only `read-only` and `workspace-write`.
- Native PTC is opt-in and version-pinned as described; judge is opt-in and
  read-only as described.
- No raw shell, arbitrary JavaScript/Python execution, caller-supplied command
  strings, or caller-supplied patches.
- No network listener, daemon, or multi-user service; this is a single-owner
  stdio process over a private state tree.
- No OS isolation guarantee, ACL change, or proof that detached descendants
  were stopped.
- Not a replacement for code review, tests, sandbox policy, or human judgment.

## No token or performance claims

Nothing here is evidence of token reduction, fewer model turns or tool calls,
lower latency, lower cost, better correctness, or improved safety. Read/search
and command caps are local byte/operation limits, not a measurement of
model-visible context savings. Do not make token, latency, or quality claims
without an A/B benchmark that measures model-visible traffic and reports
correctness, wall time, cost, and variance against the baseline.
