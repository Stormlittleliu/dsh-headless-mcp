import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "bin", "mcp-execution.mjs");
const fixtureScript = path.join(here, "fixtures", "execution-cli.mjs");
const fixtureCli =
  process.platform === "win32"
    ? path.join(here, "fixtures", "execution-cli.cmd")
    : fixtureScript;

if (process.platform !== "win32") chmodSync(fixtureScript, 0o755);

const TOOL_NAMES = [
  "dsh_allocate",
  "dsh_batch",
  "dsh_cancel",
  "dsh_program",
  "dsh_resume",
  "dsh_start",
  "dsh_status",
];

/**
 * A deliberately narrow environment. It contains only host essentials plus a
 * synthetic, never-used provider credential; inherited DSH_* and real provider
 * credentials are removed so the test cannot touch the customer profile.
 */
function fixtureEnv(extra = {}) {
  const names =
    process.platform === "win32"
      ? [
          "SystemRoot",
          "SystemDrive",
          "Path",
          "PATHEXT",
          "ComSpec",
          "TEMP",
          "TMP",
          "USERPROFILE",
          "HOMEDRIVE",
          "HOMEPATH",
          "APPDATA",
          "LOCALAPPDATA",
          "PROGRAMFILES",
          "PROCESSOR_ARCHITECTURE",
          "USERNAME",
        ]
      : ["HOME", "PATH", "TMPDIR", "TEMP", "TMP", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL"];

  const env = {};
  for (const name of names) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  for (const name of Object.keys(env)) {
    if (/^(?:DSH_|DEEPSEEK_|ANTHROPIC_|OPENAI_|MOONSHOT_|KIMI_|ZAI_|GLM_|GEMINI_|GOOGLE_)/i.test(name)) {
      delete env[name];
    }
  }
  return {
    ...env,
    DEEPSEEK_API_KEY: "sk-test-fake-execution-only",
    DSH_HEADLESS_BOOTSTRAP: "0",
    DSH_HEADLESS_TEST: "1",
    ...extra,
  };
}

function makeWorkspace(name, overrides = {}) {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `dsh-exec-${name}-`)));
  const stateDir = path.join(base, "state");
  const a = path.join(base, "a");
  const b = path.join(base, "b");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });

  const marker = path.join(base, "verified.ok");
  const configPath = path.join(base, "execution.json");
  const config = {
    stateDir,
    cli: fixtureCli,
    roots: { a, b },
    commands: { check: { file: process.execPath, args: [fixtureScript, "--verify", marker] } },
    ptc: false,
    judge: false,
    ...overrides,
  };
  writeFileSync(configPath, JSON.stringify(config), { encoding: "utf8", mode: 0o600 });
  return { base, stateDir, a, b, marker, configPath, config };
}

async function openServer(t, workspace, envExtra = {}) {
  const client = new Client({ name: "execution-integration-test", version: "1.0.0" });
  t.after(async () => {
    try {
      await client.close();
    } catch {
      // A failed connection has nothing to close.
    }
    try {
      rmSync(workspace.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows can briefly retain a child log handle after cancellation.
    }
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: fixtureEnv({
        DSH_EXECUTION_CONFIG: workspace.configPath,
        // These tests exercise the explicit legacy seven-tool surface only.
        DSH_LEGACY_TOOLS: "1",
        ...envExtra,
      }),
      stderr: "ignore",
    }),
  );
  return client;
}

