# dsh-desktop-session-host

`dsh-desktop-session-host` is an optional, standalone DSH Cordis plugin with two
separate operations:

- **Send, published in 0.1.0:** accepts messages from the headless MCP bridge and
  queues them for an authorized existing DSH desktop session. DSH may load or
  resume an existing session upon admission; the host makes no promise that it
  is already open.
- **Execution, opt-in in 0.1.1:** optional configured executors submit tasks to
  DSH desktop sessions and expose correlated status and, on completion, the
  final report.

The published 0.1.0 package remains send only. The 0.1.1 package adds opt-in
execution when `executors` is configured; without it, behavior is unchanged from
0.1.0. Execution is paired with `dsh-headless-mcp@0.2.4`, which registers the
`dsh_desktop_execute` and `dsh_desktop_result` tools when its optional desktop
client is configured.

Neither operation runs a GUI, opens Desktop or a window, selects or activates a
desktop target, or contacts a remote service. Send only delivers a message; it
does not execute a task or return a final report. Execution submits work to DSH
and reports DSH-owned state; it performs no desktop UI interaction and changes
no model, provider, or authentication setting.

It is not part of the root `dsh-headless-mcp` package, its dependency set, or
its `npm pack` file set. Build and install this directory separately.

## Package and Cordis identity

| Field | Value |
|---|---|
| Package name | `dsh-desktop-session-host` |
| Cordis row ID | `dsh-desktop-session-host` |
| Startup config | `port`, `token`, `allowedSessionIds` (non-empty unless `executors` is configured); optional `executors` for opt-in execution |
| Default row state | `disabled: true` |

The package's own `cordis.patch.yml` inserts only the disabled row:

```yaml
- insert:
    - id: dsh-desktop-session-host
      name: dsh-desktop-session-host
      disabled: true
```

It contains no default config. Enabling the row without the required startup
settings below makes the plugin fail to start. `executors` is optional; without
it, execution is disabled and send behavior is unchanged. A disabled row starts
no listener and consumes no port.

## Build and install for DSH Desktop

These instructions install a published host tarball. Execution in 0.1.1 needs
the 0.1.1 host tarball plus `dsh-headless-mcp@0.2.4`; a 0.1.0 host cannot
execute tasks.

Close DSH Desktop first, and make sure `$DSH_HOME/profiles/desktop` is already
initialized. From the repository root, create the tarball:

```bash
npm pack ./packages/desktop-host
```

Install it with the CLI bundled with the Desktop application, using an
**absolute** path to the `.tgz`:

```powershell
& "<DSH Desktop install>\resources\runtime\cli\bin\dsh.cmd" `
  plugin --profile desktop add "<absolute path>\dsh-desktop-session-host-<version>.tgz"
```

The corresponding POSIX path is
`<DSH Desktop install>/resources/runtime/cli/bin/dsh`.

Do not run `dsh --profile desktop` with the installed CLI; it rejects the
profile with `profile "desktop" is managed exclusively by the Electron
application`. The `plugin --profile desktop add` form installs without booting
the profile. The user opens DSH Desktop themselves when ready. Installing or
enabling this host opens no window and starts no Desktop process.

## Enable the host

Override the same row ID in the desktop profile layer,
`$DSH_HOME/profiles/desktop/cordis.patch.yml`:

```yaml
- id: dsh-desktop-session-host
  disabled: false
  config:
    port: 17373
    token: "<dedicated 64-hex-token>"
    allowedSessionIds:
      - "<existing-authorized-session-id>"
```

Startup requires `port`, `token`, and `allowedSessionIds`: `port` is an integer
from 1 to 65535, `token` is exactly 64 hexadecimal characters, and
`allowedSessionIds` is an array of valid session IDs, non-empty unless at least
one executor is configured. Keep the row ID; it matches the package name. The
send-only config above remains valid in 0.1.1; add `executors` to opt in to
execution. A 0.1.0 host ignores `executors`. Do not enable the row unless you
intend to run the loopback listener.

## Optional execution executors

Execution is opt-in and requires at least one configured executor in
`executors`; omit the field for send-only behavior. Each entry maps a
caller-visible executor `id` to one registered native workspace and one dedicated
session:

```yaml
- id: dsh-desktop-session-host
  disabled: false
  config:
    port: 17373
    token: "<dedicated 64-hex-token>"
    allowedSessionIds:
      - "<existing-authorized-session-id>"
    executors:
      - id: "<executor-id>"
        workspaceId: "<real-registered-native-workspace-id>"
        sessionId: "<stable-new-session-id>"
