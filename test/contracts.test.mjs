import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DSH_MIN_NODE, DSH_PACKAGE, DSH_VERSION, RUNTIME_SCHEMA, npxBootstrapPlan } from "../src/runtime.mjs";
import { VERSION as BRIDGE_VERSION, runHeadless } from "../src/core.mjs";
import { LEDGER_SCHEMA } from "../src/ledger.mjs";
import {
  FACE_MANIFESTS,
  LEDGER_SCHEMA_RELATIVE,
  MANIFEST_RELATIVE,
  MARKETPLACES,
  REPRESENTATIVE_LEDGER_EVENT,
  REPRESENTATIVE_RUN_PLAN_RESULT,
  REPRESENTATIVE_RUN_RESULT,
  REPRESENTATIVE_SCOUT_RESULT,
  REPRESENTATIVE_TIMEOUT_RESULT,
  ROOT,
  checkAll,
  findImportViolations,
  validateAdditiveSchema,
  validateLedgerEvent,
  validatePackageBaseline,
  validatePluginVersions,
  validateRunPlanResult,
  validateRunResult,
  validateRuntimeBackend,
  validateRuntimeManifest,
  validateScoutResult,
} from "../scripts/check-contracts.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const checkpoint = path.join(ROOT, "scripts", "check-contracts.mjs");
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
if (process.platform !== "win32") chmodSync(mockCli, 0o755);

const savedEnv = { ...process.env };

function runChecker(args = []) {
  return spawnSync(process.execPath, [checkpoint, ...args], { cwd: ROOT, encoding: "utf8" });
}

function readJson(relative) {
  return JSON.parse(readFileSync(path.join(ROOT, relative), "utf8"));
}

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dsh-contracts-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return file;
}

test("check-contracts passes on the current tree", () => {
  const run = runChecker();
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /contracts ok: 8 checks passed/);
  for (const name of [
    "runtime-manifest",
    "runtime-backend",
    "run-result",
    "ledger-compat",
    "import-boundary",
    "package-baseline",
    "version-axes",
    "contract-docs",
  ]) {
    assert.match(run.stdout, new RegExp(`ok\\s+${name}\\b`), `missing ok line for ${name}`);
  }
});

test("check-contracts --json reports every check ok", () => {
  const run = runChecker(["--json"]);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.errors, 0);
  assert.equal(report.checks.length, 8);
  assert.ok(report.checks.every((check) => check.ok));
  assert.deepEqual(
    report.checks.map((check) => check.name),
    [
      "runtime-manifest",
      "runtime-backend",
      "run-result",
      "ledger-compat",
      "import-boundary",
      "package-baseline",
      "version-axes",
      "contract-docs",
    ],
  );
});

test("checkAll() agrees with the CLI and is exportable", () => {
  const report = checkAll();
  assert.equal(report.ok, true);
  assert.equal(report.errors, 0);
  assert.equal(report.checks.length, 8);
});

test("check-contracts rejects a candidate manifest with the wrong schema id", (t) => {
  const dir = tempDir(t);
  const manifest = readJson(MANIFEST_RELATIVE);
  const candidate = writeJson(dir, "manifest-bad-schema.json", { ...manifest, schema: "dsh-headless-mcp/runtime-manifest/v0" });
  const run = runChecker(["--manifest", candidate, "--json"]);
  assert.equal(run.status, 1, "a schema-id mismatch must fail the gate");
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, false);
  const failed = report.checks.find((check) => check.name === "runtime-manifest");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /manifest\.schema/);
});

test("check-contracts rejects a candidate manifest with malformed prebuilt entries", (t) => {
  const dir = tempDir(t);
  const manifest = readJson(MANIFEST_RELATIVE);
  const candidate = writeJson(dir, "manifest-bad-prebuilt.json", {
    ...manifest,
    prebuilt: [{ platform: "win-x64", url: "https://example.invalid/runtime.tgz", sha256: "deadbeef" }],
  });
  const run = runChecker(["--manifest", candidate]);
  assert.equal(run.status, 1);
  const output = `${run.stdout}${run.stderr}`;
  assert.match(output, /FAIL\s+runtime-manifest/);
  assert.match(output, /prebuilt\[0\]\.sha256/);
});

