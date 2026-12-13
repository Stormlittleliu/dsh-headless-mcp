# Programmatic tool calling contract (Stage 2B, internal)

Status: **Stage 2B implementation contract, internal only.** The modules described
here exist in `src/batch.mjs` and `src/ptc.mjs`, but they are not registered as
MCP tools, CLI commands, DSH tools, or plugin-host tools. This document is the
source of truth for their inputs, limits, failure semantics, and evidence bar.
It is intentionally stricter than the eventual public surface.

The two modules are independent: `batch.mjs` composes independent executor
calls; `ptc.mjs` executes a bounded declarative program over one root. Neither
module imports the other, DSH, MCP, npm, or a shell.

## 1. Why two modules

| Module | Owns | Does not own |
|---|---|---|
| `src/batch.mjs` | item/batch validation, canonical root and scope checks, bounded parallelism, timeouts, cancellation, input-ordered receipts | DSH process spawning, provider calls, ledger writes, prompt construction |
| `src/ptc.mjs` | bounded declarative read/search/command operations, root containment, output budgets, measured payloads | script execution, shell construction, arbitrary tool discovery, model calls |

The executor and command callback are injected by the caller. Local tests use
fakes only. No test in `test/batch.test.mjs` or `test/ptc.test.mjs` launches a
DSH profile, contacts a model provider, runs `npm`, or falls back to an npx
bootstrap.

## 2. Batch scheduler

### 2.1 API

```js
import { createBatchScheduler } from "../src/batch.mjs";

const scheduler = createBatchScheduler({ execute, maxParallel: 2 });
const receipts = await scheduler.run(items, { signal, deadlineAt });
```

`createBatchScheduler({ execute, maxParallel = 2 })` synchronously validates its
arguments and returns `{ run, maxParallel }`.

- `execute` is required and must be a function.
- `maxParallel` must be an integer from 1 through 4. The default is 2. Values
  outside that range throw; they are not silently clamped.
- The concurrency cap belongs to the scheduler instance and is shared by every
  overlapping `run()` call on that instance. Two schedulers each have their own
  cap; a scheduler does not create a new limiter per batch.
- At most 8 items are accepted per `run()`.

`run(items, { signal, deadlineAt } = {})` returns a promise of receipts in input
order. An empty array is valid. Invalid items, duplicate ids, invalid roots, or
overlapping writable scopes reject before any `execute` call is made.

### 2.2 Item shape

```js
{
  id: "item-a",                 // non-empty string, unique within the batch
  task: "implement the change", // non-empty string
  cwd: "C:\\repo\\a",           // fully-qualified existing directory; canonicalized
  permission: "workspace-write",// read-only | workspace-write | danger-full-access
  timeoutSec: 300               // positive finite number of seconds
}
```

The normalized item passed to `execute` contains exactly those five fields. Its
`cwd` is the canonical real path, not the spelling supplied by the caller.

`cwd` is the item's scope. Stage 2B deliberately does not add a richer scope
object or a batch strategy language: one item, one canonical working root, one
permission. This keeps overlap reasoning auditable.

### 2.3 Root and scope validation

Validation is completed for the entire batch before the first `execute`:

1. `cwd` must be a non-empty, fully-qualified absolute path. On Windows that
   means a drive path (`C:\...` or `C:/...`), an extended drive path
   (`\\?\C:\...`), or a UNC share (`\\server\share` or `\\?\UNC\server\share`).
   Drive-relative (`C:relative`), rooted (`\Windows`), device (`\\.\...`), and
   relative paths are rejected.
2. The path is resolved with `realpathSync.native`, so symlinks, junctions,
   short (8.3) names, case aliases, and extended-length spellings collapse to
   one canonical root. The canonical target must exist and be a directory.
3. Duplicate `id` values are rejected, including ids that differ only by
   surrounding whitespace (ids are trimmed before comparison).
