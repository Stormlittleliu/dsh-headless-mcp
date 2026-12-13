# Supervised run contract (Stage 2A)

Status: Stage 2A, additive. Owner: supervisor module.
Producer: `createSupervisor()` in `src/supervisor.mjs`.
Consumers: the owner-selected CLI/worker that injects `runTask` and `verify`.
This contract is intentionally independent of the runtime bridge: the
supervisor never spawns a process, never talks to a provider, and never executes
a shell command itself.

## API

```js
import { createSupervisor } from "../src/supervisor.mjs";

const supervisor = createSupervisor({
  runTask,              // required, injected async runner
  verify,               // required, injected trusted verifier
  jobsDir,              // required, private local directory
  now: Date.now,        // optional clock, milliseconds
  cleanupWaitMs: 2000,  // optional bound for cancellation/close cleanup waits
});

const jobId = await supervisor.start(request); // returns immediately
const snapshot = supervisor.status(jobId);      // synchronous snapshot
const cancelled = await supervisor.cancel(jobId);
const resumed = await supervisor.resume(jobId, decision);
const blocking = supervisor.hasActiveOrQuarantined(); // synchronous batch guard
await supervisor.close();                       // integration must call this
```

`start()` persists a queued job, schedules the worker on the microtask queue,
and returns the job id without waiting for `runTask` or `verify`. `status()` is
synchronous and returns a detached JSON snapshot. `cancel()` and `resume()`
return the resulting snapshot. `hasActiveOrQuarantined()` is synchronous and
returns `true` when any loaded job is active, has a pending stop, or is
quarantined; the MCP layer must consult it before starting a cross-mode batch.
`close()` releases the single-process owner lock
and must be called by the integration before the process exits or hands the same
`jobsDir` to another owner. Unknown job ids throw an error with code `ENOENT`;
known jobs in the wrong state are reported quietly rather than throwing
(`resume.accepted: false` and a reason). A method called after `close()` fails
with code `ECLOSED`.

`start()` rejects with code `WORKSPACE_BUSY` when another job still owns an
overlapping canonical workspace scope. The error carries the conflicting
`jobId`. An identical request that is already active or waiting still returns
the existing job id quietly.

### Request

```jsonc
{
  "task": "non-empty task text",              // required
  "cwd": "C:\\work\\repo",                    // required
  "permission": "workspace-write",            // read-only | workspace-write | danger-full-access
  "timeoutSec": 1800,                         // positive; whole supervised budget
  "verification": {                           // optional owner-selected descriptor
    "command": "node --test test/example.test.mjs"
  },
  "maxRepairs": 0                             // default 0; maximum 2
}
```

`verification` must be a JSON-serializable object with a non-empty
`command` string. The supervisor treats it as opaque data and only forwards it
to the injected `verify`. It never turns model output, `RunResult.text`, or an
event into a command. `maxRepairs` above 2 is rejected.

### Injected dependencies

`runTask` receives exactly:

```js
{
  task, cwd, permission, timeoutSec,
  sessionId,          // undefined for a fresh attempt; known id for repair/continue
  signal,             // AbortSignal; abort means the supervisor stopped the call
  onEvent,            // optional progress observer; payload is never persisted
}
```

It returns a legacy `RunResult` plus these optional ownership fields:

- `cleanupConfirmed?: boolean` — **the confirmation contract.** `true` means
  the runner has proven that every child process it owns is gone and the
  workspace is safe to reuse. `false` or a missing value means cleanup is not
  proven. A run result with `cleanupConfirmed: false` is quarantined before it
  can reach verification, success, or repair. On cancellation or timeout the
  supervisor waits up to `cleanupWaitMs` for the runner to settle; only an
  explicit `true` lets the job become terminal `cancelled`. Otherwise the job
  is quarantined and its workspace scope stays held.
