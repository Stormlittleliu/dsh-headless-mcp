# Runtime strategy: self-build, prebuilt, or reimplement?

Context: `dsh-headless-mcp` is a small MCP bridge. The actual agent runtime is
DeepSeek Harness (DSH). Users currently need a `dsh` CLI. This document compares
three ways to provide that runtime and recommends a layered design.

Status: 0.2.0 implements the npx bootstrap path below. Stage 2 (2026-11-29) built
and measured the ① mechanism: the official closure is 1,145.87 MB raw / 569.60 MB
pruned, so custom prebuilt artifacts are NO-GO under the 250 MB gate. npx plus a
mirrored official wrapper tarball remains the default; ③ stays deferred.

## Options

### ① Self-build from the pinned DSH version

A builder script resolves an exact DSH version/commit, installs or builds the
required packages, emits a minimal headless runtime, and records an SBOM,
checksums, and the license notices.

- Pros: reproducible; exact version; can prune plugins; no reliance on npm at
  runtime; fits "everything is a plugin" upstream.
- Cons: build toolchain (pnpm/Node, monorepo) and CI cost; DSH package graph is
  large; native/platform-specific modules may appear; must track upstream releases.
- Best for: CI, offline/enterprise users, and producing ②.

### ② Prebuilt runtime artifact

The output of ① checked into GitHub Releases (not git, not npm): a versioned
`dsh-runtime-<dsh-version>-<os>-<arch>` archive with checksums.

- Pros: users download once, no build toolchain; works offline; exact known-good
  combination.
- Cons: large artifacts; per-platform matrix; supply-chain and redistribution
  obligations (DSH is MIT, keep LICENSE/NOTICE); users must trust the builder.
- Best for: environments that cannot `npm install` at runtime.

### ③ Independent minimal DSH-session reimplementation

A small agent loop that talks to the DeepSeek API, exposes file/shell tools, keeps
JSONL sessions, and mimics DSH's headless session semantics. LangChain/LangGraph
is one possible implementation.

- Pros: no DSH runtime; smallest download; can be pure Node/TypeScript; easy to
  embed in other hosts.
- Cons: it is **not DSH**. It loses DSH tools, skills, permissions/sandbox,
  plugin composition, compaction, plan mode, and upstream behavior. Reimplementing
  those faithfully is a large program with a security surface. LangChain/LangGraph
  add a dependency tree and (for the Python version) a second runtime, which
  conflicts with "minimal dependencies, lightweight, cross-platform".
- Best for: an explicit fallback for users who cannot run DSH; not for the default
  product, and not a replacement for DSH compatibility testing.

## Recommendation

Keep the bridge small, and treat the runtime as a pluggable backend:

```
MCP client
   │
   ▼
dsh-headless-mcp (MCP + plan + ledger + transcript; no DSH dependency)
   │ backend resolution
   ├─ 1. DSH_CLI / local `dsh`                     (preferred)
   ├─ 2. cached prebuilt runtime (②, explicit install)
   ├─ 3. npx @deepseek-ai/dsh@<pinned version>     (auto-bootstrap)
   └─ 4. embedded executor (③, explicit --backend embedded; not DSH)
```

Default order: local DSH → npx bootstrap. Prebuilt ② is an explicit offline
install, not a silent download. Embedded ③ is opt-in and labelled "not DSH".

This gives three adoption tiers without forcing one runtime on everyone:

| User situation | Backend |
|---|---|
| Already has DSH | local `dsh` |
| Wants zero manual install, online | npx bootstrap (official npm CLI) |
| Offline / restricted network | prebuilt artifact |
| Cannot run DSH (Node/OS restriction) | embedded fallback (feature subset) |
| Remote/zero-install | remote executor service (separate transport) |

## Repo layout

```
packages/
  dsh-headless-mcp/        # the small bridge (current package)
  runtime-builder/         # ① dev tool: pin, build, SBOM, checksums
  embedded-executor/       # ③ optional; Node stdlib; no LangChain
runtimes/
  manifest.json            # dsh version -> artifacts, checksums, platforms
.github/workflows/
  ci.yml
  build-runtime.yml        # matrix: os × arch × pinned DSH version
docs/
  runtime-strategy.md      # this file
```

- ① is dev-only and never a runtime dependency of the bridge.
- ② lives in GitHub Releases; `runtimes/manifest.json` points to checksums.
- ③ is an optional package, not installed by default; never silently selected.

## Dependency and resource rules

- Bridge: MCP SDK + zod only. No DSH imports; only spawn the CLI.
- DSH runtime: out-of-process. npx path downloads official packages; prebuilt path
  is a release archive. Do not bundle DSH into the npm package.
- Embedded: Node standard library + `fetch`; no LangChain/LangGraph in v1. Add a
  framework only if a concrete graph/state requirement cannot be met in <1k LOC.
- Cross-platform: bridge is pure JS; CI on Windows/Linux/macOS. DSH npx package is
  Node-only; prebuilt artifacts are per-OS/arch if any native module is involved.
- Node: bridge can stay on Node >=22.19; `@deepseek-ai/dsh` currently requires
  >=24.9, so the DSH backends must check and report that. Embedded can run on the
  bridge's minimum.
- Avoid native modules in the bridge (no PTY, no image/voice libs). Shell work goes
  through the OS command or DSH.

## Licensing and supply chain

- DSH is MIT; `@deepseek-ai/dsh-headless` is BSD-3-Clause. If ② vendors either,
  preserve LICENSE/NOTICE files and publish an SBOM; do not relicense.
- Pin exact versions and checksums. Never auto-download an unpinned artifact.
- Provide `runtime verify` (SHA-256) and a manifest signed/reviewed by CI.
- Keep third-party attribution in `THIRD_PARTY_NOTICES`.

## Roadmap

1. **0.1** — bridge + local DSH + npx auto-bootstrap when local is absent.
2. **0.2** — ① builder and ② runtime manifest/release artifacts for one pinned DSH
   version; `dsh-headless runtime install/verify`.
3. **0.3** — ③ optional embedded backend, feature subset, explicit opt-in; compare
   it with DSH in tests.
4. **Later** — remote executor transport (HTTP + auth + workspace allowlist) for
   true zero-install clients.

## Decision on LangGraph

Do not use LangChain/LangGraph for the default implementation. It adds a large
dependency graph, version coupling, and (for Python) a second runtime. If an
embedded graph engine is later required, isolate it in the optional embedded
package and keep the bridge free of it.

## Non-goals

- Reimplementing all of DSH in the bridge.
- Shipping a full DSH desktop app.
- Silently replacing DSH with a lookalike agent.
