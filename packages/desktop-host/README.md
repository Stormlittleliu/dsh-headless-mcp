# dsh-desktop-session-host

`dsh-desktop-session-host` is an optional, standalone DSH Cordis plugin that
accepts messages from the headless MCP bridge and queues them for an authorized
existing DSH desktop session. DSH may load or resume an existing session upon
admission; the host makes no promise that it is already open.

The plugin only delivers a message. It does not run a GUI, open Desktop or a
window, choose or activate a desktop target, create or select a session, execute
a task, return the assistant's final report, or contact a remote service.

It is not part of the root `dsh-headless-mcp` package, its dependency set, or
its `npm pack` file set. Build and install this directory separately.

## Package and Cordis identity

| Field | Value |
|---|---|
| Package name | `dsh-desktop-session-host` |
| Cordis row ID | `dsh-desktop-session-host` |
| Startup config | `port`, `token`, non-empty `allowedSessionIds` |
| Default row state | `disabled: true` |

The package's own `cordis.patch.yml` inserts only the disabled row:

```yaml
- insert:
    - id: dsh-desktop-session-host
      name: dsh-desktop-session-host
      disabled: true
```

It contains no default config. Enabling the row without all three startup
settings below makes the plugin fail to start. A disabled row starts no listener
and consumes no port.

## Build and install for DSH Desktop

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

Startup requires all three settings: `port` is an integer from 1 to 65535,
`token` is exactly 64 hexadecimal characters, and `allowedSessionIds` is a
non-empty array of valid session IDs. Keep the row ID; it matches the package
name. Do not enable the row unless you intend to run the loopback listener.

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
address, a named pipe, or a Unix socket. It accepts exactly one route:

```
POST /v1/messages
Content-Type: application/json
Authorization: Bearer <64-hex-token>
```

The bearer token must match the configured `token` exactly and must be exactly
64 hexadecimal characters. Requests with a missing or wrong token fail with
`401 UNAUTHORIZED`. The token is dedicated to this host: use it in the host
config and the MCP client environment only, never in the workspace, a task
prompt, or a committed file. Do not reuse a model-provider key.

The JSON body is exactly:

```json
{"sessionId":"<id>","requestId":"<id>","text":"<message>"}
```

Validation rules:

- `sessionId` and `requestId` are 1-128 ASCII characters from `[A-Za-z0-9._:-]`.
- `text` is nonblank and at most 8192 UTF-8 bytes.
- The request body is capped at 65536 bytes.
- Extra/missing top-level fields, wrong types, malformed JSON, and unsupported
  content types are invalid.

## Queue receipt and idempotency

A successful response is **only an admission receipt**:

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

## Errors

Failures return JSON with only a stable code, never raw exceptions or secrets:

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

## Scope and allowlist

`allowedSessionIds` is an exact, per-host list of desktop session IDs. There are
no wildcards or prefix matches, and an empty or omitted list allows no session.
Only an allowlisted `sessionId` can receive a message; all others get
`403 SESSION_NOT_ALLOWED`. The list grants message delivery only. It does not
grant workspace access, tool approval, target selection, account access, or
access to any other session.

The caller must name an existing authorized session explicitly. DSH may load or
resume that session, but the host does not promise it is already open, loaded,
or focused. The host does not create a session, open or activate Desktop, switch
the UI, run a GUI, take screenshots, execute the task, or report back with a
final answer. It is not a remote-control endpoint and is not reachable from
another machine.

## Root MCP configuration

The root MCP server can optionally deliver through this host. Set both variables
in the MCP client environment:

```text
DSH_DESKTOP_URL=http://127.0.0.1:<port>
DSH_DESKTOP_TOKEN=<the same dedicated 64-hex token as the host config>
```

With both variables set, the optional `dsh_desktop_send` MCP tool takes only `sessionId`, `requestId`, and `text`.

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

`npm pack ./packages/desktop-host` packs `index.mjs`, `cordis.patch.yml`,
`package.json`, and this README. The root scripts also syntax-check
`packages/desktop-host/index.mjs` and the MCP client at
`src/desktop-client.mjs`. The root `npm pack` does not include this directory.
