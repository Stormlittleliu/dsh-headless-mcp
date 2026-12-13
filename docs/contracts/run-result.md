# RunResult contract (v1)

Status: frozen in Stage 0 (`dsh-headless-mcp@0.2.x`). Owner: contracts module.
Producer: `runHeadless()` in `src/core.mjs` (plus `runPlan()` and `scout()` wrappers).
Consumers: `bin/cli.mjs`, `src/mcp.mjs` (tool projections), `src/ledger.mjs`
(ledger rows), `src/transcript.mjs` (run artifacts), and users reading
`<runDir>/result.json`.

`RunResult` is the normalized, JSON-serializable outcome of one headless DSH
session. DSH's NDJSON event stream is upstream/opaque and is **not** part of this
contract; only the fields below are guaranteed. The same object is returned to
callers, written to `<runDir>/result.json`, and mapped additively into ledger rows.

## Shape (v1)

```jsonc
{
  "ok": true,                                   // success per the formula below
  "exitCode": 0,                                // child close code; -1 spawn error; null signal kill
  "timedOut": false,                            // bridge killed the child at timeoutSec
  "reason": "completed",                        // final.reason.kind, "timeout", or null
  "sessionId": "session-abc123",                // DSH session id or null
  "text": "Implemented the change.",            // final assistant text; "" when absent
  "usage": {                                     // summed status.usage; zeros when absent
    "inputTokens": 1234,
    "outputTokens": 567,
    "cacheReadTokens": 0,
    "cacheWriteTokens": 0,
    "totalTokens": 1801
  },
  "tools": { "read": 3, "write": 1, "shell": 2 }, // tool name -> call count
  "wallSeconds": 12.4,                          // end-to-end wall time, 0.1 s resolution
  "workdir": "C:\\repo",                         // cwd passed to runHeadless
  "permission": "workspace-write",              // read-only | workspace-write | danger-full-access
  "label": "execute",                           // caller label (execute, scout, run-plan:strict, mcp:execute, ...)
  "backend": "local",                           // RuntimeBackend kind: local | npx | prebuilt | embedded
  "runId": "20261129-010203-ab12cd",            // basename of runDir
  "runDir": "C:\\Users\\me\\.dsh-headless\\runs\\20261129-010203-ab12cd",
  "logs": {                                      // absolute artifact paths inside runDir
    "prompt": "...\\prompt.txt",
    "stdout": "...\\stdout.jsonl",
    "stderr": "...\\stderr.log",
    "result": "...\\result.json"
  },
  "stderrTail": "",                              // last up to 8 non-empty stderr lines
  "finalReason": "completed",                    // last final.reason.kind, even if late
  "reportReceived": true,                        // a final event (or NDJSON tail) was parsed
  "aborted": false,                              // cancellation won the terminal latch
  "timings": {                                   // relative elapsed milliseconds from spawn
    "spawn": 0,
    "firstEvent": 4,
    "firstTool": 12,
    "final": 118,
    "exit": 122,
    "close": 124,
    "deadline": null
  },
  "deadlinePhase": null,                         // null unless the deadline won
  "drainTimedOut": false,                        // post-exit close grace expired
  "cleanupConfirmed": true,                      // ordinary exit observed, or stop proven; never when drainTimedOut
  "stdinError": null                             // EPIPE/stream error code, non-fatal
}
```

## Fields

