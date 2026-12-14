import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveWindowsShell } from "../src/windows-shell.mjs";
import { desktopConfig, resultDesktop } from "../src/desktop-client.mjs";
import {
  runSupervisedTask,
  runWithResourceLock,
  summarizeResult,
  terminalOutcome,
} from "../src/default-supervision.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "bin", "mcp.mjs");
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
const desktopToken = "a".repeat(64);
if (process.platform !== "win32") chmodSync(mockCli, 0o755);

/**
 * Build a minimal stdio environment with no usable ComSpec. The parent env is
 * never mutated, so other tests keep their normal shell resolution.
 */
function restrictedStdioEnv(extra = {}) {
  const inherited =
    process.platform === "win32"
      ? [
          "SystemRoot",
          "SystemDrive",
          "Path",
          "PATHEXT",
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
  for (const key of inherited) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "comspec") delete env[key];
  }
  if (process.platform === "win32") {
    // The SDK merges its own inherited defaults; keep any ComSpec it might add
    // blank so the server must use the SystemRoot fallback.
    env.ComSpec = "";
  }
  return { ...env, ...extra };
}

function parse(result) {
  return JSON.parse(result.content?.[0]?.text ?? "{}");
}

async function connectMcp(env, name = "desktop-test") {
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: "ignore" }),
  );
  return client;
}

async function startLoopback(handler) {
  const httpServer = createServer(handler);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${httpServer.address().port}`,
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

async function requestBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

function desktopEnv(root, url, token) {
  return restrictedStdioEnv({
    DSH_DESKTOP_URL: url,
    DSH_DESKTOP_TOKEN: token,
    DSH_HOME: path.join(root, "dsh"),
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
  });
}

function executeEnv(root, extra = {}) {
  return {
    ...process.env,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
    DSH_LEGACY_TOOLS: "0",
    ...extra,
  };
}

async function waitForPath(file, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${file}`);
}

function readEvents(directory) {
  const file = path.join(directory, "events.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
}

function readMarker(directory, name) {
  return readFileSync(path.join(directory, name), "utf8");
}

function releaseBarrier(directory) {
  try {
    writeFileSync(path.join(directory, "release"), "go", "utf8");
  } catch {
    // The directory may not exist when a test fails before coordination starts.
  }
}

function assertChangedFiles(payload, files) {
  assert.deepEqual(payload.changedFiles, files);
  if (Array.isArray(payload.writes)) assert.deepEqual(payload.writes, files);
  else if (typeof payload.writes === "number") assert.equal(payload.writes, files.length);
}

test("MCP server lists tools, executes with mock DSH, writes the ledger, and reports usage", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-test-"));
  const ledger = path.join(root, "ledger.jsonl");
  const env = {
    ...process.env,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: ledger,
    DSH_HEADLESS_TEST: "1",
    DSH_LEGACY_TOOLS: "1",
    MOCK_DSH_MODE: "tool",
  };

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "smoke-client", version: "9.9.9" });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "dsh_auth",
      "dsh_doctor",
      "dsh_execute",
      "dsh_models",
      "dsh_run_plan",
      "dsh_runtime",
      "dsh_scout",
      "dsh_sessions",
      "dsh_transcript",
      "dsh_usage",
    ]);

    const doctor = parse(await client.callTool({ name: "dsh_doctor", arguments: {} }));
    assert.equal(doctor.ok, true);

    const runtime = parse(await client.callTool({ name: "dsh_runtime", arguments: { action: "status" } }));
    assert.equal(runtime.backend, "local");
    assert.equal(runtime.pinnedDshVersion, "0.2.2-rc.5");

    const auth = parse(await client.callTool({ name: "dsh_auth", arguments: {} }));
    assert.equal(auth.ok, true);
    assert.equal(auth.needs_api_key, false);
    assert.equal(auth.source, "env:DEEPSEEK_API_KEY");

    const models = parse(await client.callTool({ name: "dsh_models", arguments: {} }));
    assert.equal(models.default.model, "deepseek-flash");
    assert.equal(models.default.provider, "deepseek-official");
    assert.ok(models.models.some((model) => model.id === "deepseek-flash"));

    const executed = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "implement the thing", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(executed.ok, true);
    assert.match(executed.report, /MOCK-OK: implement the thing/);
    assert.equal(executed.sessionId, "session-mock-1234");
    assert.ok(existsSync(executed.runDir));

    assert.ok(existsSync(ledger));
    const rows = readFileSync(ledger, "utf8").trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tool, "dsh_execute");
    assert.equal(rows[0].agent.name, "smoke-client");
    assert.equal(rows[0].agent.version, "9.9.9");
    assert.equal(rows[0].outcome, "ok");
    assert.ok(rows[0].taskHash.startsWith("sha256:"));

    const usage = parse(await client.callTool({ name: "dsh_usage", arguments: { action: "summary", since_days: 1 } }));
    assert.equal(usage.totals.calls, 1);
    assert.equal(usage.byAgent["smoke-client"].calls, 1);

    const transcript = parse(
      await client.callTool({ name: "dsh_transcript", arguments: { run_dir: executed.runDir, max_chars: 5000 } }),
    );
    assert.match(transcript.markdown, /MOCK-OK/);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("default SDK surface hides redundant legacy executor tools", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-default-tools-"));
  const client = await connectMcp(executeEnv(root), "default-surface");
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "dsh_auth",
        "dsh_doctor",
        "dsh_execute",
        "dsh_models",
        "dsh_runtime",
        "dsh_sessions",
        "dsh_transcript",
        "dsh_usage",
      ],
    );
    const execute = tools.find((tool) => tool.name === "dsh_execute");
    const properties = execute.inputSchema.properties;
    for (const name of ["task", "plan", "scout", "mode", "supervise", "ptc", "session_id"]) {
      assert.ok(properties[name], `dsh_execute must expose ${name}`);
    }
    assert.equal(properties.verify, undefined, "dsh_execute must not accept a shell verify command");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal outcome trusts the supervisor winner over a stale caller abort", () => {
  const stale = new AbortController();
  stale.abort();
  // terminalOutcome has no signal input by design: a late caller abort cannot
  // rewrite a supervisor success or timeout.
  const completed = terminalOutcome({
    status: { state: "succeeded" },
    result: { ok: true, reason: null, timedOut: false, aborted: false },
  });
  assert.equal(stale.signal.aborted, true);
  assert.equal(completed.ok, true);
  assert.equal(completed.reason, null);
  assert.equal(completed.timedOut, false);

  const timedOut = terminalOutcome({
    status: { state: "failed" },
    result: { ok: false, reason: "timeout", timedOut: true, aborted: false },
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, "timeout");
  assert.equal(timedOut.timedOut, true);
});

