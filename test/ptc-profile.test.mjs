import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWindowsShell } from "../src/windows-shell.mjs";
import {
  DEFAULT_MAX_PARALLEL_SUB_CALLS,
  MAX_PARALLEL_SUB_CALLS,
  MIN_PARALLEL_SUB_CALLS,
  PTC_PROFILE_PATCH_FILENAME,
  writePtcProfilePatch,
} from "../src/ptc-profile.mjs";

const AUDITED_FIXTURE_VERSION = "0.2.2-rc.1";
const SYNTHETIC_API_KEY = "sk-test-ptc-fixture-0123456789abcdef";
const PROVIDER_KEY_ENV_VARS = [
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "ZAI_API_KEY",
  "GLM_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
];
const DEFAULT_PATCH = [
  "- id: tool-executor-native",
  "  disabled: true",
  "- id: tool-executor-ptc",
  "  disabled: false",
  "  config:",
  `    maxParallelSubCalls: ${DEFAULT_MAX_PARALLEL_SUB_CALLS}`,
  "",
].join("\n");

function makeWorkspace(t) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dsh-ptc-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, "20260101-000000-ptc001");
  mkdirSync(runDir);
  return { root, runDir };
}

function quoteWindowsArg(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/**
 * Capture child output through files, not pipes. Under the Windows DSH sandbox,
 * piped stdio can be denied as a named-pipe ACL violation; file descriptors with
 * windowsHide keep the subprocess hidden and avoid that route.
 */
function runCli(cli, args, { env, cwd, timeoutMs = 90000, label = "cli" }) {
  const stamp = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stdoutPath = path.join(cwd, `${stamp}.stdout.txt`);
  const stderrPath = path.join(cwd, `${stamp}.stderr.txt`);
  const stdoutFd = openSync(stdoutPath, "w");
  const stderrFd = openSync(stderrPath, "w");
  let result;
  try {
    if (process.platform === "win32") {
      const quotedArgs = args.map(quoteWindowsArg).join(" ");
      const isPath = /[\\/]/.test(cli) || /^[A-Za-z]:/.test(cli);
      const commandLine = isPath ? `""${cli}" ${quotedArgs}"` : `${cli} ${quotedArgs}`;
      result = spawnSync(resolveWindowsShell(), ["/d", "/s", "/c", commandLine], {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ["ignore", stdoutFd, stderrFd],
        timeout: timeoutMs,
      });
    } else {
      result = spawnSync(cli, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", stdoutFd, stderrFd],
        timeout: timeoutMs,
      });
    }
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }

  const stdout = readFileSync(stdoutPath, "utf8");
  const stderr = readFileSync(stderrPath, "utf8");
  if (result.error) {
    throw new Error(`${label} failed to launch: ${result.error.message}\nstderr: ${stderr}`);
  }
  return { exitCode: result.status, signal: result.signal, stdout, stderr };
}

function configBlock(text, id) {
  const marker = `- id: ${id}`;
  const start = text.indexOf(marker);
  if (start < 0) return "";
  const rest = text.slice(start + marker.length);
  const next = rest.search(/\n- id: /);
  return next < 0 ? rest : rest.slice(0, next);
}

function assertToolExecutorDefaults(config) {
  const native = configBlock(config, "tool-executor-native");
  const ptc = configBlock(config, "tool-executor-ptc");
  assert.ok(native, "dump-config must include tool-executor-native");
  assert.ok(ptc, "dump-config must include tool-executor-ptc");
  assert.ok(!/^\s+disabled:\s*true\s*$/m.test(native), "stock config must not disable tool-executor-native");
  assert.match(ptc, /^\s+disabled:\s*true\s*$/m, "stock config must disable tool-executor-ptc");
}

