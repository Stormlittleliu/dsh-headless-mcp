# Runtime builder metrics: `@deepseek-ai/dsh@0.2.2-rc.5` (Stage 2 measurement half)

Status: measured 2026-11-29, Windows x64 + Node 24.15.0. Companion to
`EXECUTION-PLAN.md` Stage 2, `RUNTIME-STRATEGY.md` option ①/②, and
`runtimes/manifest.json`. This document contains measurements only; no repo code
was built or committed.

Scope: pinned official package `@deepseek-ai/dsh@0.2.2-rc.5`, installed into
throw-away temp directories. Nothing was installed into the repo, `bridge/`,
`runtimes/`, or `integrations/`, and no git command was run.

## 1. Environment

| Fact | Value |
|---|---|
| OS | Windows NT 10.0.19045 (Windows 10 22H2), PowerShell 5.1 / 7 |
| CPU arch | AMD64 (x64) |
| Node | v24.15.0 |
| npm | 11.12.1 |
| `DSH_HOME` | `C:\Users\28980\.dsh` (profiles `desktop`, `headless`, `web` present) |
| Temp install dir | `%TEMP%\dsh-metrics-8985ac04` |
| Temp pack dir | `%TEMP%\dsh-pack-3bbe8c9a` |
| Temp smoke work dir | `%TEMP%\dsh-smoke-work-29c85498` |

Versus the bridge baseline (`package.json`: `engines.node >= 22.19.0`), the pinned
DSH package requires Node **>= 24.9.0**, confirming the Stage 1 rule that the DSH
backends must check and report the Node line separately from the bridge.

## 2. npm metadata (registry, `npm view`)

Measured with `npm view "@deepseek-ai/dsh@0.2.2-rc.5" --json` (2.05 s wall).

| Field | Value |
|---|---|
| version | `0.2.2-rc.5` |
| license | `MIT` |
| engines.node | `>=24.9.0` |
| direct (runtime) dependencies | **91** |
| dependencies declared in tarball | `dependencies` only; no `optionalDependencies`, no `peerDependencies` |
| dist.unpackedSize | **6,230,712 B (6.23 MB)** |
| dist.fileCount | **536** |
| dist.tarball | `https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.2.2-rc.5.tgz` |
| dist.shasum (SHA-1) | `b540ae0577939a34c43fdc6bf44f034b2de040e5` |
| dist.integrity (SHA-512) | `sha512-cNbp12tLYLUTXaVli7zwwMjzmmEVCD1PRldg4oKtXM4+lFYckcaliMS2PU/FoThB4iAN/fKOSID0nrtRZU4Gjw==` |
| bin | `{"dsh": "lib/bin.js"}` |
| type | `module` |

The 91 direct dependencies are almost all `@deepseek-ai/dsh-*` plugins at the same
`0.2.2-rc.5` version (base, headless, web-app, desktop-facing UI, office, CUA,
voice, forge, experimental bundles, `@deepseek-ai/cordis*`, plus `js-yaml`,
`commander`, `node-addon-require-builtin`). The dependency graph is the whole
product surface, not a headless subset; this is the root cause of the footprint
measured below.

## 3. Installed footprint (temp `npm install`)

Command (empty temp dir, no repo write):

```powershell
$tmp = "$env:TEMP\dsh-metrics-8985ac04"
npm install "@deepseek-ai/dsh@0.2.2-rc.5" --prefix $tmp --no-audit --no-fund --loglevel=error
```

Result: **exit 0, 672 packages added, 157.73 s** (cold registry+cache install;
npm reported `added 672 packages in 3m`). The install left `node_modules`,
`package-lock.json` and a 66-byte `package.json` in the temp dir.

Footer measurement (recursive `Get-ChildItem -File`, 6.74 s scan):

| Metric | Value |
|---|---|
| Installed bytes | **1,201,536,372 B = 1,145.87 MB** |
| Files | **95,387** |
| Directories | 6,626 |
| Top-level `node_modules` entries | 202 (scoped names count once) |
| `package-lock.json` `node_modules/*` entries | 743 |
| `package.json` records found | 675 (592 unique package names) |
| Nested `node_modules` dirs | 77 (npm dedupe misses) |