- `reportReceived?: boolean` — `false` means no final report was received.
- `sessionObserved?: boolean` — `false` means the returned `sessionId` is only an
  echo. Continue and repair do not trust an echoed id: a missing observed id or
  `sessionObserved: false` fails closed with `SESSION_MISMATCH`.
- `timings?: object` — bounded numeric timing metadata.

A successful run requires `ok === true` **and** an integer `exitCode === 0`.
`ok: true` with a null or missing exit code is uncertain; it cannot become a
success, start verification, or trigger a repair.

A runner that receives `signal` aborts should stop its work, wait for its
children, and resolve a result with `cleanupConfirmed: true`. Rejecting the
promise or resolving without that flag is treated as unconfirmed cleanup.

`verify` receives exactly:

```js
{ verification, cwd, timeoutSec, signal }
```

and returns `{ ok: boolean, exitCode: number|null, summary?: string }`. It may
also return `cleanupConfirmed?: boolean`. Verification is a process that owns
the same workspace scope, so the verifier should confirm cleanup on abort just
like the runner. If `cleanupConfirmed` is omitted, a cancellation or timeout
during verification cannot be proven clean and the job is quarantined. A
verification result with `cleanupConfirmed: false` is quarantined immediately,
before success or repair.
`summary` is bounded to 500 characters and common secret patterns are redacted
before it is stored or shown in status. A definitive verification success
requires `ok === true` **and** `exitCode === 0`; `ok: true` with a null or
non-zero exit code is uncertain and never triggers an automatic repair. A
definitive verification failure requires `ok === false` and a **positive
integer** `exitCode`. `ok: false` with a zero, negative, or missing exit code,
or with `timedOut`/`aborted` evidence, is uncertain and never repairs. A throw,
a timeout, a malformed result, or an `ok: true` result with a non-zero exit code
is likewise uncertain.

## Status snapshot

```jsonc
{
  "schema": "dsh-headless-mcp/supervised-run/v1",
  "jobId": "uuid",
  "state": "running",
  "ok": null,
  "busy": true,
  "resumable": false,
  "cancelRequested": false,
  "quarantined": false,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:01.000Z",
  "request": {
    "taskHash": "sha256:...",       // the raw task is never returned by status
    "taskChars": 123,
    "cwd": "C:\\work\\repo",
    "permission": "workspace-write",
    "timeoutSec": 1800,
    "maxRepairs": 1,
    "verification": { "command": "node --test test/example.test.mjs" }
  },
  "attempts": 1,
  "repairs": 0,
  "maxRepairs": 1,
  "sessionId": "session-abc",
  "runIds": ["run-1"],
  "lastRunId": "run-1",
  "lastRunDir": "C:\\runs\\run-1",
  "lastRun": { "ok": true, "exitCode": 0, "timedOut": false, "sessionId": "session-abc" },
  "verification": { "ok": false, "exitCode": 1, "summary": "one test failed", "definite": true, "at": "..." },
  "checkpoint": {
    "sessionId": "session-abc",
    "runId": "run-1",
    "runDir": "C:\\runs\\run-1",
    "lastKnownRunIds": ["run-1"],
    "attempts": 1,
    "repairs": 0,
    "safe": true,
    "recoverable": false,
    "stopReason": "verification",
    "verification": { },
    "capturedAt": "..."
  },
  "waiting": null,
  "quarantine": null,
  "error": null,
  "budget": { "totalSec": 1800, "remainingSec": 1798.2, "consumedSec": 1.8, "exhausted": false },
  "progress": { "events": 12, "lastEventType": "status", "lastEventAt": "..." }
}
```

No raw transcript, assistant text, stdout, stderr, event payload, or logs are
stored in the snapshot or the job document. `lastRun` is a bounded metadata
projection. `request.task` is retained only in private job storage to make an
explicit restart possible; it is represented in status by `taskHash` and
`taskChars`.

## States

