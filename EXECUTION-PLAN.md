# Execution plan: staged, modular, dependency-audited

Status: confirmed plan, 2026-11-29. Baseline: `dsh-headless-mcp@0.2.0`.

Implementation status after the 2026-11-29 parallel run:

| Stage | State | Evidence |
|---|---|---|
| 0 contracts | done | `docs/contracts/`, `scripts/check-contracts.mjs`, `test/contracts.test.mjs` |
| 1 runtime resolution | done in 0.2.0 | local/npx bootstrap, `dsh_runtime`, `runtime status` |
| 2 builder spike | done: mechanism GO, under-budget artifact NO-GO | `docs/runtime-builder-spike.md`, `docs/runtime-builder-metrics.md`, `packages/runtime-builder/` |
| 3 prebuilt artifacts | closed pending a budget revision | 1,145.87 MB raw / 569.60 MB pruned; budget 250 MB |
| 4 integrations | done in 0.2.0 | 4 plugin faces + VS Code extension + 3 marketplaces, `integrations:check` |
| 5 hardening | done scaffolding | CI matrix, `scripts/check-budget.mjs`, `docs/hardening.md` |
| 6 release | pending | npm/GitHub auth required |
| 7 embedded ③ | deferred | not started |
The goal is a small MCP bridge with a pluggable DSH runtime, not a monolith.

## 1. Design rules that prevent module fights

1. **Contracts are a leaf module.** Schemas and TypeScript-free JSDoc contracts have
   no runtime dependency. Every other module points at them.
2. **Ports and adapters.** The bridge depends on a `RuntimeBackend` interface, not on
   DSH, npm, or a build script. Local, npx, prebuilt, and embedded backends are
   adapters behind the same interface.
3. **Runtime artifacts are data, not code dependencies.** The bridge reads a versioned
   `runtime-manifest`; it never imports the builder or DSH internals.
4. **Separate version axes.** Bridge version, DSH version, runtime-manifest version,
   ledger schema, and plugin-manifest version are tracked separately and mapped in
   one compatibility table.
5. **Optional means optional.** npx, prebuilt artifacts, and the embedded backend
   must each be removable without breaking the bridge's default path.
6. **One owner per contract.** Only the contract module changes schema; producers
   (builder, bridge) and consumers (bridge, ledger) adapt.
7. **Failure isolation.** A missing/failed optional backend falls back or fails with
   a typed error; it never corrupts sessions, ledger rows, or plugin manifests.

## 2. Module map and ownership

| Module | Owns | May depend on | Must NOT depend on |
|---|---|---|---|
| `contracts` | runtime/backend/run/ledger schemas | nothing | bridge, DSH, builder |
| `bridge` | MCP tools, CLI, plan/scout, backend resolution | contracts, runtime adapter, ledger | DSH internals, builder, plugin templates |
| `runtime` adapter | local/npx/prebuilt selection, bootstrap | contracts, OS/npm | bridge, ledger, integrations |
| `ledger` | append/query/aggregate | contracts | runtime adapters, DSH |
| `transcript` | persisted session/run rendering | contracts | runtime adapters, DSH internals |
| `runtime-builder` | DSH pin, build/provision, SBOM, checksums | contracts, upstream DSH source/npm | bridge |
| `prebuilt-artifacts` | release archives + manifest | runtime-builder output | bridge |
| `integrations` | generated plugin faces + marketplaces | package metadata, skill source | runtime code, DSH |
| `embedded-executor` (deferred) | non-DSH fallback loop | contracts | DSH, builder, bridge internals |

Dependency direction:

```
                 contracts
                 /   |    \
          bridge   ledger  transcript
            |
        runtime adapter
        /      |       \
   local     npx     prebuilt manifest
                         ^
                         |
                 runtime-builder -> upstream DSH

integrations <- package metadata + skills        embedded -> contracts
```

No cycle exists because the manifest is a data boundary: builder writes it, bridge
reads it; neither imports the other. `integrations` is generated from `package.json`
and the skill only; runtime changes cannot alter plugin manifests except version and
description.

## 3. Contracts to freeze first (Stage 0)

- `RuntimeBackend`: `{ kind: "local" | "npx" | "prebuilt" | "embedded", command,
  prefixArgs, label, source }`.
- `RuntimeManifest`: schema id, pinned DSH version, npm package, Node engine,
  prebuilt entries `{ platform, url, sha256 }`.
- `RunResult`: `ok`, `exitCode`, `reason`, `sessionId`, `usage`, `tools`,
  `wallSeconds`, `runDir`, `backend`.
- `LedgerEvent`: existing `dsh-headless-mcp/ledger/v1`, additive only.
- `PluginMetadata`: name, version, description, keywords, skill path; generated
  per ecosystem.

Acceptance for Stage 0: schema files exist; `npm test` validates current outputs
against them; a source gate proves `src/` does not import `scripts/` or DSH packages;
the version axes table is documented.

