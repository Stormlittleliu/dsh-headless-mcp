/**
 * CLI integration tests.
 *
 * Every test spawns `bin/cli.mjs` as a child process with an isolated sandbox
 * (DSH_HEADLESS_HOME / DSH_HEADLESS_RUNS / DSH_HEADLESS_LEDGER / DSH_HOME) and the
 * mock DSH fixture, then asserts on stdout, stderr and exit codes only. No network,
 * no real DSH, no writes outside the temp sandbox.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeSupportsDsh } from "../src/runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..");
const cliPath = path.join(repoRoot, "bin", "cli.mjs");
const manifestPath = path.join(repoRoot, "runtimes", "manifest.json");
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
if (process.platform !== "win32") chmodSync(mockCli, 0o755);

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const workspace = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-cli-"));

after(() => {
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {
    // A locked leftover in the OS temp dir must not fail the suite.
  }
});

/** Per-test isolated sandbox directories. */
function sandbox(name) {
  const dir = path.join(workspace, name);
  const box = {
    dir,
    home: path.join(dir, "headless-home"),
    runs: path.join(dir, "runs"),
    ledger: path.join(dir, "ledger.jsonl"),
    dshHome: path.join(dir, "dsh-home"),
  };
  mkdirSync(dir, { recursive: true });
  return box;
}

const AMBIENT_KEYS = [
  "DSH_CLI",
  "DSH_HEADLESS_HOME",
  "DSH_HEADLESS_RUNS",
  "DSH_HEADLESS_LEDGER",
  "DSH_HEADLESS_RUNTIME_DIR",
  "DSH_HEADLESS_BOOTSTRAP",
  "DSH_HEADLESS_FORCE_NPX",
  "DSH_HEADLESS_LOG_TASKS",
  "MOCK_DSH_MODE",
  "MOCK_DSH_SESSION",
];

/** Build a child env that cannot inherit host DSH resolution state. */
function cliEnv(box, extra = {}) {
  const env = { ...process.env };
  for (const key of AMBIENT_KEYS) delete env[key];
  return {
    ...env,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HEADLESS_HOME: box.home,
    DSH_HEADLESS_RUNS: box.runs,
    DSH_HEADLESS_LEDGER: box.ledger,
    DSH_HEADLESS_TEST: "1",
    DSH_HOME: box.dshHome,
    MOCK_DSH_MODE: "ok",
    ...extra,
  };
}

