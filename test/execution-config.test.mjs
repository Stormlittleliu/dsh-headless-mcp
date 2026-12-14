import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";

import {
  EXECUTION_CONFIG_ENV,
  EXECUTION_STATE_MARKER,
  prepareExecution,
  verifyFixed,
} from "../src/execution-config.mjs";
import { createProcessLifecycle } from "../src/run-lifecycle.mjs";

const WINDOWS = process.platform === "win32";
const ORIGINAL_ENV = { ...process.env };
const TEMP_DIRS = [];

const VERIFY_SCRIPT = `
import { writeFileSync } from "node:fs";

const mode = process.argv[2] ?? "ok";
if (mode === "fail") {
  process.stdout.write("UNTRUSTED_STDOUT_SHOULD_NOT_LEAK");
  process.stderr.write("UNTRUSTED_STDERR_SHOULD_NOT_LEAK");
  process.exit(3);
}
if (mode === "sleep") {
  setInterval(() => {}, 1000);
} else if (mode === "env") {
  writeFileSync(process.argv[3], JSON.stringify(process.env));
  process.exit(0);
} else if (mode === "flood") {
  for (let index = 0; index < 64; index += 1) {
    process.stdout.write("x".repeat(65536));
    process.stderr.write("y".repeat(65536));
  }
  process.exit(0);
} else {
  process.exit(0);
}
`;

function restoreEnvironment() {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(ORIGINAL_ENV, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
}

function cleanupTempDirs() {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup only.
    }
  }
}