function assertPatchedToolExecutors(config) {
  const native = configBlock(config, "tool-executor-native");
  const ptc = configBlock(config, "tool-executor-ptc");
  assert.match(native, /^\s+disabled:\s*true\s*$/m, "patch must disable tool-executor-native");
  assert.match(ptc, /^\s+disabled:\s*false\s*$/m, "patch must enable tool-executor-ptc");
  assert.match(ptc, /^\s+maxParallelSubCalls:\s*2\s*$/m, "patch must set maxParallelSubCalls: 2");
  assert.ok(
    !/^\s+maxParallelSubCalls:/m.test(native),
    "maxParallelSubCalls must apply only to tool-executor-ptc",
  );
}

test("writes the exact fixed patch only inside the run directory", (t) => {
  const { root, runDir } = makeWorkspace(t);
  const outside = path.join(root, "outside.txt");
  writeFileSync(outside, "untouched", "utf8");

  const patchPath = writePtcProfilePatch(runDir);

  assert.equal(typeof patchPath, "string");
  assert.ok(path.isAbsolute(patchPath));
  assert.equal(path.dirname(patchPath), path.resolve(runDir));
  assert.equal(path.basename(patchPath), PTC_PROFILE_PATCH_FILENAME);
  assert.equal(readFileSync(patchPath, "utf8"), DEFAULT_PATCH);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
  assert.deepEqual(readdirSync(runDir), [PTC_PROFILE_PATCH_FILENAME]);
  assert.deepEqual(readdirSync(root).sort(), ["20260101-000000-ptc001", "outside.txt"]);
});

test("accepts only bounded integer maxParallelSubCalls values", (t) => {
  const { runDir } = makeWorkspace(t);

  for (const value of [MIN_PARALLEL_SUB_CALLS, DEFAULT_MAX_PARALLEL_SUB_CALLS, MAX_PARALLEL_SUB_CALLS]) {
    const patchPath = writePtcProfilePatch(runDir, { maxParallelSubCalls: value });
    assert.match(
      readFileSync(patchPath, "utf8"),
      new RegExp(`^    maxParallelSubCalls: ${value}$`, "m"),
    );
  }

  const invalid = [
    0,
    -1,
    MAX_PARALLEL_SUB_CALLS + 1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "2",
    null,
    true,
    {},
    [],
  ];
  for (const value of invalid) {
    assert.throws(
      () => writePtcProfilePatch(runDir, { maxParallelSubCalls: value }),
      /maxParallelSubCalls must be an integer between 1 and 8/,
    );
  }
});

test("rejects raw patch input and non-object options", (t) => {
  const { runDir } = makeWorkspace(t);

  for (const key of ["patch", "content", "config", "filename", "path"]) {
    assert.throws(
      () => writePtcProfilePatch(runDir, { maxParallelSubCalls: 2, [key]: "- id: injected" }),
      /does not accept raw patch input/,
    );
  }
  for (const options of [null, "patch", 2, []]) {
    assert.throws(() => writePtcProfilePatch(runDir, options), /options must be an object/);
  }
  assert.ok(!existsSync(path.join(runDir, PTC_PROFILE_PATCH_FILENAME)));
});

test("requires an existing real run directory and never creates one", (t) => {
  const { root, runDir } = makeWorkspace(t);
  const missing = path.join(root, "missing-run");
  assert.throws(() => writePtcProfilePatch(missing), /existing generated run directory/);
  assert.ok(!existsSync(missing));

  const file = path.join(root, "not-a-directory");
  writeFileSync(file, "x", "utf8");
  assert.throws(() => writePtcProfilePatch(file), /must be a directory/);

  const link = path.join(root, "linked-run");
  try {
    symlinkSync(runDir, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`symlink unavailable: ${error.code || error.message}`);
    return;
  }
  assert.throws(() => writePtcProfilePatch(link), /must not be a symbolic link/);
});

