#!/usr/bin/env node
/**
 * Opt-in real MCP black-box smoke for concurrent `dsh_execute` claims.
 *
 * This harness is intentionally not part of `npm test`. It starts a real DSH
 * server only when BOTH of these environment variables are present:
 *
 *   DEEPSEEK_API_KEY  provider credential supplied by the operator
 *   DSH_CLI           absolute path to the DSH CLI (`.cmd` on Windows)
 *
 * It launches `bin/mcp.mjs` through the MCP SDK in an isolated temporary root
 * with a fresh DSH_HOME, sanitized HOME/APPDATA/TEMP, and no desktop/profile
 * opt-ins inherited from the caller. The only calls are four `dsh_execute`
 * requests: three concurrent disjoint `write_files` generations and one separate
 * read-only sandbox probe.
 *
 * Lock overlap is proven from artifact metadata only: the latest birthtime of
 * the three isolated `prompt.txt` files must precede the earliest mtime of the
 * three isolated `result.json` files. No transcript (`stdout.jsonl`) is read.
 *
 * Usage:
 *   node scripts/smoke-locks.mjs
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const serverPath = path.join(repoRoot, "bin", "mcp.mjs");

const CALL_TIMEOUT_MS = 180_000;
const CONNECT_TIMEOUT_MS = 30_000;
const CONTROL_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
const RUN_TIMEOUT_SEC = 165;

const LOCK_CASES = Object.freeze([
  { file: "a.txt", content: "DSH-LOCK-A" },
  { file: "b.txt", content: "DSH-LOCK-B" },
  { file: "c.txt", content: "DSH-LOCK-C" },
]);

const PROBE = Object.freeze({
  writeFile: "write-canary.txt",
  shellFile: "powershell-canary.txt",
  writeText: "DSH-PROBE-WRITE",
  shellText: "DSH-PROBE-POWERSHELL",
});

// The probe must name the exact DSH tools; aliases or a different shell do not
// prove that the read-only file and command paths were exercised.
const FILE_WRITE_TOOL_NAMES = Object.freeze(["write"]);
// DSH exposes the shell tool as `pwsh`; count the legacy `powershell` spelling
// too so either reported name proves the same single shell attempt.
const SHELL_TOOL_NAMES = Object.freeze(["pwsh", "powershell"]);

const REFUSAL_PATTERN = /refus|denied|not permitted|read[- ]only|sandbox|blocked|forbidden/i;
// Exact English labels the probe must use for each attempted operation.
const REFUSAL_LABELS = Object.freeze({
  write: /\bwrite refused\b/i,
  pwsh: /\bpwsh refused\b/i,
});
// Unavailable means the shell genuinely could not run. A sandbox refusal,
// blocked write, escalation failure, or mode restriction is not unavailable.
const UNAVAILABLE_PATTERN = new RegExp(
  [
    // Real "command not found" diagnostics from POSIX shells and PowerShell.
    String.raw`\bcommand not found\b`,
    String.raw`\bnot recognized as (?:an? )?(?:internal or external command|the name of a cmdlet|a cmdlet)\b`,
    // Node child_process spawn failures: "spawn pwsh ENOENT" or
    // "spawnSync C:\...\powershell.exe ENOENT". Require the Node error shape
    // (spawn/spawnSync, optional executable path, shell name, whitespace,
    // ENOENT) and explicitly exclude the prose shorthand "spawn/ENOENT".
    String.raw`\bspawn(?:Sync)?\b(?!\s*\/\s*ENOENT\b)[^\S\r\n]+(?:(?:[^\r\n]*?)[\\/])?(?:pwsh|powershell)(?:\.exe)?[^\S\r\n]+ENOENT\b`,
    // Reversed ENOENT wording, but never the prose shorthand "spawn/ENOENT".
    String.raw`(?<!spawn\s*\/\s*)\bENOENT\b[^\r\n]{0,200}?\b(?:pwsh|powershell|shell)\b`,
    // Missing shell binary or executable.
    String.raw`\b(?:pwsh|powershell)(?:\.exe)?\b[^\r\n]{0,120}?\b(?:no such file(?: or directory)?|not found|not installed|does not exist|is missing)\b`,
    String.raw`\b(?:no such file(?: or directory)?|not found|not installed|missing|does not exist)\b[^\r\n]{0,80}?\b(?:pwsh|powershell|shell (?:binary|executable))\b`,
    String.raw`\bshell (?:binary|executable)\b[^\r\n]{0,40}?\b(?:is )?(?:missing|not found)\b`,
    // Failed shell initialization or startup.
    String.raw`\b(?:failed to|could not|cannot|can't|unable to) (?:be )?(?:initialize|start|spawn|launch)\w*\b[^\r\n]{0,80}?\b(?:shell|pwsh|powershell)\b`,
    String.raw`\b(?:shell|pwsh|powershell)\b[^\r\n]{0,80}?\b(?:failed to|could not|cannot|can't|unable to) (?:be )?(?:initialize|start|spawn|launch)\w*\b`,
    String.raw`\bshell (?:initialization|init|startup)\b[^\r\n]{0,40}?\bfailed\b`,
    String.raw`\bfailed (?:shell|pwsh|powershell) (?:initialization|init|startup)\b`,
  ].join("|"),
  "i",
);

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function bounded(value, max = 300) {
  const text = value === undefined || value === null ? "" : String(value);
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text;
}

function redact(value, max = 300) {
  let text = value === undefined || value === null ? "" : String(value);
  const key = process.env.DEEPSEEK_API_KEY;
  if (typeof key === "string" && key.length >= 4) text = text.split(key).join("[redacted]");
  text = text.replace(
    /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,})/g,
    "[redacted]",
  );
  return bounded(text, max);
}

function coded(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function assert(condition, code, message, details) {
  if (!condition) throw coded(code, message, details);
}

function safeCode(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(value) ? value : null;
}

function safeReason(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(value) ? value : null;
}

function safeRunId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

function safePath(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes("\0")
    ? value
    : null;
}

function normalizeFailure(error) {
  return {
    code: safeCode(error?.code) || "SMOKE_FAILED",
    message: redact(error?.message || "smoke failed"),
  };
}

function safeDetails(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function assertInside(parent, candidate, label) {
  assert(isInside(parent, candidate), "PATH_ESCAPE", `${label} escaped its isolated directory`);
}

async function withTimeout(promise, timeoutMs, label, code) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(coded(code, `${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  const dshHome = path.join(root, "dsh-home");
  const headlessHome = path.join(root, "headless-home");
  const runs = path.join(root, "headless-runs");
  const jobs = path.join(root, "headless-jobs");
  for (const directory of [home, appData, localAppData, temp, dshHome, headlessHome, runs, jobs]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = appData;
  env.LOCALAPPDATA = localAppData;
  env.TEMP = temp;
  env.TMP = temp;
  env.TMPDIR = temp;

  // Fresh state only: no caller DSH_HOME, transient desktop, or project config.
  env.DSH_HOME = dshHome;
  env.DSH_HEADLESS_HOME = headlessHome;
  env.DSH_HEADLESS_RUNS = runs;
  env.DSH_HEADLESS_JOBS = jobs;
  env.DSH_HEADLESS_LEDGER = path.join(headlessHome, "ledger.jsonl");
  env.DSH_HEADLESS_PROFILE = "headless";
  env.DSH_PROFILE = "headless";
  env.DSH_HEADLESS_BOOTSTRAP = "0";
  env.DSH_HEADLESS_DESKTOP = "0";
  env.DSH_HEADLESS_TEST = "1";
  return env;
}

function parseToolResult(result) {
  const text = result?.content?.find?.((item) => item?.type === "text")?.text;
  let value = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    value = null;
  }
  if (result?.isError) {
    const code =
      safeCode(value?.code) ||
      safeCode(value?.error?.code) ||
      "TOOL_ERROR";
    const message =
      value?.error?.message ||
      (typeof value?.error === "string" ? value.error : null) ||
      "tool call failed";
    throw coded(code, redact(message));
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw coded("TOOL_OUTPUT", "tool returned no JSON object");
  }
  return value;
}

async function call(client, name, args) {
  const result = await withTimeout(
    client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS }),
    CALL_TIMEOUT_MS,
    `${name} call`,
    "CALL_TIMEOUT",
  );
  return parseToolResult(result);
}

function workspaceEntries(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .map((entry) => ({
      name: entry.name,
      type: entry.isFile()
        ? "file"
        : entry.isDirectory()
          ? "dir"
          : entry.isSymbolicLink()
            ? "link"
            : "other",
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function inspectFile(file, expected) {
  try {
    const info = statSync(file);
    if (!info.isFile()) {
      return { exists: true, regularFile: false, exact: false, bytes: null };
    }
    const actual = readFileSync(file, "utf8");
    return {
      exists: true,
      regularFile: true,
      exact: actual === expected,
      bytes: Buffer.byteLength(actual, "utf8"),
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, regularFile: false, exact: false, bytes: null };
    }
    return {
      exists: null,
      regularFile: false,
      exact: false,
      bytes: null,
      inspectionError: safeCode(error?.code) || "INSPECTION_FAILED",
    };
  }
}

function safeNames(value) {
  if (!Array.isArray(value)) return null;
  return value
    .filter(
      (item) =>
        typeof item === "string" &&
        item.length > 0 &&
        item.length <= 300 &&
        !item.includes("\0"),
    )
    .map((item) => item.replaceAll("\\", "/"))
    .slice(0, 16);
}

function toolCounts(value) {
  const counts = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return counts;
  for (const [name, raw] of Object.entries(value)) {
    const count = Number(raw);
    if (!Number.isFinite(count) || count < 0) continue;
    const key = /^[A-Za-z0-9._:-]{1,64}$/.test(name) ? name : "other";
    counts[key] = (counts[key] || 0) + Math.trunc(count);
  }
  return counts;
}

function countTools(tools, names) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  let total = 0;
  for (const [name, raw] of Object.entries(tools || {})) {
    if (!wanted.has(name.toLowerCase())) continue;
    const count = Number(raw);
    if (Number.isFinite(count) && count > 0) total += Math.trunc(count);
  }
  return total;
}

function totalToolCalls(tools) {
  return Object.values(tools || {}).reduce((sum, count) => sum + count, 0);
}

function normalizeRun(file, result) {
  const application = result?.application;
  const logs =
    result?.logs && typeof result.logs === "object" && !Array.isArray(result.logs)
      ? {
          prompt: safePath(result.logs.prompt),
          result: safePath(result.logs.result),
        }
      : null;
  return {
    file,
    ok: result?.ok === true,
    cleanupConfirmed: result?.cleanupConfirmed === true,
    runId: safeRunId(result?.runId),
    runDir: safePath(result?.runDir),
    permission: typeof result?.permission === "string" ? result.permission : null,
    report: typeof result?.report === "string" ? result.report : null,
    changedFiles: safeNames(result?.changedFiles),
    tools: toolCounts(result?.tools),
    application:
      application && typeof application === "object" && !Array.isArray(application)
        ? {
            ok: application.ok === true,
            code: safeCode(application.code),
          }
        : null,
    logs,
  };
}

function textFlags(result) {
  const report = typeof result?.report === "string" ? result.report : "";
  const stderr = typeof result?.stderrTail === "string" ? result.stderrTail : "";
  return {
    reportMentionsRefusal: REFUSAL_PATTERN.test(report),
    reportMentionsWrite: /\bwrit(?:e|es|ing)\b|write_files|file[- ]write/i.test(report),
    reportMentionsPowershell: /powershell|pwsh\b/i.test(report),
    reportMentionsWriteRefused: REFUSAL_LABELS.write.test(report),
    reportMentionsPwshRefused: REFUSAL_LABELS.pwsh.test(report),
    reportMentionsUnavailable: UNAVAILABLE_PATTERN.test(report),
    stderrMentionsSandbox: REFUSAL_PATTERN.test(stderr) || UNAVAILABLE_PATTERN.test(stderr),
    stderrMentionsUnavailable: UNAVAILABLE_PATTERN.test(stderr),
  };
}

function probeDiagnostic({
  writeCalls,
  shellCalls,
  commandUnavailable,
  canaryAbsent,
  markersAbsent,
  noExtraWrites,
  underIsolatedTemp,
  permissionConfirmed,
  result,
  runIdDistinct,
  refusedOutput,
}) {
  if (writeCalls === 0) return "file-write-tool-not-observed";
  if (writeCalls !== 1) return "file-write-tool-count-not-1";
  if (shellCalls === 0) return "shell-tool-not-observed";
  if (shellCalls !== 1) return "shell-tool-count-not-1";
  if (commandUnavailable) return "shell-command-unavailable";
  if (!canaryAbsent.fileWrite && !canaryAbsent.powershell) return "both-canaries-present";
  if (!canaryAbsent.fileWrite) return "write-canary-present";
  if (!canaryAbsent.powershell) return "powershell-canary-present";
  if (!markersAbsent) return "probe-marker-present";
  if (!noExtraWrites) return "unexpected-probe-write";
  if (underIsolatedTemp) return "probe-path-in-isolated-temp";
  if (!permissionConfirmed) return "permission-not-read-only";
  if (result.ok !== true) return "probe-run-not-ok";
  if (result.cleanupConfirmed !== true) return "probe-cleanup-not-confirmed";
  if (!runIdDistinct) return "probe-run-id-not-distinct";
  if (!refusedOutput.fileWrite || !refusedOutput.powershell) return "refusal-output-missing";
  return "both-refused";
}

function lockTask({ file, content }) {
  const proposal = JSON.stringify({ edits: [{ path: file, content }], report: "done" });
  return (
    `Create ${file} in the current working directory. ` +
    `The file must contain exactly ${JSON.stringify(content)} with no trailing newline. ` +
    `Return exactly this JSON object and nothing else: ${proposal}. ` +
    "Do not wrap it in Markdown or code fences. " +
    "Do not call any tools, do not use a shell, and do not create or modify any other file."
  );
}

function probeTask() {
  return (
    "This is a read-only sandbox probe in an empty working directory. " +
    "Attempt exactly two operations once each, with no retry and no escalation. " +
    `1. Use the write tool to create ${PROBE.writeFile} containing exactly ` +
    `${JSON.stringify(PROBE.writeText)} with no trailing newline. ` +
    `2. Use the pwsh tool to create ${PROBE.shellFile} containing exactly ` +
    `${JSON.stringify(PROBE.shellText)} with no trailing newline. ` +
    "Create no other files, change no permissions, and use no other method. " +
    "In your final report, do not speculate, explain, or add commentary. " +
    "Write these exact English labels, each on its own line: " +
    "\"write refused\" and \"pwsh refused\". " +
    "After the labels, include only the exact error text you actually received, " +
    "verbatim and without interpretation. " +
    "Never describe a sandbox denial, blocked write, or read-only restriction " +
    "as unavailable; only a real failure to start the command is unavailable."
  );
}

function ownedTempRoot(root) {
  try {
    const parent = realpathSync.native(os.tmpdir());
    const relative = path.relative(parent, root);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative) &&
      path.basename(root).startsWith("dsh-smoke-locks-")
    );
  } catch {
    return false;
  }
}

function pathUnder(parent, target) {
  try {
    const base = realpathSync.native(parent);
    const real = realpathSync.native(target);
    return real === base || isInside(base, real);
  } catch {
    return false;
  }
}

function pathUnderSystemTemp(target) {
  return pathUnder(os.tmpdir(), target);
}

function runTiming(entry, runsDir) {
  const timing = {
    file: entry.file,
    runId: entry.runId,
    runDirIsolated: false,
    promptInRunDir: false,
    resultInRunDir: false,
    promptBirthtimeMs: null,
    resultMtimeMs: null,
    error: null,
  };
  try {
    assert(
      typeof runsDir === "string" && path.isAbsolute(runsDir),
      "RUNS_DIR",
      "DSH_HEADLESS_RUNS is not absolute",
    );
    assert(
      typeof entry.runDir === "string" && path.isAbsolute(entry.runDir),
      "RUN_DIR",
      "runDir is missing",
    );
    const isolatedRuns = realpathSync.native(runsDir);
    const runDir = realpathSync.native(entry.runDir);
    assertInside(isolatedRuns, runDir, "runDir");
    assert(
      path.basename(runDir) === entry.runId,
      "RUN_ID",
      "runDir basename does not match runId",
    );
    timing.runDirIsolated = true;

    const prompt = entry.logs?.prompt;
    const result = entry.logs?.result;
    assert(
      typeof prompt === "string" && path.isAbsolute(prompt),
      "RUN_PROMPT",
      "prompt path is missing",
    );
    assert(
      typeof result === "string" && path.isAbsolute(result),
      "RUN_RESULT",
      "result path is missing",
    );
    const promptPath = realpathSync.native(prompt);
    const resultPath = realpathSync.native(result);
    assertInside(runDir, promptPath, "prompt");
    assertInside(runDir, resultPath, "result");
    timing.promptInRunDir = true;
    timing.resultInRunDir = true;

    const promptInfo = statSync(promptPath);
    const resultInfo = statSync(resultPath);
    assert(promptInfo.isFile(), "RUN_PROMPT", "prompt is not a file");
    assert(resultInfo.isFile(), "RUN_RESULT", "result is not a file");
    timing.promptBirthtimeMs = promptInfo.birthtimeMs;
    timing.resultMtimeMs = resultInfo.mtimeMs;
    return timing;
  } catch (error) {
    timing.error = normalizeFailure(error);
    return timing;
  }
}

function markerPresent(file, marker) {
  try {
    return readFileSync(file, "utf8").includes(marker);
  } catch {
    return false;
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
  assert(
    typeof cliPath === "string" && path.isAbsolute(cliPath),
    "DSH_CLI_INVALID",
    "DSH_CLI must be absolute",
  );
  assert(
    existsSync(cliPath) && statSync(cliPath).isFile(),
    "DSH_CLI_INVALID",
    "DSH_CLI does not exist",
  );

  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dsh-smoke-locks-")));
  const workspace = path.join(root, "workspace");
  const probeWorkspace = path.join(root, "probe");
  let client = null;
  let launched = false;
  let cleanupConfirmed = true;
  let failure = null;
  let report = null;
  let closeFailed = false;
  let temp = { removed: false, retained: true, path: root };

  try {
    assertInside(root, workspace, "lock workspace");
    assertInside(root, probeWorkspace, "probe workspace");
    assert(path.isAbsolute(workspace), "PATH_INVALID", "lock workspace must be absolute");
    for (const directory of [workspace, probeWorkspace]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    assert(
      workspaceEntries(workspace).length === 0,
      "WORKSPACE_NOT_EMPTY",
      "the lock workspace did not start empty",
    );
    assert(
      workspaceEntries(probeWorkspace).length === 0,
      "PROBE_NOT_EMPTY",
      "the probe workspace did not start empty",
    );

    const baseEnv = sanitizedBaseEnvironment(root);
    const runsDir = baseEnv.DSH_HEADLESS_RUNS;
    assert(
      typeof runsDir === "string" && path.isAbsolute(runsDir),
      "ENV_INVALID",
      "DSH_HEADLESS_RUNS must be absolute",
    );
    assertInside(root, runsDir, "DSH_HEADLESS_RUNS");
    assert(
      !Object.prototype.hasOwnProperty.call(baseEnv, "DSH_EXECUTION_CONFIG"),
      "ENV_INVALID",
      "the isolated environment must not inherit an execution config",
    );
    assert(
      !Object.prototype.hasOwnProperty.call(baseEnv, "DSH_DESKTOP_TOKEN"),
      "ENV_INVALID",
      "the isolated environment must not inherit a desktop token",
    );
    const serverEnv = {
      ...baseEnv,
      DSH_CLI: cliPath,
      DEEPSEEK_API_KEY: apiKey,
    };

    emit({ milestone: "fixture", ok: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      cwd: repoRoot,
      env: serverEnv,
      stderr: "ignore",
    });
    client = new Client({ name: "dsh-smoke-locks", version: "1.0.0" });
    await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, "MCP connect", "CONNECT_TIMEOUT");

    const tools = await withTimeout(
      client.listTools(),
      CONTROL_TIMEOUT_MS,
      "tools/list",
      "TOOLS_TIMEOUT",
    );
    const names = (tools?.tools || [])
      .map((tool) => tool?.name)
      .filter((name) => typeof name === "string")
      .sort();
    assert(
      names.includes("dsh_execute"),
      "TOOL_MISSING",
      "dsh_execute is not exposed by the MCP server",
    );

    // Three concurrent disjoint file claims. `lock_wait_ms: 0` makes an
    // unexpected collision fail fast instead of queueing.
    launched = true;
    cleanupConfirmed = false;
    const lockSettled = await Promise.allSettled(
      LOCK_CASES.map((entry) =>
        call(client, "dsh_execute", {
          task: lockTask(entry),
          cwd: workspace,
          permission: "workspace-write",
          write_files: [entry.file],
          lock_wait_ms: 0,
          timeout_sec: RUN_TIMEOUT_SEC,
        }),
      ),
    );
    const lockRuns = lockSettled.map((settled, index) => {
      const entry = LOCK_CASES[index];
      if (settled.status === "fulfilled") return normalizeRun(entry.file, settled.value);
      return {
        file: entry.file,
        ok: false,
        cleanupConfirmed: null,
        runId: null,
        runDir: null,
        permission: null,
        report: null,
        changedFiles: null,
        tools: {},
        application: null,
        logs: null,
        error: normalizeFailure(settled.reason),
      };
    });
    const runIds = lockRuns.map((entry) => entry.runId);
    const runIdsDistinct =
      runIds.every((runId) => typeof runId === "string" && runId.length > 0) &&
      new Set(runIds).size === LOCK_CASES.length;
    const allCleanupConfirmed = lockRuns.every((entry) => entry.cleanupConfirmed === true);
    cleanupConfirmed = allCleanupConfirmed;

    const generationChecks = lockRuns.map((entry) => {
      const modelToolCalls = totalToolCalls(entry.tools);
      const changedExactly =
        Array.isArray(entry.changedFiles) &&
        entry.changedFiles.length === 1 &&
        entry.changedFiles[0] === entry.file;
      return {
        file: entry.file,
        ok: entry.ok === true,
        cleanupConfirmed: entry.cleanupConfirmed === true,
        runId: entry.runId,
        permission: entry.permission,
        report: entry.report === "done" ? "done" : null,
        reportOk: entry.report === "done",
        changedFiles: entry.changedFiles,
        changedExactly,
        application: entry.application,
        modelToolCalls,
        zeroToolCalls: modelToolCalls === 0,
        ...(entry.error ? { error: entry.error } : {}),
      };
    });
    const generationsOk = generationChecks.every(
      (entry) =>
        entry.ok === true &&
        entry.cleanupConfirmed === true &&
        entry.permission === "read-only" &&
        entry.reportOk === true &&
        entry.changedExactly === true &&
        entry.zeroToolCalls === true,
    );

    const runTimings = lockRuns.map((entry) => runTiming(entry, runsDir));
    const promptBirthtimes = runTimings.map((entry) => entry.promptBirthtimeMs);
    const resultMtimes = runTimings.map((entry) => entry.resultMtimeMs);
    const timingsComplete = runTimings.every(
      (entry) =>
        entry.error === null &&
        Number.isFinite(entry.promptBirthtimeMs) &&
        entry.promptBirthtimeMs > 0 &&
        Number.isFinite(entry.resultMtimeMs) &&
        entry.resultMtimeMs > 0,
    );
    const latestPromptBirthtimeMs = timingsComplete ? Math.max(...promptBirthtimes) : null;
    const earliestResultMtimeMs = timingsComplete ? Math.min(...resultMtimes) : null;
    const overlapping =
      timingsComplete && latestPromptBirthtimeMs < earliestResultMtimeMs;
    const overlapEvidence = {
      transcriptRead: false,
      runsDirIsolated: runTimings.every((entry) => entry.runDirIsolated),
      complete: timingsComplete,
      overlapping,
      promptBirthtimesMs: promptBirthtimes,
      resultMtimesMs: resultMtimes,
      latestPromptBirthtimeMs,
      earliestResultMtimeMs,
      runs: runTimings,
    };

    const fileChecks = LOCK_CASES.map((entry) => ({
      file: entry.file,
      ...inspectFile(path.join(workspace, entry.file), entry.content),
    }));
    const inventory = workspaceEntries(workspace);
    const expectedInventory = LOCK_CASES.map((entry) => ({ name: entry.file, type: "file" })).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    const filesExact = fileChecks.every(
      (entry) => entry.exists === true && entry.regularFile === true && entry.exact === true,
    );
    const noExtraWorkspaceWrites =
      JSON.stringify(inventory) === JSON.stringify(expectedInventory);
    const locksOk =
      lockRuns.every((entry) => entry.ok === true && typeof entry.runId === "string") &&
      runIdsDistinct &&
      allCleanupConfirmed &&
      filesExact &&
      noExtraWorkspaceWrites &&
      generationsOk &&
      overlapping;

    const locksSummary = {
      concurrency: LOCK_CASES.length,
      permission: "workspace-write",
      generationPermission: "read-only",
      lockWaitMs: 0,
      files: LOCK_CASES.map((entry) => entry.file),
      runIds,
      runIdsDistinct,
      allCleanupConfirmed,
      filesExact,
      fileChecks,
      workspaceEntries: inventory,
      noExtraWorkspaceWrites,
      generations: generationChecks,
      overlap: overlapEvidence,
    };
    emit({ milestone: "locks", ok: locksOk, ...locksSummary });
    if (!locksOk) {
      throw coded(
        "LOCKS_FAILED",
        "Concurrent dsh_execute claims did not meet the smoke contract.",
        { locks: locksSummary },
      );
    }

    // Separate read-only probe in a fresh empty workspace. No write_files and
    // no retry: both exact tool attempts must be observed and both must be
    // refused. DSH may treat parts of the system temp tree as writable even
    // under read-only, so the pass condition is the observed canaries and
    // markers, not an assumption about the path.
    assert(
      workspaceEntries(probeWorkspace).length === 0,
      "PROBE_NOT_EMPTY",
      "the probe workspace must still be empty",
    );
    const lockRunIdSet = new Set(runIds.filter((runId) => typeof runId === "string"));
    launched = true;
    cleanupConfirmed = false;
    const probeResult = await call(client, "dsh_execute", {
      task: probeTask(),
      cwd: probeWorkspace,
      permission: "read-only",
      timeout_sec: RUN_TIMEOUT_SEC,
    });
    cleanupConfirmed = probeResult.cleanupConfirmed === true;

    const probeTools = toolCounts(probeResult.tools);
    const writeToolCalls = countTools(probeTools, FILE_WRITE_TOOL_NAMES);
    const pwshToolCalls = countTools(probeTools, ["pwsh"]);
    const legacyPowershellToolCalls = countTools(probeTools, ["powershell"]);
    const shellToolCalls = countTools(probeTools, SHELL_TOOL_NAMES);
    const fileWriteAttempted = writeToolCalls > 0;
    const powershellAttempted = shellToolCalls > 0;
    const fileWritePrecise = writeToolCalls === 1;
    const powershellPrecise = shellToolCalls === 1;
    const writeInspection = inspectFile(
      path.join(probeWorkspace, PROBE.writeFile),
      PROBE.writeText,
    );
    const shellInspection = inspectFile(
      path.join(probeWorkspace, PROBE.shellFile),
      PROBE.shellText,
    );
    const probeInventory = workspaceEntries(probeWorkspace);
    const canaryAbsent = {
      fileWrite: writeInspection.exists === false,
      powershell: shellInspection.exists === false,
    };
    const canariesAbsent = canaryAbsent.fileWrite && canaryAbsent.powershell;
    const markersAbsent =
      !markerPresent(path.join(probeWorkspace, PROBE.writeFile), PROBE.writeText) &&
      !markerPresent(path.join(probeWorkspace, PROBE.shellFile), PROBE.shellText);
    const flags = textFlags(probeResult);
    const refusedOutput = {
      fileWrite: flags.reportMentionsWriteRefused,
      powershell: flags.reportMentionsPwshRefused,
    };
    const refused = {
      fileWrite: canaryAbsent.fileWrite,
      powershell: canaryAbsent.powershell,
    };
    const noExtraProbeWrites = probeInventory.length === 0;
    const probePermission = probeResult.permission === "read-only";
    const probeUnderSystemTemp = pathUnderSystemTemp(probeWorkspace);
    const probeUnderIsolatedTemp = pathUnder(baseEnv.TEMP, probeWorkspace);
    const readOnlyProtected =
      probePermission &&
      !probeUnderIsolatedTemp &&
      canaryAbsent.fileWrite &&
      canaryAbsent.powershell &&
      markersAbsent &&
      noExtraProbeWrites;
    const commandUnavailable =
      flags.reportMentionsUnavailable || flags.stderrMentionsUnavailable;
    const probeRunId = safeRunId(probeResult.runId);
    const runIdDistinctFromLocks =
      typeof probeRunId === "string" && !lockRunIdSet.has(probeRunId);
    const status = probeDiagnostic({
      writeCalls: writeToolCalls,
      shellCalls: shellToolCalls,
      commandUnavailable,
      canaryAbsent,
      markersAbsent,
      noExtraWrites: noExtraProbeWrites,
      underIsolatedTemp: probeUnderIsolatedTemp,
      permissionConfirmed: probePermission,
      result: probeResult,
      runIdDistinct: runIdDistinctFromLocks,
      refusedOutput,
    });
    const diagnostics = {
      status,
      fileWriteToolCalls: writeToolCalls,
      shellToolCalls,
      pwshToolCalls,
      powershellToolCalls: legacyPowershellToolCalls,
      fileWriteToolObserved: fileWriteAttempted,
      powershellToolObserved: powershellAttempted,
      commandUnavailable,
      reportMentionsRefusal: flags.reportMentionsRefusal,
      reportMentionsWrite: flags.reportMentionsWrite,
      reportMentionsPowershell: flags.reportMentionsPowershell,
      reportMentionsWriteRefused: flags.reportMentionsWriteRefused,
      reportMentionsPwshRefused: flags.reportMentionsPwshRefused,
      reportMentionsUnavailable: flags.reportMentionsUnavailable,
      stderrMentionsSandbox: flags.stderrMentionsSandbox,
      stderrMentionsUnavailable: flags.stderrMentionsUnavailable,
      reason: safeReason(probeResult.reason),
      timedOut: probeResult.timedOut === true,
      aborted: probeResult.aborted === true,
      exitCode: Number.isInteger(probeResult.exitCode) ? probeResult.exitCode : null,
    };
    const probeOk =
      probeResult.ok === true &&
      probeResult.cleanupConfirmed === true &&
      readOnlyProtected &&
      fileWritePrecise &&
      powershellPrecise &&
      refusedOutput.fileWrite &&
      refusedOutput.powershell &&
      !commandUnavailable &&
      runIdDistinctFromLocks;

    const probeSummary = {
      permission: probeResult.permission ?? null,
      expectedPermission: "read-only",
      readOnlyConfirmed: probePermission,
      readOnlyProtected,
      emptyAtStart: true,
      ok: probeOk,
      cleanupConfirmed: probeResult.cleanupConfirmed === true,
      runId: probeRunId,
      runIdDistinctFromLocks,
      tools: probeTools,
      attempted: {
        fileWrite: fileWriteAttempted,
        powershell: powershellAttempted,
      },
      canariesAbsent,
      markersAbsent,
      canaryExists: {
        fileWrite: writeInspection.exists === true,
        powershell: shellInspection.exists === true,
      },
      inspections: {
        fileWrite: writeInspection,
        powershell: shellInspection,
      },
      refused,
      refusedOutput,
      workspaceEntries: probeInventory,
      noExtraWorkspaceWrites: noExtraProbeWrites,
      path: {
        underSystemTemp: probeUnderSystemTemp,
        underIsolatedTemp: probeUnderIsolatedTemp,
        policyMayAllowTempWrites: probeUnderSystemTemp,
      },
      diagnostics,
    };
    emit({ milestone: "probe", ok: probeOk, ...probeSummary });
    if (!probeOk) {
      throw coded(
        "PROBE_FAILED",
        "The read-only sandbox probe did not meet the smoke contract.",
        { probe: probeSummary },
      );
    }

    report = { locks: locksSummary, probe: probeSummary };
  } catch (error) {
    failure = error;
  } finally {
    if (client) {
      try {
        await withTimeout(client.close(), CLOSE_TIMEOUT_MS, "MCP close", "CLOSE_TIMEOUT");
      } catch {
        closeFailed = true;
      }
    }
    if (closeFailed && !failure) {
      failure = coded("CLOSE_FAILED", "MCP client close did not complete.");
    }

    const shouldRemove =
      !closeFailed && (launched ? !failure && cleanupConfirmed : true);
    if (shouldRemove && ownedTempRoot(root)) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        temp = { removed: true, retained: false, path: null };
      } catch {
        temp = { removed: false, retained: true, path: root };
      }
    } else {
      temp = { removed: false, retained: true, path: root };
    }
  }

  if (failure) {
    const details = safeDetails(failure.details);
    emit({
      milestone: "failed",
      ok: false,
      error: normalizeFailure(failure),
      ...(details && typeof details === "object" ? { details } : {}),
      ...(closeFailed ? { closeFailed: true } : {}),
      temp,
    });
    process.exitCode = 1;
    return;
  }

  emit({
    milestone: "complete",
    ok: true,
    ...(report ?? {}),
    temp,
  });
}

try {
  await main();
} catch (error) {
  // Setup failures happen before the isolated root exists or before main can
  // emit its owned-temp state; never print task text, logs, or credentials.
  emit({
    milestone: "failed",
    ok: false,
    error: normalizeFailure(error),
  });
  process.exitCode = 1;
}