| State | Meaning | Terminal |
|---|---|---|
| `queued` | Persisted, waiting for the background worker. | no |
| `running` | A fresh or continued attempt is in `runTask`. | no |
| `verifying` | Trusted verification is in `verify`. | no |
| `repairing` | Same-session repair attempt is in `runTask`. | no |
| `cancelling` | `cancel_requested` is persisted and the supervisor is waiting for runner/verifier cleanup confirmation. Workspace scope stays held. | no |
| `waiting` | A confirmed stop needs an explicit decision; see `waiting.reason`. | no |
| `quarantined` | Cleanup could not be confirmed. No retry, repair, restart, resume, or overlapping start is allowed. Workspace scope stays held. | no |
| `succeeded` | Run and optional verification completed safely. | yes |
| `failed` | Definite failure, exhausted repairs, or exhausted budget. | yes |
| `cancelled` | Explicitly cancelled after cleanup was confirmed. No replay. | yes |

Waiting reasons include `timeout`, `aborted`, `uncertain`, and
`verification-uncertain`. A waiting job is `resumable` only when its checkpoint
is safe, its checkpoint is marked recoverable, the job is not busy, and a
positive budget remains. A `quarantined` job is never `resumable`.
`interrupted` documents written by older versions are treated as abandoned
active jobs on load and become `quarantined`. A legacy `cancelled` document
without a persisted cleanup confirmation is also quarantined.

## One monotonic budget

`timeoutSec` is one wall-clock budget for the whole supervised job, not a
separate timeout per attempt. The budget starts when `start()` runs and is
shared by every `runTask` call and every `verify` call. Each dependency receives
the remaining seconds (at least 1 while any time remains). Repairs never reset
the budget.

- A missing or non-positive budget at a boundary stops the job with
  `BUDGET_EXHAUSTED`; no new attempt or verification starts.
- `now` is injected so tests and callers can account deterministically. The
  consumed amount is monotonic: a backwards clock cannot increase the remaining
  budget.
- The supervisor aborts an in-flight dependency when the budget timer expires,
  then waits up to `cleanupWaitMs` for that dependency to settle and confirm
  cleanup. The dependency promise remains observed; it is never silently
  abandoned. If cleanup is not confirmed within the bound, the job is
  quarantined.

## Repair rules

Automatic same-session repair is allowed only when all of these are true:

1. Verification produced a **definite failure** (`ok === false` with a positive
   integer `exitCode`, and no timeout/abort evidence).
2. A non-empty `sessionId` is known from a successful, reported run.
3. The run did not report unconfirmed cleanup or a missing report.
4. `maxRepairs > 0` and fewer than `maxRepairs` (capped at 2) repairs were used.
5. A positive supervised budget remains.
6. The job was not cancelled or quarantined.

The repair calls `runTask` with the known `sessionId` and a bounded repair task
that includes the trusted verification outcome. A repair or explicit continue is
valid only when the run result returns that same non-empty session id and does
not report `sessionObserved: false`. If the result omits the session id, echoes
it without observation, or reports a different one, the job fails closed with
`SESSION_MISMATCH` rather than verifying work from an unknown or wrong session.
If the repair run succeeds, verification runs again; the repair count and budget
are never reset. If any condition fails, the job becomes `failed` with a
specific error code such as `VERIFICATION_FAILED`, `SESSION_UNKNOWN`,
`REPAIRS_EXHAUSTED`, or `BUDGET_EXHAUSTED`.

A model-suggested command is never executed. Only the original owner-selected
`verification` descriptor is passed to the injected verifier.

## Timeout, cancellation, and quarantine

- `cancel()` on an idle/waiting job is terminal immediately. On an active job
  it persists `cancelRequested: true`, moves to `cancelling`, aborts the
  in-flight dependency, and waits up to `cleanupWaitMs` for it to settle.
- The caller's wait is bounded. `cancel()` never reports `cancelled` before
  runner/verifier cleanup is confirmed with `cleanupConfirmed: true`.