test("rejects a run directory reached through a parent junction on Windows", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows junction regression");
    return;
  }
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dsh-ptc-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const realParent = path.join(root, "real-parent");
  const runDir = path.join(realParent, "20260101-000000-ptc001");
  mkdirSync(runDir, { recursive: true });
  const junctionParent = path.join(root, "junction-parent");
  try {
    symlinkSync(realParent, junctionParent, "junction");
  } catch (error) {
    t.skip(`junction unavailable: ${error.code || error.message}`);
    return;
  }

  const throughJunction = path.join(junctionParent, path.basename(runDir));
  assert.throws(
    () => writePtcProfilePatch(throughJunction),
    /must not be a symbolic link or junction/,
  );
  assert.ok(!existsSync(path.join(runDir, PTC_PROFILE_PATCH_FILENAME)));
});

test("refuses to overwrite a symlink at the patch path", (t) => {
  const { root, runDir } = makeWorkspace(t);
  const outside = path.join(root, "outside.txt");
  writeFileSync(outside, "untouched", "utf8");
  const patchPath = path.join(runDir, PTC_PROFILE_PATCH_FILENAME);
  try {
    symlinkSync(outside, patchPath, "file");
  } catch (error) {
    t.skip(`file symlink unavailable: ${error.code || error.message}`);
    return;
  }
  assert.throws(() => writePtcProfilePatch(runDir), /Refusing to overwrite a symbolic link/);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
});

test("refuses to overwrite a multiply-linked patch target", (t) => {
  const { root, runDir } = makeWorkspace(t);
  const outside = path.join(root, "outside.txt");
  writeFileSync(outside, "untouched", "utf8");
  const patchPath = path.join(runDir, PTC_PROFILE_PATCH_FILENAME);
  try {
    linkSync(outside, patchPath);
  } catch (error) {
    t.skip(`hard link unavailable: ${error.code || error.message}`);
    return;
  }
  assert.throws(() => writePtcProfilePatch(runDir), /Refusing to overwrite a multiply-linked file/);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
});

test("overwrites only the run-owned patch on repeat calls", (t) => {
  const { runDir } = makeWorkspace(t);
  const other = path.join(runDir, "result.json");
  writeFileSync(other, "keep", "utf8");

  const first = writePtcProfilePatch(runDir, { maxParallelSubCalls: 2 });
  const second = writePtcProfilePatch(runDir, { maxParallelSubCalls: 3 });

  assert.equal(first, second);
  assert.equal(readFileSync(other, "utf8"), "keep");
  assert.match(readFileSync(second, "utf8"), /^    maxParallelSubCalls: 3$/m);
  assert.deepEqual(readdirSync(runDir).sort(), [PTC_PROFILE_PATCH_FILENAME, "result.json"]);
});