| Field | Type | Required | Invariant |
|---|---|---|---|
| `ok` | boolean | yes | `exitCode === 0 && !timedOut && !aborted && reportReceived && reason not "error"/"aborted"`. Never true for a timeout, abort, crash, or missing final event. |
| `exitCode` | integer or null | yes | Child close code, the exit code observed before close, or `-1` when spawn failed. `null` when killed by signal (POSIX). May be non-zero even when `ok` is false for non-process reasons. |
| `timedOut` | boolean | yes | True only when the lifecycle deadline won; an exit/error or abort observed first prevents a late deadline from changing the winner. |
| `reason` | string or null | yes | Exactly `"timeout"` when the deadline won and exactly `"aborted"` when the abort signal won; otherwise the last `final.reason.kind` from DSH (`"completed"`, `"error"`, `"aborted"`, …) or null if no final event. A late final never changes a timeout winner. Open string for DSH-owned values: consumers must not hard-fail on unknown values. |
| `finalReason` | string or null | no | Last observed `final.reason.kind`, retained even when the final event arrived after the timeout/abort latch. `null` when no final was seen. |
| `reportReceived` | boolean | no | True iff at least one `final` event was parsed, including a final NDJSON line without a trailing newline. |
| `aborted` | boolean | no | True iff the caller's `signal` won the terminal latch. |
| `timings` | object | no | Relative elapsed milliseconds from spawn. All keys are present; unobserved values are `null`: `spawn` (always 0), `firstEvent`, `firstTool`, `final`, `exit`, `close`, `deadline`. |
| `deadlinePhase` | string or null | no | On a deadline winner, one of `before-first-event` (no NDJSON event yet), `before-final` (events seen, no final), or `after-final` (final seen but the process did not exit); `null` otherwise. |
| `drainTimedOut` | boolean | no | True when the post-exit `close` event did not arrive within the independent bounded drain grace, so stdout/stderr were destroyed. When true, `cleanupConfirmed` is always `false`. |
| `cleanupConfirmed` | boolean | no | True only when the exact own child was observed terminated **and** cleanup is proven. An ordinary successful exit proves itself and needs no stop. A stop required by timeout, abort, error, or an explicit `kill()` is proven only by a successful stop mechanism: Windows requires `taskkill` to exit `0` with no timeout and no spawn/close error; POSIX requires the process-group signal to succeed, with no fallback failure. A stop that lost a race to an already-exited child, a failed or hung kill, a POSIX per-child fallback, or any `drainTimedOut` yields `false`. This says nothing about detached grandchildren that escaped the process tree or group. |
| `stdinError` | string or null | no | `EPIPE`/stream error code seen while writing the prompt, or null. A closed stdin never crashes the bridge or changes the terminal winner. |
| `sessionId` | string or null | yes | DSH session id. Taken from the `session` event, falling back to the `final` event's `sessionId`, then the `--session-id` argument; null if none. |
| `text` | string | yes | Final assistant text, `""` when absent. In `runPlan()`/`scout()` this is the plan/scout report, not the raw task. |
| `usage` | object | yes | Sum of `usage` from `status` events. Keys `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens`, each a non-negative integer (0 when absent). Extra keys allowed additively. |
| `tools` | object | yes | Map of tool name -> non-negative integer call count, from `tool_call` events. Empty object when no tools were called. |
| `wallSeconds` | number | yes | Non-negative end-to-end wall time in seconds, rounded to 0.1 s. |
| `workdir` | string | yes | Working directory passed to `runHeadless()`. CLI/MCP callers resolve it to an absolute path; the contract only requires a non-empty path that existed at start. |
| `permission` | enum | yes | `read-only` \| `workspace-write` \| `danger-full-access`. |
| `label` | string | yes | Non-empty caller label used for logs (`execute`, `scout`, `run-plan:strict`, `mcp:execute`, …). Not an identity or auth token. |
| `backend` | enum | yes | `RuntimeBackend.kind`: `local` \| `npx` \| `prebuilt` \| `embedded`. Consumers must reject unknown kinds; see [runtime-backend.md](runtime-backend.md). |
| `runId` | string | yes | Basename of `runDir`; identifies the persisted run. |
| `runDir` | string | yes | Directory containing the run artifacts. Created before execution. |
| `logs` | object | yes | The four artifact paths, all inside `runDir`: `prompt.txt`, `stdout.jsonl` (raw NDJSON), `stderr.log`, `result.json`. |
| `stderrTail` | string | yes | Last up to 8 non-empty stderr lines, newline-joined; `""` when empty. Already truncated, but still not a dump of full stderr. |

Unknown extra fields are allowed: consumers must ignore them, and wrappers may add
fields that remain optional for generic consumers.

## Variants (supersets of v1)

`runPlan()` and `scout()` return the same object plus optional fields:

| Variant | Extra fields | Meaning |
|---|---|---|
| `runHeadless` | — | base contract |
| `runPlan` | `plan: { goal: string, steps: integer }` | The validated plan summary (`steps` is a count; the full plan is in `prompt.txt`). |
| `runPlan` | `verify: object \| null` | Result of the acceptance command (`runShell()`): legacy shape `{ command, exitCode, ok, timedOut, wallSeconds, output }`, or null when no `verify` was requested **or the headless run did not succeed**. |
| `scout` | `contextPath: string`, `context: string` | Where the rendered context pack was written and its text. `contextPath` defaults to `<runDir>/CONTEXT.md`; it is only written when `ok` and there is text. |

`runPlan()` may flip `ok` to false when execution succeeded but `verify.ok` is
false, and rewrites `<runDir>/result.json` with the combined object. Verification
runs only after a successful headless result; it is deterministic and is not run
after a timeout, abort, crash, or missing report. `runHeadless()` writes
`result.json` before returning; the file therefore matches whichever producer ran
last.

## Lifecycle and progress callback