Largest subtree contributors:

| Package / scope | MB | Files | Share |
|---|---|---|---|
| `@deepseek-ai/*` (all DSH plugin packages) | 911.7 | 74,665 | 79.6% |
| `@img/*` (sharp/libvips) | 27.9 | 21 | 2.4% |
| `node-pty` (all-platform prebuilds) | 26.8 | 51 | 2.3% |
| `openai` | 23.0 | 4,107 | 2.0% |
| `sherpa-onnx-win-x64` (voice) | 22.4 | 8 | 2.0% |
| `@opentelemetry/*` | 16.3 | 3,310 | 1.4% |
| `@google/*` | 12.9 | 25 | 1.1% |
| `@anthropic-ai/*` | 9.1 | 1,753 | 0.8% |
| `web-streams-polyfill` | 8.6 | 43 | 0.8% |
| `@modelcontextprotocol/*` | 7.8 | 106 | 0.7% |

Inside `@deepseek-ai/*`, two office packages dominate the closure:

| Package | MB | Files |
|---|---|---|
| `@deepseek-ai/libreoffice-kit-win32-x64` | 189.7 | 799 |
| `@deepseek-ai/libreoffice-kit-wasm` | 145.3 | 50 |
| `dsh-experimental-inspector` | 24.0 | 1,410 |
| `dsh-client-ui-sidebar-documentpreview` | 22.4 | 353 |
| `dsh-web-frontend` | 20.1 | 161 |

So **~335 MB (29%) of the closure is LibreOffice**, and web/desktop/UI packages,
CUA/inspector, and voice account for most of the rest. A headless-only runtime is
not what the official package installs.

## 4. Native and platform-specific modules

`dsoffice.exe` + `libvips` + `onnxruntime` + `ConPTY` dominate the native payload.
`.so`/`.dylib` are absent on this Windows install because npm selected the win32
variants; the packages are declared per-platform.

| Native extension | Count | MB |
|---|---|---|
| `.exe` | 7 | 187.6 |
| `.dll` | 11 | 40.7 |
| `.node` | 16 | 4.2 |
| `.so` | 0 | 0 |
| `.dylib` | 0 | 0 |

Largest native files:

| Path (relative to temp install) | MB |
|---|---|
| `node_modules\@deepseek-ai\libreoffice-kit-win32-x64\bin\dsoffice.exe` | 177.29 |
| `node_modules\@img\sharp-win32-x64\lib\libvips-42.dll` | 18.14 |
| `node_modules\sherpa-onnx-win-x64\onnxruntime.dll` | 16.97 |
| `node_modules\@vscode\ripgrep-win32-x64\bin\rg.exe` | 5.18 |
| `node_modules\sherpa-onnx-win-x64\sherpa-onnx-c-api.dll` | 4.39 |
| `node_modules\node-pty\prebuilds\win32-x64\conpty.node` | 0.28 |
| `node_modules\node-addon-require-builtin-win32-x64-msvc\prebuilt\win32-x64-msvc-napi-v9.node` | 0.33 |
| `node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node` | 0.99 |
| `node_modules\@deepseek-ai\libreoffice-kit\frame-forwarding\prebuilds\win32-x64\frame-forwarding.node` | 0.21 |

Platform-bound package resolution (what npm installed on win-x64):

- Platform-tagged, installed only for this OS/arch: `@deepseek-ai/libreoffice-kit-win32-x64`,
  `@img/sharp-win32-x64`, `@koromix/koffi-win32-x64`,
  `@vscode/ripgrep-win32-x64`, `node-addon-require-builtin-win32-x64-msvc`,
  `sherpa-onnx-win-x64`.
- Ships **all** platform prebuilds regardless of OS: `node-pty` (`prebuilds/darwin-{arm64,x64}`,
  `linux-{arm64,x64}`, `win32-{arm64,x64}` plus `third_party/conpty`), and
  `@deepseek-ai/libreoffice-kit` `frame-forwarding/prebuilds/{darwin-arm64,darwin-x64,win32-arm64,win32-x64}`.
- `node-addon-require-builtin` + `node-addon-native-custom-loader` are the
  NAPI/require-builtin layers that reach native code (the specific binary is the
  `win32-x64-msvc` package above).

