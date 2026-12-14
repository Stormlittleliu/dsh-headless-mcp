# Hardening

Stage 5 of [`EXECUTION-PLAN.md`](../EXECUTION-PLAN.md) keeps the bridge small,
local-only, and cross-platform. This document records what CI enforces, the
current measurements, the security/privacy invariants, and the known gaps.

Related documents: [`SECURITY.md`](../SECURITY.md), [`PRIVACY.md`](../PRIVACY.md),
[`RUNTIME-STRATEGY.md`](../RUNTIME-STRATEGY.md).

## How to run the gate locally

```sh
node scripts/check-budget.mjs
```

The script is stdlib-only, uses no network, writes no files, and exits non-zero
on the first failing invariant (it reports every failure, not just the first).
It needs `npm` on `PATH` only to measure the package file set with
`npm pack --dry-run --json`; no `node_modules` install is required for the
measurement itself.

## CI matrix

[`../.github/workflows/ci.yml`](../.github/workflows/ci.yml) has two jobs:

| Job | Runner | Node | Purpose |
|---|---|---|---|
| `test` | `ubuntu-latest`, `windows-latest`, `macos-latest` | `22.x`, `24.x` | Full test matrix (6 cells) |
| `budget` | `ubuntu-latest` | `24.x` | Dependency/size/blob/telemetry/secret gate |

Every `test` cell runs the same regression commands, in order:

1. `npm ci`
2. `chmod +x test/fixtures/mock-dsh.sh` (Linux/macOS only)
3. `npm run check`
4. `npm run integrations:check`
5. `npm test`
6. `npm run pack:check`

The `budget` job runs `node --check scripts/check-budget.mjs` and then the
budget script itself. The workflow uses `permissions: contents: read`, needs no
secrets, and adds no network dependency beyond `npm ci`. Superseded PR runs are
cancelled by a `concurrency` group.

### Cross-platform mock runtime notes

The test suites inject a mock `dsh` executable via `DSH_CLI` and select the
fixture by platform (`process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh"`):

- **Windows**: the bridge spawns the `.cmd` fixture through `ComSpec`; the
  bridge's own `spawn` wrapper already uses `cmd /d /s /c` on win32.
- **Linux/macOS**: the `.sh` fixture has a POSIX shebang, `.gitattributes`
  forces LF line endings, and the tests (plus the explicit CI step) make it
  executable. `.cmd` stays CRLF for Windows.
- **macOS**: `macos-latest` is arm64, so the matrix also covers a non-x64
  architecture. Nothing in the tests or the bridge is x64-specific.

## What `scripts/check-budget.mjs` enforces

| # | Check | Threshold | On failure |
|---|---|---|---|
| 1 | Direct runtime dependencies | `dependencies` + `optionalDependencies` + `bundledDependencies` <= **2** | exit 1, lists the offending names |
| 2 | Bridge unpacked size | all packed files except the 16 exact accounting-bucket paths <= **250 KiB** (256,000 B) | exit 1, prints bridge bytes and the full unpacked total |
| 3 | Add-on accounting bucket unpacked size | exactly the 16 bucket paths, all required, <= **384 KiB** (393,216 B), additive to the bridge cap | exit 1, names a missing path or prints the add-on bytes |
| 4 | Packed tarball size | <= **250 KiB** (256,000 B) | exit 1, prints measured bytes and KiB |
| 5 | Largest packed file | <= **100 KiB** per file | exit 1, names the file |
| 6 | Runtime blobs | no blob extensions (`.exe`, `.dll`, `.so`, `.dylib`, `.node`, `.wasm`, archives, installers, ...); files under `runtimes/` must be JSON | exit 1, names the packaged path |
| 7 | Telemetry | no known telemetry/analytics hosts, SDK imports, credential env names, or emit-style calls in `src/` and `bin/` (including the add-on code) | exit 1, `path:line` with masked match |
| 8 | Secrets | no literal API keys/tokens/private-key blocks, and no hardcoded credential assignments in `src/` and `bin/` (including the add-on code) | exit 1, `path:line` with masked value |