## 4. Stages

### Stage 0 - Freeze contracts and boundaries (1-2 days)

Objective: make the interfaces explicit before adding runtime code.

Deliverables: `docs/contracts/*.md`, JSON schemas for manifest and run result,
`scripts/check-contracts.mjs`, version-axes table, import-boundary test.

Depends on: nothing.

Acceptance:
- schemas validate real outputs from 0.2.0 tests;
- no `src/` import of `scripts/` or `@deepseek-ai/*`;
- `npm test` includes the gate;
- contract review recorded in the repo.

Gate: contracts frozen; later stages may add optional fields only.

### Stage 1 - Runtime resolution and bootstrap (2-3 days; baseline exists)

Objective: every user can run with a local DSH or with zero manual install.

Deliverables: `src/runtime.mjs`; `runtime status|bootstrap`; `dsh_runtime` MCP tool;
clear Node-version and missing-runtime errors; docs.

Depends on: Stage 0.

Acceptance:
- local `dsh` is selected when present; `DSH_CLI` overrides;
- with no local DSH and Node >= 24.9, forced npx bootstrap completes and executes;
- `DSH_HEADLESS_BOOTSTRAP=0` fails with an actionable error;
- `runtime status` reports backend, pinned version, Node support, prebuilt count;
- no change to `execute`/`run_plan` results other than the added `backend` field;
- Windows and Linux CI pass with the mock runtime; one manual npx smoke test passes.

Metrics: `runtime status` under 1 s; cached npx execution under 15 s; first
bootstrap under 10 min on a 10 Mbps link; bridge package unpacked size under 250 KB.

Status: implemented in 0.2.0; formalize schema tests in Stage 0.

### Stage 2 - Runtime builder ① (3-5 days, spike with go/no-go)

Objective: reproduce a minimal headless runtime from a pinned DSH version.

Deliverables: `packages/runtime-builder` (or `scripts/build-runtime.mjs`); pinned
version/commit; dependency pruning or official npm closure; SBOM; LICENSE/NOTICE;
SHA-256; `runtimes/manifest.json` entry; CI workflow.

Depends on: Stage 0 contract; upstream DSH source/npm; **not** bridge.

Acceptance:
- clean CI build from a fixed version/commit succeeds twice with identical checksum;
- generated runtime runs `dsh --version` and a headless smoke task;
- SBOM and license notices are present; no secrets in the artifact;
- artifact size and platform matrix are recorded in the manifest;
- builder does not import `src/`; bridge does not import builder;
- rebuild on Windows and Linux (at least one x64 platform each).

Go/no-go: if the artifact cannot run on Windows + Linux, or uncompressed size is
above the agreed budget (record first; target <= 250 MB per platform), stop custom
building and ship the npx path plus mirrored official tarballs instead.

Measured outcome (2026-11-29): the builder mechanism works (dry-run, staging,
checksum, SBOM, typed failures), but the official closure is 1,145.87 MB raw and
569.60 MB after an honest headless prune on win-x64. **NO-GO for a prebuilt
artifact under the 250 MB gate.** Keep npx as the default; the builder remains a
dev/measurement tool. See [`docs/runtime-builder-spike.md`](docs/runtime-builder-spike.md)
and [`docs/runtime-builder-metrics.md`](docs/runtime-builder-metrics.md).

### Stage 3 - Prebuilt artifacts ② (3-5 days)

Objective: offline/restricted users install a verified runtime without npm.

Deliverables: release workflow matrix; `runtimes/manifest.json` entries; bridge
`runtime install|verify`; cache under `DSH_HEADLESS_RUNTIME_DIR`; checksum gate.

Depends on: Stage 2 output. **Not** required for default execution.

Acceptance:
- checksum mismatch aborts install with a typed error;
- installed runtime executes with network disabled;
- bridge falls back to npx/local when no artifact exists;
- at least win-x64 and linux-x64 artifacts (macOS if builder passes);
- install time and size recorded; no change to plugin manifests;
- removal of the cache leaves the bridge functional via other backends.

Gate: if only one platform is viable, publish it as optional and keep npx as the
general path; Stage 4/6 must not be blocked.

Decision (2026-11-29): **closed**. Stage 2 measured the official closure at
1,145.87 MB raw / 569.60 MB pruned, 2.3-4.6x the budget. Ship npx plus a mirrored,
checksummed official wrapper tarball instead; do not start custom artifacts without
new evidence or an explicit budget revision (~600 MiB/platform).

### Stage 4 - Integrations and distribution (1-2 days; baseline exists)

Objective: every plugin ecosystem keeps a valid, version-consistent face.

Deliverables: generated `integrations/*`, root marketplaces, `llms.txt`, skill,
`integrations:check`, `claude plugin validate`, npm pack verification.

Depends on: package metadata and skill source only; runs in parallel with Stage 2/3.