test("check-contracts rejects a candidate manifest with a DSH version mismatch", (t) => {
  const dir = tempDir(t);
  const manifest = readJson(MANIFEST_RELATIVE);
  const candidate = writeJson(dir, "manifest-bad-version.json", { ...manifest, dshVersion: "0.0.1" });
  const run = runChecker(["--manifest", candidate, "--json"]);
  assert.equal(run.status, 1);
  const report = JSON.parse(run.stdout);
  const failed = report.checks.find((check) => check.name === "runtime-manifest");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /dshVersion/);
});

test("check-contracts reports a missing candidate manifest and bad arguments", (t) => {
  const dir = tempDir(t);
  const run = runChecker(["--manifest", path.join(dir, "missing.json"), "--json"]);
  assert.equal(run.status, 1);
  const report = JSON.parse(run.stdout);
  const failed = report.checks.find((check) => check.name === "runtime-manifest");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /missing file/);
  assert.equal(runChecker(["--help"]).status, 0);
  const badArg = runChecker(["--nope"]);
  assert.equal(badArg.status, 1);
  assert.match(badArg.stderr, /unknown argument/);
});

test("runtime manifest schema accepts valid prebuilt entries and cross-checks the pin", () => {
  const manifest = readJson(MANIFEST_RELATIVE);
  const entry = {
    platform: "linux-x64",
    url: "https://github.com/Stormlittleliu/dsh-headless-mcp/releases/download/v0.2.0/dsh-runtime-0.2.2-rc.5-linux-x64.tar.gz",
    sha256: "a".repeat(64),
    version: DSH_VERSION,
    sizeBytes: 123,
  };
  assert.deepEqual(validateRuntimeManifest({ ...manifest, prebuilt: [entry] }), []);
  assert.ok(validateRuntimeManifest({ ...manifest, prebuilt: [{ ...entry, version: "0.0.1" }] }).length > 0);
  assert.ok(validateRuntimeManifest({ ...manifest, prebuilt: [{ ...entry, url: "http://insecure.example/x.tgz" }] }).length > 0);
  assert.ok(validateRuntimeManifest({ ...manifest, prebuilt: [{ ...entry, platform: "windows-386" }] }).length > 0);
  assert.ok(validateRuntimeManifest({ ...manifest, prebuilt: [entry, entry] }).length > 0, "duplicate platform must fail");
  assert.ok(validateRuntimeManifest({ ...manifest, dshVersion: "9.9.9" }).length > 0);
  assert.ok(validateRuntimeManifest({ ...manifest, npmPackage: "@other/dsh" }).length > 0);
  assert.ok(validateRuntimeManifest({ ...manifest, engines: { node: ">=20.0.0" } }).length > 0);
  assert.equal(manifest.dshVersion, DSH_VERSION);
  assert.equal(manifest.npmPackage, DSH_PACKAGE);
  assert.equal(manifest.schema, RUNTIME_SCHEMA);
  assert.equal(manifest.engines.node, `>=${DSH_MIN_NODE.join(".")}`);
});

test("RuntimeBackend accepts the real npx plan shape and rejects leaks or unknown kinds", () => {
  const npx = { kind: "npx", ...npxBootstrapPlan() };
  assert.deepEqual(validateRuntimeBackend(npx), []);
  assert.ok(validateRuntimeBackend({ ...npx, kind: "remote" }).length > 0, "unknown kind must be rejected");
  assert.ok(validateRuntimeBackend({ ...npx, label: "" }).length > 0);
  assert.ok(validateRuntimeBackend({ ...npx, prefixArgs: [1, 2] }).length > 0);
  const leaky = validateRuntimeBackend({ ...npx, source: "sk-abcdefgh12345678" });
  assert.ok(leaky.some((error) => /credentials/.test(error)), "credential leak must be rejected");
});