4. Two items with the **same or nested** canonical roots are allowed only when
   both permissions are `read-only`. Any pair involving `workspace-write` or
   `danger-full-access` must be disjoint. This applies to aliases as well as
   literal paths. The same rule applies across **simultaneous `run()` calls** on
   one scheduler: an item's canonical `cwd` is claimed before launch, and a new
   run is rejected if one of its items overlaps an in-flight claim unless both
   are `read-only`. Claims survive a timeout or cancellation until executor
   cleanup is confirmed; an unconfirmed cleanup keeps the claim quarantined.

Examples: two writable items on `C:\repo` and `C:\repo\pkg` reject; a writable
`C:\repo` with a read-only `C:\repo\docs` rejects; two read-only items on the
same root are allowed; a junction alias of a writable root rejects.

### 2.4 Execution, concurrency, and cancellation

`execute(item, { signal, deadlineAt })` is invoked at most once per item:

- `signal` is an `AbortSignal` aborted by external cancellation, the batch
  deadline, or the item's own timeout.
- `deadlineAt` is the caller's deadline (epoch milliseconds) or `undefined` when
  none was supplied. The per-item `timeoutSec` is enforced by the scheduler and
  is not rewritten into this field.
- The scheduler starts at most `maxParallel` items. Additional items wait in a
  scheduler-wide queue. A queued wait is bounded by the earlier of the batch
  deadline and `enqueue time + timeoutSec`; an expired wait returns `timeout`
  without calling `execute`.
- The scheduler-wide cap and the canonical `cwd` claims are shared by every
  overlapping `run()` call on the scheduler instance, not recreated per batch.
- A thrown/rejected executor, a returned `{ ok: false }` result, a per-item
  timeout, and external cancellation are isolated to that item. Other items
  continue when capacity and scope allow.
- On external cancellation, no queued item is launched. In-flight items receive
  an aborted signal. On a deadline expiry, queued items are not launched and are
  reported as timeouts.
- After aborting an in-flight item, the scheduler waits at most
  `CLEANUP_GRACE_MS` (250 ms) for the executor to settle. If it settles within
  that bound **without explicitly reporting failed cleanup**, cleanup is
  confirmed and the receipt preserves the true `startedAt`,
  `finishedAt`/`wallTimeMs`, and any late `runId` and `usage`, while the terminal
  status remains `timeout` or `cancelled`. The raw executor result is never
  copied into the receipt.
- A settled result that carries `cleanupConfirmed: false` is not cleanup proof,
  even though its promise fulfilled. The same is true when a stopped item
  settles by rejection. Both cases quarantine the limiter slot and canonical
  `cwd` claim; the receipt preserves the real timing and any result `runId` and
  `usage`, forces `ok: false`, and carries `cleanupConfirmed: false` and
  `quarantined: true`. A normal result claiming `ok: true` while reporting
  `cleanupConfirmed: false` is reported with status `error`.
- If the executor does not settle within the grace period, cleanup is
  explicitly uncertain and the slot and claim are quarantined immediately. If
  it later settles with an ordinary result whose `cleanupConfirmed` is not
  false, the slot and claim are released then; a later rejection or a later
  `cleanupConfirmed: false` keeps them quarantined. The already-returned receipt
  remains marked unconfirmed in either case. If it never settles, that slot and
  claim stay quarantined for the scheduler's lifetime.
- When every limiter slot is quarantined, queued items fail promptly as
  `timeout` instead of waiting for a cleanup that may never arrive. In all other
  queue states the deadline bound above prevents an unbounded wait.

### 2.5 Receipts

`run()` resolves to one receipt per item, in input order, even when completion
order differs.

```js
{
  id: "item-a",
  status: "ok",                 // see below
  ok: true,
  runId: "20261129-010203-ab12cd", // from execute result.runId, else null
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
           cacheWriteTokens: 0, totalTokens: 0 },
  queueTimeMs: 4,               // enqueue -> start; for never-started items, enqueue -> terminal
  queuedAt: 1790000000000,      // epoch ms
  startedAt: 1790000000004,     // epoch ms, or null for a never-started item
  finishedAt: 1790000000010,    // epoch ms
  wallTimeMs: 6,                // finishedAt - startedAt, 0 for never-started items
  timedOut: false,
  cancelled: false,
  cleanupConfirmed: true,       // false only when executor cleanup is uncertain
  quarantined: false,           // true exactly when cleanupConfirmed is false
  error: null,                  // { name, message, code? } for thrown executor/terminal cancellation
  result: null                  // raw executor payloads are never echoed
}
```