Acceptance:
- `npm test`, `integrations:check`, `claude plugin validate . --strict` pass;
- `npm pack` contains the faces and the runtime manifest but no runtime blobs;
- install from the tarball and run `dsh-headless runtime status`;
- adding a new ecosystem requires only one builder branch + checker assertions.

Status: implemented in 0.2.0; keep as a regression gate.

### Stage 5 - Hardening (2-3 days)

Objective: reliability, security, cross-platform confidence.

Deliverables: CI matrix (Windows/Linux, Node 22/24; macOS if runners allow); proxy
tests; license/SBOM gate; dependency/size budget; error taxonomy; security review.

Depends on: Stages 1-4.

Acceptance:
- all tests pass on both OSes and both Node lines;
- bridge direct dependencies <= 2; pack size <= 250 KB; startup overhead record;
- no telemetry; ledger default contains no task text; artifact checksums verified;
- proxy behavior documented and tested where DSH honors env variables;
- license notices present for any vendored DSH code;
- no high-severity `npm audit` findings in the bridge dependency tree.

### Stage 6 - Release (1 day)

Objective: publish a reproducible 0.2.x release.

Deliverables: npm publish, GitHub release, runtime manifest release assets,
registry listings, post-publish smoke.

Depends on: Stage 5; Stage 3 artifacts optional.

Acceptance:
- `npm view` shows the expected version, description, keywords;
- a clean machine can install via Codex/Claude plugin and run `dsh_runtime status`;
- a local-DSH machine and an npx-only machine both execute a smoke task;
- post-publish checklist in `PUBLISHING.md` is complete.

### Deferred - Embedded executor ③

Objective: a non-DSH fallback only if users cannot run DSH and the remote option is
not acceptable.

Entry criteria: Stage 1 contracts stable; at least two concrete user requests;
explicit opt-in flag; separate optional package; no LangChain/LangGraph in v1.

Exit criteria if built: same `RuntimeBackend` contract; clearly labelled "not DSH";
no claims of DSH compatibility; benchmark vs DSH; no silent fallback.

Not on the critical path.

## 5. Dependency audit

| Edge | Why it is safe | Failure containment |
|---|---|---|
| bridge -> contracts | contracts are data/schemas | schema version error before run |
| bridge -> runtime adapter | adapter returns a command descriptor | typed missing-runtime error |
| adapter -> npx | official npm package, pinned | fallback disabled or clear error |
| adapter -> prebuilt manifest | read-only data | missing/invalid entry -> fallback |
| builder -> upstream DSH | upstream is source of truth | builder failure blocks ② only |
| prebuilt -> builder | artifact is immutable input | release can be withheld |
| ledger -> contracts | additive schema | malformed rows skipped |
| transcript -> contracts | event normalization | render failure is local |
| integrations -> package metadata | generated JSON | version check fails CI |
| embedded -> contracts | same backend port | opt-in only |

No cycles. The two directions that could create one are explicitly forbidden:
the bridge never imports the builder, and the builder never imports the bridge.
Version drift is caught by `integrations:check`, `runtime:check`, and manifest
version equality tests.

## 6. Confirmed execution order

```
Critical path:  0 -> 1 -> 2 -> 3 (optional) -> 5 -> 6
Parallel lane:  0 -> 1 -> 4 (continuous regression)
Deferred:       7 (embedded) only after explicit demand
```

- Start with Stage 0; do not start ② before contracts are frozen.
- Stage 1 is already the 0.2.0 baseline; formalize it.
- Stage 2 is a spike with a hard go/no-go; if it fails, proceed to Stage 5/6 with
  npx-only and leave ② optional.
- Stage 3 never blocks release.
- Stage 4 stays continuous after every version bump.
- Stage 6 requires Stage 5 green; ② artifacts may be released separately.

## 7. Global acceptance scorecard

| Area | Metric | Target |
|---|---|---|
| Correctness | `npm test` | 100% pass |
| Contracts | schema/version checks | 0 mismatches |
| Plugin faces | `claude plugin validate`, `integrations:check` | pass |
| Bridge weight | unpacked package size | <= 250 KB |
| Bridge deps | direct runtime dependencies | <= 2 |
| Runtime bootstrap | first run on 10 Mbps | <= 10 min |
| Runtime cached | execute overhead | <= 15 s |
| Local DSH | execute overhead | <= 5 s |
| Cross-platform | CI OS | Windows + Linux (macOS best effort) |
| Security | secret in ledger/artifacts | none |
| Privacy | task text in ledger by default | none |
| License | notices for vendored runtime | present |
| Offline | prebuilt execution | works with network disabled |

## 8. Non-goals

- Reimplementing DSH inside the bridge.
- Making a DSH plugin/bundle for the headless path.
- Bundling the full DSH desktop app.
- LangChain/LangGraph in the default dependency tree.
- Silent fallback to a lookalike runtime.
