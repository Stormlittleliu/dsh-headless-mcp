# Task allocation contract (Stage 2C, v1)

Status: Stage 2C implementation, `dsh-headless-mcp/allocation/v1`.
Owner: `src/allocation.mjs`.
Consumers: the batch/supervisor host at integration time. This layer is pure:
it performs **no** filesystem access, realpath resolution, DSH launch, terminal
runtime call, network request, or model request. It produces immutable plans
from already-typed input.

The only public entry points are:

| Export | Purpose |
|---|---|
| `allocateTask(request, { judge } = {})` | Async request -> immutable plan, `needs_decision`, or typed failure. |
| `validateTaskGraph(nodes, options?)` | Validate/normalize an immutable DAG and return roots/order/batches. |
| `readyTasks(nodes, states, options?)` | Return the ids that may run now, based on explicitly verified prerequisites. |
| `retryPlan(nodes, states, options?)` | Affected-only retry plan that never reruns verified jobs and blocks unsafe generations. |
| `nextAttempt(state)` | Attempt/generation counter helper for retries. |
| `AllocationError` | Thrown only by the readiness/retry helpers on invalid input. |

`allocateTask()` and `validateTaskGraph()` do not throw for invalid requests or
graphs. They return `{ ok: false }` / `{ valid: false }` with issue codes. The
readiness and retry helpers throw `AllocationError` instead of silently
returning an unsafe plan.

## Request forms

A request is a plain object with a bounded key set. Unknown keys are rejected
with `UNKNOWN_FIELD`; path lists are declarations, not filesystem assertions.

### Explicit command

```js
{ kind: "command", commandId: "build:unit", readRoots: ["src"], writeRoots: [] }
```

This is an immediate command plan. No judge or model is consulted and the
result has `model: false`. The job id defaults to `commandId`.

### Isolated single task

```js
{ kind: "task", task: "Fix the reported issue.", permission: "workspace-write" }
```

This produces an isolated **supervision** plan (`plan.mode === "supervision"`,
one root job). It is not a graph and does not invoke a judge.

### Explicit graph

```js
{ kind: "graph", nodes: [/* node objects */], cwd: "C:\\repo" }
```

`kind` may be omitted when `nodes` is present. `nodes`, `dag`, and `tasks` are
accepted as graph aliases. The whole graph is validated before any plan is
returned; an invalid node invalidates the request. The declared graph `cwd` is
retained as `graph.cwd`/`plan.cwd` and materialized into node `cwd` values so
validation and dispatch use the same base.

### Ambiguous decision

```js
{ kind: "decision", summary: "Choose the safer migration strategy.", context: "..." }
```