test("timeout supervisor routes override runner aborts and missing results", () => {
  const routes = [
    {
      label: "budget",
      status: { state: "failed", ok: false, error: { code: "BUDGET_EXHAUSTED", message: "budget" } },
    },
    {
      label: "quarantine",
      status: {
        state: "quarantined",
        ok: false,
        error: { code: "QUARANTINED", message: "cleanup" },
        quarantine: { reason: "timeout-cleanup-unconfirmed", cleanupConfirmed: false },
      },
    },
  ];
  for (const { label, status } of routes) {
    const runner = {
      ok: false,
      exitCode: 143,
      reason: "aborted",
      timedOut: false,
      aborted: true,
      text: "partial report",
      cleanupConfirmed: false,
      reportReceived: true,
      runId: "run-1",
      runDir: "/run-1",
    };
    const aborted = terminalOutcome({ status, result: runner });
    assert.equal(aborted.ok, false, label);
    assert.equal(aborted.reason, "timeout", label);
    assert.equal(aborted.timedOut, true, label);
    assert.equal(aborted.aborted, false, label);
    assert.equal(aborted.text, "partial report", label);
    assert.equal(aborted.reportReceived, true, label);
    assert.equal(aborted.cleanupConfirmed, false, label);
    assert.equal(aborted.runId, "run-1", label);

    const missing = terminalOutcome({ status });
    assert.equal(missing.ok, false, label);
    assert.equal(missing.reason, "timeout", label);
    assert.equal(missing.timedOut, true, label);
    assert.equal(missing.aborted, false, label);
  }

  // A real cancel still reports the abort, and a late caller abort never
  // rewrites a settled supervisor success.
  const cancelled = terminalOutcome({
    status: { state: "cancelled", error: { code: "CANCELLED" } },
    result: { ok: false, reason: "aborted", timedOut: false, aborted: true, cleanupConfirmed: true },
  });
  assert.equal(cancelled.reason, "aborted");
  assert.equal(cancelled.aborted, true);
  assert.equal(cancelled.timedOut, false);

  const lateAbort = terminalOutcome({
    status: { state: "succeeded" },
    result: { ok: true, reason: null, timedOut: false, aborted: true, text: "winner" },
  });
  assert.equal(lateAbort.ok, true);
  assert.equal(lateAbort.reason, null);
  assert.equal(lateAbort.timedOut, false);
  assert.equal(lateAbort.text, "winner");

  const summary = summarizeResult({ ok: false, timedOut: false, aborted: true, reason: "aborted" });
  assert.equal(summary.aborted, true);
  assert.equal(summary.timedOut, false);
  assert.equal(summary.reason, "aborted");
});

