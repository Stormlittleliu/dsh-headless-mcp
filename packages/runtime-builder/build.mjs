#!/usr/bin/env node
/**
 * packages/runtime-builder/build.mjs 鈥?Stage 2 鈶?feasibility prototype.
 *
 * Pins one exact official DSH version, stages its npm dependency closure in a
 * directory you own, proves the staged tree can boot the CLI, hashes the tree,
 * and emits a manifest entry + SBOM + license index.
 *
 * Hard rules (see EXECUTION-PLAN.md 搂2):
 *   - This is a dev tool. It must never be imported by the bridge, and it must
 *     never import src/ or mutate the repo's node_modules / package-lock.json.
 *   - It writes ONLY inside --out. It never edits runtimes/manifest.json.
 *   - It fails loudly (non-zero exit, typed code) on engine/platform/pin/native
 *     problems instead of producing a plausible-looking broken artifact.
 *
 * Usage:
 *   node packages/runtime-builder/build.mjs --dry-run
 *   node packages/runtime-builder/build.mjs --out D:\tmp\dsh-runtime --smoke all
 *   node packages/runtime-builder/build.mjs --out D:\tmp\dsh-runtime --prune headless
 *   node packages/runtime-builder/build.mjs --reuse D:\tmp\stage --out D:\tmp\entry
 *
 * No third-party dependencies: Node stdlib only.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BUILDER_VERSION = "0.1.0-spike";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

/**
 * The single pin. This intentionally duplicates src/runtime.mjs's constants
 * instead of importing them: the builder must not depend on bridge code
 * (EXECUTION-PLAN.md 搂2). scripts/check-runtime.mjs is the place to assert the
 * two agree once this is promoted out of the spike.
 */
const PIN = Object.freeze({
  npmPackage: "@deepseek-ai/dsh",
  version: "0.2.2-rc.5",
  license: "MIT",
  nodeEngine: ">=24.9.0",
  directDependencies: 91,
  publishedAt: "2026-11-18T13:17:23.604Z",
  dist: Object.freeze({
    tarball: "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.2.2-rc.5.tgz",
    shasum: "b540ae0577939a34c43fdc6bf44f034b2de040e5",
    integrity:
      "sha512-cNbp12tLYLUTXaVli7zwwMjzmmEVCD1PRldg4oKtXM4+lFYckcaliMS2PU/FoThB4iAN/fKOSID0nrtRZU4Gjw==",
    fileCount: 536,
    unpackedSize: 6230712,
  }),
});

/** Stage 2 gate from EXECUTION-PLAN.md 搂4: <= 250 MB uncompressed per platform. */
const DEFAULT_BUDGET_BYTES = 250 * 1024 * 1024;

/** Platforms this prototype will stage for. Measured on win32-x64 only. */
const SUPPORTED_PLATFORMS = new Set(["win32-x64", "linux-x64", "darwin-x64", "darwin-arm64"]);

/**
 * Packages removed by `--prune headless`. Measured on win32-x64: 1145.06 -> 569.60 MiB
 * (108 packages) while `dsh headless "reply with OK"` still exited 0. This list is
 * derived from the 101 plugin names in `dsh --profile headless --dump-config`;
 * none of these packages are referenced there. Re-derive after every DSH bump.
 */
const HEADLESS_PRUNE_PATTERNS = [
  /^@deepseek-ai\/libreoffice-kit/,
  /^@deepseek-ai\/dsh-office-kit$/,
  /^@deepseek-ai\/dsh-skill-office$/,
  /^@deepseek-ai\/dsh-experimental-/,
  /^@deepseek-ai\/dsh-client-ui-/,
  /^@deepseek-ai\/dsh-client-/,
  /^@deepseek-ai\/dsh-web-frontend$/,
  /^@deepseek-ai\/dsh-cua/,
  /^sherpa-onnx/,
];

const NATIVE_EXTENSIONS = new Set([".node", ".dll", ".dylib", ".so", ".exe", ".wasm"]);
const VOLATILE_TREE_ENTRIES = new Set(["package-lock.json", "node_modules/.package-lock.json"]);

// ---------------------------------------------------------------------------
// errors and logging
// ---------------------------------------------------------------------------

class BuildError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = "BuildError";
    this.code = code;
    this.detail = detail;
  }
}