`status` is:

| Value | Meaning |
|---|---|
| `ok` | executor fulfilled and did not report failure |
| `error` | executor threw, or its result had `ok: false` / a failure status |
| `timeout` | item `timeoutSec` or the batch deadline expired |
| `cancelled` | external signal aborted before the item completed |

If an executor result has its own string `status`, the receipt mirrors it and
also derives `ok` from the result. Otherwise `status` is one of the four values
above. `usage` is a shallow copy of `result.usage` when present, otherwise the
zero object. `result` is always `null`: the receipt never embeds the raw execute
result, prompt, text, or tool payloads. A queued item cancelled or
deadline-expired before launch has `runId: null`, zeroed usage,
`cleanupConfirmed: true`, and `quarantined: false`; that is the observable proof
that it never reached `execute`.

An item that started and was then timed out or cancelled keeps its real
`startedAt` and a real `wallTimeMs`. If its executor confirmed cleanup within
`CLEANUP_GRACE_MS`, a late `runId` and `usage` are preserved even though `status`
remains `timeout`/`cancelled`. If cleanup was not confirmed — it missed the grace
period, settled with `cleanupConfirmed: false`, or settled by rejection after the
stop — the receipt has `cleanupConfirmed: false`, `quarantined: true`, `ok:
false`, `result: null`, and an error with code `BATCH_CLEANUP_UNCONFIRMED`. It
still reports the true `startedAt`; a result-supplied `runId` and `usage` are
preserved, while a rejection without one reports `runId: null` and zero usage.
`wallTimeMs` measures through the late settlement when one arrived, otherwise
through the end of the grace period. A queued item whose wait expires returns
`timeout` without starting and therefore reports `startedAt: null` and
`wallTimeMs: 0`.

### 2.6 Batch limits

| Limit | Value |
|---|---|
| items per `run()` | 8 |
| scheduler `maxParallel` | 1-4, default 2 |
| duplicate ids | rejected |
| writable overlap within a run | rejected unless roots are disjoint |
| writable overlap across simultaneous runs | rejected; in-flight claims are scheduler-wide |
| cancellation | queued items never launch |
| cleanup grace after abort | 250 ms (`CLEANUP_GRACE_MS`) |
| queued wait bound | earlier of batch deadline and enqueue + `timeoutSec` |
| unconfirmed cleanup | grace miss, explicit `cleanupConfirmed: false`, or stop+rejection: slot/claim quarantined, receipt marked |
| raw executor payload | never included in receipts; `result` is always `null` |

## 3. Programmatic tool composition (PTC)

### 3.1 API

```js
import { runProgram } from "../src/ptc.mjs";

const outcome = await runProgram(
  { root, operations },
  { signal, runCommand, allowedCommands },
);
```

`root` is a fully-qualified existing directory, canonicalized with
`realpathSync.native`. `operations` is an array of at most 16 declared
operations. `signal` is optional. `runCommand` and `allowedCommands` are only
needed for command operations.

All operations and all declared paths are validated and preflighted before the
first read, search, or command. A bad later path therefore cannot execute an
earlier side effect.

### 3.2 Operations

Operation-kind aliases are accepted for readability: `op`, `type`, `kind`, or
`action`; `readFile`/`read`; `grep`/`find`/`search`; and `run`/`exec`/`execute`/
`command`. The canonical forms are:

```js
// Read one explicit file inside the root.
{ op: "read", path: "src/core.mjs", maxBytes: 32768 }

// Search explicit files/directories inside the root.
{
  op: "search",
  paths: ["src", "docs/contracts"], // or path/file/dir singular
  query: "createBatchScheduler",
  caseSensitive: true,              // default true
  maxMatches: 50,
  maxBytes: 16384
}

// Invoke one name from the caller's allowlist; never a shell string.
{ op: "command", name: "git", args: ["status", "--short"], maxBytes: 16384 }
```