- If cleanup is confirmed, the job becomes terminal `cancelled`; if cleanup is
  unconfirmed, false, or the wait expires, the job becomes `quarantined`. The
  pending dependency promise is still observed and the canonical workspace
  scope remains held, so no retry, repair, restart, resume, or overlapping start
  can run in that workspace.
- A timeout, abort, or uncertain run result without confirmed cleanup also
  quarantines the job. A timeout/abort with `cleanupConfirmed: true` can become
  a recoverable `waiting` job; an expired budget makes it `failed`.
- Quarantine is deliberately not recoverable through `resume()`. It requires
  external operator intervention (for example, proving the process is gone and
  removing the private job document); the supervisor has no automatic repair,
  restart, or unlock path.
- A timeout or abort reported by `runTask`, a verify error/timeout, an invalid
  result, missing cleanup confirmation, or a missing final report never causes
  an automatic replay.
- The checkpoint and last known run IDs are preserved before the job stops.

## Workspace scope and ownership

- Each job computes a canonical workspace from its `cwd` (`realpath` when
  possible, otherwise an absolute normalized path; Windows paths are
  case-folded).
- Two scopes overlap when they are the same directory or one is an ancestor of
  the other.
- A scope is held from `start()` until the job is terminal **and** cleanup is
  confirmed. `cancelling`, `waiting`, `quarantined`, and active jobs hold it.
  `start()` for an overlapping workspace rejects with `WORKSPACE_BUSY` instead
  of racing the holder.
- Each `jobsDir` has exactly one live process owner. Construction atomically
  creates `.supervisor-owner.lock` with the owner pid, hostname, and token.
  A second live owner is rejected with `ELOCKED`.
- Dead-owner recovery is serialized through `.supervisor-recovery.lock`: the
  stale owner lock is re-read and removed only when its PID is proven dead on
  this host. An empty, unparsable, malformed, or PID-less owner lock is never
  reclaimed as stale; acquisition fails closed with `ELOCKED`. A lock owned by
  another host is treated as live because this process cannot prove it dead.
- If `.supervisor-recovery.lock` already exists, acquisition always fails
  closed with `ELOCKED`, even when that file appears dead or unparsable. The
  supervisor never reads, reclaims, or unlinks another recovery lock: a
  read/unlink race could delete a newly acquired live lock. An abandoned
  recovery lock requires manual operator intervention after proving no
  supervisor process is active.