The accounting bucket is an exact allowlist, one path each:

1. `bin/mcp-execution.mjs`
2. `src/allocation.mjs`
3. `src/batch.mjs`
4. `src/execution-config.mjs`
5. `src/execution-program-worker.mjs`
6. `src/mcp-execution.mjs`
7. `src/ptc.mjs`
8. `src/supervisor.mjs`
9. `docs/execution-preview.md`
10. `bin/dsh-workspace.mjs`
11. `src/workspace-registry.mjs`
12. `src/ptc-advice.mjs`
13. `src/project-tools.mjs`
14. `src/default-supervision.mjs`
15. `src/resource-locks.mjs`
16. `src/scoped-edit.mjs`

The sixteen paths are a size-accounting bucket, not a list of optional runtime
dependencies. Most are opt-in execution/workspace modules, but
`src/default-supervision.mjs` is imported by the default `bin/mcp.mjs` bridge and
itself imports `src/ptc-advice.mjs`, so both are default runtime dependencies.
The bucket only decides which bytes are counted outside the 250 KiB bridge cap.

The script prints the full real `unpackedSize` from npm, the bridge subtotal,
the add-on subtotal, both headrooms, and the packed/largest-file numbers. The
bridge subtotal is the full real unpacked total minus the add-on subtotal, so
bytes outside the sixteen paths cannot escape the 250 KiB cap. The add-on cap
is additive: the package has no separate combined-total cap, so in principle
both caps together allow at most 634 KiB (649,216 B) unpacked. All sixteen
paths must appear in the `npm pack` file set; a missing one is a failure even
when the remaining files are small. The same sixteen paths are required by
`scripts/check-runtime.mjs` in the explicit `package.json` `files` list and on
disk, along with the `dsh-headless-execution` -> `bin/mcp-execution.mjs` and
`dsh-workspace` -> `bin/dsh-workspace.mjs` bin mappings.

The size measurement is exactly the file set `npm publish` would ship. The
script always prints the measured values (dependency count, full/bridge/add-on
unpacked bytes, packed bytes, entry count, largest file, number of scanned
files) before the final `RESULT:` line, so a failure is diagnosable from CI logs
alone. Matched secret values are masked in output and never printed in full.

### Budget provenance