```

- `id` is the `executorId` used by MCP and HTTP callers. Use a stable,
  non-secret name.
- `workspaceId` must be a real native workspace ID that is already registered
  in DSH. It is not a path or display name, and the host does not create or
  register a workspace.
- `sessionId` must be a new session ID created for that worker and kept stable.
  It is not a per-request ID.

Each entry requires all three fields. Every executor must use a distinct
session, and no executor session may appear in `allowedSessionIds`. Do not share
a session between executors or reuse a send-authorized session for execution.
Replace the placeholders only in the uncommitted profile config.

## Web smoke (separate from Desktop)

This checks the Web profile only. It does not install or enable this plugin,
and it must not open a browser:

```bash
dsh web --no-open
```

Stop it with Ctrl+C. For Desktop, use the procedure above and let the user open
Desktop.

## Socket contract

The plugin listens on a local TCP socket at **`127.0.0.1:<port>`**, where `<port>`
is the configured `port`. It must not bind `0.0.0.0`, a LAN address, a remote
address, a named pipe, or a Unix socket. The routes are:

| Route | Operation | Availability |
|---|---|---|
| `POST /v1/messages` | Send | 0.1.0, unchanged |
| `POST /v1/execute` | Submit execution | 0.1.1, only with configured `executors` |
| `POST /v1/result` | Query execution | 0.1.1, only with configured `executors` |

All routes use the same local bearer protocol:

```
Content-Type: application/json
Authorization: Bearer <64-hex-token>
```

The bearer token must match the configured `token` exactly and must be exactly
64 hexadecimal characters. Requests with a missing or wrong token fail with
`401 UNAUTHORIZED`. The token is dedicated to this host: use it in the host
config and the MCP client environment only, never in the workspace, a task
prompt, or a committed file. Do not reuse a model-provider key.

The `/v1/messages` JSON body is unchanged:

```json
{"sessionId":"<id>","requestId":"<id>","text":"<message>"}
```

Send validation rules:

- `sessionId` and `requestId` are 1-128 ASCII characters from `[A-Za-z0-9._:-]`.
- `text` is nonblank and at most 8192 UTF-8 bytes.
- The request body is capped at 65536 bytes.
- Extra/missing top-level fields, wrong types, malformed JSON, and unsupported
  content types are invalid.

The execution routes use the same authentication and JSON error envelope as
send:

`POST /v1/execute`:

```json
{"executorId":"<id>","requestId":"<id>","task":"<task>"}
```

`POST /v1/result`:

```json
{"executorId":"<id>","requestId":"<id>"}
```

These are the same fields as the corresponding MCP tools. `executorId` must
name a configured executor, and `requestId` identifies one execution.

## Send queue receipt and idempotency

A successful send response is **only an admission receipt**:

```json
{"accepted":true,"sessionId":"<id>","requestId":"<id>"}
```

HTTP `200` with `accepted:true` means only that the host accepted the request
for the addressed session. It does **not** mean the session is open, the target
processed it, the assistant answered, a task completed, or a final report
exists. There is no completion callback in wire v1. A caller must not treat
`200` as success of the downstream work.

`(sessionId, requestId)` identifies one admission. A POST with the same pair
while that delivery is still in flight is coalesced into it. An accepted receipt
is held for 10 minutes in this plugin process. The 512-entry total bound covers
both pending keys and retained accepted receipts, with at most 32 pending keys;
a repeat with that pair during the retention window returns the same acceptance.
At capacity, a new request gets `429 BUSY` instead of evicting an unexpired
receipt. This cache is in-memory only and gives no durable cross-restart
guarantee.

Retries of unchanged intent must reuse both IDs; do not synthesize a new
`requestId` to force a retry. There is **no automatic retry, replay, or
fallback**: the host and the MCP bridge do not re-send automatically, do not
replay a request, and do not fall back to another transport, session, or local
execution. A caller may retry later only as an explicit new operation using the
same pair for the same original intent.

## Opt-in execution (0.1.1)

Execution is opt-in in 0.1.1 and paired with `dsh-headless-mcp@0.2.4`. It is
enabled only by configured `executors`; without them, `/v1/execute` and
`/v1/result` return `404 NOT_FOUND`, and a caller cannot address an arbitrary
workspace or session.

`dsh_desktop_execute` (MCP) and `POST /v1/execute` take `executorId`,
`requestId`, and `task`. The host creates or reuses the executor's named session
in the configured workspace and submits the task asynchronously. Submission
success only means the task was accepted; it is not completion.

`dsh_desktop_result` (MCP) and `POST /v1/result` take `executorId` and
`requestId` and return exactly one status:

| Status | Meaning |
|---|---|
| `queued` | Accepted and waiting to start |
| `running` | DSH is executing the task |
| `needs_input` | DSH is waiting for a native approval or user answer |
| `completed` | Finished; the matching final report is included |
| `failed` | Execution failed |
| `conflict` | Correlated conflict; no final report |
| `unknown` | No known outcome |

Only `completed` returns the final report, and only when it matches the queried
`executorId` and `requestId`. Other statuses return no final report. A result
query never starts, retries, or resumes execution.

`needs_input` means DSH is waiting for a native approval or user answer. Handle
approvals and user answers in DSH; the host and MCP tools never approve, answer,
or inject input. Then query the same IDs again.

If the network outcome of a submission is uncertain, reuse the same
`executorId` and `requestId` and query `/v1/result`. Do not resend the task,
create a new `requestId`, retry automatically, or fall back to another executor,
session, or transport. The host performs no automatic retry, replay, or
fallback.

Sessions and outcomes are kept by DSH, not by this host or the MCP client. A
host restart can lose transient tracking. If that state is absent from DSH's
log, the result can be `unknown`; do not infer success or failure and do not
retry under a new ID.

If an interactive extra prompt is mixed into an executor session, the affected
execution is reported as a correlated `conflict`. No output is returned or
merged as that task's final report. Execution does not interact with the desktop
UI: no GUI, window activation, clicks, screenshots, or target selection.

## Errors

Send route failures return JSON with only a stable code, never raw exceptions or
secrets:

```json
{"error":{"code":"INVALID_REQUEST"}}
```

| Status | Code | Meaning |
|---|---|---|
| 400 | `INVALID_REQUEST` | Malformed body or headers, or failed field validation |
| 401 | `UNAUTHORIZED` | Missing, malformed, or mismatched bearer token |
| 403 | `SESSION_NOT_ALLOWED` | `sessionId` is not in the per-session allowlist |
| 404 | `NOT_FOUND` | Unknown route/resource |
| 413 | `PAYLOAD_TOO_LARGE` | Body exceeds 65536 bytes |
| 429 | `BUSY` | In-flight or retained-receipt capacity reached; request was not admitted |
| 502 | `DELIVERY_FAILED` | Host could not deliver/admit the message |

The execution routes use the same bearer authentication and JSON error
envelope. A rejected request is an error, not a result status. Result statuses
above are payload values, not HTTP error codes. In addition to the shared
request, authentication, body-size, and busy codes, execution can return
`403 EXECUTOR_NOT_ALLOWED`, `404 WORKSPACE_NOT_FOUND` or `SESSION_NOT_FOUND`,
`502 EXECUTION_UNAVAILABLE`, or `502 CANCELLED`. The `allowedSessionIds` check
applies only to send; executor authorization comes from the host's `executors`
config, not `allowedSessionIds`.

## Scope and authorization

`allowedSessionIds` is an exact, per-host list of desktop session IDs for send.
There are no wildcards or prefix matches, and an empty or omitted list allows no
session. Only an allowlisted `sessionId` can receive a message; all others get
`403 SESSION_NOT_ALLOWED`. The list grants message delivery only. It does not
grant execution, workspace access, tool approval, target selection, account
access, or access to any other session.

Execution is separately authorized by `executors`. Each executor's `sessionId`
must be distinct and must not appear in `allowedSessionIds`; an `executorId`
cannot name an arbitrary session or workspace.

For send, the caller must name an existing authorized session explicitly. DSH
may load or resume that session, but the host does not promise it is already
open, loaded, or focused. For execution, the caller names a configured executor;
the host creates or reuses only that executor's session in its registered
workspace. Neither operation opens or activates Desktop, switches the UI, runs a
GUI, takes screenshots, automates desktop interaction, or reports a desktop
target. Neither changes the model, provider, or authentication. The host is not
a remote-control endpoint and is not reachable from another machine.

## Root MCP configuration

The root MCP server can optionally send, and with `dsh-headless-mcp@0.2.4` and a
0.1.1 host execute, through this host. Set both variables in the MCP client
environment:

```text
DSH_DESKTOP_URL=http://127.0.0.1:<port>
DSH_DESKTOP_TOKEN=<the same dedicated 64-hex token as the host config>
```

With both variables set, the optional `dsh_desktop_send` MCP tool takes only
`sessionId`, `requestId`, and `text`. It is available in 0.1.0 and later.

`dsh-headless-mcp@0.2.4` also exposes these opt-in desktop executor tools:

| Tool | Inputs | Behavior |
|---|---|---|
| `dsh_desktop_execute` | `executorId`, `requestId`, `task` | Creates/reuses the named session and submits asynchronously |
| `dsh_desktop_result` | `executorId`, `requestId` | Returns status and, only on `completed`, the matching final report |

These tools are part of `dsh-headless-mcp@0.2.4`, and execution also requires
the 0.1.1 host with configured `executors`. They use the same
`DSH_DESKTOP_URL` and `DSH_DESKTOP_TOKEN`; no additional environment variables,
model settings, or auth settings are needed.

`<port>` must be the configured `port`. `DSH_DESKTOP_TOKEN` must be exactly the
same dedicated token as the host's `token`; do not reuse a model-provider key,
and do not put a real token in a committed example or README. The token is passed
to the host config and the MCP client environment, not to the workspace. Set both
variables together. Leave them unset for the normal local-only
`dsh-headless-mcp` behavior. The URL must remain a loopback
`http://127.0.0.1:<port>` URL; remote hosts, TLS, proxies, and alternate schemes
are not part of wire v1.

## Development

The package is self-contained and has no added runtime dependency. Its tests use
loopback and temporary resources only:

```bash
node --test packages/desktop-host/test/host.test.mjs
```

`npm pack ./packages/desktop-host` packs `index.mjs`, `execution.mjs`,
`turn-result.mjs`, `cordis.patch.yml`, `package.json`, this README, and
`LICENSE`. The root scripts also syntax-check `packages/desktop-host/index.mjs`
and the MCP client at `src/desktop-client.mjs`. The root `npm pack` does not
include this directory.