`runHeadless()` accepts optional `signal` (an `AbortSignal`), `onEvent`,
`drainGraceMs`, and `killGraceMs`. The first of child exit/error, the deadline, or
the abort signal wins a monotonic terminal latch. An `exit` clears the execution
timer immediately. After exit, logs drain until `close` with an independent
bounded grace; expiry sets `drainTimedOut`, destroys the pipes, and forces
`cleanupConfirmed` to `false`. POSIX runs use a detached process group; cleanup
requires the group signal to succeed and the own child's termination to be
observed, and a per-child fallback is best-effort only and never confirms
cleanup. Windows cleanup uses an asynchronous hidden
`taskkill /PID <own-pid> /T /F`; it confirms only when `taskkill` exits `0`
without timeout or error **and** the own child's termination is observed. A stop
that races an already-exited child, or a failed/hung kill, is not proof of
cleanup. Neither platform guarantees detached grandchildren that escaped the
process group/tree. A late `final` event is still parsed into `text`,
`finalReason`, `reportReceived`, and `sessionId`, but cannot change `reason`,
`timedOut`, or `ok`.

`onEvent` is advisory and may be synchronous or return a promise; callback errors
are swallowed. It receives only sanitized progress, never raw transcript events:

```jsonc
{
  "type": "tool_call",       // parsed NDJSON event type
  "elapsedMs": 42,           // monotonic milliseconds since spawn
  "sessionId": "session-…",  // present once known
  "counts": {
    "events": 3,             // parsed events so far
    "tools": 1,              // total tool_call events
    "toolCalls": 1,          // alias of tools
    "types": { "session": 1, "status": 1, "tool_call": 1 }
  }
}
```

No `input`, `output`, `text`, or original event object is exposed through
`onEvent`.

## MCP tool projections are not RunResult

The MCP tools expose projections, not the full object. Consumers must not treat a
tool payload as a RunResult:

| Tool | Payload (additive projection) |
|---|---|
| `dsh_execute` | `summarizeResult()`: `ok, exitCode, timedOut, reason, wallSeconds, sessionId, permission, usage, tools, report` (bounded `text`), `runDir, runId, logs, stderrTail`. No `text`, `workdir`, `label`, or `backend`. |
| `dsh_run_plan` | the same projection plus `plan` and `verify`. |
| `dsh_scout` | `ok, wallSeconds, sessionId, runId, runDir, context` only. |

These fields are the stable minimal subset; adding fields to a projection is
additive. `RunResult` is authoritative for artifacts, ledger input, and CLI `--json`
output.

## Run artifacts

`<runDir>/` always contains `prompt.txt`, `stdout.jsonl` (raw DSH NDJSON, one event
per line), `stderr.log`, and `result.json` (pretty-printed RunResult). The run
directory contains the prompt by design; it is local-only and users may delete it.
See `docs/ledger.md` for privacy defaults.

## Ledger compatibility (additive only)

`LedgerEvent` is a separate, open schema: `dsh-headless-mcp/ledger/v1` in
`docs/ledger-event.schema.json`. Do **not** edit that file in this stage; ledger
rows are compatible by mapping, not by matching RunResult one-to-one.

| RunResult | LedgerEvent |
|---|---|
| `ok` + `timedOut` | `outcome`: `ok` \| `timeout` \| `error` |
| `exitCode`, `reason`, `wallSeconds`, `usage`, `tools` | same names |
| `sessionId`, `runId`, `runDir` | same names |
| `text`/`workdir`/`label`/`logs`/`stderrTail` | not recorded (task text stored only as `taskHash`/`taskChars`, preview opt-in) |
| — | `schema`, `ts`, `callId`, `agent`, `server`, `tool`, `cwd`, `permission`, `taskHash`, `taskChars`, optional `taskPreview`, `plan`, `verify` |

The ledger schema sets `additionalProperties: true`, and readers skip malformed rows.
New fields flow into the ledger only additively; dropping or retyping a ledger field
needs a ledger `v2`.

## Additive-only rule

Within `RunResult` v1:

- **Allowed:** add optional fields (as `runPlan`/`scout` did with `plan`, `verify`,
  `contextPath`, `context`); add extra keys inside `usage`, `tools`, `logs`; add
  enum values to open, DSH-owned fields such as `reason`.
- **Forbidden:** remove or rename a field, change a field's type, make the required
  set smaller, make an optional field required for generic consumers, change the
  meaning of `ok`, `backend`, `permission`, or any path field. These need a new
  contract version and a coordinated consumer update.
- Consumers must tolerate unknown fields and unknown `reason` strings; they may
  reject unknown `backend` kinds (typed error, never guess).

`scripts/check-contracts.mjs` validates representative success, timeout, run-plan,
and scout shapes through `validateRunResult()` / `validateRunPlanResult()` /
`validateScoutResult()`. `test/contracts.test.mjs` additionally validates a live
`runHeadless()` result produced by the mock runtime.