function parse(result) {
  assert.equal(result.content?.length, 1, "expected exactly one JSON text item");
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

async function call(client, name, args) {
  return client.callTool({ name, arguments: args });
}

async function waitFor(client, jobId, predicate, timeoutMs = 25000) {
  const started = Date.now();
  let last;
  for (;;) {
    const result = await call(client, "dsh_status", { jobId });
    last = parse(result);
    if (predicate(last)) return last;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for job ${jobId}; last state=${last?.state}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function waitForFile(file, timeoutMs = 10000) {
  const started = Date.now();
  while (!existsSync(file)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function readArgLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function argLogCount(file) {
  try {
    return readArgLog(file).length;
  } catch {
    // A concurrent append can briefly expose a partial final line.
    return 0;
  }
}

function readReadyPid(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return Number.isInteger(value?.pid) && value.pid > 0 ? value.pid : null;
  } catch {
    // The hang fixture may be between truncate and write.
    return null;
  }
}

function isProcessAlive(pid) {
  try {
    // Signal 0 only probes existence; it never terminates the process.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Windows can report EPERM for a live process the caller may not signal.
    return error?.code === "EPERM";
  }
}

async function waitForCondition(predicate, description, timeoutMs = 15000, intervalMs = 25) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function withTimeout(promise, timeoutMs, description) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${description}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("tools/list exposes exactly the seven execution tools and no legacy surface", async (t) => {
  const workspace = makeWorkspace("tools");
  const client = await openServer(t, workspace);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();

  assert.deepEqual(names, TOOL_NAMES);
  assert.equal(tools.length, 7);
  for (const legacy of [
    "dsh_execute",
    "dsh_run_plan",
    "dsh_scout",
    "dsh_sessions",
    "dsh_transcript",
    "dsh_usage",
    "dsh_runtime",
    "dsh_models",
    "dsh_auth",
    "dsh_doctor",
    "dsh_desktop_send",
    "dsh_desktop_execute",
    "dsh_desktop_result",
  ]) {
    assert.equal(names.includes(legacy), false, `legacy tool ${legacy} must not exist`);
  }

  const start = tools.find((tool) => tool.name === "dsh_start");
  assert.deepEqual(start.inputSchema.required, ["root", "task", "verifyId"]);
  assert.equal(start.inputSchema.additionalProperties, false);
  assert.deepEqual(start.inputSchema.properties.permission.enum, [
    "read-only",
    "workspace-write",
  ]);
  const status = tools.find((tool) => tool.name === "dsh_status");
  assert.deepEqual(status.inputSchema.required, ["jobId"]);
  const allocate = tools.find((tool) => tool.name === "dsh_allocate");
  assert.deepEqual(allocate.inputSchema.required, ["request"]);
});

test("unsafe inputs, session overrides, and command injection are rejected as JSON errors", async (t) => {
  const workspace = makeWorkspace("invalid");
  const client = await openServer(t, workspace);

  const cases = [
    ["dsh_start", { root: "a", task: "x", verifyId: "check", session_id: "override" }],
    ["dsh_start", { root: "a", task: "x", verifyId: "check", permission: "danger-full-access" }],
    ["dsh_start", { root: "missing", task: "x", verifyId: "check" }],
    ["dsh_start", { root: "a", task: "x", verifyId: "check; Start-Process calc" }],
    ["dsh_resume", { jobId: "job-1", action: "continue" }],
    ["dsh_resume", { jobId: "job-1", action: "danger-full-access" }],
    ["dsh_program", { root: "a", operations: [{ op: "command", name: "git", args: ["status"] }] }],
    ["dsh_batch", { items: [{ id: "x", root: "a", task: "x", command: "calc.exe" }] }],
  ];

  for (const [name, args] of cases) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, `${name} should reject ${JSON.stringify(args)}`);
    const payload = parse(result);
    assert.equal(payload.ok, false);
    assert.equal(typeof payload.error.code, "string");
    assert.equal(typeof payload.error.message, "string");
  }

  const stillAlive = await client.listTools();
  assert.equal(stillAlive.tools.length, 7);
});

test("verification fails, repairs in the same session, then succeeds with a fixed argv verifier", async (t) => {
  const workspace = makeWorkspace("repair");
  const argLog = path.join(workspace.base, "args.jsonl");
  const client = await openServer(t, workspace, {
    EXECUTION_FIXTURE_ARG_LOG: argLog,
    EXECUTION_FIXTURE_MARKER: workspace.marker,
    EXECUTION_FIXTURE_SESSION: "fixture-session-1",
  });

  const task = "repair this exact task text";
  const started = await call(client, "dsh_start", {
    root: "a",
    task,
    verifyId: "check",
    timeoutSec: 30,
    permission: "read-only",
  });
  assert.equal(started.isError, undefined);
  const { jobId } = parse(started);
  assert.equal(typeof jobId, "string");

  const snapshot = await waitFor(client, jobId, (value) => value.state === "succeeded");
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.sessionId, "fixture-session-1");
  assert.ok(snapshot.attempts >= 2);
  assert.equal(snapshot.repairs, 1);
  assert.equal(snapshot.verification.ok, true);
  assert.equal(snapshot.verification.exitCode, 0);
  assert.equal(snapshot.lastRun.ok, true);
  assert.equal(existsSync(workspace.marker), true);

  const invocations = readArgLog(argLog);
  assert.ok(invocations.length >= 2, "expected a fresh run and a repair run");
  assert.equal(invocations[0].explicitSession, null);
  assert.ok(
    invocations.some(
      (entry) => entry.explicitSession === "fixture-session-1" && entry.sessionId === "fixture-session-1",
    ),
    "repair run must continue the known session",
  );

  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(task), false, "status must not echo raw task text");
  assert.equal(serialized.includes("sk-test-fake-execution-only"), false);
});

