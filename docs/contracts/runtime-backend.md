# RuntimeBackend contract (v1)

Status: frozen in Stage 0 (`dsh-headless-mcp@0.2.x`). Owner: contracts module.
Consumers: `src/runtime.mjs` (producer), `src/core.mjs` (spawns the backend),
`src/cli.mjs` and `src/mcp.mjs` (`runtime status` / `dsh_runtime`), tests, and the
future runtime builder (which only writes the manifest, never a backend object).

The bridge must be able to execute a headless DSH session without knowing *how* the
runtime was obtained. `RuntimeBackend` is that port: a plain, serializable command
descriptor. There is exactly one way to start a runtime — spawn `command` with
`[...prefixArgs, ...bridgeArgs]` — so every adapter is interchangeable.

## Shape

```jsonc
{
  "kind": "local",          // local | npx | prebuilt | embedded
  "command": "dsh",         // executable name or absolute path, no shell syntax
  "prefixArgs": [],         // args inserted before the bridge's own CLI args
  "label": "local C:\\Tools\\dsh.cmd", // short human label for logs/status
  "source": "C:\\Tools\\dsh.cmd"       // provenance of the executable
}
```

| Field | Type | Required | Meaning |
|---|---|---|---|
| `kind` | `"local" \| "npx" \| "prebuilt" \| "embedded"` | yes | Which adapter produced this descriptor. See the kind table below. |
| `command` | non-empty string | yes | Executable name (resolved via `PATH`) or absolute path. On Windows the bridge spawns it through `%ComSpec% /d /s /c` with the args quoted; on POSIX it is spawned directly. Never a shell pipeline, redirection, or `&&` chain. |
| `prefixArgs` | array of strings | yes | Arguments placed before the bridge's DSH arguments (`--profile headless --json --permission-mode …`). May be empty. Must not contain the task, prompt, credentials, or session data. |
| `label` | non-empty string | yes | Stable, human-readable identity used in logs and `runtime status`. Not to be confused with `RunResult.label`, which is the caller-supplied run label (`execute`, `scout`, `mcp:execute`, …). Must not contain credentials. |
| `source` | non-empty string | yes | Provenance: absolute CLI path (`local`), `<package>@<version>` (`npx`), release URL + SHA-256 or cache path (`prebuilt`), `embedded` (`embedded`). |

Unknown extra fields are allowed (additive); consumers must ignore them. No field may
hold an API key, bearer token, or task plaintext — credentials travel only through the
child process environment (`DEEPSEEK_API_KEY`).

`scripts/check-contracts.mjs` validates this shape via `validateRuntimeBackend()`,
including a credential-leak scan of `command`, `prefixArgs`, and `label`.

## Kinds

| `kind` | Selection | `command` / `prefixArgs` | `source` | Status |
|---|---|---|---|---|
| `local` | preferred; `DSH_CLI` or a `dsh` on `PATH` | the CLI path / `[]` | absolute CLI path | implemented (0.2.0) |
| `npx` | fallback when no local CLI and bootstrap enabled + Node ≥ DSH minimum | `npm` / `["exec","--yes","--package","@deepseek-ai/dsh@<pinned>","--","dsh"]` | `@deepseek-ai/dsh@<pinned>` | implemented (0.2.0) |
| `prebuilt` | explicit `runtime install` only; never a silent download | staged runtime entrypoint / `[]` | manifest entry `{platform,url,sha256}` or cache path | reserved for Stage 3 |
| `embedded` | explicit opt-in, labelled "not DSH" | in-process entrypoint / `[]` | `embedded` | deferred |

Rules for adding a kind:

1. It is an additive change **only if** consumers already reject unknown kinds with a
   typed error. A consumer must never coerce an unknown `kind` into `local`.
2. Update this document, `validateRuntimeBackend()` in `scripts/check-contracts.mjs`,
   and the kind enum used by `RunResult.backend`.
3. Removal or renaming of a kind is breaking: it requires a new contract version.

## Resolution order (production policy)

```
explicit CLI (DSH_CLI / run option)
            │
            ▼
      local backend ──found──▶ run
            │ not found
            ▼
   bootstrap enabled && Node >= DSH minimum ?
            │ yes                       │ no
            ▼                           ▼
        npx backend          typed error (install DSH / use Node 24.9+)
```

- `prebuilt` and `embedded` are **explicit** choices. They are never selected by the
  default resolution path, so removing them cannot break the default path.
- There is no silent fallback between backends at execution time: a failed optional
  backend surfaces a typed error (missing runtime, disabled bootstrap, checksum
  mismatch) instead of mutating the session, ledger row, or plugin manifests.
- `DSH_HEADLESS_FORCE_NPX=1` bypasses local discovery for testing/support.

Reference implementation: `resolveDshBackend()` and `npxBootstrapPlan()` in
`src/runtime.mjs`.

## Backend vs. runtime status

`resolveDshBackend()` returns a `RuntimeBackend`. `runtimeStatus()` is a separate,
read-only report for `runtime status` / `dsh_runtime status`; it uses its own status
vocabulary and **must not** be treated as a `RuntimeBackend`:

| Backend kind | `runtimeStatus().backend` |
|---|---|
| `local` | `"local"` |
| `npx` | `"npx-bootstrap"` |
| none | `"unavailable"` |

`RunResult.backend` records `RuntimeBackend.kind` (`local`, `npx`, and later
`prebuilt` / `embedded`), not the status vocabulary.

## Version axes

`RuntimeBackend.source` for `npx` embeds the DSH version axis, so a run is traceable
without reading the manifest. The pinned DSH version is declared once in
`src/runtime.mjs` and mirrored in `runtimes/manifest.json`; see
[version-axes.md](version-axes.md).

## Additive-only rule

Within v1, do not remove a field, rename a field, change a field's type, make an
optional field required, or change the meaning of an existing value. Add optional
fields and new kinds (subject to the consumer rule above). Producers and consumers
ship the same schema version (`runtime-backend/v1`) regardless of bridge patch
version.