Consequence: the installed closure is **not portable between OS/arch**. A win-x64
archive contains `dsoffice.exe`, `*.dll`, `conpty.exe`/`conpty.dll`; a linux-x64
archive must be produced by a separate `npm install` on linux-x64 and will contain
`*.so` instead. Every prebuilt artifact needs its own `platform` + `sha256`
manifest entry, exactly as `runtimes/manifest.json` already anticipates
(`prebuilt: []` today).

## 5. Runtime verification (from the temp install)

Both commands used the temp install's `bin` entry, not a repo install.

### 5.1 `dsh --version`

```powershell
node <tmp>\node_modules\@deepseek-ai\dsh\lib\bin.js --version
# exit 0, 0.23 s, stdout: 0.2.2-rc.5
```

### 5.2 Minimal headless smoke (`--profile headless`)

The `DEEPSEEK_API_KEY` was read from `$DSH_HOME/.credentials.yaml` (`refs.DEEPSEEK_API_KEY`)
into the process environment; the value is deliberately not reproduced here.

```powershell
$env:DEEPSEEK_API_KEY = <value from $DSH_HOME\.credentials.yaml refs>
node <tmp>\node_modules\@deepseek-ai\dsh\lib\bin.js --profile headless `
  "Reply with exactly the two characters: OK. Do not use tools."