test("RunResult validators accept the frozen variants and tolerate additive fields", () => {
  assert.deepEqual(validateRunResult(REPRESENTATIVE_RUN_RESULT), []);
  assert.deepEqual(validateRunResult(REPRESENTATIVE_TIMEOUT_RESULT), []);
  assert.deepEqual(validateRunPlanResult(REPRESENTATIVE_RUN_PLAN_RESULT), []);
  assert.deepEqual(validateScoutResult(REPRESENTATIVE_SCOUT_RESULT), []);
  assert.deepEqual(validateRunResult({ ...REPRESENTATIVE_RUN_RESULT, futureField: { nested: true } }), []);
  assert.deepEqual(validateRunResult({ ...REPRESENTATIVE_RUN_RESULT, usage: { ...REPRESENTATIVE_RUN_RESULT.usage, futureTokens: 5 } }), []);
});

test("RunResult validators reject shape and invariant violations", () => {
  const base = REPRESENTATIVE_RUN_RESULT;
  const missingLogs = { ...base };
  delete missingLogs.logs;
  assert.ok(validateRunResult(missingLogs).length > 0, "missing logs must fail");
  assert.ok(validateRunResult({ ...base, wallSeconds: -1 }).length > 0, "negative wallSeconds must fail");
  assert.ok(validateRunResult({ ...base, ok: true, exitCode: 1 }).length > 0, "ok/exitCode mismatch must fail");
  assert.ok(validateRunResult({ ...base, ok: true, timedOut: true }).length > 0, "ok/timedOut mismatch must fail");
  assert.ok(validateRunResult({ ...base, ok: true, reason: "error" }).length > 0, "ok/error reason must fail");
  assert.ok(validateRunResult({ ...base, backend: "remote" }).length > 0, "unknown backend must fail");
  assert.ok(validateRunResult({ ...base, permission: "admin" }).length > 0, "unknown permission must fail");
  assert.ok(validateRunResult({ ...base, runId: "other-run" }).length > 0, "runId must be basename(runDir)");
  assert.ok(validateRunResult({ ...base, logs: { ...base.logs, stdout: "stdout.txt" } }).length > 0, "log basenames are frozen");
  assert.ok(validateRunResult({ ...base, usage: { ...base.usage, inputTokens: "many" } }).length > 0);
  assert.ok(validateRunPlanResult({ ...base }).length > 0, "run-plan result requires plan");
  assert.ok(validateScoutResult({ ...base }).length > 0, "scout result requires context");
});

test("a live runHeadless() result satisfies the RunResult contract", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-contracts-live-"));
  try {
    process.env = {
      ...savedEnv,
      DSH_CLI: mockCli,
      DEEPSEEK_API_KEY: "test-key",
      DSH_HEADLESS_HOME: path.join(root, "home"),
      DSH_HEADLESS_RUNS: path.join(root, "runs"),
      DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
      DSH_HEADLESS_TEST: "1",
      MOCK_DSH_MODE: "ok",
    };
    const result = await runHeadless({ task: "contract smoke test", cwd: here, permission: "read-only", timeoutSec: 10 });
    assert.equal(result.ok, true);
    assert.deepEqual(validateRunResult(result), []);
    assert.equal(result.backend, "local");
    assert.ok(existsSync(result.logs.result), "result.json must exist");
    assert.ok(existsSync(result.logs.stdout), "stdout.jsonl must exist");
  } finally {
    process.env = { ...savedEnv };
    rmSync(root, { recursive: true, force: true });
  }
});