test("cancellation is observable and terminal", async (t) => {
  const workspace = makeWorkspace("cancel");
  const ready = path.join(workspace.base, "started.json");
  const client = await openServer(t, workspace, {
    EXECUTION_FIXTURE_MODE: "hang",
    EXECUTION_FIXTURE_READY: ready,
  });

  const started = await call(client, "dsh_start", {
    root: "a",
    task: "stay alive until cancelled",
    verifyId: "check",
    timeoutSec: 30,
    permission: "read-only",
  });
  const { jobId } = parse(started);
  await waitForFile(ready);

  const cancelled = parse(await call(client, "dsh_cancel", { jobId }));
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.busy, false);

  const settled = await waitFor(client, jobId, (value) => value.state === "cancelled");
  assert.equal(settled.busy, false);
  assert.equal(JSON.stringify(settled).includes("sk-test-fake-execution-only"), false);
});

test("two batch roots run concurrently through the fixture barrier", async (t) => {
  const workspace = makeWorkspace("batch");
  const barrier = path.join(workspace.base, "barrier");
  mkdirSync(barrier);
  const client = await openServer(t, workspace, {
    EXECUTION_FIXTURE_MODE: "barrier",
    EXECUTION_FIXTURE_BARRIER: barrier,
  });

  const result = await call(client, "dsh_batch", {
    items: [
      {
        id: "first",
        root: "a",
        task: "batch task a",
        timeoutSec: 30,
        permission: "workspace-write",
      },
      {
        id: "second",
        root: "b",
        task: "batch task b",
        timeoutSec: 30,
        permission: "workspace-write",
      },
    ],
  });
  assert.equal(result.isError, undefined);
  const payload = parse(result);
  assert.equal(payload.receipts.length, 2);
  assert.deepEqual(
    payload.receipts.map((receipt) => receipt.id),
    ["first", "second"],
  );
  for (const receipt of payload.receipts) {
    assert.equal(receipt.status, "ok");
    assert.equal(receipt.ok, true);
    assert.equal(receipt.timedOut, false);
    assert.equal(receipt.cancelled, false);
    assert.equal(receipt.result?.ok, true);
    assert.equal(receipt.result?.text, undefined, "batch receipts must not expose transcripts");
    assert.equal(receipt.result?.logs, undefined, "batch receipts must not expose log paths");
  }
  assert.equal(existsSync(path.join(barrier, "a.ready")), true);
  assert.equal(existsSync(path.join(barrier, "b.ready")), true);
});