`read` requires one path. `search` requires a non-empty `query` and at least one
explicit path (up to 32 paths); it does not silently search the root. Search is
literal (not a regular expression), returns line/column matches, and recursively
walks directories without following symlinks. `command` requires `name`,
optional `args`, an allowlist entry, and `runCommand`.

There is no `script`, `shell`, `code`, or raw command-string operation. Those
fields or op kinds are rejected before execution.

### 3.3 Path containment

For every declared path:

1. Relative paths are resolved against the canonical root. Absolute paths are
   only accepted if they remain inside it.
2. The path is checked lexically after `path.resolve`, then with
   `realpathSync.native`. Both the requested path and its real target must be
   inside the root. Symlinks/junctions that point outside are rejected even when
   the requested spelling looks contained.
3. Reads require a regular file. Searches accept files or directories.
4. A directory walk skips symlinks entirely, uses a bounded depth/file count,
   and skips binary files (NUL bytes).
5. Windows drive-relative/rooted/device spellings are rejected; drive, UNC,
   extended-length, case, and short-name aliases are canonicalized.

Path violations fail the whole program before any operation side effect and use
`error.code` values such as `PTC_PATH_ESCAPE`, `PTC_PATH_MISSING`,
`PTC_INVALID_PATH`, and `PTC_INVALID_ROOT`.

### 3.4 Command allowlist and callback

A command operation is allowed only when the caller supplies both:

- `allowedCommands`: an array/Set of fixed names, or a Map/object whose values
  are a native command string, a fixed argv array, or a descriptor like
  `{ command, argv, allowArgs }`; and
- `runCommand`: the callback that actually resolves and runs the native argv.

The module itself never calls a shell and never spawns a process. The allowlist
descriptor may define a fixed prefix `argv`; operation `args` are appended only
when `allowArgs` is not `false`. Argument count/bytes are bounded, and NUL or
line breaks are rejected. A denied name rejects before any operation runs.

Two callback shapes are supported for small fakes and adapters:

```js
// Declares two or more parameters: positional form.
runCommand(name, argv, { command, cwd, signal, index });

// Declares zero or one parameter: request-object form.
runCommand({ name, command, argv, args, cwd, signal, index });
```

The callback's return value is normalized into the command result. A thrown
callback, non-zero exit code, or `{ ok: false }` marks that operation failed but
does not grant any new capability. Abort signals are passed through; after the
callback returns, an aborted signal stops the program with an `AbortError`.

### 3.5 Output caps and measured payloads

| Cap | Value | Behavior |
|---|---|---|
| operations | 16 | reject before any I/O |
| read bytes per operation | 65,536 | clamp request; mark `truncated` |
| search bytes per operation | 65,536 | clamp request; stop at budget |
| search matches | 100 | clamp request; mark `truncated` |
| search files | 200 | stop walk; mark `truncated` |
| search file bytes inspected | 1,048,576 | partial scan; mark truncated |
| search paths per operation | 32 | reject before any I/O |
| search depth | 32 | stop descent; mark `truncated` |
| command output bytes per operation | 32,768 | split across stdout/stderr |
| command args | 32 | reject before callback |
| command arg bytes | 4,096 per arg / 8,192 total | reject before callback |
| total output bytes | 262,144 | global budget across all operations |
| snippet characters | 500 | truncate match text |

Requested `maxBytes`/`maxMatches` values are clamped to the global caps, not
used to widen them. Each result carries measured values rather than claiming a
bounded size:

- read: `bytes`, `measured.fileBytes`, `measured.readBytes`,
  `measured.returnedBytes`, `truncated`, `binary`
- search: `bytes`, `matchCount`, `measured.filesScanned`,
  `measured.filesSkipped`, `measured.filesTruncated`,
  `measured.returnedBytes`
- command: `bytes`, `exitCode`, `timedOut`, `measured.stdoutBytes`,
  `measured.stderrBytes`, `measured.returnedBytes`

### 3.6 Program result