- `close()` aborts active dependencies, waits up to `cleanupWaitMs` for the
  **current** invocation, and trusts only that invocation's `settleWithin`
  cleanup result (never a prior run's confirmation). Any active job whose
  current dependency does not explicitly confirm cleanup is quarantined before
  the owner lock is released. Integrations must call `close()`; without it the
  lock correctly blocks a second owner until that process exits.

## Restart and explicit resume

On construction, `createSupervisor()` loads every `*.json` job in `jobsDir`.
Any job left in an active state (`queued`, `running`, `verifying`, `repairing`,
`cancelling`, legacy `interrupted`, or an unknown non-terminal state), or any
job with a persisted cancel request, is changed to `quarantined` with
`checkpoint.safe: false`, `checkpoint.recoverable: false`, and
`RESTART_INTERRUPTED`-era abandonment semantics. It is **not** re-executed or
made resumable automatically. Its checkpoint, known session, and last known run
IDs are preserved for inspection.

`resume(jobId, decision)` accepts only a `waiting` job with a safe, recoverable
checkpoint and positive budget. Decisions:

| Decision | Meaning |
|---|---|
| omitted | Defaults to `verify` for `verification-uncertain`, otherwise `restart`. |
| `"verify"` / `{ action: "verify" }` | Re-run the same trusted verification without another `runTask` call. |
| `"restart"` / `{ action: "restart" }` | Explicitly start a fresh attempt with the original task and a fresh session. |
| `"continue"` / `{ action: "continue", task }` | Continue the job's bound session with the supplied task. |
| `"continue"` with `sessionId` | Allowed only when `sessionId` exactly equals the job's already-bound session; any other value is rejected with reason `session-override`. |
| `"cancel"` / `{ action: "cancel" }` | Stop the waiting job explicitly. |

`resume()` never resets the budget, attempt/repair counts, or last known run
IDs. A repeat or concurrent resume is quiet:

```jsonc
{ "resume": { "accepted": false, "reason": "busy" } }
```

A quarantined job reports `{ "accepted": false, "reason": "quarantined" }`. A
continue decision with no bound session reports `session-unknown`; the caller
can never choose a new session id through `resume()`. An accepted continue is
driven as a distinct continuation (not a restart): the injected `runTask` must
return the job's bound session id with `sessionObserved !== false`; a missing,
echoed-without-observation, or changed id fails the job with
`SESSION_MISMATCH`.

## Persistence, concurrency, and privacy

- Job documents are `<jobsDir>/<jobId>.json`, created and updated with a
  same-directory temp file followed by atomic `rename`.
- The directory is created with mode `0700`; job files and lock files use mode
  `0600`. Temporary files use a unique name and are removed on failure.
- Every update for a job is serialized through a per-job promise chain. A
  reader never sees a half-written document.
- The document keeps request metadata, bounded run metadata, checkpoint, last
  known run IDs (at most 20), verification summary, waiting/quarantine state,
  and error. It does **not** keep raw event streams, stdout, stderr, assistant
  text, or logs.
- `start()` suppresses identical active/waiting requests by request fingerprint
  and rejects different requests that overlap a held workspace scope.
- Only one background driver runs per job; repairs, verifies, cancels, and
  resumes cannot create a second concurrent attempt for the same job/session or
  workspace scope.
- `hasActiveOrQuarantined()` is synchronous and scans loaded jobs plus pending
  runtime stops, so persisted quarantine is visible immediately after a
  restart. The MCP layer uses it as the cross-mode batch gate.
- A quarantined job's document is intentionally left in place as the durable
  ownership record of the workspace scope.

## Integration checklist

1. Call `close()` when the worker shuts down normally, and before another
   process is allowed to open the same `jobsDir`.
2. Make `runTask` and `verify` settle promptly after `signal` aborts and return
   `cleanupConfirmed: true` only after all owned children are gone. Without that
   confirmation, cancellation and timeout become permanent quarantine.
3. Treat `WORKSPACE_BUSY` and `ELOCKED` as retryable only after the conflicting
   owner/job is terminal, closed, or explicitly resolved. Never bypass the
   lock or edit a quarantined document while a process may still be running.
4. Keep `jobsDir` private and local to one host when possible. Cross-host lock
   owners are treated as live and cannot be recovered automatically.
5. Gate cross-mode batches on `hasActiveOrQuarantined()`; it includes active
   jobs, pending stops, and persisted quarantine. Do not start a second mode
   while it is `true`.

## Testing

`test/supervisor.test.mjs` uses only injected async fakes. It covers early
status and duplicate start suppression, definite verification failure followed
by one same-session repair and success, a monotonic exhausted budget, repair
cap exhaustion, cancellation that holds `cancelling` until cleanup
confirmation, an uncooperative runner that is quarantined within the bounded
caller wait, a timeout without cleanup confirmation, workspace overlap
rejection (including nested paths), explicit session-bound continue with
override rejection, missing, changed, and unobserved resumed-session rejection,
dead-owner lock recovery, empty/unparsable/live/unproven locks failing closed,
dead recovery locks preserved without deletion, abandoned-active load quarantine, single-owner locking with explicit close,
`hasActiveOrQuarantined()` across active, terminal, and persisted-quarantine
states, `ok:true` with null or missing run/verification exit codes remaining
uncertain, verification failures being definite only for positive exits,
run and verification `cleanupConfirmed:false` quarantine without repair,
close quarantining a verifier that ignores abort instead of trusting the prior
run's cleanup, explicit verification retry, and input validation. No provider
request, DSH CLI, npm bootstrap, or live command is used.
