#!/usr/bin/env node
/**
 * Opt-in end-to-end smoke for the compact owner-configured project surface.
 *
 * This harness is intentionally not part of `npm test`. It starts a real DSH
 * run only when BOTH of these environment variables are present:
 *
 *   DEEPSEEK_API_KEY  provider credential supplied by the operator
 *   DSH_CLI           absolute path to the DSH CLI (`.cmd` on Windows)
 *
 * Nothing is read from a DSH profile, repository file, or transcript. The
 * harness creates one canonical temporary directory, an isolated state home,
 * a fresh root, a trusted verifier outside every worker root, and removes only
 * that temporary directory. It prints JSON milestones only; task text, provider
 * keys, stdout/stderr transcripts, and verifier output are never printed.
 *
 * Usage:
 *   node scripts/smoke-project.mjs
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const serverPath = path.join(repoRoot, "bin", "mcp.mjs");
const workspaceCliPath = path.join(repoRoot, "bin", "dsh-workspace.mjs");
const JOB_TIMEOUT_SEC = 60;
const JOB_WAIT_MS = (JOB_TIMEOUT_SEC + 12) * 1000;
const CONTROL_TIMEOUT_MS = 15000;
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "quarantined"]);

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function bounded(value, max = 300) {
  const text = value === undefined || value === null ? "" : String(value);
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function assert(condition, code, message) {
  if (!condition) {
    const error = new Error(message);
    error.code = code;
    throw error;
  }
}

function assertInside(parent, candidate, label) {
  const relative = path.relative(parent, candidate);
  assert(
    relative !== "" && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    "PATH_ESCAPE",
    `${label} escaped its isolated directory`,
  );
}

function sanitizedBaseEnvironment(root) {
  const env = {};
  const copy = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "OS",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
  ];
  for (const key of copy) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  // Proxies are the only ambient network configuration allowed through.
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
  ]) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }

  const home = path.join(root, "homes", "home");
  const appData = path.join(root, "homes", "appdata");
  const localAppData = path.join(root, "homes", "localappdata");
  const temp = path.join(root, "homes", "temp");
  for (const directory of [home, appData, localAppData, temp]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = appData;
  env.LOCALAPPDATA = localAppData;
  env.TEMP = temp;
  env.TMP = temp;
  env.TMPDIR = temp;

  const state = path.join(root, "state");
  env.DSH_HOME = path.join(root, "homes", "dsh");
  env.DSH_HEADLESS_HOME = env.DSH_HOME;
  env.DSH_HEADLESS_RUNS = path.join(root, "homes", "runs");
  env.DSH_HEADLESS_JOBS = path.join(root, "homes", "jobs");
  env.DSH_HEADLESS_LEDGER = path.join(root, "homes", "ledger.jsonl");
  env.DSH_HEADLESS_PROFILE = "headless";
  env.DSH_PROFILE = "headless";
  env.DSH_HEADLESS_BOOTSTRAP = "0";
  env.DSH_HEADLESS_DESKTOP = "0";
  env.DSH_HEADLESS_TEST = "1";
  void state;
  return env;
}

function writeVerifier(file) {
  writeFileSync(
    file,
    [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const file = path.join(process.cwd(), "result.json");',
      "try {",
      '  const value = JSON.parse(readFileSync(file, "utf8"));',
      '  if (!value || value.marker !== "OK714") throw new Error("marker missing");',
      '  process.stdout.write("OK714\\n");',
      "  process.exit(0);",
      "} catch {",
      '  process.stderr.write("verification failed\\n");',
      "  process.exit(1);",
      "}",
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );
}

function runCli(args, env) {
  const result = spawnSync(process.execPath, [workspaceCliPath, ...args], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  if (result.error) {
    throw Object.assign(new Error(`workspace CLI failed: ${bounded(result.error.message)}`), {
      code: "WORKSPACE_CLI_SPAWN",
    });
  }
  if (result.status !== 0) {
    let detail = bounded(result.stderr || result.stdout || "", 300);
    try {
      const parsed = JSON.parse(result.stderr);
      detail = bounded(parsed?.error?.message || detail, 300);
    } catch {
      // Keep the bounded non-JSON diagnostic.
    }
    throw Object.assign(new Error(detail || `workspace CLI exited ${result.status}`), {
      code: "WORKSPACE_CLI_FAILED",
    });
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw Object.assign(new Error("workspace CLI did not print JSON"), {
      code: "WORKSPACE_CLI_OUTPUT",
    });
  }
}

function parseToolResult(result) {
  const text = result?.content?.find?.((item) => item?.type === "text")?.text;
  let value;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    value = null;
  }
  if (result?.isError) {
    const code = value?.error?.code || "TOOL_ERROR";
    const message = bounded(value?.error?.message || "tool call failed", 300);
    throw Object.assign(new Error(message), { code });
  }
  if (!value || typeof value !== "object") {
    throw Object.assign(new Error("tool returned no JSON object"), { code: "TOOL_OUTPUT" });
  }
  return value;
}

async function call(client, name, args, timeoutMs = CONTROL_TIMEOUT_MS) {
  const result = await withTimeout(
    client.callTool({ name, arguments: args }),
    timeoutMs,
    `${name} call`,
  );
  return parseToolResult(result);
}

async function callExpectError(client, name, args) {
  const result = await withTimeout(
    client.callTool({ name, arguments: args }),
    CONTROL_TIMEOUT_MS,
    `${name} call`,
  );
  if (!result?.isError) {
    throw Object.assign(new Error(`${name} unexpectedly succeeded`), { code: "UNEXPECTED_SUCCESS" });
  }
  const text = result?.content?.find?.((item) => item?.type === "text")?.text;
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "TOOL_ERROR" } };
  }
}

function isTerminal(snapshot) {
  return TERMINAL.has(snapshot?.state);
}

async function waitForJob(client, jobId, predicate, timeoutMs, label) {
  const started = Date.now();
  let last = null;
  for (;;) {
    last = await call(client, "dsh_job", { action: "status", jobId });
    if (predicate(last)) return last;
    if (Date.now() - started > timeoutMs) {
      const error = new Error(`${label} timed out (state=${bounded(last?.state, 40) || "unknown"})`);
      error.code = "JOB_TIMEOUT";
      error.snapshot = last;
      throw error;
    }
    await sleep(150);
  }
}

function normalizeUsage(value) {
  const number = (item) => {
    const numeric = Number(item);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
  };
  return {
    inputTokens: number(value?.inputTokens),
    outputTokens: number(value?.outputTokens),
    cacheReadTokens: number(value?.cacheReadTokens),
    cacheWriteTokens: number(value?.cacheWriteTokens),
    totalTokens: number(value?.totalTokens),
  };
}

function runData(snapshot, runsDir) {
  const run = snapshot?.lastRun;
  // Cancellation snapshots can expose identity through lastRunId/lastRunDir
  // without a lastRun summary, so prefer the snapshot identity and fall back.
  const runId = snapshot?.lastRunId || run?.runId || null;
  const runDir = snapshot?.lastRunDir || run?.runDir || null;
  assert(runId && runDir, "RUN_IDENTITY", "the job did not expose a run id and run directory");
  const resultPath = path.join(runDir, "result.json");
  assertInside(runsDir, resultPath, "result.json");
  assert(existsSync(resultPath), "RUN_RESULT_MISSING", "the isolated result.json is missing");
  let result;
  try {
    result = JSON.parse(readFileSync(resultPath, "utf8"));
  } catch {
    throw Object.assign(new Error("the isolated result.json is not valid JSON"), {
      code: "RUN_RESULT_INVALID",
    });
  }
  return {
    runId,
    wallSeconds: Number.isFinite(result?.wallSeconds) ? result.wallSeconds : null,
    wallMs: Number.isFinite(result?.timings?.close) ? result.timings.close : null,
    usage: normalizeUsage(result?.usage),
    resultOk: result?.ok === true,
    aborted: result?.aborted === true,
    timedOut: result?.timedOut === true,
    cleanupConfirmed: result?.cleanupConfirmed === true,
  };
}

async function cancelIfActive(client, jobId) {
  if (!jobId) return;
  try {
    const snapshot = await call(client, "dsh_job", { action: "status", jobId }, 5000);
    if (!isTerminal(snapshot)) {
      await withTimeout(
        client.callTool({ name: "dsh_job", arguments: { action: "cancel", jobId } }),
        10000,
        "cancel",
      );
    }
  } catch {
    // Best-effort cleanup of this harness's own jobs.
  }
}

async function main() {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  const cliPath = process.env.DSH_CLI;
  if (!apiKey || !cliPath) {
    emit({
      milestone: "skipped",
      ok: true,
      reason: "DEEPSEEK_API_KEY and DSH_CLI are required for the opt-in smoke.",
    });
    return;
  }
  assert(typeof cliPath === "string" && path.isAbsolute(cliPath), "DSH_CLI_INVALID", "DSH_CLI must be absolute");
  assert(existsSync(cliPath) && statSync(cliPath).isFile(), "DSH_CLI_INVALID", "DSH_CLI does not exist");

  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dsh-smoke-project-")));
  const stateDir = path.join(root, "state");
  const aRoot = path.join(root, "a");
  const projectRoot = path.join(root, "project");
  const verifier = path.join(root, "verify", "verify.mjs");
  const configPath = path.join(root, "execution.json");
  const projectFile = path.join(root, "project.json");
  const runsDir = path.join(stateDir, "runs");
  let client = null;
  const activeJobs = new Set();

  try {
    // stateDir must start empty: prepareExecution writes the execution-state
    // marker and creates runs/, jobs/, and ledger.jsonl itself. Pre-creating
    // runsDir makes the state look unowned and fails initialization.
    for (const directory of [stateDir, aRoot, projectRoot, path.dirname(verifier)]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    writeVerifier(verifier);
    writeFileSync(path.join(aRoot, "result.json"), JSON.stringify({ ok: true, marker: "OK714" }), "utf8");
    writeFileSync(path.join(projectRoot, "result.json"), JSON.stringify({ ok: true, marker: "OK714" }), "utf8");
    writeFileSync(path.join(projectRoot, "one.txt"), "ALPHA one\n", "utf8");
    writeFileSync(path.join(projectRoot, "two.txt"), "BETA two\n", "utf8");
    writeFileSync(path.join(projectRoot, "three.txt"), "GAMMA three\n", "utf8");

    const baseConfig = {
      stateDir,
      cli: cliPath,
      roots: { a: aRoot },
      commands: {
        check: { file: process.execPath, args: [verifier] },
      },
      ptc: false,
      judge: false,
    };
    writeFileSync(configPath, JSON.stringify(baseConfig), { encoding: "utf8", mode: 0o600 });

    const project = {
      id: "smoke",
      root: projectRoot,
      commands: {
        check: { file: process.execPath, args: [verifier] },
      },
      defaultVerifyId: "check",
    };
    writeFileSync(projectFile, JSON.stringify(project), { encoding: "utf8", mode: 0o600 });

    const baseEnv = sanitizedBaseEnvironment(root);
    const cliEnv = { ...baseEnv, DSH_CLI: cliPath };
    const serverEnv = { ...baseEnv, DSH_CLI: cliPath, DEEPSEEK_API_KEY: apiKey, DSH_EXECUTION_CONFIG: configPath };

    emit({ milestone: "fixture", ok: true });
    const put = runCli(["--config", configPath, "put", projectFile], cliEnv);
    assert(put?.ok === true, "CLI_PUT", "workspace CLI put did not report success");
    assert(
      Array.isArray(put.projects) && put.projects.some((entry) => entry?.id === "smoke"),
      "CLI_PUT",
      "workspace CLI put did not persist the project",
    );
    emit({ milestone: "registry-put", ok: true, project: "smoke", revision: put.revision });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      cwd: repoRoot,
      env: serverEnv,
      stderr: "ignore",
    });
    client = new Client({ name: "dsh-smoke-project", version: "1.0.0" });
    await withTimeout(client.connect(transport), CONTROL_TIMEOUT_MS, "MCP connect");

    const tools = await withTimeout(client.listTools(), CONTROL_TIMEOUT_MS, "tools/list");
    const names = (tools?.tools || []).map((tool) => tool.name).sort();
    assert(
      JSON.stringify(names) === JSON.stringify(["dsh_job", "dsh_program", "dsh_task", "dsh_workspace"]),
      "TOOL_SURFACE",
      "the compact server must expose exactly four tools",
    );
    emit({ milestone: "tools", ok: true, tools: names });

    const listed = await call(client, "dsh_workspace", { action: "list" });
    assert(
      Array.isArray(listed.projects) && listed.projects.some((entry) => entry?.id === "smoke"),
      "REGISTRY_LIST",
      "dsh_workspace list did not see the live project",
    );
    const selected = await call(client, "dsh_workspace", { action: "use", root: "smoke", verifyId: "check" });
    assert(selected?.selection?.root === "smoke", "WORKSPACE_SELECT", "dsh_workspace use did not select the project");

    const readTask =
      "Read one.txt, two.txt, and three.txt in the current directory using the read tool only. " +
      "Do not use the shell, do not run commands, and do not write any file. " +
      "Return a one-line summary of the three files.";

    const readReports = [];
    for (const ptc of [false, true]) {
      const started = await call(client, "dsh_task", {
        action: "run",
        root: "smoke",
        task: readTask,
        permission: "read-only",
        timeoutSec: JOB_TIMEOUT_SEC,
        verifyId: "check",
        ptc,
      });
      assert(started?.supervised === true && typeof started.jobId === "string", "TASK_START", "dsh_task did not return a supervised job");
      assert(started.advice && typeof started.advice.recommended === "boolean", "TASK_ADVICE", "dsh_task did not return advice");
      activeJobs.add(started.jobId);
      const finished = await waitForJob(
        client,
        started.jobId,
        (snapshot) => isTerminal(snapshot),
        JOB_WAIT_MS,
        `read-only ptc:${ptc}`,
      );
      assert(finished.state === "succeeded" && finished.ok === true, "READ_TASK_FAILED", `read-only ptc:${ptc} did not succeed`);
      assert(finished.verification?.ok === true, "READ_VERIFY_FAILED", `read-only ptc:${ptc} verification did not pass`);
      const data = runData(finished, runsDir);
      assert(data.resultOk === true, "READ_RESULT_FAILED", `read-only ptc:${ptc} result.json was not ok`);
      readReports.push({ ptc, ...data });
      activeJobs.delete(started.jobId);
      emit({ milestone: "read-only", ok: true, ptc, ...data });
    }

    // The write task must prove the model created result.json with the trusted
    // marker, so remove the seeded file first.
    unlinkSync(path.join(projectRoot, "result.json"));
    const writeTask =
      "Create a file named result.json in the current working directory using only the write tool. " +
      'The file must contain exactly one JSON object: {"marker":"OK714","ok":true}. ' +
      "Do not use the shell, do not run commands, and do not modify any other file.";
    const writeStarted = await call(client, "dsh_task", {
      action: "run",
      root: "smoke",
      task: writeTask,
      permission: "workspace-write",
      timeoutSec: JOB_TIMEOUT_SEC,
      verifyId: "check",
      ptc: false,
      pauseBeforeVerify: true,
    });
    assert(writeStarted?.supervised === true && typeof writeStarted.jobId === "string", "WRITE_START", "write task was not supervised");
    activeJobs.add(writeStarted.jobId);
    const waiting = await waitForJob(
      client,
      writeStarted.jobId,
      (snapshot) =>
        (snapshot.state === "waiting" && snapshot.resumable === true) || isTerminal(snapshot),
      JOB_WAIT_MS,
      "write-review pause",
    );
    assert(waiting.state === "waiting", "WRITE_NOT_WAITING", "pauseBeforeVerify did not stop before verification");
    assert(waiting.resumable === true, "WRITE_NOT_RESUMABLE", "pauseBeforeVerify did not produce a resumable pause");
    assert(waiting.verification == null, "WRITE_EARLY_VERIFY", "verification ran before the explicit dsh_job verify");
    const beforeVerify = { runIds: [...(waiting.runIds || [])], lastRunId: waiting.lastRunId ?? null };
    const resumed = await call(client, "dsh_job", { action: "verify", jobId: writeStarted.jobId });
    assert(resumed?.resume?.accepted === true, "WRITE_VERIFY_REFUSED", "dsh_job verify was refused");
    const writeFinished = await waitForJob(
      client,
      writeStarted.jobId,
      (snapshot) => isTerminal(snapshot),
      JOB_WAIT_MS,
      "write verification",
    );
    assert(writeFinished.state === "succeeded" && writeFinished.ok === true, "WRITE_TASK_FAILED", "write task did not succeed");
    assert(writeFinished.verification?.ok === true, "WRITE_VERIFY_FAILED", "trusted verification did not pass");
    assert(
      (writeFinished.runIds || []).length === beforeVerify.runIds.length &&
        writeFinished.lastRunId === beforeVerify.lastRunId,
      "WRITE_NEW_RUN",
      "dsh_job verify started a new model run instead of verifying the paused run",
    );
    const written = JSON.parse(readFileSync(path.join(projectRoot, "result.json"), "utf8"));
    assert(written?.marker === "OK714", "WRITE_MARKER", "the model-written result.json has no OK714 marker");
    const writeData = runData(writeFinished, runsDir);
    activeJobs.delete(writeStarted.jobId);
    emit({
      milestone: "write-verify",
      ok: true,
      ...writeData,
      verification: {
        ok: writeFinished.verification?.ok === true,
        runCountBefore: beforeVerify.runIds.length,
        runCountAfter: (writeFinished.runIds || []).length,
      },
    });

    const cancelTask =
      "Read one.txt, two.txt, and three.txt twice each using the read tool only. " +
      "Do not use the shell, do not run commands, and do not write any file. " +
      "Think about the differences between the files before returning a summary.";
    const cancelStarted = await call(client, "dsh_task", {
      action: "run",
      root: "smoke",
      task: cancelTask,
      permission: "read-only",
      timeoutSec: JOB_TIMEOUT_SEC,
      verifyId: "check",
      ptc: false,
    });
    assert(cancelStarted?.supervised === true && typeof cancelStarted.jobId === "string", "CANCEL_START", "cancel task was not supervised");
    activeJobs.add(cancelStarted.jobId);
    const running = await waitForJob(
      client,
      cancelStarted.jobId,
      (snapshot) =>
        isTerminal(snapshot) ||
        Boolean(snapshot.lastRunId || snapshot.checkpoint?.runId || (snapshot.runIds || []).length > 0),
      CONTROL_TIMEOUT_MS,
      "cancel run id",
    );
    assert(!isTerminal(running), "CANCEL_TOO_LATE", "the read-only job finished before it could be cancelled");
    const cancelRunId = running.lastRunId || running.checkpoint?.runId || running.runIds?.[0] || null;
    assert(typeof cancelRunId === "string" && cancelRunId.length > 0, "CANCEL_RUN_ID", "no run id was observed before cancellation");
    const cancelled = await call(client, "dsh_job", { action: "cancel", jobId: cancelStarted.jobId }, CONTROL_TIMEOUT_MS);
    assert(cancelled?.state === "cancelling" || isTerminal(cancelled), "CANCEL_REQUEST", "cancel did not return a snapshot");
    const cancelFinal = await waitForJob(
      client,
      cancelStarted.jobId,
      (snapshot) => isTerminal(snapshot),
      JOB_WAIT_MS,
      "cancel cleanup",
    );
    assert(cancelFinal.state === "cancelled", "CANCEL_STATE", "the cancelled job did not end in terminal cancelled state");
    assert(cancelFinal.checkpoint?.safe !== false, "CANCEL_SAFE", "cancellation left an unsafe checkpoint");
    assert((cancelFinal.runIds || []).includes(cancelRunId), "CANCEL_RUN_ID", "the cancelled run id was lost");
    const cancelData = runData(cancelFinal, runsDir);
    assert(cancelData.aborted === true || cancelData.resultOk === false, "CANCEL_RESULT", "the cancelled run result.json is not marked aborted");
    assert(cancelData.cleanupConfirmed === true, "CANCEL_CLEANUP", "the cancelled run result.json did not confirm cleanup");
    activeJobs.delete(cancelStarted.jobId);
    emit({
      milestone: "cancel",
      ok: true,
      state: cancelFinal.state,
      cleanupConfirmed: cancelData.cleanupConfirmed,
      ...cancelData,
    });

    const removed = runCli(["--config", configPath, "remove", "smoke"], cliEnv);
    assert(removed?.ok === true, "CLI_REMOVE", "workspace CLI remove did not report success");
    const afterRemoval = await call(client, "dsh_workspace", { action: "list" });
    assert(
      Array.isArray(afterRemoval.projects) && !afterRemoval.projects.some((entry) => entry?.id === "smoke"),
      "CLI_REMOVE",
      "the removed project is still listed",
    );
    const unknown = await callExpectError(client, "dsh_task", {
      action: "run",
      root: "smoke",
      task: "This task must never start.",
      permission: "read-only",
      timeoutSec: JOB_TIMEOUT_SEC,
      verifyId: "check",
    });
    assert(
      unknown?.error?.code === "UNKNOWN_ROOT" || unknown?.error?.code === "STALE_SELECTION",
      "UNKNOWN_PROJECT",
      "the removed project did not fail as unknown",
    );

    emit({
      milestone: "complete",
      ok: true,
      tools: names,
      registryRevision: put.revision,
      readOnly: readReports,
      write: {
        runId: writeData.runId,
        wallSeconds: writeData.wallSeconds,
        usage: writeData.usage,
        verification: writeFinished.verification,
        runCountBefore: beforeVerify.runIds.length,
        runCountAfter: (writeFinished.runIds || []).length,
      },
      cancel: {
        runId: cancelData.runId,
        wallSeconds: cancelData.wallSeconds,
        usage: cancelData.usage,
        state: cancelFinal.state,
        cleanupConfirmed: cancelData.cleanupConfirmed,
      },
      removedProject: "smoke",
      unknownProjectCode: unknown.error.code,
    });
  } finally {
    for (const jobId of [...activeJobs]) {
      await cancelIfActive(client, jobId);
    }
    if (client) {
      try {
        await withTimeout(client.close(), 5000, "MCP close");
      } catch {
        // The transport may already be gone after a failure.
      }
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Only this harness's own temporary directory is removed.
    }
  }
}

try {
  await main();
} catch (error) {
  emit({
    milestone: "failed",
    ok: false,
    error: {
      code: typeof error?.code === "string" ? error.code : "SMOKE_FAILED",
      message: bounded(error?.message || "smoke failed", 300),
    },
  });
  process.exitCode = 1;
}