Without `options.judge`, the result is `needs_decision` and no work is planned.
With a judge, the judge is called **exactly once** and its return value is
validated with the same bounded request schema. See [Judge hook](#judge-hook).

### Common fields

| Field | Type | Required | Notes |
|---|---|---|---|
| `kind` | string | yes (except nodes-only graph) | `command`, `task`, `graph`, or `decision`. |
| `id` | string | no | Job/node id. Defaults to `commandId` for command, `task` for task. |
| `readRoots` | string[] | no | Exact declared read roots; default `[]`. |
| `writeRoots` | string[] | no | Exact declared write roots; default `[]`. |
| `permission` | enum | no | `read-only`, `workspace-write`, or `danger-full-access`. |
| `cwd` | string | no | Declared working directory for the command/task/graph. It is resolved lexically and retained in the plan. |
| `commandId` | string | command only | Stable operation id, not a shell command line. |
| `task` | string | task only | Non-empty task text. |
| `nodes` | node[] | graph only | Non-empty DAG. |
| `summary` | string | decision only | Non-empty decision summary. |
| `context` | string/object | decision only | Bounded context, at most 16,000 UTF-8 bytes. |

`commandId` and ids use `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. Tasks are limited
to 100,000 characters, summaries to 4,000 characters, roots to 32 entries of at
most 1,024 characters, and graphs to 256 nodes.

## Graph nodes

```jsonc
{
  "id": "implement-core",
  "task": "Implement the core change.",          // or operation/commandId
  "dependsOn": ["inspect-core"],
  "readRoots": ["src/core.mjs"],
  "writeRoots": ["src/core.mjs"],
  "permission": "workspace-write",
  "cwd": "C:\\repo",
  "title": "Core change"
}
```

Exactly one operation declaration is allowed:

```jsonc
{ "id": "inspect", "commandId": "inspect:core" }
{ "id": "build", "operation": { "kind": "command", "commandId": "build:unit" } }
{ "id": "fix", "operation": { "kind": "task", "task": "Fix the bug." } }
```

Declaring `task` and `commandId` together, or `operation` together with either
shorthand, is `AMBIGUOUS_OPERATION`. `node.kind`, when present, must be `task`
or `command` and must match the resolved operation.

Validation rejects:

- duplicate or malformed ids (`DUPLICATE_NODE_ID`, `INVALID_ID`);
- missing operations, unknown operation kinds, or kind mismatches
  (`INVALID_OPERATION`, `OPERATION_KIND_MISMATCH`);
- self dependencies, duplicate dependencies, and unknown dependency ids
  (`DEPENDENCY_SELF`, `DEPENDENCY_DUPLICATE`, `UNKNOWN_DEPENDENCY`);
- dependency cycles (`DEPENDENCY_CYCLE`);
- overlapping lexical `writeRoots` when no dependency path orders the two
  nodes (`WRITE_ROOT_CONFLICT`);
- malformed roots, cwd, permissions, or unknown fields.

`readRoots` and `writeRoots` are copied exactly as declared. The module does not
infer them from task text and does not stat, resolve symlinks, or realpath them.
When a graph/request `cwd` is declared, node `cwd` values are resolved lexically
against it: an explicit node `cwd` becomes an absolute effective path, and a
node without one inherits the graph `cwd`. Without a declared graph `cwd`, node
`cwd` values stay as declared and `graph.cwd` records the process base used for
overlap checking. The effective graph cwd is retained as `graph.cwd` (and
`plan.cwd`), so overlap checking and dispatch cannot silently disagree about the
base directory. A single command/task request resolves its declared `cwd` once
and uses that value for both `plan.cwd` and the job `cwd`; it is never resolved
twice against itself. Relative roots are resolved lexically against the
materialized node `cwd`, then the graph/request `cwd`, then the process cwd
**only for overlap comparison**. The host/batch layer must perform the final
filesystem realpath and permission checks before dispatch. A path declaration in
the plan is not a dispatch authorization.

A valid result is branded in a private `WeakSet`. Objects that look like a
validated graph but were not produced by `validateTaskGraph()` are treated as
untrusted: their `nodes` are revalidated and their `valid`, `order`, `roots`, and
`batches` metadata is ignored.

### Write-root ordering

Two nodes may write the same lexical root (or an ancestor/descendant of it)
only when a dependency path orders them either way. Direct and transitive
dependencies both count. Overlap is otherwise a hard graph error. Read/write
overlap is not a graph conflict in this layer; the host can still reject it.

## Result forms

### Planned

```jsonc
{
  "ok": true,
  "status": "planned",
  "kind": "command",                 // command | task | graph
  "model": false,
  "plan": {
    "schema": "dsh-headless-mcp/allocation/v1",
    "mode": "command",               // command | supervision | graph
    "jobs": [/* normalized nodes */],
    "roots": ["build:unit"],
    "ready": ["build:unit"],         // initial ready roots
    "order": ["build:unit"],
    "batches": [["build:unit"]],
    "cwd": "C:\\repo",                // effective lexical cwd for dispatch
    "supervision": { "isolated": true, "jobId": "task" } // supervision only
  }
}
```

Each job is the normalized node:

```jsonc
{
  "id": "fix",
  "kind": "task",                    // resolved operation kind
  "operation": { "kind": "task", "task": "Fix the bug." },
  "dependsOn": [],
  "readRoots": ["src/core.mjs"],
  "writeRoots": ["src/core.mjs"],
  "permission": "workspace-write",  // optional
  "cwd": "C:\\repo",                 // effective cwd; inherited when graph cwd was declared
  "title": "Core change"             // optional
}
```

`operation` is the resolved trusted descriptor rebuilt by this module; input
operation extras are never copied. `batches` groups the static DAG by dependency
level (`batches[0]` is the initial roots). It is a batching aid, not a claim
that later levels are ready before their prerequisites complete. The host must
use `readyTasks()` with actual outcomes for dynamic readiness.

### Failure and decision statuses

| Status | `ok` | Meaning |
|---|---|---|
| `invalid_request` | false | Request, node, or graph failed the bounded schema. |
| `needs_decision` | false | A decision needs a judge, or the judge returned another decision. |
| `invalid_judge` | false | Judge output failed the same schema or graph validation. |
| `judge_failed` | false | The judge threw or rejected. `error` carries its message. |

Every failure has a stable `code` and `errors` array; validation failures also
carry `issues: [{ code, message, field?, nodeId?, ... }]`.

`needs_decision` includes `needsDecision: true`, `reason` (`judge_required` or
`judge_returned_decision`), `summary`, and the frozen `decision` request that a
judge would receive. It never contains a plan.

## Readiness

`readyTasks(nodes, states, options?)` accepts raw nodes, an object with `nodes`,
or the validated result from `validateTaskGraph()`. A graph-like object that was
not produced by this module is revalidated from its nodes rather than trusted.
`options.cwd` is used as the lexical base when raw nodes are revalidated. `states`
may be a plain object, `Map`, or array of `[id, state]` / `{ id, ... }` entries.
State values may be strings or `{ state | status, attempt?, generation? }`
objects.

A node is returned only when:

1. its own state is absent or `pending`/`queued`/`ready`/`new`;
2. every dependency has the explicit independent state `verified`;
3. its operation descriptor was resolved during graph validation.

Only `verified` certifies a prerequisite. Plain `completed`, `succeeded`,
`success`, and `passed` observations are terminal facts, **not** independent
verification: they do not unlock dependents and they never make the node itself
ready. A join waits until every sibling is explicitly verified.

Running, failed, verified, completed/terminal, skipped, and unknown states are
never emitted. Unknown states fail closed. A failed branch blocks only its
dependents; roots on independent branches remain ready. The returned array
preserves the normalized node order and is frozen.

The helper throws `AllocationError` with code `INVALID_GRAPH` or
`INVALID_STATES` rather than returning a partial plan. It never dispatches
anything itself.

## Retry and attempts

`retryPlan(nodes, states, { failed, cwd, stopped, stopConfirmed,
confirmedStopped, stoppedGenerations, confirmedStoppedGenerations } = {})`
computes the failed roots and their transitive dependents (the affected
closure). Without `failed`, it derives the roots from states in `failed`,
`error`, `timeout`, `cancelled`, `stopped`, etc. The original validated graph is
always used for topology and readiness; the retry candidate set is not used as a
replacement graph.

A node in the affected closure is considered for a retry only when it is not
independently verified. It is **blocked**, not run, when:

- its current state is `running` or `cancel_requested` until the current
  generation is explicitly confirmed stopped, or its state is unknown (never
  trusted);
- it carries `cleanupConfirmed: false`, for **any** status including `failed`,
  `timeout`, and `cancelled`; explicit cleanup failure is never overridden by a
  stop flag, a stop state, or an option collection, and such nodes are reported
  as `awaiting_stop`;
- its `attempt`/`generation` metadata is invalid;
- its counter is already `Number.MAX_SAFE_INTEGER` (a new generation cannot be
  allocated; `nextAttempt()` throws `GENERATION_EXHAUSTED`);
- it is not ready on the original graph with current states.

Stop evidence is accepted only when it is **bound to the current generation**.
The current generation is the larger valid `attempt`/`generation` counter on
the state entry (0 when absent). Accepted evidence is a numeric generation
equal to that value, either directly in the `stopped`, `stopConfirmed`,
`confirmedStopped`, `stoppedGenerations`, or `confirmedStoppedGenerations`
option collections, or in an object's `stoppedGeneration`,
`confirmedStoppedGeneration`, `lastStoppedGeneration`, or `generationStopped`
field. Bare booleans (`stopped: true`, `stopConfirmed: true`,
`confirmedStopped: true`, `active: false`, boolean `generationStopped: true`),
stop state strings, and `Set` membership are stale: they do not identify a
generation and never unlock a retry. `cleanupConfirmed: true` confirms cleanup
only; it is not stop evidence for an active node.

Terminal `failed`, `timeout`, `cancelled`, `stopped`, `exited`, and
`terminated` states need no stop evidence once cleanup is not explicitly
unconfirmed. Unknown states are never trusted, even with a confirmation flag.

`run` is the intersection of the retry candidates with **readiness computed on
the original validated graph and current states**; `ready` is an alias. A
candidate's own failed/pending state is reset for this calculation, but every
dependency must still be explicitly verified. `blocked` lists excluded
candidates with one of `awaiting_stop`, `unknown_state`, `invalid_generation`,
`generation_exhausted`, or `not_ready`. `skipped` records nodes outside the
closure (`not_affected`) and independently verified nodes inside it
(`validated`); verified nodes are never rerun.

The `failed` option is the retry anchor. Once a caller starts a retry sequence
for a failed root, it must retain that root id and pass it in `options.failed`
on every later retry call for that operation, instead of re-deriving the set
only from current states. State transitions and cleanup observations can hide
the original root; losing the anchor can shrink the affected closure. Passing
the retained anchor keeps the failed root and its transitive dependents in
`affected` even when the root itself is now verified (it then appears in
`skipped` with reason `validated`).

`attempts[id]` is `nextAttempt(state)` for each runnable node. Existing
`attempt`/`generation` counters increment by one (the larger counter wins when
both are present); absent counters start at 1.

`plan` is a retry-only projection with `mode: "retry"`, the runnable `jobs`,
topological `order`, `ready`, the effective `cwd`, and the verified dependency
nodes retained as immutable references in `plan.dependencies` (ids in
`plan.immutable`). Each runnable job keeps its resolved `dependsOn` references.
It has no batches because readiness depends on live state.

`retryPlan` throws `AllocationError` for unknown failed ids or invalid input.

## Judge hook

`allocateTask()` never creates a model or calls DSH. The optional judge is an
integration-supplied function:

```js
const result = await allocateTask(
  { kind: "decision", summary: "Choose a migration path." },
  {
    judge: async (decisionRequest) => {
      // Integration-owned. The module calls this at most once.
      return { kind: "task", task: "..." };
    },
  },
);
```

The judge receives a frozen decision request and must resolve to a bounded
request object (`command`, `task`, `graph`, or `decision`). The decision context
is deep-cloned before it is frozen, so the caller's context object is never
frozen or mutated and later caller changes cannot alter the judge payload. The
result is validated with the same request and graph validators; malformed output
becomes `invalid_judge`. If the judge returns another `decision`, the module
returns `needs_decision` with `reason: "judge_returned_decision"`; it does
**not** call the judge again. A thrown judge becomes `judge_failed`.

At integration, a judge adapter may be wired to a headless, read-only, scoped
DSH continuation only when that is safe for the host. That adapter is not part
of this module and must not perform terminal/runtime work here.

## Immutability and security invariants

- Successful plans, normalized graphs, and retry plans are deeply frozen.
- Input nodes/requests are never mutated; later caller mutation cannot change a
  returned plan. Decision context is cloned before freezing.
- Validated graphs are branded in a private `WeakSet`; untrusted graph-like
  objects are revalidated rather than accepted on `valid: true` alone.
- Effective graph cwd is retained in `graph.cwd`/`plan.cwd` and materialized
  into node cwd values so overlap checking and dispatch share one base.
- This module imports only `node:path`; it performs no file, process, network,
  environment, or provider access.
- Paths are lexical declarations. The batch/host layer must resolve real paths,
  enforce workspace permissions, and reject escapes before dispatch.
- No terminal runtime and no DSH integration exists in this layer.

## Tests

Focused tests: `node --test test/allocation.test.mjs`. They cover explicit
verification, unverified sibling joins, active/cancel-requested retry blocking,
current-generation stop evidence, stale boolean/Set rejection, terminal
`cleanupConfirmed: false` blocking, retained failed-root anchors, generation
exhaustion, forged validated graphs, single-request and graph cwd
materialization, and decision-context cloning. They use no provider, network,
spawn, npm bootstrap, runtime, or filesystem fixture.

`node --test --test-isolation=none test/allocation.test.mjs` is only a clearly
labelled local supplemental fallback for shells that block the test runner's
child-process isolation. The normal command above remains the required gate.