function log(message) {
  process.stderr.write(`[build] ${message}\n`);
}

function fail(code, message, detail) {
  throw new BuildError(code, message, detail);
}

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------

const USAGE = `runtime-builder (spike ${BUILDER_VERSION}) 鈥?pin, stage, smoke and hash a DSH runtime.

  --dry-run            Print the plan and exit. No network, no writes outside --out.
  --out <dir>          Output directory for the staged runtime + manifest entry.
  --reuse <dir>        Reuse an already-staged install (skip npm); scan/smoke/hash it.
  --smoke <mode>       all (default) | version | profile | none
  --prune <preset>     headless | off (default). Removes packages the headless
                       profile does not reference, then re-runs smoke.
  --budget-mb <n>      Uncompressed size gate in MiB (default 250).
  --fail-on-budget     Exit non-zero when the staged tree exceeds the budget.
  --check-registry     Verify the pin against the registry (network) before staging.
  --json               Emit the report as JSON on stdout.
  --keep               Keep a pre-existing --out directory instead of clearing it.
  -h, --help           This text.
`;

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    out: null,
    reuse: null,
    smoke: "all",
    prune: "off",
    budgetBytes: DEFAULT_BUDGET_BYTES,
    failOnBudget: false,
    checkRegistry: false,
    json: false,
    keep: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) fail("BAD_ARGS", `missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--dry-run": opts.dryRun = true; break;
      case "--out": opts.out = path.resolve(next()); break;
      case "--reuse": opts.reuse = path.resolve(next()); break;
      case "--smoke": {
        const mode = next();
        if (!["all", "version", "profile", "none"].includes(mode)) fail("BAD_ARGS", `bad --smoke ${mode}`);
        opts.smoke = mode;
        break;
      }
      case "--prune": {
        const preset = next();
        if (!["headless", "off"].includes(preset)) fail("BAD_ARGS", `bad --prune ${preset}`);
        opts.prune = preset;
        break;
      }
      case "--budget-mb": opts.budgetBytes = Number(next()) * 1024 * 1024; break;
      case "--fail-on-budget": opts.failOnBudget = true; break;
      case "--check-registry": opts.checkRegistry = true; break;
      case "--json": opts.json = true; break;
      case "--keep": opts.keep = true; break;
      case "-h":
      case "--help": opts.help = true; break;
      default: fail("BAD_ARGS", `unknown argument: ${arg}`);
    }
  }
  if (!opts.help && !opts.dryRun && !opts.out) fail("BAD_ARGS", "--out <dir> is required unless --dry-run is given");
  if (!opts.help && opts.reuse && !opts.out) fail("BAD_ARGS", "--reuse also needs --out (manifest entry destination)");
  return opts;
}

// ---------------------------------------------------------------------------
// process helpers
// ---------------------------------------------------------------------------

function resolveNpmCli() {
  const candidates = [];
  if (process.env.npm_execpath) candidates.push(process.env.npm_execpath);
  candidates.push(path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"));
  candidates.push(path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

function runNpm(args, cwd, timeoutMs = 30 * 60 * 1000) {
  const npmCli = resolveNpmCli();
  const [command, commandArgs] = npmCli
    ? [process.execPath, [npmCli, ...args]]
    : ["npm", args]; // fallback: relies on PATH; npm.cmd on Windows
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    shell: !npmCli && process.platform === "win32",
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_loglevel: "error" },
  });
  if (result.error) fail("NPM_SPAWN_FAILED", `npm failed to spawn: ${result.error.message}`, result);
  return { code: result.status ?? -1, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function runProbe(command, args, cwd, opts = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 180_000,
    shell: false,
    env: { ...process.env, ...(opts.env || {}) },
  });
  return {
    exitCode: result.status ?? -1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    error: result.error ? result.error.message : null,
  };
}

function runTimed(label, fn) {
  const started = process.hrtime.bigint();
  const value = fn();
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  log(`${label}: ${(ms / 1000).toFixed(2)}s`);
  return { value, ms };
}

// ---------------------------------------------------------------------------
// node engine + platform checks
// ---------------------------------------------------------------------------

function parseNodeRequirement(requirement) {
  const match = /^\s*>=\s*(\d+)\.(\d+)\.(\d+)\s*$/.exec(requirement);
  if (!match) fail("BAD_PIN", `unsupported engines.node expression: ${JSON.stringify(requirement)}`);
  return match.slice(1).map(Number);
}

function nodeSupports(requirement, version = process.versions.node) {
  const [needMajor, needMinor, needPatch] = parseNodeRequirement(requirement);
  const [major, minor, patch] = String(version).split(".").map((part) => Number.parseInt(part, 10));
  if (major !== needMajor) return major > needMajor;
  if (minor !== needMinor) return minor > needMinor;
  return patch >= needPatch;
}

function currentPlatform() {
  return `${process.platform}-${process.arch}`;
}

function assertEnvironment(opts) {
  if (!nodeSupports(PIN.nodeEngine)) {
    fail(
      "UNSUPPORTED_NODE",
      `pinned DSH needs Node ${PIN.nodeEngine}, running ${process.versions.node}. The staged runtime would be untested/broken.`,
      { required: PIN.nodeEngine, running: process.versions.node },
    );
  }
  const platform = currentPlatform();
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    fail("UNSUPPORTED_PLATFORM", `platform ${platform} is not in the supported set ${[...SUPPORTED_PLATFORMS].join(", ")}`);
  }
  if (opts.reuse) {
    if (!existsSync(path.join(opts.reuse, "node_modules"))) {
      fail("BAD_REUSE", `--reuse ${opts.reuse} has no node_modules`);
    }
    return platform;
  }
  return platform;
}

async function verifyPinAgainstRegistry() {
  // Metadata-only, read-only. Uses `npm view` so the registry/auth config matches
  // whatever the release job already uses.
  const result = runNpm(["view", `${PIN.npmPackage}@${PIN.version}`, "--json"], REPO_ROOT, 120_000);
  if (result.code !== 0) fail("PIN_LOOKUP_FAILED", `npm view failed: ${result.stderr.slice(-500)}`);
  let meta;
  try {
    meta = JSON.parse(result.stdout);
  } catch {
    fail("PIN_LOOKUP_FAILED", "npm view did not return JSON");
  }
  const problems = [];
  if (meta.version !== PIN.version) problems.push(`version ${meta.version} !== ${PIN.version}`);
  if (meta.license !== PIN.license) problems.push(`license ${meta.license} !== ${PIN.license}`);
  if (meta.engines?.node !== PIN.nodeEngine) problems.push(`engines.node ${meta.engines?.node} !== ${PIN.nodeEngine}`);
  if (meta.dist?.shasum !== PIN.dist.shasum) problems.push(`dist.shasum ${meta.dist?.shasum} !== ${PIN.dist.shasum}`);
  if (meta.dist?.integrity !== PIN.dist.integrity) problems.push("dist.integrity drifted");
  if (meta.dist?.fileCount !== PIN.dist.fileCount) problems.push(`dist.fileCount ${meta.dist?.fileCount} !== ${PIN.dist.fileCount}`);
  if (problems.length) {
    fail("PIN_MISMATCH", `registry no longer matches the pin (supply-chain drift):\n  ${problems.join("\n  ")}`);
  }
  log(`pin verified: ${PIN.npmPackage}@${PIN.version} sha512 fixed, ${meta.dist.fileCount} files, MIT`);
}

// ---------------------------------------------------------------------------
// staging
// ---------------------------------------------------------------------------

function writeStageManifest(outDir) {
  const pkg = {
    name: "dsh-pinned-runtime",
    version: PIN.version,
    private: true,
    description: `Pinned DSH runtime closure staged by runtime-builder ${BUILDER_VERSION}. Not published.`,
    license: PIN.license,
    engines: { node: PIN.nodeEngine },
    dependencies: { [PIN.npmPackage]: PIN.version },
  };
  writeFileSync(path.join(outDir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
}

function stageClosure(outDir, opts) {
  mkdirSync(outDir, { recursive: true });
  writeStageManifest(outDir);

  // 1. Resolve a lockfile: metadata-only, no scripts, no node_modules writes.
  const lock = runNpm(
    ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
    outDir,
  );
  if (lock.code !== 0) fail("LOCKFILE_FAILED", `npm install --package-lock-only failed: ${lock.stderr.slice(-800)}`);

  // 2. Install exactly the lockfile. --ignore-scripts is deliberate and measured:
  //    every native dependency ships prebuilt binaries for this platform
  //    (16 .node files, no build-required package), so arbitrary install scripts
  //    are unnecessary supply-chain surface.
  const install = runNpm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"], outDir);
  if (install.code !== 0) fail("INSTALL_FAILED", `npm ci failed: ${install.stderr.slice(-800)}`);

  const lockPath = path.join(outDir, "package-lock.json");
  const lockText = readFileSync(lockPath);
  const lockInfo = {
    path: "package-lock.json",
    sha256: createHash("sha256").update(lockText).digest("hex"),
    bytes: lockText.length,
    lockfileVersion: JSON.parse(lockText.toString("utf8")).lockfileVersion ?? null,
  };
  log(`lockfile: ${lockInfo.bytes} bytes sha256=${lockInfo.sha256.slice(0, 16)}鈥?version=${lockInfo.lockfileVersion}`);
  return lockInfo;
}

// ---------------------------------------------------------------------------
// tree walk / size / hash / native scan
// ---------------------------------------------------------------------------

function* walkTree(root) {
  const stack = [""];
  const seen = new Set();
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let real;
    try {
      real = statSync(abs).ino;
    } catch {
      continue;
    }
    if (seen.has(`${abs}:${real}`)) continue;
    seen.add(`${abs}:${real}`);
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        stack.push(childRel);
      } else if (entry.isFile()) {
        let stat;
        try {
          stat = statSync(childAbs);
        } catch {
          continue;
        }
        yield { rel: childRel, abs: childAbs, size: stat.size, mode: stat.mode & 0o777 };
      }
    }
  }
}

function packageNameFromNodeModules(rel) {
  const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(rel);
  return match ? match[1] : null;
}

function scanTree(root) {
  let fileCount = 0;
  let bytes = 0;
  const hash = createHash("sha256");
  const nativeFiles = [];
  const gypFiles = [];
  const packages = new Map(); // name -> {installScript?}

  // Deterministic order: hash walk order is normalised by sorting afterwards.
  const rows = [];
  for (const file of walkTree(root)) {
    fileCount++;
    bytes += file.size;
    const digest = createHash("sha256").update(readFileSync(file.abs)).digest("hex");
    rows.push(`${file.rel}\0${file.size}\0${file.mode.toString(8)}\0${digest}`);

    const pkgName = packageNameFromNodeModules(file.rel);
    if (!packages.has(pkgName)) packages.set(pkgName, { nativeFiles: 0 });
    const ext = path.extname(file.rel).toLowerCase();
    if (NATIVE_EXTENSIONS.has(ext)) {
      nativeFiles.push({ rel: file.rel, bytes: file.size, ext });
      if (pkgName) packages.get(pkgName).nativeFiles++;
    }
    if (path.basename(file.rel) === "binding.gyp") gypFiles.push({ rel: file.rel, pkg: pkgName });
  }

  rows.sort();
  for (const row of rows) hash.update(row).update("\n");

  const treeSha256 = hash.digest("hex");

  // A package needs a local toolchain only when it declares a binding.gyp, ships
  // no .node of its own, AND no companion package supplies a prebuilt binary for
  // this platform. `sharp` is exactly that case: binding.gyp lives in `sharp`,
  // the binary ships in `@img/sharp-<platform>`.
  const installedNames = [...packages.keys()].filter(Boolean);
  const platform = currentPlatform();
  const prebuiltFrom = new Map();
  const buildRequired = [];
  for (const gyp of gypFiles) {
    const pkg = packages.get(gyp.pkg);
    if (!pkg || pkg.nativeFiles > 0) continue;
    const providers = installedNames.filter((name) => name !== gyp.pkg && name.includes(gyp.pkg) && name.includes(platform));
    if (providers.length > 0) {
      prebuiltFrom.set(gyp.pkg, providers);
      continue;
    }
    buildRequired.push(gyp.pkg);
  }
  if (prebuiltFrom.size > 0) {
    for (const [pkg, providers] of prebuiltFrom) {
      log(`native: ${pkg} has binding.gyp but ships prebuilt binary via ${providers.join(", ")} 鈥?no compile needed`);
    }
  }

  return {
    treeSha256,
    fileCount,
    bytes,
    nativeFiles,
    gypFiles: gypFiles.map((g) => g.pkg),
    prebuiltFrom: Object.fromEntries(prebuiltFrom),
    buildRequired,
    packages: installedNames,
  };
}

function assertNoBuildRequired(scan) {
  if (scan.buildRequired.length === 0) return;
  fail(
    "NATIVE_BUILD_REQUIRED",
    `refusing to stage: ${scan.buildRequired.join(", ")} ship a binding.gyp but no prebuilt .node for ` +
      `${currentPlatform()}. A source build is not reproducible and not supported by this builder.`,
    scan.buildRequired,
  );
}

// ---------------------------------------------------------------------------
// pruning
// ---------------------------------------------------------------------------

function pruneHeadless(root) {
  const nodeModules = path.join(root, "node_modules");
  const hold = path.join(root, ".runtime-builder-pruned");
  mkdirSync(hold, { recursive: true });

  const candidates = [];
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("@")) {
      for (const sub of readdirSync(path.join(nodeModules, entry.name), { withFileTypes: true })) {
        if (sub.isDirectory()) candidates.push(`${entry.name}/${sub.name}`);
      }
    } else {
      candidates.push(entry.name);
    }
  }

  const removed = [];
  for (const name of candidates.sort()) {
    if (!HEADLESS_PRUNE_PATTERNS.some((re) => re.test(name))) continue;
    const from = path.join(nodeModules, name);
    const to = path.join(hold, name.replace("/", "__"));
    if (!existsSync(from)) continue;
    try {
      // rename is atomic on the same volume and keeps the action reversible
      spawnSync(process.platform === "win32" ? "cmd" : "mv", process.platform === "win32" ? ["/c", "move", from, to] : [from, to], { stdio: "ignore" });
      if (!existsSync(from)) removed.push(name);
    } catch {}
  }
  return removed;
}

// ---------------------------------------------------------------------------
// smoke tests
// ---------------------------------------------------------------------------

function dshBinPath(root) {
  const candidate = path.join(root, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  if (!existsSync(candidate)) fail("ARTIFACT_INVALID", `staged tree has no ${path.relative(root, candidate)}`);
  return candidate;
}

function smokeVersion(root, platform) {
  const bin = dshBinPath(root);
  const { value: probe, ms } = runTimed("smoke version", () =>
    runProbe(process.execPath, [bin, "--version"], root, { timeoutMs: 120_000 }),
  );
  const version = probe.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => /^\d+\.\d+\.\d+/.test(line)) || null;
  if (probe.exitCode !== 0 || version !== PIN.version) {
    fail(
      "SMOKE_VERSION_FAILED",
      `dsh --version smoke failed (exit ${probe.exitCode}, parsed ${JSON.stringify(version)}).\n` +
        `stdout: ${probe.stdout.slice(-400)}\nstderr: ${probe.stderr.slice(-400)}`,
      { version, platform },
    );
  }
  return { ok: true, version, seconds: +(ms / 1000).toFixed(2), command: "dsh --version" };
}

function smokeProfile(root) {
  const bin = dshBinPath(root);
  const home = path.join(os.tmpdir(), `dsh-runtime-builder-home-${process.pid}`);
  mkdirSync(home, { recursive: true });
  try {
    const { value: probe, ms } = runTimed("smoke profile", () =>
      runProbe(process.execPath, [bin, "--profile", "headless", "--dump-config"], root, {
        timeoutMs: 180_000,
        env: { DSH_HOME: home, CI: "1" },
      }),
    );
    if (probe.exitCode !== 0 || probe.stdout.trim().length === 0) {
      fail(
        "SMOKE_PROFILE_FAILED",
        `dsh --profile headless --dump-config failed (exit ${probe.exitCode}).\nstderr: ${probe.stderr.slice(-800)}`,
      );
    }
    const referenced = new Set(
      probe.stdout
        .split(/\r?\n/)
        .map((line) => /^\s*name:\s*'?([^'\s]+)'?/.exec(line))
        .filter(Boolean)
        .map((m) => m[1]),
    );
    log(`smoke profile: composed ${referenced.size} plugins`);
    return { ok: true, seconds: +(ms / 1000).toFixed(2), pluginCount: referenced.size, command: "dsh --profile headless --dump-config" };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function runSmoke(root, mode, platform) {
  if (mode === "none") return { skipped: true };
  const result = { version: smokeVersion(root, platform) };
  if (mode === "all") result.profile = smokeProfile(root);
  return result;
}

// ---------------------------------------------------------------------------
// SBOM + licenses
// ---------------------------------------------------------------------------

function generateSbom(root, outDir) {
  const result = runNpm(["sbom", "--sbom-format", "cyclonedx", "--sbom-type", "application"], root, 180_000);
  if (result.code !== 0 || !result.stdout.trim()) {
    return { ok: false, reason: `npm sbom failed (exit ${result.code}): ${result.stderr.slice(-300)}` };
  }
  const file = path.join(outDir, "sbom.cdx.json");
  writeFileSync(file, result.stdout);
  let components = 0;
  try {
    components = JSON.parse(result.stdout).components?.length ?? 0;
  } catch {}
  return { ok: true, file: "sbom.cdx.json", specVersion: "1.5", components, bytes: result.stdout.length };
}

function collectLicenses(root, outDir) {
  const noticesDir = path.join(outDir, "THIRD_PARTY_NOTICES");
  mkdirSync(noticesDir, { recursive: true });
  const seen = new Set();
  const index = [];
  for (const file of walkTree(path.join(root, "node_modules"))) {
    const base = path.basename(file.rel);
    if (!/^(LICEN[CS]E|COPYING|NOTICE)(\..*)?$/i.test(base)) continue;
    const pkg = packageNameFromNodeModules(file.rel);
    const key = `${pkg}:${base}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const safe = `${(pkg || "root").replace(/[\\/@]/g, "_")}__${base}`.replace(/[^\w.@-]/g, "_");
    try {
      copyFileSync(file.abs, path.join(noticesDir, safe));
      index.push({ package: pkg, file: base, copiedTo: `THIRD_PARTY_NOTICES/${safe}` });
    } catch {}
  }
  writeFileSync(path.join(outDir, "licenses.json"), `${JSON.stringify({ pinnedLicense: PIN.license, count: index.length, files: index }, null, 2)}\n`);
  return { ok: true, count: index.length, file: "licenses.json" };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function planText(opts, platform) {
  return [
    `runtime-builder spike ${BUILDER_VERSION}`,
    `pin            : ${PIN.npmPackage}@${PIN.version}`,
    `license        : ${PIN.license}`,
    `node engine    : ${PIN.nodeEngine} (running ${process.versions.node})`,
    `platform       : ${platform} ${SUPPORTED_PLATFORMS.has(platform) ? "(supported)" : "(UNSUPPORTED)"}`,
    `registry pin   : shasum ${PIN.dist.shasum} / ${PIN.dist.fileCount} files / ${PIN.dist.unpackedSize} B unpacked`,
    `reuse          : ${opts.reuse ?? "(none - will stage)"}`,
    `output         : ${opts.out ?? "(dry run: nothing written)"}`,
    `smoke          : ${opts.smoke}`,
    `prune          : ${opts.prune}`,
    `budget         : ${(opts.budgetBytes / 1024 / 1024).toFixed(0)} MiB uncompressed${opts.failOnBudget ? " (hard fail)" : " (record only)"}`,
    `registry check : ${opts.checkRegistry ? "yes" : "no"}`,
    "",
    "steps:",
    "  1. assert Node engine + platform        (fails loudly: UNSUPPORTED_NODE / UNSUPPORTED_PLATFORM)",
    "  2. optionally verify registry pin       (fails loudly: PIN_MISMATCH)",
    "  3. write package.json + package-lock    (npm install --package-lock-only --ignore-scripts)",
    "  4. npm ci --ignore-scripts              (no arbitrary install scripts; prebuilt natives only)",
    "  5. prune (only when --prune headless)",
    "  6. native scan                          (fails loudly: NATIVE_BUILD_REQUIRED)",
    "  7. smoke: dsh --version [+ --profile headless --dump-config]",
    "  8. hash canonical tree -> SHA-256 + size + file count",
    "  9. write runtime-manifest-entry.json, sbom.cdx.json, THIRD_PARTY_NOTICES/, licenses.json",
    " 10. budget gate                         (BUDGET_EXCEEDED only with --fail-on-budget)",
    "",
    "measured reference (win32-x64, 2026-11-29): npm ci --ignore-scripts 59.4s warm / npm install 173.4s cold;",
    "  raw closure 1145 MiB / 672 packages / 16 native binaries; --prune headless 569.6 MiB; version smoke 0.2s.",
    "  A full 250 MiB budget is NOT reachable from the official closure: expect BUDGET_EXCEEDED on a real stage.",
  ].join("\n");
}

