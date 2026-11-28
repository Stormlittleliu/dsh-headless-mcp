# Stage 2 / ② spike outcome: no prebuilt runtime under the 250 MB gate

Status: complete, 2026-11-29. Inputs:
[`runtime-builder-metrics.md`](runtime-builder-metrics.md) (measurement half) and
[`packages/runtime-builder/`](../packages/runtime-builder/) (prototype builder).
Environment: Windows 10 x64, Node 24.15.0, npm 11.12.1; pinned
`@deepseek-ai/dsh@0.2.2-rc.5` (MIT, engines `>=24.9.0`).

## Evidence

| Metric | Measured |
|---|---|
| Official wrapper tarball | 2,201,324 B / 536 files / 5.94 MiB unpacked |
| Raw installed closure | **1,145.87 MiB** / 672 packages / 95,387 files |
| Best honest prune (`--prune headless`, 108 unreferenced packages) | **569.60 MiB** (-50%), headless smoke still green |
| Native binaries | 16 `.node`; `sharp` + `node-pty` ship prebuilt per platform; no install scripts required |
| `dsh --version` smoke | 0.16-0.23 s |
| Headless profile smoke | 0.18 s dump-config / 101 plugins; 10.65 s one-shot task with a local stub provider |
| CycloneDX SBOM | 599 components |
| Reprovision cost | `npm ci --ignore-scripts` 59.4 s warm; cold `npm install` 157-173 s |
| `npm exec` cache | 1,145.87 MiB, not a checksummable artifact path |

## Decision

- **NO-GO for custom-built ② artifacts under the current 250 MB/platform budget.**
  The official closure is 4.6x over budget; the measured honest prune is 2.3x.
  Reaching 250 MB would require deleting shipped TypeScript source and product
  packages, which is fragile and not a runtime we can own.
- **GO for the builder mechanism as a reproducible measurement tool** if the budget
  is ever revised to about 600 MiB/platform. It stages, hashes, scans natives,
  emits SBOM/notices, and fails with typed errors.
- **Default remains the npx path** (local DSH if present, otherwise
  `@deepseek-ai/dsh@0.2.2-rc.5`), plus a mirrored official wrapper tarball if a
  verified entry point is needed. `runtimes/manifest.json` stays `prebuilt: []`.
- **Stage 3 (prebuilt artifacts) is closed for now.** Do not start it without new
  evidence (a pruned build at <=250 MB with the same smoke, or a deliberate budget
  revision).

## Open gaps (not blockers for the decision)

- Linux/macOS not measured; the native packages are platform-specific, so a Linux
  artifact would need its own closure and smoke.
- `npm install` vs `npm ci --ignore-scripts` produced slightly different trees
  (~1.17 MB delta); a real artifact must rebuild twice with the same method and
  compare checksums.
- Prune list is DSH-version-specific; re-derive on every bump.
- 599-component licence roll-up needs review (MPL-2.0/LGPL-inclusive expressions).
- `-rc.5` is a prerelease; pin exact and re-verify on every DSH release.

## What ships instead

- `0.2.0` bridge with local-DSH -> npx bootstrap.
- Contract gate (Stage 0), CLI tests, CI matrix/budget (Stage 5), plugin faces
  (Stage 4).
- Builder prototype kept as a dev tool under `packages/runtime-builder/`; it is
  not in the npm package and not in `npm test`.