The 250 KiB bridge unpacked budget comes from the EXECUTION-PLAN §7 scorecard
("Bridge weight: unpacked package size <= 250 KB") and the Stage 1 metric
("bridge package unpacked size under 250 KB"). The <= 2 direct-dependency budget
comes from the same scorecard ("Bridge deps: direct runtime dependencies
<= 2"). The 100 KiB per-file cap and the packed-size cap are defensive additions:
they catch an unnamed runtime artifact even when its extension is not in the
blob list.

The 384 KiB add-on budget is an additive accounting allowance for the 0.2.7
`dsh-workspace` workspace/project tooling plus the 0.2.4 execution preview,
extended for the scheduler/publisher/integration modules
(`src/resource-locks.mjs`, `src/scoped-edit.mjs`). It is the previous 352 KiB
allowance (the 288 KiB execution allowance plus an explicit 64 KiB for the five
new modules (`bin/dsh-workspace.mjs`, `src/workspace-registry.mjs`,
`src/ptc-advice.mjs`, `src/project-tools.mjs`, `src/default-supervision.mjs`)
and the additional supervisor code) plus an explicit 32 KiB for those
scheduler/publisher/integration modules: 352 KiB + 32 KiB = 384 KiB (that is,
288 KiB + 64 KiB + 32 KiB = 384 KiB).
Its scope is exactly the sixteen paths above, not a general size increase and
not a replacement for the bridge cap. All sixteen are required, so the
allowance cannot be claimed by shipping only the smallest modules. The packed,
per-file, dependency, blob, telemetry, and secret checks are unchanged and
apply to the whole package and add-on set.

Changing a budget or the add-on allowlist requires updating `BUDGETS` (and
`ADDON_FILES`) in `scripts/check-budget.mjs`, this table, and the EXECUTION-PLAN
scorecard. Lowering a budget is not a breaking change; raising one needs the
same review as adding a dependency.

## Current measurements

Snapshot from a local `npm pack --dry-run --json` run on 0.2.4 (Node 24.x,
Windows x64; rerun the script for live values). This dated snapshot predates the
accounting-bucket expansion from 9 to 16 paths and from 288 KiB to 384 KiB, so
its add-on row is retained only as a baseline. `docs/hardening.md` is
repository-only and is not on the npm `files` list, so this file is not counted
in the measurements.

| Metric | Measured | Budget | Headroom |
|---|---|---|---|
| Direct runtime dependencies | 2 (`@modelcontextprotocol/sdk`, `zod`) | <= 2 | 0 |
| Full unpacked package (reported total) | 529,470 B (517.1 KiB) | no separate total; bridge + add-on caps | n/a |
| Bridge unpacked (all files except the 9 add-on paths in the 0.2.4 snapshot) | 250,908 B (245.0 KiB) | <= 250 KiB | 5,092 B (5.0 KiB) |
| Add-on unpacked (9 exact paths in the 0.2.4 snapshot) | 278,562 B (272.0 KiB) | <= 288 KiB in the snapshot (current gate: 384 KiB) | 16,350 B (16.0 KiB) in the snapshot |
| Packed tarball | 134,878 B (131.7 KiB) | <= 250 KiB | 121,122 B (118.3 KiB) |
| Packed entries | 78 | n/a | n/a |
| Largest packed file | `src/supervisor.mjs`, 67,439 B (65.9 KiB) | <= 100 KiB | 34,961 B (34.1 KiB) |
| Scanned source files | 26 (`src/**`, `bin/**`; add-on code included) | n/a | n/a |
| Telemetry/secret findings | 0 | 0 | n/a |

Notes:

- The package contains the bridge plus the sixteen accounting-bucket files:
  JavaScript, Markdown, JSON schema, SVG assets and `runtimes/manifest.json`. No
  DSH runtime binaries are bundled; the runtime is resolved at execution time
  (local DSH or pinned npx bootstrap).
- Packed/unpacked size can drift by a few hundred bytes between npm versions;
  the `budget` job is pinned to one canonical runner (Linux, Node 24) so the
  gate is stable. Other matrix cells still run `npm run pack:check`.
- `src/supervisor.mjs` is the largest shipped source file; keep new
  documentation and fixtures out of the `files` list in `package.json` unless
  users need them at runtime.

## Security and privacy invariants

Enforced by the budget gate or by existing checks/tests:

| Invariant | Where it is enforced |
|---|---|
| No telemetry or analytics endpoints in shipped source | Gate check 7 (`src/`, `bin/`, including add-on code) |
| No credentials or key literals in shipped source | Gate check 8 (`src/`, `bin/`, including add-on code) |
| No runtime blobs in the npm package | Gate check 6; `runtimes/manifest.json` is data only |
| Direct runtime dependency count stays <= 2 | Gate check 1 |
| Bridge package stays under 250 KiB unpacked, excluding the 16 accounting-bucket paths | Gate check 2 |
| Add-on accounting bucket is exactly 16 required, allowlisted files and stays under 384 KiB | Gate check 3; `scripts/check-runtime.mjs` |
| Whole package packed tarball stays under 250 KiB and no file exceeds 100 KiB | Gate checks 4-5 |
| Task text is not stored in the ledger by default (SHA-256 hash + length only) | `src/ledger.mjs`; `test/core.test.mjs` ("ledger stores task hashes, not task text") |
| Opt-in task previews are redacted (`sk-`, `ghp_` shapes) | `src/ledger.mjs` `taskHash`/preview path; `test/core.test.mjs` |
| `DEEPSEEK_API_KEY` is read from env/credentials and injected only into the spawned child | `src/core.mjs` `readDeepSeekKey` / run env |
| No network listener; local stdio MCP server only | `src/mcp.mjs`/`bin/mcp.mjs` (stdio transport); `SECURITY.md` |
| Runtime manifest is versioned data, checked against the bridge pin | `scripts/check-runtime.mjs`; `test/runtime.test.mjs` |
| Ledger schema is additive and versioned | `docs/ledger-event.schema.json`; `src/ledger.mjs` |
| No high-severity audit findings in the bridge dependency tree | **not** enforced in CI (see Known exceptions) |

Documented but not automatically enforce-able (process controls): the executor
runs with the selected DSH permission preset, so treat `workspace-write` as
real write access and `danger-full-access` as full local access; repository
content is untrusted and may contain prompt injection (`SECURITY.md`).

## Known exceptions and gaps

These are deliberate limits of this stage, not silent failures:

1. **`npm audit` is not in CI.** It requires registry network access, which the
   Stage 5 scope excludes ("no network beyond `npm install`"). The "no
   high-severity audit findings" acceptance item is a release-checklist step
   (`PUBLISHING.md`) and should be run before a publish, not per PR.
2. **The budget job runs once, not per matrix cell.** The packed file set is
   platform-independent and the size numbers are npm-version sensitive, so a
   single canonical runner is more stable than six slightly different numbers.
3. **The telemetry/secret scan is heuristic.** It catches known hosts, SDK
   imports, token shapes and hardcoded credential assignments; it is not a
   proof of absence and does not replace review. It scans the working tree
   `src/` and `bin/` only, including the add-on code shipped from those trees:
   no git history, no runtime artifacts (owned by the Stage 2/3 builder), no
   dependency tree. A deliberately obfuscated secret could still pass.
4. **CI does not run the real DSH CLI or an npx bootstrap.** Doing so would
   need network and a pinned upstream install; the matrix uses the mock runtime
   so failures are attributable to the bridge. The manual npx smoke test stays
   in the Stage 1/6 checklist.
5. **macOS is best effort.** The matrix includes `macos-latest` (arm64), but the
   support contract remains Windows + Linux (EXECUTION-PLAN §7).
6. **Actions are pinned by major tag (`@v4`), not by commit SHA.** SHA pinning
   is stronger supply-chain hygiene; it is left as a follow-up because it makes
   routine action updates manual.
7. **Proxy behavior is not yet tested.** The Stage 5 deliverable mentions proxy
   tests "where DSH honors env variables"; there are no proxy-specific tests in
   this change. It is a follow-up gate, not a claim of coverage.
8. **Startup overhead is recorded manually, not in CI.** Timing gates in CI are
   too noisy to be blocking; the scorecard numbers are measured during release
   smoke tests.
9. **`src/runtime.mjs` contains one development-machine candidate path** in
   `findLocalDsh` (`E:\dsh\...`). It is existence-checked and harmless on other
   machines, but it is a portability cleanup candidate for a later pass.
10. **`scripts/check-budget.mjs` is not shipped** (`scripts/` is not in
    `package.json` "files"). It is a development gate only.

## Triage when the gate fails

- **Dependency count**: remove the dependency, make it an optional/prebuilt
  runtime instead of a bridge dependency, or (last resort) revise the budget
  through the review in "Budget provenance".
- **Bridge unpacked size**: inspect the failing non-add-on files with
  `npm pack --dry-run --json`; trim generated docs, move dev-only material out
  of `files`, or delete stale assets. Do not raise the budget to hide drift.
- **Add-on unpacked size**: the sixteen accounting-bucket paths are fixed and all are required;
  reduce the add-on code/docs or revisit the 384 KiB allowance through the
  review in "Budget provenance". Removing a required path is not a size fix:
  the gate fails when any of the sixteen is missing.
- **Packed size**: the whole package tarball, including the add-ons, must stay
  at or below 250 KiB. Trim files rather than raising the cap.
- **Runtime blob**: find the packaged path, remove it from `package.json`
  "files" and from the tree, and let the runtime adapter fetch/verify artifacts
  at install time (checksums live in `runtimes/manifest.json`).
- **Telemetry/secret finding**: review the `path:line`; if it is a false
  positive, tighten the rule's allowlist rather than deleting the rule, and
  record the exception here.
- **npm pack failure**: the script prints the tail of npm's stderr; reproduce
  with `npm pack --dry-run --json` in the repo root.
