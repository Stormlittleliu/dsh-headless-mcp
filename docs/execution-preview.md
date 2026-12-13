# Execution preview (opt-in npm binary)

Status: **opt-in preview in `dsh-headless-mcp@0.2.5`.** It ships as the separate
stdio binary `dsh-headless-execution`; it is not the default entry. The default
`dsh-headless-mcp` server, `dsh-headless` CLI, existing tools, and baseline
behavior are unchanged. Neither the default install nor the preview requires the
DSH desktop. Preview schemas and tool names may change.

Run the published package with an owner-written config:

```bash
npm exec --yes --package=dsh-headless-mcp@0.2.5 -- dsh-headless-execution
```

From a source checkout, `npm run execution:preview` starts the same entry
(`bin/mcp-execution.mjs`). The server uses stdio and reads `DSH_EXECUTION_CONFIG`
once at startup; set it in the MCP client environment. Do not rely on the
client's working directory.

## Setup

Requirements: Node.js `>=22.19.0`, a pre-existing private state directory, at
least one pre-existing work root, a pre-existing DSH-compatible CLI (an absolute
`.cmd` file on Windows), and at least one fixed verification command.

Example private JSON config:

```json
{
  "stateDir": "C:\\work\\dsh-execution\\state",
  "cli": "C:\\tools\\dsh\\bin\\dsh.cmd",
  "roots": { "primary": "C:\\work\\repo-a", "secondary": "C:\\work\\repo-b" },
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
- `DSH_EXECUTION_CONFIG`, `stateDir`, every root, `cli`, and each
  `commands.*.file` must be fully qualified, pre-existing, and canonical.
  `stateDir` and every root must be directories; `cli` and each command file
  must be regular files.
- `stateDir` must already exist, must not be a symbolic link or junction, and
  must be disjoint from every root. It may be empty (the execution state marker
  is created) or already contain that marker; a non-empty directory without the
  marker is refused. The implementation does **not** verify OS ownership or
  ACLs, so use an owner-only directory. "Private" is a deployment requirement,
  not an enforced ACL guarantee.
- `roots` must contain at least one named root. Names are stable identifiers and
  every canonical root must be disjoint from the others. Tools select a root
  name, never an arbitrary path.
- `commands` must contain at least one id. Each id maps to a fixed absolute
  executable and bounded literal argument strings. Callers select only the id;
  they cannot supply an executable, shell string, or different arguments.
- The config file, CLI, verifier executable, and any existing absolute file
  paths in verifier arguments must be outside `stateDir` and every root. The
  implementation enforces this placement; it does not prove those owner-chosen
  files are trustworthy.
- `ptc` and `judge` are required booleans. Keep both `false` unless opting in.

`prepareExecution()` validates the config synchronously, removes
`DSH_EXECUTION_CONFIG` from the environment, and pins the process to the private
state tree. It sets `DSH_HOME`, `DSH_HEADLESS_HOME`, `DSH_HEADLESS_RUNS`,
`DSH_HEADLESS_JOBS`, and `DSH_HEADLESS_LEDGER` under `stateDir`, sets `DSH_CLI`,
forces the headless profile and `DSH_HEADLESS_BOOTSTRAP=0`, sets
`DSH_HEADLESS_DESKTOP=0`, and removes desktop and npm/npx bootstrap overrides.
There is no npm/npx fallback.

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
  the default is 1800. At most one automatic repair is attempted.
- `dsh_status` returns a detached JSON snapshot. `dsh_cancel` requests terminal
  cancellation and is idempotent.
- `dsh_resume` accepts `verify`, `restart`, `continue`, or `cancel`. `task` is
  required for `continue` and should not be sent for the other actions. Unsafe
  resumes are rejected, never replayed.
- `dsh_batch` accepts 1-8 items with unique ids and runs at most two at a time.
  Each item names a configured root and has its own timeout and queue deadline.
  Receipts are returned in input order and include cleanup/quarantine status; an
  unconfirmed cleanup blocks future writes.
- `dsh_program` performs declared `read` and `search` operations only. Each of
  the 1-16 operations uses `op: "read" | "search"` plus a path (read) or a path
  source and query (search); internal normalization accepts some aliases, but
  the advertised tool schema uses `op`. `command`, shell, script, eval/code, and
  arbitrary execution operations are rejected before I/O. Paths must stay inside
  the selected canonical root and are preflighted. The program runs in a worker
  with a 3-second limit and a bounded receipt; results report measured bytes and
  truncation.
- `dsh_allocate` returns an immutable plan only. It does not dispatch or execute
  the requested work. With `judge: true`, an ambiguous decision may start the
  bounded read-only judge run described below; that run does not execute the
  plan. Invalid requests return `isError: true`; an ambiguous decision returns
  `needs_decision` (or is handled by the optional judge).

## Deadlines, fixed verification, and repair

`timeoutSec` is the overall supervised wall-clock budget for the run,
verification, and any repair. A repair consumes the same budget. Verification
uses only the configured command id: `shell: false`, a canonical working
directory inside a configured root, and no caller-added executable or arguments.
The returned summary is a bounded fixed diagnostic; raw stdout and stderr are
not returned.

A nonzero exit with confirmed cleanup is a definite verification failure and may
trigger one automatic same-session repair while budget remains. A timeout,
abort, spawn failure, missing exit code, or unconfirmed cleanup is uncertain: it
cannot trigger repair and must not be reported as success. An unconfirmed
cleanup can quarantine the scope and block future writes.

Process-tree cleanup uses `taskkill` without a shell on Windows and the process
group on POSIX. It covers only the owned tree the lifecycle can observe;
**detached descendants cannot be proven stopped**. Do not configure daemons,
detached children, or commands that escape the tree. An unconfirmed stop is
reported as `cleanupConfirmed: false`, not success.

## Native PTC opt-in (`ptc: true`)

Native PTC is an explicit opt-in: it runs only when the config sets `ptc: true`.
When enabled, the core writes a fixed, run-owned `ptc-profile.patch.yml` that
enables `tool-executor-ptc` and disables `tool-executor-native`, then passes that
patch to DSH. Callers cannot provide a patch path or contents.

The native path has been tested only against a local DSH 0.2.2-rc.1 fixture.
There is no fallback and no compatibility or support assurance for other DSH
versions or profiles. If the CLI rejects the patch or does not support the
profile, the run fails; it must not silently fall back or bootstrap. This is
separate from `dsh_program`, which is always the bounded read/search surface and
never enables native PTC.

## Judge opt-in (`judge: true`)

`judge` is off unless the config sets `judge: true`; it is used only for an
ambiguous allocation decision (`kind: "decision"`). It is one independent,
read-only DSH run in a configured root, bounded to 60 seconds. Its JSON
descriptor is validated like any other untrusted request. The judge never dispatches work or executes a plan; its
output becomes at most an immutable allocation plan (or `needs_decision`/an
error). Judge timeout, failure, malformed output, or invalid output is an error,
not a fallback execution.

## Trust, ownership, and recovery

This is a trusted-owner local feature, not a multi-tenant service. Use one owner
and one foreground stdio server per private state tree. Do not run concurrent
servers, share the state tree, or assume stronger isolation than the process
environment and directory layout provide.

- The code checks the state marker, rejects symlinks/junctions and hard-linked
  state files, and enforces state/root and config/CLI/verifier path separation.
  It does not harden or verify OS ACLs, ownership, or file integrity.
- DSH permission modes are not an OS sandbox or an ACL guarantee.
- Keep the CLI, verifier executable, verifier arguments, and config trusted. A
  malicious or replaced CLI, verifier, or config is outside this preview's
  threat model.
- The preview does not change ACLs, global Git config, npm globals, or DSH
  profiles.
- A previous process may leave an owner lock, recovery lock, or cleanup
  quarantine. A provably dead owner lock can be reclaimed automatically; a
  recovery lock is not broken automatically. Stop the server, inspect the
  recorded state and owned processes, verify that no run or writer remains, and
  clear the lock/quarantine only as an explicit owner action. Do not resume,
  replay, or delete the state blindly.

## Local testing and packaging

`npm test` and `npm run check` run through the repository's source verifier.
Preview tests use a temporary mock CLI and independent
`DSH_HOME` / `DSH_HEADLESS_RUNS` / `DSH_HEADLESS_LEDGER` directories with
`DSH_HEADLESS_BOOTSTRAP=0`. They make no live provider requests and do not fall
back to npm/npx bootstrap. The optional native `ptc: true` fixture is local-only
and version-pinned; it is not a claim that native PTC works on an arbitrary
installed DSH.

The 0.2.5 npm package includes this preview entry, its modules, and this
document; the default `dsh-headless-mcp` and `dsh-headless` entries remain. Do
not infer package size from older notes; the release budget gate measures the
current packed file set.

## Limitations and non-goals

- Opt-in preview; not the default entry.
- Experimental and pre-release: tool names, inputs, schemas, and module
  filenames may change.
- No `danger-full-access`; only `read-only` and `workspace-write`.
- Native PTC is opt-in and version-pinned; judge is opt-in and read-only.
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