test(
  "aborting dsh_batch terminates the running items, skips the queued item, and keeps the transport usable",
  { timeout: 45000 },
  async (t) => {
    const workspace = makeWorkspace("batch-cancel");
    const ready = path.join(workspace.base, "ready.json");
    const argLog = path.join(workspace.base, "args.jsonl");
    writeFileSync(path.join(workspace.a, "probe.txt"), "post-cancel program works\n");
    const client = await openServer(t, workspace, {
      EXECUTION_FIXTURE_MODE: "hang",
      EXECUTION_FIXTURE_READY: ready,
      EXECUTION_FIXTURE_ARG_LOG: argLog,
    });

    const controller = new AbortController();
    t.after(() => controller.abort(new Error("test cleanup")));

    // The hang fixture writes one READY file, so whichever process writes last
    // is the pid that can be observed directly. Poll while both slots launch to
    // retain every pid that becomes visible before one overwrites the other.
    const observedPids = new Set();
    const pending = client
      .callTool(
        {
          name: "dsh_batch",
          arguments: {
            items: ["first", "second", "third"].map((id) => ({
              id,
              root: "a",
              task: `hang until cancellation: ${id}`,
              timeoutSec: 30,
              permission: "read-only",
            })),
          },
        },
        undefined,
        { signal: controller.signal, timeout: 20000 },
      )
      .then(
        (result) => ({ result }),
        (error) => ({ error }),
      );

    await waitForCondition(
      () => {
        const pid = readReadyPid(ready);
        if (pid !== null) observedPids.add(pid);
        return argLogCount(argLog) >= 2 && pid !== null;
      },
      "two batch launches and a ready pid",
      15000,
      10,
    );

    assert.equal(argLogCount(argLog), 2, "only the two parallel slots may launch before cancellation");
    const readyPid = readReadyPid(ready);
    assert.equal(Number.isInteger(readyPid), true, "the hang fixture must report a pid");
    observedPids.add(readyPid);

    controller.abort(new Error("cancel the dsh_batch integration test"));

    const outcome = await withTimeout(pending, 10000, "the aborted SDK tool call to settle");
    assert.equal(outcome.result, undefined, "an aborted tool call must not return a batch result");
    assert.ok(outcome.error instanceof Error, "the SDK call must reject when options.signal aborts");

    await waitForCondition(
      () => [...observedPids].every((pid) => !isProcessAlive(pid)),
      `fixture pids ${[...observedPids].join(", ")} to terminate`,
      20000,
      25,
    );

    const { tools } = await withTimeout(client.listTools(), 5000, "the open transport to list tools");
    assert.equal(tools.length, 7, "the transport must stay open after cancellation");

    let program;
    await waitForCondition(
      async () => {
        const result = await call(client, "dsh_program", {
          root: "a",
          operations: [{ op: "read", path: "probe.txt" }],
        });
        const payload = parse(result);
        if (payload.ok === true) {
          program = payload;
          return true;
        }
        if (result.isError && payload?.error?.code === "MODE_CONFLICT") return false;
        throw new Error(`dsh_program failed after cancellation: ${JSON.stringify(payload)}`);
      },
      "a successful dsh_program after cancellation",
      15000,
      100,
    );

    assert.equal(program.root, workspace.a);
    assert.notEqual(program.operations[0].ok, false);

    // Nothing queued may launch during the cancellation window or afterwards.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(argLogCount(argLog), 2, "the queued third item must never launch");
    assert.equal(readReadyPid(ready), readyPid, "the queued third item must not overwrite the ready file");
  },
);

test("programmatic read and search work inside one configured root, command ops do not", async (t) => {
  const workspace = makeWorkspace("program");
  const src = path.join(workspace.a, "src");
  mkdirSync(src);
  const file = path.join(src, "hello.txt");
  writeFileSync(file, "alpha\nneedle beta\n");

  const client = await openServer(t, workspace);
  const result = await call(client, "dsh_program", {
    root: "a",
    operations: [
      { op: "read", path: "src/hello.txt" },
      { op: "search", paths: ["src"], query: "needle" },
    ],
  });
  assert.equal(result.isError, undefined);
  const payload = parse(result);
  assert.equal(payload.ok, true);
  assert.equal(payload.root, workspace.a);
  assert.equal(payload.operations.length, 2);
  assert.notEqual(payload.operations[0].ok, false);
  assert.notEqual(payload.operations[1].ok, false);
  assert.equal(JSON.stringify(payload).includes("needle beta"), true);

  const denied = await call(client, "dsh_program", {
    root: "a",
    operations: [{ op: "command", name: "node", args: ["-e", "process.exit(0)"] }],
  });
  assert.equal(denied.isError, true);
  assert.equal(parse(denied).ok, false);
});