test(
  "opt-in local DSH runtime: dump-config before/after the patch and --version separately",
  {
    skip: process.env.DSH_PTC_FIXTURE_CLI
      ? false
      : "set DSH_PTC_FIXTURE_CLI to an absolute dsh CLI path (E:/dsh/resources/runtime/cli/bin/dsh.cmd) to run",
    timeout: 120000,
  },
  (t) => {
    const cli = process.env.DSH_PTC_FIXTURE_CLI;
    assert.ok(path.isAbsolute(cli), "DSH_PTC_FIXTURE_CLI must be an absolute path");
    assert.ok(existsSync(cli), `DSH_PTC_FIXTURE_CLI not found: ${cli}`);

    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dsh-ptc-runtime-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const dshHome = path.join(root, "dsh-home");
    const userProfile = path.join(root, "userprofile");
    const headlessHome = path.join(root, "headless");
    const runsDir = path.join(root, "runs");
    const runDir = path.join(runsDir, "20260101-000000-ptc001");
    const tempDir = path.join(root, "tmp");
    const appData = path.join(root, "appdata");
    const ledger = path.join(root, "ledger.jsonl");
    for (const dir of [
      dshHome,
      userProfile,
      headlessHome,
      runDir,
      tempDir,
      path.join(appData, "Local"),
      path.join(appData, "Roaming"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    const env = {
      ...process.env,
      DSH_HOME: dshHome,
      USERPROFILE: userProfile,
      HOME: userProfile,
      APPDATA: path.join(appData, "Roaming"),
      LOCALAPPDATA: path.join(appData, "Local"),
      TEMP: tempDir,
      TMP: tempDir,
      DSH_HEADLESS_HOME: headlessHome,
      DSH_HEADLESS_RUNS: runsDir,
      DSH_HEADLESS_LEDGER: ledger,
      DSH_HEADLESS_BOOTSTRAP: "0",
      DEEPSEEK_API_KEY: SYNTHETIC_API_KEY,
    };
    for (const key of Object.keys(env)) {
      const kept = {
        DSH_HOME: true,
        DSH_HEADLESS_HOME: true,
        DSH_HEADLESS_RUNS: true,
        DSH_HEADLESS_LEDGER: true,
        DSH_HEADLESS_BOOTSTRAP: true,
      };
      if (key.startsWith("DSH_") && !(key in kept)) delete env[key];
    }
    delete env.DSH_CLI;
    delete env.DSH_PTC_FIXTURE_CLI;
    delete env.DSH_HEADLESS_FORCE_NPX;
    delete env.DSH_HEADLESS_PROFILE;
    delete env.DSH_MODEL;
    delete env.DSH_PROVIDER;
    for (const key of PROVIDER_KEY_ENV_VARS) delete env[key];
    env.DEEPSEEK_API_KEY = SYNTHETIC_API_KEY;

    const rootPrefix = path.resolve(root) + path.sep;
    for (const key of ["DSH_HOME", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "DSH_HEADLESS_HOME", "DSH_HEADLESS_RUNS", "DSH_HEADLESS_LEDGER"]) {
      assert.ok(path.resolve(env[key]).startsWith(rootPrefix), `${key} must stay under the hermetic temp root`);
    }
    assert.equal(env.DSH_HEADLESS_BOOTSTRAP, "0");
    for (const key of PROVIDER_KEY_ENV_VARS) {
      assert.equal(
        env[key],
        key === "DEEPSEEK_API_KEY" ? SYNTHETIC_API_KEY : undefined,
        `${key} must be scrubbed so only the synthetic credential remains`,
      );
    }

    const run = (args, label) => runCli(cli, args, { env, cwd: root, label });

    const before = run(["--profile", "headless", "--dump-config"], "before");
    assert.equal(before.exitCode, 0, `stock dump-config failed: ${before.stderr}`);
    assertToolExecutorDefaults(before.stdout);

    const patchPath = writePtcProfilePatch(runDir, { maxParallelSubCalls: 2 });
    assert.equal(readFileSync(patchPath, "utf8"), DEFAULT_PATCH);
    assert.ok(path.resolve(patchPath).startsWith(rootPrefix), "patch must stay inside the temp root");

    const after = run(["--profile", "headless", "--patch", patchPath, "--dump-config"], "after");
    assert.equal(after.exitCode, 0, `patched dump-config failed: ${after.stderr}`);
    assert.notEqual(after.stdout, before.stdout);
    assertPatchedToolExecutors(after.stdout);

    const versionRun = run(["--version"], "version");
    assert.equal(versionRun.exitCode, 0, `--version failed: ${versionRun.stderr}`);
    const actualVersion =
      versionRun.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => /^\d+\.\d+\.\d+/.test(line)) || null;
    assert.equal(
      actualVersion,
      AUDITED_FIXTURE_VERSION,
      `expected the independently audited local fixture ${AUDITED_FIXTURE_VERSION}, got ${JSON.stringify(actualVersion)}`,
    );
    t.diagnostic(`DSH_PTC_FIXTURE_CLI=${cli}`);
    t.diagnostic(`--version=${actualVersion}`);
    t.diagnostic(`dump-config bytes before=${before.stdout.length} after=${after.stdout.length}`);
  },
);