```js
{
  ok: true,                       // every operation result had ok !== false
  root: "C:\\repo",               // canonical root
  operations: [ /* per-op results, input order */ ],
  results: [ /* alias of operations */ ],
  outputs: [ /* alias of operations */ ],
  outputBytes: 1234,              // measured returned payload bytes
  truncated: false,               // any operation hit a cap
  limits: { /* the caps above */ },
  measured: {
    operationCount, readOperations, searchOperations, commandOperations,
    searchMatches, outputBytes, wallMs
  }
}
```

`PTC_LIMITS` is exported for tests and hosts. Per-operation I/O failures after
preflight are isolated into an operation result with `ok: false` and a bounded
error object; traversal/containment/allowlist/validation failures reject the
program before side effects.

## 4. Plugin tool host and future profile capability proof

The intended host boundary is a **DSH plugin tool host**: a future profile
capability that lets a DSH session expose a bounded set of tools (for example,
"batch execute" and "read/search program") to the model or caller. Stage 2B
supplies internal composition logic only. It does not register a tool with DSH,
MCP, a plugin manifest, or a desktop/runtime host.

Before any claim that Stage 2B is wired into DSH, all of the following must be
demonstrated in the target profile:

1. A capability probe shows the plugin tool host exists under that profile and
   version, and the bridge can register exactly the declared tools.
2. An end-to-end integration test invokes the tools through the real host, not
   through a direct function import, and proves cancellation is propagated.
3. The test proves permission scoping (read-only cannot write), command
   allowlist enforcement, absence of a raw shell/script interface, and the
   output caps above.
4. A failure-isolation test shows one denied/failed operation cannot corrupt
   another item or the session.
5. The host/version matrix and fallback behavior are recorded in a contract or
   release note.

No such evidence exists in this stage. These modules are not "live native DSH
tool wiring"; they are testable internal composition primitives.

### Token-reduction claims

Do not claim token reduction, fewer tool calls, or lower latency from Stage 2B
without an A/B benchmark. A valid benchmark must compare the same tasks with and
without the composition path, measure model-visible tokens/tool-call traffic
(not only local disk bytes), and report correctness, wall time, and variance.
The measured payload caps in this document are local output bounds, not evidence
of a model-context saving.

## 5. Local acceptance

Focused tests:

```sh
node --test test/batch.test.mjs test/ptc.test.mjs
```

The tests use temporary directories, fake `execute` functions, and fake
`runCommand` callbacks. They make no provider requests and do not invoke DSH.
When the acceptance host requires an explicit DSH sandbox, set a fake
`DSH_CLI`, independent `DSH_HOME` / `DSH_HEADLESS_HOME` / `DSH_HEADLESS_RUNS` /
`DSH_HEADLESS_LEDGER`, and `DSH_HEADLESS_BOOTSTRAP=0` so no local fallback or
npx/npm bootstrap is reachable. This stage does not need a real DSH home.

The batch tests exercise barrier-controlled concurrency, the scheduler-wide cap,
overlapping and disjoint scopes, aliases, duplicate ids, repeated failures,
per-item timeouts, deadlines, cancellation without queued launches, late cleanup
that preserves `runId`/`usage`, settled results and late results that explicitly
report `cleanupConfirmed: false`, stop+rejection with unproven cleanup,
unconfirmed cleanup that quarantines a slot and its canonical `cwd` claim across
subsequent `run()` calls, suppression of raw result/prompt/tool payloads,
queue-deadline failure instead of a hang, and same/parent-child writable
conflicts between simultaneous runs. The PTC tests exercise real disk
reads/searches, size/output caps, traversal and symlink escapes, explicit-path
requirements, allowlist denial, fixed argv, output measurement, and abort
propagation.

## 6. Non-goals

- No MCP tool or CLI command registration in Stage 2B.
- No DSH process spawning, provider invocation, ledger write, or transcript
  change in these modules.
- No arbitrary JavaScript/Python/shell "program" execution.
- No automatic scope discovery, repository graph, or semantic search.
- No promise that a future DSH plugin host exposes the same limits; the host
  must re-validate and enforce its own policy.