# exit 0, 10.65 s
# stderr: [llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)
# stdout: OK
```

| Step | Wall time | Result |
|---|---|---|
| `dsh --version` | 0.23 s | `0.2.2-rc.5`, exit 0 |
| `--profile headless` one-shot smoke | **10.65 s** | `OK`, exit 0, 1 model-listing network call |

Notes and residual risks from this smoke:

- The smoke required the pre-existing `$DSH_HOME/profiles/headless` profile
  (`package.json` with bundles `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-headless`,
  empty `cordis.yml`/`cordis.patch.yml`, no profile `node_modules`). On a clean
  machine a prebuilt runtime must create that profile (e.g. `--from-default-profile headless`)
  or ship the template; that path was **not** exercised.
- The model listing hit `api.deepseek.com` once at boot; offline execution of the
  same smoke was **not** tested (Stage 3 requirement).
- Smoke time is within the Stage 1 metric "cached runtime execution <= 15 s". The
  cold provisioning cost is the 157.73 s install measured in §3, well inside the
  10-minute bootstrap budget on this link, but at ~1.1 GB.

## 6. Artifact layout comparison

Three layouts were measured for the same pinned version.

| Layout | Location | Size | Files | Notes |
|---|---|---|---|---|
| A. Temp `npm install` staging | `%TEMP%\dsh-metrics-8985ac04` | **1,145.87 MB** | **95,387** | flat closure `node_modules/` + lockfile; relocatable by copy; checksummable per-file or as one archive |
| B. `npm exec` cache | `...\npm-cache\_npx\63d4cff42d507497` | **1,145.87 MB** | **95,387** | same closure, 69 bytes larger (per-exec `package.json`/`package-lock.json`), hash-named dir |
| C. `npm pack` tarball | `deepseek-ai-dsh-0.2.2-rc.5.tgz` | **2,201,324 B (2.10 MiB)** | 536 entries | wrapper package only — **none** of the 672-package closure |
| D. npm content cache (`_cacache`) | `...\npm-cache\_cacache` | 1,113.06 MB | 5,730 | shared tarball cache (all projects), ≈ the closure's compressed payload |

Key finding: A and B are the **same closure** — file counts match exactly
(95,387) and byte totals differ by 69 bytes. `npm exec` does not save space; it
just caches the identical install under a different root. `npm pack` (C) is only
the 6.23 MB wrapper with docs/source/types; the 91 dependency edges are resolved
and downloaded at install time, so a "mirrored official tarball" is a 2.1 MiB
artifact that still costs ~1.1 GB of network/disk on first run.

What can be zipped/checksummed:

- The staged closure (A) is a single self-contained directory; wrapping it in one
  archive gives a single SHA-256 for the artifact (plus a per-file manifest for
  audit). Because npm selects platform packages, that archive is platform-specific
  (win-x64 today; linux-x64/macOS need their own installs).
- `dist.shasum`/`dist.integrity` from the registry already pin the wrapper tarball;
  per-file integrity for the closure is available in `package-lock.json`
  (`integrity` per package) and should be used for the SBOM/checksum gate rather
  than trusting a cache.
- Do **not** treat the `_npx` cache (B) as a redistribution artifact: it is
  evictable, hash-named, and npm-internal.
- Determinism risk: `npm install` is deterministic for exact pinned versions but
  the closure mixes exact `0.2.2-rc.5` packages with ranged deps
  (`js-yaml@^4.3.2`, `commander@^15.0.0`, `@deepseek-ai/cordis@~4.1.0`,
  `node-addon-require-builtin@^0.1.9`, `@deepseek-ai/schemastery@~3.19.0`), so the
  lockfile must be committed/regenerated by CI and checksummed to get the Stage 2
  "build twice with identical checksum" property.

## 7. SBOM and license approach

Measured license histogram over 675 `package.json` records in the installed
closure (local scan; `npm ls --all --json` gives the same set):

| License | Packages |
|---|---|
| MIT | 580 |
| Apache-2.0 | 54 |
| BSD-3-Clause | 15 |
| ISC | 12 |
| MPL-2.0 | 3 |
| BSD-2-Clause | 2 |
| (blank/missing field) | 2 |
| BlueOak-1.0.0 | 1 |
| (MIT OR CC0-1.0) | 1 |
| 0BSD | 1 |
| Unlicense | 1 |
| Apache-2.0 AND LGPL-3.0-or-later AND MIT | 1 |
| Apache-2.0 AND LGPL-3.0-or-later | 1 |
| Python-2.0 | 1 |

Recommended collection method (cheap, CI-friendly, no new required dep for the
measurement itself):

1. `npm ls --all --json` (or parse `package-lock.json`) for the precise graph,
   versions, and per-package `integrity`.
2. Per-package `package.json` `license` + `LICENSE*` files collected from the
   staged closure (the scan above took 3.9 s over 95 k files) into a
   `THIRD_PARTY_NOTICES` roll-up.
3. Emit SPDX or CycloneDX (`@cyclonedx/cyclonedx-npm`) keyed on the lockfile, plus
   the artifact SHA-256 in `runtimes/manifest.json`.
4. Fail CI when a package has a missing/unknown license or when the set of
   licenses changes between builds.

Redistribution risks found:

- **Copyleft-adjacent components are in the closure**: 3 MPL-2.0 packages and 2
  packages whose expression includes `LGPL-3.0-or-later` (alongside the ~335 MB
  LibreOffice payload; the office vendor kit carries its own notices). Vendoring
  the closure means shipping their notices/source-offer obligations, not just MIT.
- Two packages report **no `license` field**, so an allowlist gate must treat
  "unknown" as a failure or resolve it manually before redistributing.
- `Python-2.0` and `Unlicense`/`0BSD`/`BlueOak` entries need explicit allowlist
  decisions rather than an implicit "everything is MIT".
- No secrets were observed in the wrapper tarball (contents are docs/source/lib),
  but DSH user state (`$DSH_HOME/profiles`, `.credentials.yaml`, sessions) must
  never be included in a runtime artifact; the prebuilt artifact should be
  produced from a clean `npm install` staging dir only.
- **Do not relicense** the DSH wrapper (MIT) or the BSD-3-Clause
  `@deepseek-ai/dsh-headless` package; keep LICENSE/NOTICE for every vendored
  package as `RUNTIME-STRATEGY.md` requires.

## 8. Go/no-go recommendation

**Official closure as a prebuilt artifact: NO-GO.** Measured uncompressed footprint
on win-x64 is **1,145.87 MB / 95,387 files**, i.e. **4.6x** the Stage 2 budget
("target <= 250 MB per platform", `EXECUTION-PLAN.md` §4). 79.6% of that is the
`@deepseek-ai/*` product surface; ~335 MB is LibreOffice and ~29 MB is voice/office
UI assets that a headless executor does not need. Per-platform archives plus a
1.1 GB download is also a poor provisioning story against the 10-minute bootstrap
target.

**Stage 2 as scoped (spike with pruning) : conditional GO.** The measured facts
support continuing, but only along the path the plan already names as the fallback:

1. **Ship the npx path + mirrored official tarballs now.** `dsh --version` costs
   0.23 s and a full one-shot headless run costs 10.65 s from a staged install, so
   the execution metrics pass. Mirroring the 2.10 MiB wrapper tarball (SHA-256
   `67da5a3c458f46cd278e0eec6ad0e3a44e99fd13087c6f11a1b362268900a52c`,
   shasum `b540ae0577939a34c43fdc6bf44f034b2de040e5`) plus the lockfile gives a
   verifiable, redistributable entry point without re-hosting 1.1 GB.
2. **Only build a custom/pruned artifact if a measured pruned install is
   <= 250 MB and still runs the same smoke.** This measurement did not prune; a
   pruning experiment (exclude `libreoffice-kit-*`, voice, web/desktop UI/CUA
   bundles, keep `dsh-base` + `dsh-headless` + headless tool packages) is the
   missing evidence, and the closure's structure suggests it is plausible but far
   from guaranteed: `@deepseek-ai/*` is 911.7 MB and much of the remainder
   (openai 23 MB, otel 16 MB, anthropic 9 MB, MCP 8 MB, sharp 28 MB) is real
   runtime weight. Record first; decide after.
3. **Windows + Linux must both be measured before any artifact is published.** Only
   win-x64 was measured here; no Linux host was available, so the Stage 2 exit
   criteria ("artifact cannot run on Windows + Linux") are **unverified on Linux**,
   and platform-tagged packages (`libreoffice-kit-win32-x64`, `@vscode/ripgrep-win32-x64`,
   `@img/sharp-win32-x64`, `@koffi/koffi-win32-x64`) prove the artifact is
   platform-specific rather than portable.
4. **Gate the SBOM/notice step in CI before redistributing anything.** The closure
   contains MPL-2.0 and LGPL-inclusive expressions and two unlabeled packages;
   a license/notice roll-up is a hard prerequisite for ②, not a nice-to-have.

If the pruned build also exceeds the 250 MB budget, take the plan's own fallback
and stop custom building: ship npx + mirrored official tarballs, keep
`runtimes/manifest.json` `prebuilt: []`, and record the size finding so Stage 3
does not re-open it without new evidence.

### Acceptance mapping (Stage 2, this measurement half)

| Criterion | Status |
|---|---|
| Clean install from fixed version succeeds | ✅ temp install, exit 0, 157.73 s |
| `dsh --version` from generated runtime | ✅ exit 0, 0.23 s |
| Headless smoke from generated runtime | ✅ exit 0, 10.65 s, `OK` |
| Artifact size recorded | ✅ 1,145.87 MB / 95,387 files (win-x64) |
| Platform matrix recorded | ⚠️ win-x64 only; Linux not measured here |
| SBOM/license notices present | ⚠️ license histogram + method recorded; notices not yet generated |
| Build twice, identical checksum | ⚠️ not attempted (needs lockfile-pinned repeat build); wrapper tarball checksums recorded |
| Rebuild on Windows + Linux | ⚠️ Windows only in this half |

### Reproduce

```powershell
# metadata
npm view "@deepseek-ai/dsh@0.2.2-rc.5" --json

# install + footprint (temp only)
$tmp = Join-Path $env:TEMP ("dsh-metrics-" + [guid]::NewGuid().ToString("N").Substring(0,8))
npm install "@deepseek-ai/dsh@0.2.2-rc.5" --prefix $tmp --no-audit --no-fund
Get-ChildItem $tmp -Recurse -File -Force | Measure-Object Length -Sum

# wrapper tarball + checksums
npm pack "@deepseek-ai/dsh@0.2.2-rc.5" --pack-destination $packdir
Get-FileHash "$packdir\deepseek-ai-dsh-0.2.2-rc.5.tgz" -Algorithm SHA256

# version + smoke (API key from $DSH_HOME/.credentials.yaml refs, never printed)
node "$tmp\node_modules\@deepseek-ai\dsh\lib\bin.js" --version
node "$tmp\node_modules\@deepseek-ai\dsh\lib\bin.js" --profile headless "Reply with exactly the two characters: OK. Do not use tools."
```