function runCli(args, env, { timeout = 120000 } = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    env,
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function assertCliOk(result, label) {
  assert.equal(
    result.status,
    0,
    `${label} exited ${result.status}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
  );
  assert.equal(result.signal, null, `${label} was killed by ${result.signal}`);
}

function readLedgerRows(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function runDirs(box) {
  if (!existsSync(box.runs)) return [];
  return readdirSync(box.runs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(box.runs, entry.name));
}

/** Install a fake `npm` on PATH so a status call that shells out to npm is detectable. */
function fakeNpmGuard(box) {
  const binDir = path.join(box.dir, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const marker = path.join(binDir, "npm-called.txt");
  if (process.platform === "win32") {
    const stub = path.join(binDir, "npm.cmd");
    writeFileSync(stub, `@echo off\r\necho called>"%~dp0npm-called.txt"\r\nexit /b 42\r\n`, "utf8");
  } else {
    const stub = path.join(binDir, "npm");
    writeFileSync(stub, `#!/bin/sh\necho called > "$(dirname "$0")/npm-called.txt"\nexit 42\n`, "utf8");
    chmodSync(stub, 0o755);
  }
  return { marker, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}` };
}

test("runtime status reports the local mock backend and pinned version", () => {
  const box = sandbox("status-local");
  const result = runCli(["runtime", "status"], cliEnv(box));
  assertCliOk(result, "runtime status");

  const out = result.stdout;
  assert.match(out, /^pinned DSH: /m);
  assert.ok(
    out.includes(`pinned DSH: ${manifest.npmPackage}@${manifest.dshVersion}`),
    `pinned version line missing from:\n${out}`,
  );
  assert.match(out, /^backend: local$/m);
  assert.match(out, /^bootstrap: enabled$/m);
  assert.match(out, /^local dsh: .*mock-dsh\.(cmd|sh)$/m);
  assert.match(out, /^prebuilt artifacts: 0$/m);

  // The structured view must agree with the human view and the shipped manifest.
  const json = runCli(["runtime", "status", "--json"], cliEnv(box));
  assertCliOk(json, "runtime status --json");
  const status = JSON.parse(json.stdout);
  assert.equal(status.backend, "local");
  assert.equal(status.localDsh, mockCli);
  assert.equal(status.pinnedDshVersion, manifest.dshVersion);
  assert.equal(status.npmPackage, manifest.npmPackage);
  assert.equal(status.nodeSupportsDsh, nodeSupportsDsh());
  assert.equal(status.bootstrapEnabled, true);
  assert.equal(status.manifest.dshVersion, manifest.dshVersion);
  assert.deepEqual(status.prebuilt, []);
});

test(
  "runtime status reports npx-bootstrap when forced, without invoking npm",
  { skip: nodeSupportsDsh() ? false : "automatic bootstrap requires Node >= 24.9" },
  () => {
    const box = sandbox("status-npx");
    const guard = fakeNpmGuard(box);
    const env = cliEnv(box, {
      DSH_HEADLESS_FORCE_NPX: "1",
      DSH_HEADLESS_BOOTSTRAP: "1",
      PATH: guard.PATH,
    });

    const json = runCli(["runtime", "status", "--json"], env);
    assertCliOk(json, "runtime status --json (forced npx)");
    const status = JSON.parse(json.stdout);
    assert.equal(status.backend, "npx-bootstrap");
    assert.equal(status.forceNpx, true);
    assert.equal(status.localDsh, null);
    assert.equal(status.bootstrapEnabled, true);
    assert.equal(status.pinnedDshVersion, manifest.dshVersion);

    const human = runCli(["runtime", "status"], env);
    assertCliOk(human, "runtime status (forced npx)");
    assert.match(human.stdout, /^backend: npx-bootstrap$/m);
    assert.match(human.stdout, /^bootstrap: enabled$/m);
    assert.match(human.stdout, /^local dsh: \(none\)$/m);

    // Status is a pure resolution report: it must never shell out to npm.
    assert.equal(existsSync(guard.marker), false, "runtime status attempted an npm download");
    assert.doesNotMatch(human.stderr, /npm ERR!/);
  },
);

test("execute runs the mock DSH and records a ledger row", () => {
  const box = sandbox("execute");
  const result = runCli(
    ["execute", "--task", "say hello", "--permission", "read-only", "--cwd", box.dir],
    cliEnv(box),
  );
  assertCliOk(result, "execute");

  assert.match(result.stdout, /MOCK-OK: say hello/);
  assert.match(result.stdout, /\[dsh-headless\] ok=true exit=0/);
  assert.match(result.stdout, /tokens=11\+7/);
  assert.match(result.stdout, /session=session-mock-1234/);

  const dirs = runDirs(box);
  assert.equal(dirs.length, 1, `expected exactly one run dir, got ${dirs.length}`);
  const runDir = dirs[0];
  for (const file of ["prompt.txt", "stdout.jsonl", "stderr.log", "result.json"]) {
    assert.ok(existsSync(path.join(runDir, file)), `run dir is missing ${file}`);
  }
  assert.equal(readFileSync(path.join(runDir, "prompt.txt"), "utf8"), "say hello");

  const recorded = JSON.parse(readFileSync(path.join(runDir, "result.json"), "utf8"));
  assert.equal(recorded.ok, true);
  assert.equal(recorded.permission, "read-only");
  assert.equal(recorded.backend, "local");
  assert.equal(recorded.sessionId, "session-mock-1234");

  const rows = readLedgerRows(box.ledger);
  assert.equal(rows.length, 1, "expected exactly one ledger row");
  const row = rows[0];
  assert.equal(row.schema, "dsh-headless-mcp/ledger/v1");
  assert.equal(row.agent.name, "dsh-headless CLI");
  assert.equal(row.tool, "dsh_execute");
  assert.equal(row.outcome, "ok");
  assert.equal(row.exitCode, 0);
  assert.equal(row.permission, "read-only");
  assert.equal(row.sessionId, "session-mock-1234");
  assert.equal(row.usage.inputTokens, 11);
  assert.equal(row.usage.outputTokens, 7);
  assert.equal(row.taskChars, "say hello".length);
  // Privacy default: no task text recorded unless DSH_HEADLESS_LOG_TASKS=1.
  assert.equal(row.taskPreview, undefined);
});

test("usage summary and usage events report the recorded call", () => {
  const box = sandbox("usage");
  const env = cliEnv(box);
  const exec = runCli(["execute", "--task", "usage probe", "--permission", "read-only", "--cwd", box.dir], env);
  assertCliOk(exec, "execute (usage fixture)");
  assert.equal(readLedgerRows(box.ledger).length, 1);

  const summary = runCli(["usage", "summary", "--json"], env);
  assertCliOk(summary, "usage summary --json");
  const report = JSON.parse(summary.stdout);
  assert.equal(report.ledger, box.ledger);
  assert.equal(report.totals.calls, 1);
  assert.equal(report.totals.ok, 1);
  assert.equal(report.totals.error, 0);
  assert.equal(report.totals.timeout, 0);
  assert.equal(report.totals.successRate, 100);
  assert.equal(report.totals.inputTokens, 11);
  assert.equal(report.totals.outputTokens, 7);
  assert.equal(report.byTool.dsh_execute.calls, 1);
  assert.equal(report.byAgent["dsh-headless CLI"].calls, 1);

  const events = runCli(["usage", "events", "--json"], env);
  assertCliOk(events, "usage events --json");
  const payload = JSON.parse(events.stdout);
  assert.equal(payload.path, box.ledger);
  assert.equal(payload.events.length, 1);
  const row = payload.events[0];
  assert.equal(row.agent.name, "dsh-headless CLI");
  assert.equal(row.tool, "dsh_execute");
  assert.equal(row.outcome, "ok");
  assert.equal(row.sessionId, "session-mock-1234");

  const humanSummary = runCli(["usage", "summary"], env);
  assertCliOk(humanSummary, "usage summary");
  assert.match(humanSummary.stdout, /calls=1 success=100%/);
  assert.match(humanSummary.stdout, /dsh-headless CLI: calls=1 ok=1 error=0/);

  const humanEvents = runCli(["usage", "events"], env);
  assertCliOk(humanEvents, "usage events");
  assert.match(humanEvents.stdout, /dsh_execute\s+ok\s+/);
  assert.match(humanEvents.stdout, /session-mock-1234/);
});

test("sessions exits 0 with an empty temp DSH_HOME", () => {
  const box = sandbox("sessions");
  // Empty but present DSH_HOME must not leak the host's real session store.
  mkdirSync(box.dshHome, { recursive: true });

  const human = runCli(["sessions"], cliEnv(box));
  assertCliOk(human, "sessions");
  assert.match(human.stdout, /No DSH sessions found\./);

  const json = runCli(["sessions", "--json"], cliEnv(box));
  assertCliOk(json, "sessions --json");
  assert.deepEqual(JSON.parse(json.stdout), []);
});

test("transcript renders a mock run directory", () => {
  const box = sandbox("transcript");
  const env = cliEnv(box, { MOCK_DSH_MODE: "tool" });
  const exec = runCli(
    ["execute", "--task", "transcript probe", "--permission", "read-only", "--cwd", box.dir],
    env,
  );
  assertCliOk(exec, "execute (transcript fixture)");

  const dirs = runDirs(box);
  assert.equal(dirs.length, 1, `expected exactly one run dir, got ${dirs.length}`);
  const runDir = dirs[0];

  const human = runCli(["transcript", "--run-dir", runDir], env);
  assertCliOk(human, "transcript --run-dir");
  assert.match(human.stdout, /# DSH executor run/);
  assert.match(human.stdout, /session: session-mock-1234/);
  assert.match(human.stdout, /#### Tool: write/);
  assert.match(human.stdout, /## Final/);
  assert.match(human.stdout, /MOCK-OK: transcript probe/);

  const json = runCli(["transcript", "--run-dir", runDir, "--json"], env);
  assertCliOk(json, "transcript --run-dir --json");
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.source, path.join(runDir, "stdout.jsonl"));
  assert.ok(payload.events.some((event) => event.type === "final"));
  assert.ok(payload.events.some((event) => event.type === "tool_call" && event.tool === "write"));
});