test("allocation returns a plan only and never dispatches", async (t) => {
  const workspace = makeWorkspace("allocate");
  const argLog = path.join(workspace.base, "args.jsonl");
  const client = await openServer(t, workspace, { EXECUTION_FIXTURE_ARG_LOG: argLog });

  const result = await call(client, "dsh_allocate", {
    request: { kind: "command", commandId: "check", readRoots: ["a"], writeRoots: [] },
  });
  assert.equal(result.isError, undefined);
  const plan = parse(result);
  assert.equal(plan.mode, "command");
  assert.equal(plan.jobs.length, 1);
  assert.equal(plan.jobs[0].id, "check");
  assert.equal(existsSync(argLog), false, "allocation must not launch the fixture");

  const invalid = await call(client, "dsh_allocate", {
    request: { kind: "command", commandId: "check", unexpected: true },
  });
  assert.equal(invalid.isError, true);
  assert.equal(parse(invalid).ok, false);
});

test("judge:true resolves one ambiguous allocation and never dispatches", async (t) => {
  const workspace = makeWorkspace("judge", { judge: true });
  const argLog = path.join(workspace.base, "args.jsonl");
  const client = await openServer(t, workspace, {
    EXECUTION_FIXTURE_MODE: "judge",
    EXECUTION_FIXTURE_ARG_LOG: argLog,
  });

  const ambiguous = await call(client, "dsh_allocate", {
    request: { kind: "decision", summary: "choose a check" },
  });
  assert.equal(ambiguous.isError, undefined);
  const plan = parse(ambiguous);
  assert.equal(plan.mode, "command");
  assert.equal(plan.jobs.length, 1);
  assert.equal(plan.jobs[0].id, "check");
  assert.deepEqual(plan.jobs[0].operation, { kind: "command", commandId: "check" });

  const invocations = readArgLog(argLog);
  assert.equal(invocations.length, 1, "the judge must run exactly once");
  const judge = invocations[0];
  assert.equal(judge.cwd, workspace.a);
  assert.equal(judge.args.filter((arg) => arg === "--permission-mode").length, 1);
  assert.equal(judge.args[judge.args.indexOf("--permission-mode") + 1], "read-only");
  assert.equal(judge.args.includes("--session-id"), false, "the judge must be independent");
  assert.equal(judge.explicitSession, null);
  assert.equal(judge.patchFiles.length, 0);

  // Allocation is plan-only; an unambiguous request must not consult the judge.
  const direct = await call(client, "dsh_allocate", {
    request: { kind: "command", commandId: "check", readRoots: ["a"], writeRoots: [] },
  });
  assert.equal(direct.isError, undefined);
  const directPlan = parse(direct);
  assert.equal(directPlan.mode, "command");
  assert.equal(directPlan.jobs[0].id, "check");
  assert.equal(readArgLog(argLog).length, 1, "unambiguous allocation must not invoke the judge");
  assert.equal(existsSync(workspace.marker), false, "allocation must not dispatch the check command");
});

test("ptc:true uses the fixed run-owned patch and never a caller patch", async (t) => {
  const workspace = makeWorkspace("ptc", { ptc: true });
  writeFileSync(workspace.marker, "already verified\n");
  const argLog = path.join(workspace.base, "args.jsonl");
  const client = await openServer(t, workspace, {
    EXECUTION_FIXTURE_ARG_LOG: argLog,
  });

  const started = await call(client, "dsh_start", {
    root: "a",
    task: "ptc enabled task",
    verifyId: "check",
    timeoutSec: 30,
    permission: "read-only",
  });
  const { jobId } = parse(started);
  await waitFor(client, jobId, (value) => value.state === "succeeded");

  const invocations = readArgLog(argLog);
  assert.ok(invocations.length >= 1);
  const patchEntry = invocations.find((entry) => entry.patchFiles.length > 0);
  assert.ok(patchEntry, "the fixture must observe one --patch argument");
  assert.ok(patchEntry.args.includes("--patch"));
  assert.ok(patchEntry.args.includes("--permission-mode"));
  assert.equal(patchEntry.patchFiles.length, 1);
  assert.equal(path.basename(patchEntry.patchFiles[0]), "ptc-profile.patch.yml");
  assert.equal(existsSync(patchEntry.patchFiles[0]), true);
  const patch = readFileSync(patchEntry.patchFiles[0], "utf8");
  assert.match(patch, /- id: tool-executor-ptc/);
  assert.match(patch, /disabled: false/);
  assert.match(patch, /maxParallelSubCalls: 2/);
});
