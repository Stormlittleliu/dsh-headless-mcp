# runtime-builder (Stage 2 ① spike)

A throwaway-quality but runnable prototype that answers one question:

> can we take **one exact official DSH version** and stage a headless runtime we
> control — reproducibly, with a checksum, without arbitrary install scripts?

It is **not** a release tool and it is **not** wired into `npm test`, CI, or the
bridge. It writes only inside `--out`; it never touches `runtimes/manifest.json`
and never imports `src/` (see `EXECUTION-PLAN.md` §2: the builder must not depend
on the bridge).

Measured spike results, sizes and the go/no-go live in
[`../../docs/runtime-builder-spike.md`](../../docs/runtime-builder-spike.md) and
[`../../docs/runtime-builder-metrics.md`](../../docs/runtime-builder-metrics.md).

## Usage

```bash
# 1. Inspect the plan offline. No network, no writes.
node packages/runtime-builder/build.mjs --dry-run

# 2. Stage the pinned closure, prove it boots, hash it, emit the manifest entry.
node packages/runtime-builder/build.mjs --out %TEMP%\dsh-runtime --smoke all

# 3. Stage, verify the registry pin first (network), and drop packages the
#    headless profile does not reference.
node packages/runtime-builder/build.mjs --out %TEMP%\dsh-runtime \
  --check-registry --prune headless --smoke all

# 4. Re-run only scan/smoke/hash over an install you already have.
node packages/runtime-builder/build.mjs --reuse %TEMP%\dsh-stage --out %TEMP%\dsh-entry

# 5. Record (or enforce) the Stage 2 size gate.
node packages/runtime-builder/build.mjs --out %TEMP%\dsh-runtime --fail-on-budget
```

Exit codes: `0` ok, `1` unexpected, `2` typed build failure (`BAD_ARGS`,
`UNSUPPORTED_NODE`, `UNSUPPORTED_PLATFORM`, `PIN_MISMATCH`, `INSTALL_FAILED`,
`NATIVE_BUILD_REQUIRED`, `SMOKE_VERSION_FAILED`, `SMOKE_PROFILE_FAILED`,
`ARTIFACT_INVALID`, `BUDGET_EXCEEDED`).

## What it does, in order

1. **Assert environment** — Node must satisfy the pinned `engines.node`
   (`>=24.9.0`) and the platform must be in the supported set. Both are hard
   failures: a runtime staged on the wrong Node is untested, not "best effort".
2. **Verify the pin** (`--check-registry`) — `npm view` must still report the
   pinned `version`, `license`, `engines.node`, `dist.shasum`, `dist.integrity`
   and `dist.fileCount`. Any drift is `PIN_MISMATCH`.
3. **Stage** — write a one-dependency `package.json`, resolve a lockfile with
   `npm install --package-lock-only --ignore-scripts`, then install it with
   `npm ci --ignore-scripts`. `--ignore-scripts` is deliberate and measured:
   every native dependency in the closure ships a prebuilt binary for this
   platform, so no install script needs to run.
4. **Prune** (`--prune headless`) — move packages that the
   `dsh --profile headless --dump-config` plugin list never references out of
   `node_modules` (into `.runtime-builder-pruned/`). Measured: 1145 → 570 MiB
   with the headless smoke still green.
5. **Native scan** — walks the tree, hashes every file, and refuses to proceed
   (`NATIVE_BUILD_REQUIRED`) if any package ships a `binding.gyp` without a
   prebuilt `.node`. Native binaries are recorded, not blocked: they make the
   artifact platform-specific, which the manifest entry states.
6. **Smoke** — `dsh --version` must print the pinned version; `--smoke all` also
   runs `dsh --profile headless --dump-config` in a throwaway `DSH_HOME` and
   records how many plugins composed. No API key is required for either.
7. **Hash** — SHA-256 over sorted `relpath\0size\0mode\0sha256(file)` lines, so
   the checksum is a property of content, not of tar mtimes.
8. **Evidence** — writes `runtime-manifest-entry.json`, `sbom.cdx.json`
   (`npm sbom`, CycloneDX 1.5), `THIRD_PARTY_NOTICES/` + `licenses.json`, and
   `build-report.json` with per-phase timings.

## Output layout

```
<out>/
  runtime/                     staged node_modules closure (the artifact payload)
  runtime-manifest-entry.json  schema dsh-headless-mcp/runtime-artifact/v1
  build-report.json            timings, warnings, lockfile hash, budget
  sbom.cdx.json                CycloneDX 1.5
  licenses.json                package -> license file index
  THIRD_PARTY_NOTICES/         copied LICENSE/NOTICE/COPYING files
```

`runtime-manifest-entry.json` is deliberately **not** in the shape
`runtimes/manifest.json` expects yet: it is the spike's evidence record, and a
later promotion step (out of scope here) maps it into the frozen contract.

## Why `--ignore-scripts`

The closure contains packages with `binding.gyp` (`node-pty`, `sharp`) and
several prebuilt native packages. On this platform all 16 `.node` binaries were
present after `npm ci --ignore-scripts`, and both the version smoke and a full
headless task run passed. Skipping install scripts therefore removes the largest
supply-chain surface without changing behaviour. If a future DSH version starts
needing a compile step, the native scan reports it and this builder stops.

## Known limits (spike)

- **Windows x64 only in practice.** The artifact is inherently per-platform
  because optional native packages resolve per OS/arch; Linux was not exercised.
- **Reproducibility is unproven across install methods.** Two installs from the
  same lockfile produced different tree hashes (`npm install` vs
  `npm ci --ignore-scripts`). Same-method determinism still needs two `npm ci`
  runs compared in CI before any checksum is trusted.
- **Prune list is version-specific.** It is derived from the 101 plugin names in
  the headless profile of `0.2.2-rc.5`; re-derive it on every DSH bump.
- **Budget.** The official closure cannot meet the 250 MiB Stage 2 gate; see the
  spike report for measured numbers and the recommendation.