function makeTempDir(prefix = "dsh-execution-config-") {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeCli(base) {
  const file = path.join(base, WINDOWS ? "fake-dsh.cmd" : "fake-dsh");
  if (WINDOWS) {
    writeFileSync(file, "@echo off\r\nexit /b 0\r\n", "utf8");
  } else {
    writeFileSync(file, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(file, 0o755);
  }
  return file;
}

function createFixture(options = {}) {
  const base = makeTempDir();
  const stateDir = options.stateDir ?? path.join(base, "state");
  const rootA = options.rootA ?? path.join(base, "root-a");
  const rootB = options.rootB ?? path.join(base, "root-b");
  if (!options.skipStateCreation && !existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
  if (!options.skipRootCreation && !existsSync(rootA)) mkdirSync(rootA, { recursive: true });
  if (!options.skipRootCreation && !existsSync(rootB)) mkdirSync(rootB, { recursive: true });

  const cli = options.cli ?? writeCli(base);
  const verifier = path.join(base, "verify.mjs");
  if (!existsSync(verifier)) writeFileSync(verifier, VERIFY_SCRIPT, "utf8");

  const commands = options.commands ?? {
    check: { file: process.execPath, args: [verifier, options.mode ?? "ok"] },
  };
  const document = options.document ?? {
    stateDir,
    cli,
    roots: { a: rootA, b: rootB },
    commands,
    ptc: options.ptc ?? false,
    judge: options.judge ?? false,
  };
  const configPath = path.join(base, "execution.json");
  writeFileSync(configPath, JSON.stringify(document), "utf8");

  return {
    base,
    stateDir,
    rootA,
    rootB,
    cli,
    verifier,
    commands,
    document,
    configPath,
    use() {
      process.env[EXECUTION_CONFIG_ENV] = configPath;
    },
  };
}

function preparedFixture(options = {}) {
  const fixture = createFixture(options);
  fixture.use();
  fixture.config = prepareExecution();
  return fixture;
}

describe("execution configuration", () => {
  afterEach(() => {
    restoreEnvironment();
    cleanupTempDirs();
  });

  test("reads the private JSON, initializes fresh state, and isolates the environment", () => {
    const fixture = preparedFixture();
    const config = fixture.config;

    assert.equal(config.stateDir, realpathSync.native(fixture.stateDir));
    assert.equal(config.cli, realpathSync.native(fixture.cli));
    assert.equal(config.roots.a, realpathSync.native(fixture.rootA));
    assert.equal(config.roots.b, realpathSync.native(fixture.rootB));
    assert.equal(config.commands.check.file, realpathSync.native(process.execPath));
    assert.deepEqual(config.commands.check.args, fixture.document.commands.check.args);
    assert.equal(config.ptc, false);
    assert.equal(config.judge, false);
    assert.equal(process.env[EXECUTION_CONFIG_ENV], undefined);

    assert.equal(process.env.DSH_HOME, config.stateDir);
    assert.equal(process.env.DSH_HEADLESS_HOME, config.stateDir);
    assert.equal(process.env.DSH_HEADLESS_RUNS, path.join(config.stateDir, "runs"));
    assert.equal(process.env.DSH_HEADLESS_JOBS, path.join(config.stateDir, "jobs"));
    assert.equal(process.env.DSH_HEADLESS_LEDGER, path.join(config.stateDir, "ledger.jsonl"));
    assert.equal(process.env.DSH_HEADLESS_PROFILE, "headless");
    assert.equal(process.env.DSH_PROFILE, "headless");
    assert.equal(process.env.DSH_HEADLESS_BOOTSTRAP, "0");
    assert.equal(process.env.DSH_HEADLESS_FORCE_NPX, undefined);
    assert.equal(process.env.DSH_CLI, config.cli);
    assert.equal(process.env.DSH_HEADLESS_DESKTOP, "0");

    assert.ok(existsSync(path.join(config.stateDir, EXECUTION_STATE_MARKER)));
    assert.equal(existsSync(path.join(config.stateDir, "jobs")), false);
  });

  test("reopens an owned state directory without changing it", () => {
    const fixture = preparedFixture();
    const marker = readFileSync(path.join(fixture.config.stateDir, EXECUTION_STATE_MARKER), "utf8");

    fixture.use();
    const reopened = prepareExecution();
    assert.equal(reopened.stateDir, fixture.config.stateDir);
    assert.equal(
      readFileSync(path.join(reopened.stateDir, EXECUTION_STATE_MARKER), "utf8"),
      marker,
    );
  });

  test("rejects a redirected runs directory on reopen", (t) => {
    const fixture = preparedFixture();
    const outside = path.join(fixture.base, "outside-runs");
    mkdirSync(outside);
    const runs = path.join(fixture.config.stateDir, "runs");
    try {
      symlinkSync(outside, runs, WINDOWS ? "junction" : "dir");
    } catch {
      t.skip("the host cannot create a directory symbolic link or junction");
      return;
    }

    fixture.use();
    assert.throws(() => prepareExecution(), /symbolic link|junction/i);
  });

  test("rejects a hard-linked ledger on reopen", (t) => {
    const fixture = preparedFixture();
    const outside = path.join(fixture.base, "outside-ledger.jsonl");
    writeFileSync(outside, "foreign ledger\n", "utf8");
    try {
      linkSync(outside, path.join(fixture.config.stateDir, "ledger.jsonl"));
    } catch {
      t.skip("the host cannot create hard links");
      return;
    }

    fixture.use();
    assert.throws(() => prepareExecution(), /hard link/i);
  });

  test("rejects a state directory that is not empty and is not marked", () => {
    const fixture = createFixture();
    writeFileSync(path.join(fixture.stateDir, "foreign.txt"), "not ours", "utf8");
    fixture.use();
    assert.throws(() => prepareExecution(), /stateDir is not empty|execution state marker/i);
  });

  test("rejects a symbolic-link state directory", (t) => {
    const fixture = createFixture();
    const realState = path.join(fixture.base, "real-state");
    mkdirSync(realState);
    const link = path.join(fixture.base, "state-link");
    try {
      symlinkSync(realState, link, WINDOWS ? "junction" : "dir");
    } catch {
      t.skip("the host cannot create a directory symbolic link");
      return;
    }
    const document = {
      ...fixture.document,
      stateDir: link,
    };
    writeFileSync(fixture.configPath, JSON.stringify(document), "utf8");
    fixture.use();
    assert.throws(() => prepareExecution(), /symbolic link/i);
  });

  test("rejects overlapping state and configured roots", () => {
    const nestedState = createFixture({ skipStateCreation: true });
    mkdirSync(path.join(nestedState.rootA, "state"), { recursive: true });
    writeFileSync(
      nestedState.configPath,
      JSON.stringify({ ...nestedState.document, stateDir: path.join(nestedState.rootA, "state") }),
      "utf8",
    );
    nestedState.use();
    assert.throws(() => prepareExecution(), /must not overlap/i);

    restoreEnvironment();
    cleanupTempDirs();

    const nestedRoot = createFixture({ skipRootCreation: true });
    mkdirSync(path.join(nestedRoot.stateDir, "root-b"), { recursive: true });
    writeFileSync(
      nestedRoot.configPath,
      JSON.stringify({
        ...nestedRoot.document,
        roots: { a: nestedRoot.rootA, b: path.join(nestedRoot.stateDir, "root-b") },
      }),
      "utf8",
    );
    mkdirSync(nestedRoot.rootA, { recursive: true });
    nestedRoot.use();
    assert.throws(() => prepareExecution(), /must not overlap/i);
  });

  test("supports arbitrary named roots and rejects overlapping roots", () => {
    const named = createFixture();
    writeFileSync(
      named.configPath,
      JSON.stringify({
        ...named.document,
        roots: { primary: named.rootA, secondary: named.rootB },
      }),
      "utf8",
    );
    named.use();
    const config = prepareExecution();
    assert.equal(config.roots.primary, realpathSync.native(named.rootA));
    assert.equal(config.roots.secondary, realpathSync.native(named.rootB));

    restoreEnvironment();
    cleanupTempDirs();

    const nested = createFixture({ skipRootCreation: true });
    const nestedB = path.join(nested.rootA, "nested-b");
    mkdirSync(nestedB, { recursive: true });
    writeFileSync(
      nested.configPath,
      JSON.stringify({ ...nested.document, roots: { a: nested.rootA, b: nestedB } }),
      "utf8",
    );
    nested.use();
    assert.throws(() => prepareExecution(), /must not overlap/i);
  });

  test("requires an existing state directory", () => {
    const fixture = createFixture({ skipStateCreation: true });
    fixture.use();
    assert.throws(() => prepareExecution(), /stateDir must already exist/i);
  });

  test("rejects relative paths before touching state", () => {
    const fixture = createFixture();
    writeFileSync(
      fixture.configPath,
      JSON.stringify({ ...fixture.document, stateDir: "relative-state" }),
      "utf8",
    );
    fixture.use();
    assert.throws(() => prepareExecution(), /fully-qualified absolute path/i);
    assert.equal(process.env[EXECUTION_CONFIG_ENV], undefined);
  });

  test("rejects missing required fields and unknown fields", () => {
    const fixture = createFixture();
    const { judge: _judge, ...withoutJudge } = fixture.document;
    writeFileSync(fixture.configPath, JSON.stringify(withoutJudge), "utf8");
    fixture.use();
    assert.throws(() => prepareExecution(), /must contain exactly/i);

    restoreEnvironment();

    const extra = createFixture();
    writeFileSync(
      extra.configPath,
      JSON.stringify({ ...extra.document, extra: true }),
      "utf8",
    );
    extra.use();
    assert.throws(() => prepareExecution(), /unknown fields/i);
  });

  test("requires boolean capability flags and carries opt-in values", () => {
    const invalidPtc = createFixture();
    writeFileSync(
      invalidPtc.configPath,
      JSON.stringify({ ...invalidPtc.document, ptc: "false" }),
      "utf8",
    );
    invalidPtc.use();
    assert.throws(() => prepareExecution(), /ptc must be a boolean/i);

    restoreEnvironment();

    const invalidJudge = createFixture();
    writeFileSync(
      invalidJudge.configPath,
      JSON.stringify({ ...invalidJudge.document, judge: 0 }),
      "utf8",
    );
    invalidJudge.use();
    assert.throws(() => prepareExecution(), /judge must be a boolean/i);

    restoreEnvironment();

    const optIn = createFixture({ ptc: true, judge: true });
    optIn.use();
    const config = prepareExecution();
    assert.equal(config.ptc, true);
    assert.equal(config.judge, true);
  });

  test("requires at least one configured verification command", () => {
    const fixture = createFixture({ commands: {} });
    fixture.use();
    assert.throws(() => prepareExecution(), /at least one fixed verification command/i);
  });

  test("rejects non-literal command arguments and unknown command descriptors", () => {
    const badArgs = createFixture({
      commands: { check: { file: process.execPath, args: [1] } },
    });
    badArgs.use();
    assert.throws(() => prepareExecution(), /must be a string/i);

    restoreEnvironment();

    const badField = createFixture({
      commands: { check: { file: process.execPath, args: [], shell: true } },
    });
    badField.use();
    assert.throws(() => prepareExecution(), /unknown fields/i);
  });

  test("rejects config, CLI, commands, and script dependencies inside worker trees", () => {
    const configInRoot = createFixture();
    const nestedConfig = path.join(configInRoot.rootA, "execution.json");
    writeFileSync(nestedConfig, JSON.stringify(configInRoot.document), "utf8");
    process.env[EXECUTION_CONFIG_ENV] = nestedConfig;
    assert.throws(() => prepareExecution(), /owner-controlled paths outside|must not be inside/i);

    restoreEnvironment();
    cleanupTempDirs();

    const cliInRoot = createFixture();
    const cli = writeCli(cliInRoot.rootA);
    writeFileSync(
      cliInRoot.configPath,
      JSON.stringify({ ...cliInRoot.document, cli }),
      "utf8",
    );
    cliInRoot.use();
    assert.throws(() => prepareExecution(), /owner-controlled paths outside|must not be inside/i);

    restoreEnvironment();
    cleanupTempDirs();

    const toolInRoot = createFixture();
    const tool = path.join(toolInRoot.rootA, "root-owned-tool.mjs");
    writeFileSync(tool, VERIFY_SCRIPT, "utf8");
    writeFileSync(
      toolInRoot.configPath,
      JSON.stringify({
        ...toolInRoot.document,
        commands: { check: { file: tool, args: [] } },
      }),
      "utf8",
    );
    toolInRoot.use();
    assert.throws(() => prepareExecution(), /owner-controlled paths outside|must not be inside/i);

    writeFileSync(
      toolInRoot.configPath,
      JSON.stringify({
        ...toolInRoot.document,
        commands: { check: { file: process.execPath, args: [tool, "ok"] } },
      }),
      "utf8",
    );
    toolInRoot.use();
    assert.throws(() => prepareExecution(), /owner-controlled paths outside|must not be inside/i);
  });

  test("requires a .cmd CLI on Windows", (t) => {
    if (!WINDOWS) {
      t.skip("Windows-only CLI extension rule");
      return;
    }
    const fixture = createFixture();
    const cli = path.join(fixture.base, "fake-dsh.exe");
    writeFileSync(cli, "not an executable", "utf8");
    writeFileSync(
      fixture.configPath,
      JSON.stringify({ ...fixture.document, cli }),
      "utf8",
    );
    fixture.use();
    assert.throws(() => prepareExecution(), /\.cmd/i);
  });
});

describe("fixed verification", () => {
  afterEach(() => {
    restoreEnvironment();
    cleanupTempDirs();
  });

  test("returns success with a confirmed cleanup", async () => {
    const fixture = preparedFixture();
    const result = await verifyFixed(
      { verification: { command: "check" }, cwd: fixture.config.roots.a, timeoutSec: 10 },
      fixture.config,
    );
    assert.deepEqual(result, {
      ok: true,
      exitCode: 0,
      summary: 'Verification command "check" passed.',
      cleanupConfirmed: true,
    });
  });

  test("keeps a completed exit when the signal aborts after the child exits", async () => {
    const fixture = preparedFixture();
    const marker = path.join(fixture.base, "signal-aborted-after-exit");
    // The verifier writes the marker synchronously before it exits, so this fake
    // signal can only report aborted once the child has completed. Arming it on
    // listener registration keeps the pre-spawn reads false without relying on
    // timing.
    let armed = false;
    const signal = {
      get aborted() {
        return armed && existsSync(marker);
      },
      addEventListener() {
        armed = true;
      },
      removeEventListener() {},
    };
    fixture.config.commands.check = {
      file: process.execPath,
      args: [fixture.verifier, "env", marker],
    };

    const result = await verifyFixed(
      {
        verification: { command: "check" },
        cwd: fixture.config.roots.a,
        signal,
        timeoutSec: 10,
      },
      fixture.config,
    );

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.cleanupConfirmed, true);
    assert.equal(result.summary, 'Verification command "check" passed.');
  });

  test("reports a definite nonzero failure without leaking output", async () => {
    const fixture = preparedFixture({ mode: "fail" });
    process.env.DSH_TEST_SECRET = "provider-secret-must-not-appear";
    const result = await verifyFixed(
      { verification: { command: "check" }, cwd: fixture.config.roots.a, timeoutSec: 10 },
      fixture.config,
    );
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 3);
    assert.equal(result.cleanupConfirmed, true);
    assert.match(result.summary, /check/);
    assert.match(result.summary, /3/);
    assert.doesNotMatch(result.summary, /UNTRUSTED|provider-secret/i);
  });

  test("does not pass secret environment variables to the verifier", async () => {
    const fixture = createFixture();
    const envFile = path.join(fixture.base, "verify-env.json");
    const document = {
      ...fixture.document,
      commands: {
        check: { file: process.execPath, args: [fixture.verifier, "env", envFile] },
      },
    };
    writeFileSync(fixture.configPath, JSON.stringify(document), "utf8");
    fixture.use();
    const config = prepareExecution();
    process.env.DSH_TEST_SECRET = "provider-secret-must-not-appear";
    process.env.DSH_DESKTOP_TOKEN = "desktop-token-must-not-appear";

    const result = await verifyFixed(
      { verification: { command: "check" }, cwd: config.roots.a, timeoutSec: 10 },
      config,
    );
    assert.equal(result.ok, true);
    const childEnv = JSON.parse(readFileSync(envFile, "utf8"));
    assert.equal(childEnv.DSH_TEST_SECRET, undefined);
    assert.equal(childEnv.DSH_DESKTOP_TOKEN, undefined);
    assert.equal(childEnv[EXECUTION_CONFIG_ENV], undefined);
    assert.equal(childEnv.DSH_HOME, config.stateDir);
    assert.equal(childEnv.DSH_HEADLESS_BOOTSTRAP, "0");
    assert.equal(childEnv.DSH_HEADLESS_DESKTOP, "0");
  });

  test("reports a timeout as uncertain with confirmed cleanup", async () => {
    const fixture = preparedFixture({ mode: "sleep" });
    const result = await verifyFixed(
      { verification: { command: "check" }, cwd: fixture.config.roots.a, timeoutSec: 0.4 },
      fixture.config,
    );
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.cleanupConfirmed, true);
    assert.match(result.summary, /timed out/i);
  });

  test("bounds output from a flooding verifier", async () => {
    const fixture = preparedFixture({ mode: "flood" });
    const result = await verifyFixed(
      { verification: { command: "check" }, cwd: fixture.config.roots.a, timeoutSec: 20 },
      fixture.config,
    );
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
  });

  test("rejects an unknown verification id", async () => {
    const fixture = preparedFixture();
    const result = await verifyFixed(
      { verification: { command: "missing" }, cwd: fixture.config.roots.a, timeoutSec: 10 },
      fixture.config,
    );
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.cleanupConfirmed, true);
  });

  test("rejects a cwd outside the configured roots", async () => {
    const fixture = preparedFixture();
    const outside = makeTempDir("dsh-execution-outside-");
    const result = await verifyFixed(
      { verification: { command: "check" }, cwd: outside, timeoutSec: 10 },
      fixture.config,
    );
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.cleanupConfirmed, true);
  });

  test("does not launch after an already-aborted signal", async () => {
    const fixture = preparedFixture({ mode: "fail" });
    const controller = new AbortController();
    controller.abort();
    const result = await verifyFixed(
      {
        verification: { command: "check" },
        cwd: fixture.config.roots.a,
        signal: controller.signal,
        timeoutSec: 10,
      },
      fixture.config,
    );
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.cleanupConfirmed, true);
    assert.match(result.summary, /cancelled/i);
  });

  test("revalidates the configured executable before every run", async () => {
    const fixture = preparedFixture();
    fixture.config.commands.check.file = path.join(fixture.base, "deleted-verifier");
    const result = await verifyFixed(
      { verification: { command: "check" }, cwd: fixture.config.roots.a, timeoutSec: 10 },
      fixture.config,
    );
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.cleanupConfirmed, true);
  });
});

// The lifecycle lane is required, not optional: a missing runner must fail the
// suite instead of silently skipping every verification regression.
test("the module and its lifecycle runner are importable", () => {
  assert.equal(typeof prepareExecution, "function");
  assert.equal(typeof verifyFixed, "function");
  assert.equal(typeof createProcessLifecycle, "function");
});