test("import-boundary scanner flags scripts/ and @deepseek-ai imports only", () => {
  const violations = findImportViolations([
    { file: "src/uses-dsh.mjs", text: 'import { x } from "@deepseek-ai/dsh";' },
    { file: "src/uses-script.mjs", text: 'const mod = await import("../scripts/check-runtime.mjs");' },
    { file: "src/uses-script-require.mjs", text: 'const mod = require("../scripts/build-integrations.mjs");' },
    { file: "src/clean.mjs", text: 'import fs from "node:fs";\nimport path from "node:path";\nimport { z } from "zod";\nexport { y } from "./runtime.mjs";' },
  ]);
  assert.deepEqual(
    violations.map((violation) => violation.file).sort(),
    ["src/uses-dsh.mjs", "src/uses-script-require.mjs", "src/uses-script.mjs"],
  );
  assert.match(violations[0].reason, /DSH package/);
});

test("package baseline accepts the current manifest and rejects drift", () => {
  const pkg = readJson("package.json");
  assert.equal(pkg.version, BRIDGE_VERSION);
  assert.deepEqual(validatePackageBaseline(pkg), []);
  assert.ok(validatePackageBaseline({ ...pkg, version: "0.1.9" }).length > 0, "below Stage 0 baseline");
  const driftedVersion = BRIDGE_VERSION.replace(/^(\d+)\.(\d+)\.(\d+)/, (_, major, minor, patch) => `${major}.${minor}.${Number(patch) + 1}`);
  assert.ok(validatePackageBaseline({ ...pkg, version: driftedVersion }).length > 0, "must equal src/core.mjs VERSION");
  assert.ok(validatePackageBaseline({ ...pkg, name: "other-bridge" }).length > 0);
  assert.ok(validatePackageBaseline({ ...pkg, engines: { node: ">=24.0.0" } }).length > 0);
  assert.ok(validatePackageBaseline({ ...pkg, dependencies: { ...pkg.dependencies, "@deepseek-ai/dsh": "^0.2.2" } }).length > 0);
  assert.ok(validatePackageBaseline({ ...pkg, dependencies: { ...pkg.dependencies, express: "^5.0.0" } }).length > 0);
  assert.ok(validatePackageBaseline({ ...pkg, dependencies: { zod: "^4.6.7" } }).length > 0, "both direct deps are part of the baseline");
});

test("version axes: every plugin face and marketplace carries the bridge version", () => {
  const pkg = readJson("package.json");
  const entries = [];
  for (const file of FACE_MANIFESTS) entries.push({ file, version: readJson(file).version });
  for (const file of MARKETPLACES) {
    const market = readJson(file);
    const plugin = market.plugins.find((entry) => entry.name === "dsh-headless-mcp");
    entries.push({ file, version: plugin?.version });
  }
  assert.deepEqual(validatePluginVersions(entries, pkg.version), []);
  assert.ok(validatePluginVersions([{ file: "fixtures/plugin.json", version: "0.1.0" }], pkg.version).length > 0);
  assert.equal(entries.length, FACE_MANIFESTS.length + MARKETPLACES.length);
});

test("ledger schema stays additive/v1 and validates a RunResult-derived event", () => {
  const schema = readJson(LEDGER_SCHEMA_RELATIVE);
  assert.deepEqual(validateAdditiveSchema(schema), []);
  assert.equal(schema.properties.schema.const, LEDGER_SCHEMA);
  assert.deepEqual(validateLedgerEvent(REPRESENTATIVE_LEDGER_EVENT, schema), []);
  const missingOutcome = { ...REPRESENTATIVE_LEDGER_EVENT };
  delete missingOutcome.outcome;
  assert.ok(validateLedgerEvent(missingOutcome, schema).length > 0);
  const unknownField = { ...REPRESENTATIVE_LEDGER_EVENT, futureField: "allowed" };
  assert.deepEqual(validateLedgerEvent(unknownField, schema), [], "unknown ledger fields are additive");
  assert.ok(validateAdditiveSchema({ type: "object", additionalProperties: false }).length > 0);
});