function main() {
  const started = process.hrtime.bigint();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const platform = assertEnvironment(opts);

  if (opts.dryRun) {
    process.stdout.write(`${planText(opts, platform)}\n`);
    log("dry run: no network calls, no files written");
    return 0;
  }

  if (opts.checkRegistry) verifyPinAgainstRegistry();

  const outDir = opts.out;
  const stageDir = opts.reuse ?? path.join(outDir, "runtime");
  const timings = {};
  const report = {
    builderVersion: BUILDER_VERSION,
    pin: {
      npmPackage: PIN.npmPackage,
      version: PIN.version,
      license: PIN.license,
      nodeEngine: PIN.nodeEngine,
      dist: PIN.dist,
    },
    platform,
    mode: opts.reuse ? "reuse" : "stage",
    smokeMode: opts.smoke,
    prune: opts.prune,
    timings,
    warnings: [],
  };

  // --- staging -------------------------------------------------------------
  if (!opts.reuse) {
    if (existsSync(stageDir) && !opts.keep) {
      log(`clearing previous stage dir ${stageDir}`);
      rmSync(stageDir, { recursive: true, force: true });
    }
    mkdirSync(outDir, { recursive: true });
    const staged = runTimed("stage npm ci --ignore-scripts", () => stageClosure(stageDir, opts));
    timings.stageMs = Math.round(staged.ms);
    report.lockfile = staged.value;
  } else {
    log(`reusing existing install at ${stageDir}`);
    const lockPath = path.join(stageDir, "package-lock.json");
    if (existsSync(lockPath)) {
      const lockText = readFileSync(lockPath);
      report.lockfile = {
        path: "package-lock.json",
        sha256: createHash("sha256").update(lockText).digest("hex"),
        bytes: lockText.length,
        lockfileVersion: JSON.parse(lockText.toString("utf8")).lockfileVersion ?? null,
      };
    }
    mkdirSync(outDir, { recursive: true });
  }

  // --- prune ---------------------------------------------------------------
  if (opts.prune === "headless") {
    const pruned = runTimed("prune headless", () => pruneHeadless(stageDir));
    timings.pruneMs = Math.round(pruned.ms);
    report.prunedPackages = pruned.value;
    log(`pruned ${pruned.value.length} packages unreferenced by the headless profile`);
  }

  // --- native scan ---------------------------------------------------------
  const scanned = runTimed("scan tree (hash + native)", () => scanTree(stageDir));
  timings.scanMs = Math.round(scanned.ms);
  const scan = scanned.value;
  assertNoBuildRequired(scan);

  // --- smoke ---------------------------------------------------------------
  const smoke = runTimed("smoke", () => runSmoke(stageDir, opts.smoke, platform));
  timings.smokeMs = Math.round(smoke.ms);
  report.smoke = smoke.value;

  // --- sbom + licenses -----------------------------------------------------
  const sbom = runTimed("sbom", () => generateSbom(stageDir, outDir));
  timings.sbomMs = Math.round(sbom.ms);
  report.sbom = sbom.value;
  if (!sbom.value.ok) report.warnings.push(`SBOM_MISSING: ${sbom.value.reason}`);

  const licenses = runTimed("licenses", () => collectLicenses(stageDir, outDir));
  timings.licensesMs = Math.round(licenses.ms);
  report.licenses = licenses.value;

  // --- budget --------------------------------------------------------------
  const overBudget = scan.bytes > opts.budgetBytes;
  report.artifact = {
    root: opts.reuse ? path.relative(outDir, stageDir) || "." : "runtime",
    treeSha256: scan.treeSha256,
    fileCount: scan.fileCount,
    bytes: scan.bytes,
    mib: +(scan.bytes / 1024 / 1024).toFixed(2),
    platform,
  };
  report.budget = {
    limitBytes: opts.budgetBytes,
    limitMib: +(opts.budgetBytes / 1024 / 1024).toFixed(2),
    actualMib: report.artifact.mib,
    overBudget,
    enforced: opts.failOnBudget,
  };
  report.native = {
    files: scan.nativeFiles.length,
    extensions: [...new Set(scan.nativeFiles.map((n) => n.ext))].sort(),
    gypPackages: scan.gypFiles,
    prebuiltFrom: scan.prebuiltFrom,
    buildRequired: scan.buildRequired,
    note:
      scan.nativeFiles.length > 0
        ? "native binaries ship prebuilt; artifact is platform-specific (per-OS/arch matrix required)"
        : "pure JS closure",
  };

  const entry = {
    schema: "dsh-headless-mcp/runtime-artifact/v1",
    dshVersion: PIN.version,
    npmPackage: PIN.npmPackage,
    license: PIN.license,
    engines: { node: PIN.nodeEngine },
    platform,
    artifact: {
      format: "staged-npm-closure",
      sha256: scan.treeSha256,
      hashAlgorithm: "sha256 over sorted 'relpath\\0size\\0mode\\0sha256(file)' lines",
      fileCount: scan.fileCount,
      bytes: scan.bytes,
      lockfileSha256: report.lockfile?.sha256 ?? null,
    },
    smoke: report.smoke,
    native: report.native,
    budget: report.budget,
    sbom: report.sbom.ok ? { format: "CycloneDX", specificationVersion: "1.5", file: report.sbom.file, components: report.sbom.components } : null,
    licenses: report.licenses,
    builder: { name: "runtime-builder", version: BUILDER_VERSION, node: process.versions.node, platform: currentPlatform() },
    builtAt: new Date().toISOString(),
    note: "SPIKE OUTPUT - not published, not written to runtimes/manifest.json",
  };
  const entryPath = path.join(outDir, "runtime-manifest-entry.json");
  writeFileSync(entryPath, `${JSON.stringify(entry, null, 2)}\n`);

  const buildReport = {
    ...report,
    totalMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    outputDir: outDir,
    manifestEntry: entryPath,
  };
  writeFileSync(path.join(outDir, "build-report.json"), `${JSON.stringify(buildReport, null, 2)}\n`);

  // --- summary -------------------------------------------------------------
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(buildReport, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        "",
        `staged   : ${stageDir}`,
        `platform : ${platform}`,
        `artifact : ${report.artifact.mib} MiB, ${scan.fileCount} files, ${report.native.files} native binaries`,
        `sha256   : ${scan.treeSha256}`,
        `smoke    : version=${report.smoke.version?.version} profilePlugins=${report.smoke.profile?.pluginCount ?? "n/a"}`,
        `sbom     : ${report.sbom.ok ? `${report.sbom.components} components` : "MISSING"}`,
        `licenses : ${report.licenses.count} notices`,
        `manifest : ${entryPath}`,
        overBudget
          ? `BUDGET   : EXCEEDED ${report.artifact.mib} MiB > ${report.budget.limitMib} MiB${opts.failOnBudget ? " (hard fail)" : " (recorded only)"}`
          : `BUDGET   : within ${report.budget.limitMib} MiB`,
        "",
      ].join("\n"),
    );
  }

  if (overBudget && opts.failOnBudget) {
    fail(
      "BUDGET_EXCEEDED",
      `staged tree is ${report.artifact.mib} MiB, over the ${report.budget.limitMib} MiB budget ` +
        `(Stage 2 gate, EXECUTION-PLAN.md 搂4). Re-run without --fail-on-budget to record it instead.`,
      report.budget,
    );
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  if (error instanceof BuildError) {
    process.stderr.write(`[build] FAIL ${error.code}: ${error.message}\n`);
    if (error.detail !== undefined) {
      process.stderr.write(`${JSON.stringify(error.detail, null, 2)}\n`);
    }
    process.exitCode = 2;
  } else {
    process.stderr.write(`[build] FAIL UNEXPECTED: ${error?.stack || error}\n`);
    process.exitCode = 1;
  }
}