test("a supervisor close failure quarantines without losing the completed report", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-close-failure-"));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const envNames = [
    "DSH_CLI",
    "DEEPSEEK_API_KEY",
    "DSH_HEADLESS_HOME",
    "DSH_HEADLESS_RUNS",
    "DSH_HEADLESS_LEDGER",
    "DSH_HEADLESS_TEST",
    "MOCK_DSH_MODE",
  ];
  const saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
    MOCK_DSH_MODE: "ok",
  });
  let closeCalls = 0;
  try {
    const result = await runSupervisedTask({
      task: "close failure task",
      cwd: workspace,
      permission: "read-only",
      timeoutSec: 30,
      supervisorFactory: ({ runTask }) => {
        let status = null;
        return {
          start: async (request) => {
            const run = await runTask({
              task: request.task,
              cwd: request.cwd,
              permission: request.permission,
              timeoutSec: request.timeoutSec,
              ptc: request.ptc === true,
              onRunStart: () => {},
            });
            status = {
              state: "succeeded",
              attempts: 1,
              lastRun: { cleanupConfirmed: run.cleanupConfirmed },
            };
            return "job-close-failure";
          },
          status: () => status,
          cancel: async () => {},
          close: async () => {
            closeCalls += 1;
            throw new Error("deterministic close failure");
          },
        };
      },
    });

    assert.equal(closeCalls, 1);
    assert.equal(result.ok, false);
    assert.equal(result.cleanupConfirmed, false);
    assert.equal(result.reportReceived, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.reason, "completed");
    assert.match(result.text, /MOCK-OK: close failure task/);
    assert.ok(result.runId);
    assert.ok(existsSync(result.runDir));
    assert.equal(result.quarantined, true);
    assert.equal(result.quarantine.reason, "cleanup-unconfirmed");
    assert.equal(result.quarantine.cleanupConfirmed, false);
    assert.equal(typeof result.quarantine.detail, "string");
    assert.equal(result.supervision.state, "succeeded");
    assert.equal(result.supervision.attempts, 1);
    assert.equal(result.supervision.verified, false);
    assert.equal(result.supervision.cleanupConfirmed, false);
    assert.equal(result.supervision.quarantined, true);
    const record = JSON.parse(
      readFileSync(path.join(result.quarantine.jobsDir, "quarantine.json"), "utf8"),
    );
    assert.equal(record.cleanupConfirmed, false);
    assert.equal(record.quarantined, true);
    assert.equal(record.reason, "cleanup-unconfirmed");

    await assert.rejects(
      runSupervisedTask({ task: "blocked retry", cwd: workspace, permission: "read-only" }),
      (error) => error.code === "WORKSPACE_BUSY",
    );
  } finally {
    for (const name of envNames) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("a quarantined observed session blocks a disjoint cwd before launch", async () => {
  const first = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-quarantine-first-"));
  const second = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-quarantine-second-"));
  try {
    const quarantined = await runWithResourceLock({ cwd: first }, async ({ onRunStart }) => {
      onRunStart({ runId: "test" });
      return {
        ok: false,
        runId: "test",
        sessionObserved: true,
        sessionId: "observed-x",
        cleanupConfirmed: false,
      };
    });
    assert.equal(quarantined.quarantined, true);
    assert.equal(quarantined.cleanupConfirmed, false);

    let launched = false;
    await assert.rejects(
      runWithResourceLock({ cwd: second, sessionId: "observed-x", waitMs: 0 }, async () => {
        launched = true;
      }),
      (error) => error.code === "WORKSPACE_BUSY",
    );
    assert.equal(launched, false);
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("default dsh_execute supervises and supervise:false uses the direct runner", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-default-run-"));
  const client = await connectMcp(executeEnv(root), "default-run");
  try {
    const supervised = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "supervised task", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(supervised.ok, true);
    assert.match(supervised.report, /MOCK-OK: supervised task/);
    assert.equal(supervised.supervision.verified, false);
    assert.equal(supervised.supervision.state, "succeeded");
    assert.equal(supervised.supervision.attempts, 1);
    assert.equal(typeof supervised.supervision.jobId, "string");
    assert.ok(supervised.supervision.jobId.length > 0);
    assert.equal(supervised.advice.mode, "native");
    assert.equal(supervised.advice.decision, "default");
    assert.ok(supervised.runId);
    assert.ok(existsSync(supervised.runDir));

    const direct = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "direct task",
          cwd: here,
          permission: "read-only",
          timeout_sec: 30,
          supervise: false,
        },
      }),
    );
    assert.equal(direct.ok, true);
    assert.match(direct.report, /MOCK-OK: direct task/);
    assert.equal(direct.supervision, undefined);
    assert.ok(direct.runId);
    assert.equal(direct.advice.mode, "native");

    const rows = readFileSync(path.join(root, "ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.tool), ["dsh_execute", "dsh_execute"]);
    assert.equal(rows[0].supervision.verified, false);
    assert.equal(rows[1].supervision, undefined);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("supervised and direct writable runs share overlapping workspace exclusion in both directions", { timeout: 60000 }, async () => {
  const cases = [
    { label: "supervised holds", holder: {}, contender: { supervise: false } },
    { label: "direct holds", holder: { supervise: false }, contender: {} },
  ];
  for (const { label, holder, contender } of cases) {
    const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-cross-mode-"));
    const barrier = path.join(root, "barrier");
    mkdirSync(barrier);
    const client = await connectMcp(
      {
        ...executeEnv(root),
        MOCK_DSH_MODE: "barrier",
        MOCK_DSH_BARRIER_DIR: barrier,
        MOCK_DSH_RELEASE_FILE: "release",
      },
      "cross-mode",
    );
    try {
      // Read-only requests are shared now; an overlapping writable holder is
      // what must reject a nested writable contender.
      const base = {
        task: "label:holder cross-mode hold",
        cwd: here,
        permission: "workspace-write",
        timeout_sec: 30,
      };
      const heldPromise = client.callTool({ name: "dsh_execute", arguments: { ...base, ...holder } });
      heldPromise.catch(() => {});
      await waitForPath(path.join(barrier, "holder.start"));
      const blocked = parse(
        await client.callTool({
          name: "dsh_execute",
          arguments: {
            ...base,
            ...contender,
            task: "label:blocked blocked nested scope",
            cwd: path.join(here, "fixtures"),
            lock_wait_ms: 0,
          },
        }),
      );
      assert.equal(blocked.ok, false, label);
      assert.equal(blocked.code, "WORKSPACE_BUSY", label);
      assert.ok(blocked.conflict?.holderId, label);
      releaseBarrier(barrier);
      const held = parse(await heldPromise);
      assert.equal(held.ok, true, label);
      if (holder.supervise === false) assert.equal(held.supervision, undefined, label);
      else assert.equal(held.supervision.state, "succeeded", label);
    } finally {
      releaseBarrier(barrier);
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("dsh_execute shares read-only locks for concurrent tasks in one workspace", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-shared-reads-"));
  const barrier = path.join(root, "barrier");
  mkdirSync(barrier);
  const client = await connectMcp(
    {
      ...executeEnv(root),
      MOCK_DSH_MODE: "barrier",
      MOCK_DSH_BARRIER_DIR: barrier,
      MOCK_DSH_BARRIER_IDS: "alpha,beta",
    },
    "shared-reads",
  );
  try {
    const run = (id) =>
      client.callTool({
        name: "dsh_execute",
        arguments: { task: `barrier:${id}`, cwd: here, permission: "read-only", timeout_sec: 30 },
      });
    const [left, right] = await Promise.all([run("alpha"), run("beta")]);
    const alpha = parse(left);
    const beta = parse(right);
    for (const [id, result] of [
      ["alpha", alpha],
      ["beta", beta],
    ]) {
      assert.equal(result.ok, true, id);
      assert.match(result.report, /MOCK-OK: barrier-ok/, id);
      assert.equal(readMarker(barrier, `${id}.start`), "read-only", id);
    }
    assert.equal(existsSync(path.join(barrier, "timeout")), false);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dsh_execute applies scoped edits concurrently to disjoint files in supervised and direct modes", { timeout: 120000 }, async () => {
  const modes = [
    { label: "supervised", supervise: undefined },
    { label: "direct", supervise: false },
  ];
  for (const { label, supervise } of modes) {
    const root = mkdtempSync(path.join(os.tmpdir(), `dsh-headless-mcp-scoped-concurrent-${label}-`));
    const workspace = path.join(root, "workspace");
    const barrier = path.join(root, "barrier");
    mkdirSync(workspace);
    mkdirSync(barrier);
    const files = ["a.txt", "b.txt", "c.txt"];
    for (const file of files) writeFileSync(path.join(workspace, file), "original\n", "utf8");
    const client = await connectMcp(
      {
        ...executeEnv(root),
        MOCK_DSH_MODE: "scoped",
        MOCK_DSH_BARRIER_DIR: barrier,
        MOCK_DSH_BARRIER_IDS: files.join(","),
      },
      `scoped-concurrent-${label}`,
    );
    try {
      const results = (
        await Promise.all(
          files.map((file) =>
            client.callTool({
              name: "dsh_execute",
              arguments: {
                task: `scoped edit ${file}`,
                cwd: workspace,
                permission: "workspace-write",
                write_files: [file],
                timeout_sec: 30,
                ...(supervise === false ? { supervise: false } : {}),
              },
            }),
          ),
        )
      ).map(parse);
      results.forEach((result, index) => {
        const file = files[index];
        assert.equal(result.ok, true, `${label} ${file}`);
        assertChangedFiles(result, [file]);
        if (supervise === false) assert.equal(result.supervision, undefined, `${label} ${file}`);
        else assert.equal(result.supervision.state, "succeeded", `${label} ${file}`);
        assert.equal(
          readFileSync(path.join(workspace, file), "utf8"),
          `scoped content: ${file}\n`,
          `${label} ${file}`,
        );
        assert.equal(readMarker(barrier, `${file}.start`), "read-only", `${label} ${file}`);
      });
      assert.equal(existsSync(path.join(barrier, "timeout")), false, label);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("dsh_execute rejects scoped edits outside write_files in supervised and direct modes", { timeout: 120000 }, async () => {
  const modes = [
    { label: "supervised", supervise: undefined },
    { label: "direct", supervise: false },
  ];
  for (const { label, supervise } of modes) {
    const root = mkdtempSync(path.join(os.tmpdir(), `dsh-headless-mcp-scoped-outside-${label}-`));
    const workspace = path.join(root, "workspace");
    const barrier = path.join(root, "barrier");
    mkdirSync(workspace);
    mkdirSync(barrier);
    writeFileSync(path.join(workspace, "a.txt"), "original\n", "utf8");
    const client = await connectMcp(
      {
        ...executeEnv(root),
        MOCK_DSH_MODE: "scoped",
        MOCK_DSH_BARRIER_DIR: barrier,
        MOCK_DSH_EDIT_PATH: "b.txt",
      },
      `scoped-outside-${label}`,
    );
    try {
      const response = await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "label:outofscope scoped edit a.txt",
          cwd: workspace,
          permission: "workspace-write",
          write_files: ["a.txt"],
          timeout_sec: 30,
          ...(supervise === false ? { supervise: false } : {}),
        },
      });
      const payload = parse(response);
      assert.equal(payload.ok, false, label);
      assert.ok(payload.application, `${label}: apply failure must be reported`);
      assert.equal(payload.application.ok, false, label);
      assert.equal(payload.application.code, "UNLISTED_PATH", label);
      assert.equal(readFileSync(path.join(workspace, "a.txt"), "utf8"), "original\n", label);
      assert.equal(existsSync(path.join(workspace, "b.txt")), false, label);
      assert.equal(readMarker(barrier, "outofscope.start"), "read-only", label);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("dsh_execute reports the conflicting lock holder for zero-wait scoped writes", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-lock-conflict-"));
  const workspace = path.join(root, "workspace");
  const barrier = path.join(root, "barrier");
  mkdirSync(workspace);
  mkdirSync(barrier);
  writeFileSync(path.join(workspace, "a.txt"), "original\n", "utf8");
  const client = await connectMcp(
    {
      ...executeEnv(root),
      MOCK_DSH_MODE: "scoped",
      MOCK_DSH_BARRIER_DIR: barrier,
      MOCK_DSH_RELEASE_FILE: "release",
    },
    "lock-conflict",
  );
  try {
    const holderPromise = client.callTool({
      name: "dsh_execute",
      arguments: {
        task: "label:holder scoped edit a.txt",
        cwd: workspace,
        permission: "workspace-write",
        write_files: ["a.txt"],
        timeout_sec: 30,
      },
    });
    holderPromise.catch(() => {});
    await waitForPath(path.join(barrier, "holder.start"));
    const blocked = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "label:blocked scoped edit a.txt",
          cwd: workspace,
          permission: "workspace-write",
          write_files: ["a.txt"],
          lock_wait_ms: 0,
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(blocked.ok, false);
    assert.equal(typeof blocked.conflict?.holderId, "string");
    assert.ok(blocked.conflict.holderId.length > 0);
    assert.equal(existsSync(path.join(barrier, "blocked.start")), false);

    releaseBarrier(barrier);
    const held = parse(await holderPromise);
    assert.equal(held.ok, true);
    assertChangedFiles(held, ["a.txt"]);
    assert.equal(readFileSync(path.join(workspace, "a.txt"), "utf8"), "scoped content: a.txt\n");
    assert.equal(readMarker(barrier, "holder.start"), "read-only");
  } finally {
    releaseBarrier(barrier);
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dsh_execute verify_lock blocks overlapping read-only work until released", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-verify-lock-"));
  const barrier = path.join(root, "barrier");
  mkdirSync(barrier);
  const client = await connectMcp(
    {
      ...executeEnv(root),
      MOCK_DSH_MODE: "barrier",
      MOCK_DSH_BARRIER_DIR: barrier,
      MOCK_DSH_RELEASE_FILE: "release",
    },
    "verify-lock",
  );
  try {
    const holderPromise = client.callTool({
      name: "dsh_execute",
      arguments: {
        task: "label:verify verify lock holder",
        cwd: here,
        permission: "read-only",
        verify_lock: true,
        timeout_sec: 30,
      },
    });
    holderPromise.catch(() => {});
    await waitForPath(path.join(barrier, "verify.start"));
    const blocked = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "label:verify-blocked overlapping reader",
          cwd: here,
          permission: "read-only",
          lock_wait_ms: 0,
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(blocked.ok, false);
    assert.ok(blocked.conflict?.holderId);
    assert.equal(existsSync(path.join(barrier, "verify-blocked.start")), false);

    releaseBarrier(barrier);
    const held = parse(await holderPromise);
    assert.equal(held.ok, true);
    assert.match(held.report, /MOCK-OK: barrier-ok/);
    assert.equal(readMarker(barrier, "verify.start"), "read-only");
  } finally {
    releaseBarrier(barrier);
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dsh_execute queues overlapping writes by default", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-lock-queue-"));
  const workspace = path.join(root, "workspace");
  const barrier = path.join(root, "barrier");
  mkdirSync(workspace);
  mkdirSync(barrier);
  writeFileSync(path.join(workspace, "a.txt"), "original\n", "utf8");
  const client = await connectMcp(
    {
      ...executeEnv(root),
      MOCK_DSH_MODE: "scoped",
      MOCK_DSH_BARRIER_DIR: barrier,
      MOCK_DSH_RELEASE_FILE: "release",
    },
    "lock-queue",
  );
  try {
    const holderPromise = client.callTool({
      name: "dsh_execute",
      arguments: {
        task: "label:holder scoped edit a.txt",
        cwd: workspace,
        permission: "workspace-write",
        write_files: ["a.txt"],
        timeout_sec: 30,
      },
    });
    holderPromise.catch(() => {});
    await waitForPath(path.join(barrier, "holder.start"));

    // No lock_wait_ms means queue, not fail. The zero-wait contender proves the
    // holder still owns the lock while the queued contender is waiting.
    const waiterPromise = client.callTool({
      name: "dsh_execute",
      arguments: {
        task: "label:waiter scoped edit a.txt",
        cwd: workspace,
        permission: "workspace-write",
        write_files: ["a.txt"],
        timeout_sec: 30,
      },
    });
    waiterPromise.catch(() => {});
    const zeroWait = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "label:zero scoped edit a.txt",
          cwd: workspace,
          permission: "workspace-write",
          write_files: ["a.txt"],
          lock_wait_ms: 0,
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(zeroWait.ok, false);
    assert.ok(zeroWait.conflict?.holderId);
    assert.equal(existsSync(path.join(barrier, "zero.start")), false);

    releaseBarrier(barrier);
    const [held, queued] = (await Promise.all([holderPromise, waiterPromise])).map(parse);
    assert.equal(held.ok, true);
    assertChangedFiles(held, ["a.txt"]);
    // The queued rerun sees the holder's identical contents, so the idempotent
    // apply must report no changed files rather than repeating the requested path.
    assert.equal(queued.ok, true);
    assert.deepEqual(queued.changedFiles, []);
    if (Array.isArray(queued.writes)) assert.deepEqual(queued.writes, []);
    else if (typeof queued.writes === "number") assert.equal(queued.writes, 0);
    assert.equal(readFileSync(path.join(workspace, "a.txt"), "utf8"), "scoped content: a.txt\n");
    const events = readEvents(barrier);
    const holderEnd = events.indexOf("end:holder");
    const waiterStart = events.indexOf("start:waiter");
    assert.ok(holderEnd >= 0, "the holder must finish");
    assert.ok(waiterStart > holderEnd, "the default contender must start after the holder finishes");
  } finally {
    releaseBarrier(barrier);
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dsh_execute lock_dir broadens disjoint write locks and must contain write_files", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-lock-dir-"));
  const workspace = path.join(root, "workspace");
  const sub = path.join(workspace, "sub");
  const barrier = path.join(root, "barrier");
  mkdirSync(sub, { recursive: true });
  mkdirSync(barrier);
  writeFileSync(path.join(sub, "a.txt"), "original\n", "utf8");
  writeFileSync(path.join(workspace, "a.txt"), "original\n", "utf8");
  const client = await connectMcp(
    {
      ...executeEnv(root),
      MOCK_DSH_MODE: "scoped",
      MOCK_DSH_BARRIER_DIR: barrier,
      MOCK_DSH_RELEASE_FILE: "release",
    },
    "lock-dir",
  );
  try {
    const holderPromise = client.callTool({
      name: "dsh_execute",
      arguments: {
        task: "label:holder scoped edit sub/a.txt",
        cwd: workspace,
        permission: "workspace-write",
        write_files: ["sub/a.txt"],
        lock_dir: "sub",
        timeout_sec: 30,
      },
    });
    holderPromise.catch(() => {});
    await waitForPath(path.join(barrier, "holder.start"));
    const blocked = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "label:blocked scoped edit sub/b.txt",
          cwd: workspace,
          permission: "workspace-write",
          write_files: ["sub/b.txt"],
          lock_dir: "sub",
          lock_wait_ms: 0,
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(blocked.ok, false);
    assert.ok(blocked.conflict?.holderId);
    assert.equal(existsSync(path.join(barrier, "blocked.start")), false);

    releaseBarrier(barrier);
    const held = parse(await holderPromise);
    assert.equal(held.ok, true);
    assert.ok(held.changedFiles.includes("sub/a.txt") || held.changedFiles.includes(path.join("sub", "a.txt")));
    assert.equal(readFileSync(path.join(sub, "a.txt"), "utf8"), "scoped content: sub/a.txt\n");

    const invalid = await client.callTool({
      name: "dsh_execute",
      arguments: {
        task: "label:invalid scoped edit a.txt",
        cwd: workspace,
        permission: "workspace-write",
        write_files: ["a.txt"],
        lock_dir: "sub",
        timeout_sec: 30,
      },
    });
    assert.equal(invalid.isError, true);
    const payload = parse(invalid);
    assert.equal(payload.ok, false);
    assert.equal(typeof payload.code, "string");
    assert.equal(existsSync(path.join(barrier, "invalid.start")), false);
  } finally {
    releaseBarrier(barrier);
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("default dsh_execute folds plan and read-only scout under supervision", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-default-patterns-"));
  const client = await connectMcp(executeEnv(root), "default-patterns");
  try {
    const plan = {
      goal: "folded plan goal",
      steps: [{ id: 1, title: "inert step", action: "do nothing" }],
      acceptance: ["inert"],
    };
    const planned = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { plan, cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(planned.ok, true);
    assert.match(planned.report, /MOCK-OK/);
    const planPrompt = readFileSync(path.join(planned.runDir, "prompt.txt"), "utf8");
    assert.match(planPrompt, /folded plan goal/);
    assert.deepEqual(planned.plan, { goal: "folded plan goal", steps: 1 });
    assert.equal(planned.verify, null);
    assert.equal(planned.supervision.state, "succeeded");
    assert.equal(planned.supervision.verified, false);

    const scouted = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "scout folded task", scout: true, cwd: here, timeout_sec: 30 },
      }),
    );
    assert.equal(scouted.ok, true);
    assert.match(scouted.context, /MOCK-OK/);
    const scoutPrompt = readFileSync(path.join(scouted.runDir, "prompt.txt"), "utf8");
    assert.match(scoutPrompt, /scout folded task/);
    assert.equal(scouted.supervision.verified, false);
    assert.ok(scouted.runId);

    const rows = readFileSync(path.join(root, "ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].plan.goal, "folded plan goal");
    assert.equal(rows[0].verify, null);
    assert.equal(rows[1].permission, "read-only");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PTC advice never auto-switches and a supplied session cannot switch PTC", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-ptc-advice-"));
  const client = await connectMcp(executeEnv(root), "ptc-advice");
  try {
    const advised = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "read all files and search all matches in many modules",
          cwd: here,
          permission: "read-only",
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(advised.ok, true);
    assert.equal(advised.advice.mode, "native");
    assert.equal(advised.advice.recommended, true);
    assert.equal(advised.advice.decision, "suggest");
    assert.equal(existsSync(path.join(advised.runDir, "ptc-profile.patch.yml")), false);

    const explicit = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "explicit ptc task",
          ptc: true,
          cwd: here,
          permission: "read-only",
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(explicit.ok, true);
    assert.match(explicit.report, /MOCK-OK: explicit ptc task/);
    assert.equal(explicit.advice.mode, "ptc");
    assert.equal(existsSync(path.join(explicit.runDir, "ptc-profile.patch.yml")), true);

    const forbidden = await client.callTool({
      name: "dsh_execute",
      arguments: {
        task: "must not switch a session",
        session_id: "session-existing",
        ptc: true,
        cwd: here,
        permission: "read-only",
        timeout_sec: 30,
      },
    });
    assert.equal(forbidden.isError, true);
    assert.equal(parse(forbidden).code, "PTC_SESSION_SWITCH_FORBIDDEN");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing API key is reported explicitly to the agent", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-noauth-"));
  const env = {
    ...process.env,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "",
    MOONSHOT_API_KEY: "",
    KIMI_API_KEY: "",
    ZAI_API_KEY: "",
    GLM_API_KEY: "",
    GEMINI_API_KEY: "",
    GOOGLE_API_KEY: "",
    DSH_HOME: path.join(root, "dsh"),
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "noauth-client", version: "1.0.0" });
  await client.connect(transport);
  try {
    const auth = parse(await client.callTool({ name: "dsh_auth", arguments: {} }));
    assert.equal(auth.ok, false);
    assert.equal(auth.needs_api_key, true);
    assert.ok(auth.setup.env_powershell.includes("DEEPSEEK_API_KEY"));

    const executed = await client.callTool({
      name: "dsh_execute",
      arguments: { task: "x", cwd: here, permission: "read-only", timeout_sec: 30 },
    });
    assert.equal(executed.isError, true);
    const payload = parse(executed);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "MISSING_API_KEY");
    assert.equal(payload.needs_api_key, true);
    assert.match(payload.next_action, /dsh_auth/);

    // Setting up credentials is a pre-launch failure: the failed call must not
    // leave the workspace scope reserved for the retry.
    const retried = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "x", cwd: here, permission: "read-only", timeout_sec: 30, supervise: false },
      }),
    );
    assert.equal(retried.code, "MISSING_API_KEY");

    const retriedSupervised = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "x", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(retriedSupervised.code, "MISSING_API_KEY");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows shell resolution prefers ComSpec, then SystemRoot, then cmd.exe", () => {
  assert.equal(
    resolveWindowsShell({ ComSpec: "C:\\custom\\cmd.exe", SystemRoot: "C:\\Windows" }),
    "C:\\custom\\cmd.exe",
  );
  assert.equal(
    resolveWindowsShell({ ComSpec: "   ", SystemRoot: "C:\\Windows" }),
    "C:\\Windows\\System32\\cmd.exe",
  );
  assert.equal(resolveWindowsShell({ ComSpec: "", SystemRoot: "" }), "cmd.exe");
});

test("MCP survives a stripped ComSpec and reaches every mock DSH subprocess path", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-nocomspec-"));
  const env = restrictedStdioEnv({
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HOME: path.join(root, "dsh"),
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
    DSH_LEGACY_TOOLS: "1",
    MOCK_DSH_MODE: "ok",
    MOCK_DSH_DUMP_CONFIG: [
      "- id: agent-default-model",
      "  config:",
      "    provider: deepseek-official",
      "    model: deepseek-flash",
      "- id: llm-pi-ai",
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      "  config:",
      "    providers:",
      "      restricted-gateway:",
      "        models:",
      "          - id: restricted-model",
      "",
    ].join("\n"),
  });
  assert.equal(
    Object.keys(env).filter((key) => key.toLowerCase() === "comspec" && env[key] !== "").length,
    0,
    "restricted env must not leak a usable ComSpec",
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "no-comspec-client", version: "1.0.0" });
  await client.connect(transport);
  try {
    // dsh_models -> runDumpConfig. A fallback would hide the spawn regression.
    const models = parse(await client.callTool({ name: "dsh_models", arguments: {} }));
    assert.equal(models.source, "dsh --dump-config");
    assert.equal(models.warning, undefined);
    assert.equal(models.default.model, "deepseek-flash");
    assert.ok(models.models.some((model) => model.id === "restricted-model"));

    // dsh_execute -> runHeadless, then a session_id continuation through the same path.
    const first = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "restricted env execute", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(first.ok, true);
    assert.match(first.report, /MOCK-OK: restricted env execute/);
    assert.equal(first.sessionId, "session-mock-1234");

    const resumed = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "restricted env resume",
          session_id: first.sessionId,
          cwd: here,
          permission: "read-only",
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(resumed.ok, true);
    assert.match(resumed.report, /MOCK-OK: restricted env resume/);
    assert.equal(resumed.sessionId, first.sessionId);

    // dsh_run_plan -> runShell verification through the same stripped environment.
    const plan = {
      goal: "restricted env plan",
      steps: [{ id: 1, title: "inert step", action: "do nothing" }],
      acceptance: ["inert"],
    };
    const verified = parse(
      await client.callTool({
        name: "dsh_run_plan",
        arguments: { plan, cwd: here, permission: "read-only", timeout_sec: 30, verify: "exit 0" },
      }),
    );
    assert.equal(verified.ok, true);
    assert.equal(verified.verify.exitCode, 0);

    const failedVerify = parse(
      await client.callTool({
        name: "dsh_run_plan",
        arguments: { plan, cwd: here, permission: "read-only", timeout_sec: 30, verify: "exit 1" },
      }),
    );
    assert.equal(failedVerify.ok, false);
    assert.equal(failedVerify.verify.exitCode, 1);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop config keeps an explicit loopback port 80 numeric without binding it", () => {
  const config = desktopConfig({
    DSH_DESKTOP_URL: "http://127.0.0.1:80",
    DSH_DESKTOP_TOKEN: desktopToken,
  });
  assert.deepEqual(config, { port: 80, token: desktopToken });
  assert.equal(typeof config.port, "number");
  assert.equal(
    desktopConfig({ DSH_DESKTOP_URL: "http://127.0.0.1", DSH_DESKTOP_TOKEN: desktopToken }),
    null,
  );
});

test("desktop send stays unregistered without valid opt-in config", { timeout: 60000 }, async () => {
  const cases = [
    {},
    { DSH_DESKTOP_URL: "http://127.0.0.1:17373", DSH_DESKTOP_TOKEN: "a".repeat(63) },
    { DSH_DESKTOP_URL: "http://127.0.0.1:17373/path", DSH_DESKTOP_TOKEN: desktopToken },
    { DSH_DESKTOP_URL: "http://localhost:17373", DSH_DESKTOP_TOKEN: desktopToken },
    { DSH_DESKTOP_URL: "https://127.0.0.1:17373", DSH_DESKTOP_TOKEN: desktopToken },
  ];
  for (const config of cases) {
    const client = await connectMcp(restrictedStdioEnv(config));
    try {
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 8);
      assert.equal(tools.tools.some((tool) => tool.name === "dsh_desktop_send"), false);
      assert.equal(tools.tools.some((tool) => tool.name === "dsh_run_plan"), false);
      assert.equal(tools.tools.some((tool) => tool.name === "dsh_scout"), false);
    } finally {
      await client.close();
    }
  }
});

test("desktop send forwards the original queue IDs and token exactly once", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-send-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const raw = await requestBody(req);
    const body = JSON.parse(raw);
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
  });
  const client = await connectMcp(desktopEnv(root, mock.url, desktopToken));
  try {
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "dsh_desktop_send"));

    const result = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session.1:alpha", requestId: "req-001", text: "continue ✓" },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(parse(result), { accepted: true, sessionId: "session.1:alpha", requestId: "req-001" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/v1/messages");
    assert.equal(requests[0].headers.authorization, `Bearer ${desktopToken}`);
    assert.match(requests[0].headers["content-type"], /^application\/json/);
    assert.deepEqual(requests[0].body, {
      sessionId: "session.1:alpha",
      requestId: "req-001",
      text: "continue ✓",
    });
    assert.equal(result.content[0].text.includes(desktopToken), false);
    assert.equal(result.content[0].text.includes(mock.url), false);
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop bearer is captured for send and deleted before headless children start", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-token-isolation-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
  });
  const env = {
    ...desktopEnv(root, mock.url, desktopToken),
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    MOCK_DSH_REPORT_DESKTOP_TOKEN_PRESENCE: "1",
  };
  const client = await connectMcp(env);
  try {
    // The captured bearer still authenticates desktop sends after deletion.
    const sent = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-token-isolation", requestId: "req-token-isolation", text: "still works" },
    });
    assert.notEqual(sent.isError, true);
    assert.deepEqual(parse(sent), {
      accepted: true,
      sessionId: "session-token-isolation",
      requestId: "req-token-isolation",
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/v1/messages");
    assert.equal(requests[0].headers.authorization, `Bearer ${desktopToken}`);

    // A real headless child must not inherit the bearer. The mock only reports presence.
    const executed = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "token isolation", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(executed.ok, true);
    assert.match(executed.report, /MOCK-OK: token isolation/);
    assert.match(executed.report, /DSH_DESKTOP_TOKEN_PRESENT=false/);
    assert.equal(executed.report.includes(desktopToken), false);
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop rejection and transport ambiguity return safe codes with one send", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-errors-"));
  const bodies = [];
  let mode = "reject";
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    bodies.push(body);
    if (mode === "reject" && bodies.length === 1) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end('{"error":{"code":"DELIVERY_FAILED"}}');
      return;
    }
    if (mode === "reject") {
      // A retry must never happen; if it does, accept it so the count assertion fails clearly.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
      return;
    }
    if (mode === "mismatch") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: "different-id" }));
      return;
    }
    if (mode === "invalid") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"accepted":');
      return;
    }
    if (mode === "oversized") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId, pad: "x".repeat(9000) }));
      return;
    }
    req.socket.destroy();
  });
  const client = await connectMcp(desktopEnv(root, mock.url, desktopToken));
  try {
    const rejected = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-reject", requestId: "req-reject", text: "no retry" },
    });
    assert.equal(rejected.isError, true);
    assert.deepEqual(parse(rejected), {
      error: { code: "DELIVERY_FAILED" },
      requestId: "req-reject",
    });
    assert.equal(bodies.length, 1);
    assert.equal(rejected.content[0].text.includes(desktopToken), false);

    mode = "reset";
    const before = bodies.length;
    const unconfirmed = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-reset", requestId: "req-reset", text: "ambiguous" },
    });
    assert.equal(unconfirmed.isError, true);
    assert.deepEqual(parse(unconfirmed), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-reset",
    });
    assert.equal(bodies.length, before + 1);
    assert.equal(unconfirmed.content[0].text.includes(desktopToken), false);

    mode = "mismatch";
    const mismatch = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-mismatch", requestId: "req-mismatch", text: "wrong ack" },
    });
    assert.equal(mismatch.isError, true);
    assert.deepEqual(parse(mismatch), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-mismatch",
    });

    mode = "invalid";
    const invalid = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-invalid", requestId: "req-invalid", text: "bad json" },
    });
    assert.equal(invalid.isError, true);
    assert.deepEqual(parse(invalid), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-invalid",
    });

    mode = "oversized";
    const oversized = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-oversized", requestId: "req-oversized", text: "too big" },
    });
    assert.equal(oversized.isError, true);
    assert.deepEqual(parse(oversized), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-oversized",
    });
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop send bypasses NODE_USE_ENV_PROXY and HTTP_PROXY", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-proxy-"));
  const directRequests = [];
  const direct = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    directRequests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
  });
  const proxyRequests = [];
  const proxy = await startLoopback(async (req, res) => {
    proxyRequests.push({ method: req.method, url: req.url });
    await requestBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"accepted":true,"sessionId":"proxy","requestId":"proxy"}');
  });
  const env = desktopEnv(root, direct.url, desktopToken);
  env.NODE_USE_ENV_PROXY = "1";
  env.HTTP_PROXY = proxy.url;
  env.NO_PROXY = "";
  const client = await connectMcp(env);
  try {
    const result = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-direct", requestId: "req-direct", text: "direct only" },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(parse(result), {
      accepted: true,
      sessionId: "session-direct",
      requestId: "req-direct",
    });
    assert.equal(directRequests.length, 1);
    assert.equal(directRequests[0].method, "POST");
    assert.equal(directRequests[0].headers.authorization, `Bearer ${desktopToken}`);
    assert.equal(proxyRequests.length, 0);
  } finally {
    await client.close();
    await proxy.close();
    await direct.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop execution registers both tools and forwards exact additive bodies", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-execute-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const envelope = {
      executorId: body.executorId,
      sessionId: "executor.session-1",
      requestId: body.requestId,
      unexpected: "must not be forwarded",
    };
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/v1/execute") {
      res.end(JSON.stringify({ ...envelope, state: "queued", turn: 1, reason: "TASK_QUEUED" }));
      return;
    }
    res.end(
      JSON.stringify({
        ...envelope,
        state: "completed",
        turn: 2,
        reason: "TURN_COMPLETED",
        report: "final textual report",
      }),
    );
  });
  const client = await connectMcp({
    ...desktopEnv(root, mock.url, desktopToken),
    DSH_LEGACY_TOOLS: "1",
  });
  try {
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 13);
    const names = tools.tools.map((tool) => tool.name);
    for (const name of ["dsh_desktop_send", "dsh_desktop_execute", "dsh_desktop_result"]) {
      assert.ok(names.includes(name), `missing ${name}`);
    }

    const executed = await client.callTool({
      name: "dsh_desktop_execute",
      arguments: { executorId: "executor.one", requestId: "req-execute-1", task: "do the work" },
    });
    assert.notEqual(executed.isError, true);
    assert.deepEqual(parse(executed), {
      executorId: "executor.one",
      sessionId: "executor.session-1",
      requestId: "req-execute-1",
      state: "queued",
      turn: 1,
      reason: "TASK_QUEUED",
    });

    const observed = await client.callTool({
      name: "dsh_desktop_result",
      arguments: { executorId: "executor.one", requestId: "req-execute-1" },
    });
    assert.notEqual(observed.isError, true);
    assert.deepEqual(parse(observed), {
      executorId: "executor.one",
      sessionId: "executor.session-1",
      requestId: "req-execute-1",
      state: "completed",
      turn: 2,
      reason: "TURN_COMPLETED",
      report: "final textual report",
    });

    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/v1/execute");
    assert.equal(requests[0].headers.authorization, `Bearer ${desktopToken}`);
    assert.match(requests[0].headers["content-type"], /^application\/json/);
    assert.deepEqual(requests[0].body, {
      executorId: "executor.one",
      requestId: "req-execute-1",
      task: "do the work",
    });
    assert.equal(requests[1].method, "POST");
    assert.equal(requests[1].url, "/v1/result");
    assert.equal(requests[1].headers.authorization, `Bearer ${desktopToken}`);
    assert.deepEqual(requests[1].body, {
      executorId: "executor.one",
      requestId: "req-execute-1",
    });

    for (const result of [executed, observed]) {
      const text = result.content[0].text;
      assert.equal(text.includes(desktopToken), false);
      assert.equal(text.includes(mock.url), false);
      assert.equal(text.includes("unexpected"), false);
      assert.ok(Buffer.byteLength(text, "utf8") <= 8192);
    }
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop result rejects invalid completed reports and hides reports for other states", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-bounded-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    requests.push({ url: req.url, body });
    const envelope = {
      executorId: body.executorId,
      sessionId: "executor.session-2",
      requestId: body.requestId,
    };
    res.writeHead(200, { "content-type": "application/json" });
    if (body.requestId === "req-large") {
      res.end(JSON.stringify({ ...envelope, state: "completed", turn: 4, report: "x".repeat(5000) }));
      return;
    }
    if (body.requestId === "req-missing") {
      res.end(JSON.stringify({ ...envelope, state: "completed", turn: 4 }));
      return;
    }
    if (body.requestId === "req-whitespace") {
      res.end(JSON.stringify({ ...envelope, state: "completed", turn: 4, report: " \n\t " }));
      return;
    }
    if (body.requestId === "req-empty") {
      res.end(JSON.stringify({ ...envelope, state: "completed", turn: 4, report: "" }));
      return;
    }
    if (body.requestId === "req-failed") {
      res.end(
        JSON.stringify({
          ...envelope,
          state: "failed",
          turn: 3,
          reason: "aborted",
          report: "must not leak",
        }),
      );
      return;
    }
    res.end(JSON.stringify({ ...envelope, state: "completed", report: "x".repeat(9000) }));
  });
  const client = await connectMcp(desktopEnv(root, mock.url, desktopToken));
  try {
    for (const requestId of ["req-large", "req-missing", "req-whitespace", "req-empty"]) {
      const invalid = await client.callTool({
        name: "dsh_desktop_result",
        arguments: { executorId: "executor.two", requestId },
      });
      assert.equal(invalid.isError, true, `${requestId} must fail`);
      assert.deepEqual(parse(invalid), { error: { code: "RESULT_UNCONFIRMED" } });
      assert.equal(invalid.content[0].text.includes(desktopToken), false);
      assert.equal(invalid.content[0].text.includes(mock.url), false);
    }

    const failed = await client.callTool({
      name: "dsh_desktop_result",
      arguments: { executorId: "executor.two", requestId: "req-failed" },
    });
    assert.notEqual(failed.isError, true);
    assert.deepEqual(parse(failed), {
      executorId: "executor.two",
      sessionId: "executor.session-2",
      requestId: "req-failed",
      state: "failed",
      turn: 3,
      reason: "aborted",
    });
    assert.equal(failed.content[0].text.includes("must not leak"), false);

    const oversized = await client.callTool({
      name: "dsh_desktop_result",
      arguments: { executorId: "executor.two", requestId: "req-oversized" },
    });
    assert.equal(oversized.isError, true);
    assert.deepEqual(parse(oversized), { error: { code: "RESULT_UNCONFIRMED" } });
    assert.equal(oversized.content[0].text.includes(desktopToken), false);
    assert.equal(oversized.content[0].text.includes(mock.url), false);
    assert.equal(requests.length, 6, "each observation must be a single request");
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop execution rejects wrong IDs, malformed sessions, and bad optional fields", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-negative-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    requests.push({ url: req.url, body });
    const envelope = {
      executorId: body.executorId,
      sessionId: "executor.session-3",
      requestId: body.requestId,
      state: "completed",
    };
    if (body.requestId === "wrong-executor") envelope.executorId = "other-executor";
    if (body.requestId === "wrong-request") envelope.requestId = "other-request";
    if (body.requestId === "bad-session") envelope.sessionId = "bad session";
    if (body.requestId === "bad-state") envelope.state = "done";
    if (body.requestId === "bad-turn") envelope.turn = 0;
    if (body.requestId === "bad-reason") envelope.reason = "lowercase";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(envelope));
  });
  const client = await connectMcp(desktopEnv(root, mock.url, desktopToken));
  try {
    const cases = [
      ["dsh_desktop_execute", "wrong-executor", "DELIVERY_UNCONFIRMED"],
      ["dsh_desktop_execute", "wrong-request", "DELIVERY_UNCONFIRMED"],
      ["dsh_desktop_result", "wrong-executor", "RESULT_UNCONFIRMED"],
      ["dsh_desktop_result", "wrong-request", "RESULT_UNCONFIRMED"],
      ["dsh_desktop_result", "bad-session", "RESULT_UNCONFIRMED"],
      ["dsh_desktop_result", "bad-state", "RESULT_UNCONFIRMED"],
      ["dsh_desktop_result", "bad-turn", "RESULT_UNCONFIRMED"],
      ["dsh_desktop_result", "bad-reason", "RESULT_UNCONFIRMED"],
    ];
    for (const [tool, requestId, code] of cases) {
      const args = { executorId: "executor.three", requestId };
      if (tool === "dsh_desktop_execute") args.task = "negative case";
      const result = await client.callTool({ name: tool, arguments: args });
      assert.equal(result.isError, true, `${tool} ${requestId} should fail`);
      assert.deepEqual(parse(result), { error: { code } }, `${tool} ${requestId}`);
      assert.equal(result.content[0].text.includes("other-"), false);
      assert.equal(result.content[0].text.includes("bad session"), false);
    }
    assert.equal(requests.length, cases.length, "invalid replies must not be retried");
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop execution maps old-host and stable error replies without leaking raw data", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-status-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    requests.push({ url: req.url, body });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/result") {
      res.writeHead(404, { "content-type": "text/html" });
      res.end("<html>/v1/result secret-token</html>");
      return;
    }
    if (body.executorId === "old-host") {
      res.writeHead(404);
      res.end('{"error":{"code":"NOT_FOUND"}}');
      return;
    }
    if (body.executorId === "denied") {
      res.writeHead(403);
      res.end('{"error":{"code":"EXECUTOR_NOT_ALLOWED"}}');
      return;
    }
    if (body.executorId === "busy") {
      res.writeHead(429);
      res.end('{"error":{"code":"BUSY"}}');
      return;
    }
    res.writeHead(502);
    res.end(
      JSON.stringify({
        error: { code: "EXECUTION_UNAVAILABLE" },
        raw: "http://127.0.0.1:9/private?token=leak",
      }),
    );
  });
  const client = await connectMcp(desktopEnv(root, mock.url, desktopToken));
  try {
    const executeCases = [
      ["old-host", "NOT_FOUND"],
      ["denied", "EXECUTOR_NOT_ALLOWED"],
      ["busy", "BUSY"],
      ["unavailable", "EXECUTION_UNAVAILABLE"],
    ];
    for (const [executorId, code] of executeCases) {
      const result = await client.callTool({
        name: "dsh_desktop_execute",
        arguments: { executorId, requestId: `req-${executorId}`, task: "status case" },
      });
      assert.equal(result.isError, true);
      assert.deepEqual(parse(result), { error: { code } });
      const text = result.content[0].text;
      assert.equal(text.includes(desktopToken), false);
      assert.equal(text.includes("127.0.0.1"), false);
      assert.equal(text.includes("/v1/"), false);
    }

    const oldHost = await client.callTool({
      name: "dsh_desktop_result",
      arguments: { executorId: "old-host", requestId: "req-old-result" },
    });
    assert.equal(oldHost.isError, true);
    assert.deepEqual(parse(oldHost), { error: { code: "NOT_FOUND" } });
    assert.equal(oldHost.content[0].text.includes("secret-token"), false);
    assert.equal(oldHost.content[0].text.includes("/v1/result"), false);
    assert.equal(requests.length, 5);
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop result cancellation aborts one observation and never retries", { timeout: 30000 }, async () => {
  const requests = [];
  let arrived;
  const reachedServer = new Promise((resolve) => {
    arrived = resolve;
  });
  const mock = await startLoopback(async (req) => {
    requests.push(req.url);
    await requestBody(req);
    arrived();
    // Leave the response open so the client must abort the observation.
  });
  const controller = new AbortController();
  try {
    const pending = resultDesktop({
      port: Number(new URL(mock.url).port),
      token: desktopToken,
      executorId: "executor.cancel",
      requestId: "req-cancel",
      signal: controller.signal,
    });
    await reachedServer;
    controller.abort();
    assert.deepEqual(await pending, { ok: false, code: "RESULT_UNCONFIRMED" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(requests, ["/v1/result"]);
  } finally {
    await mock.close();
  }
});

test("desktop execution rejects IDs with a terminal newline before any request", { timeout: 30000 }, async () => {
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    requests.push(req.url);
    await requestBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  try {
    for (const [executorId, requestId] of [
      ["executor\n", "req-newline"],
      ["executor", "req-newline\n"],
    ]) {
      const result = await resultDesktop({
        port: Number(new URL(mock.url).port),
        token: desktopToken,
        executorId,
        requestId,
      });
      assert.deepEqual(result, { ok: false, code: "INVALID_REQUEST" });
    }
    assert.equal(requests.length, 0);
  } finally {
    await mock.close();
  }
});
