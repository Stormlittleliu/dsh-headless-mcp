import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDshBackend, runtimeStatus } from "./runtime.mjs";
import { authStatus, missingModelCredentialError, resolveModelCredential } from "./auth.mjs";
import { createProcessLifecycle, monotonicNow } from "./run-lifecycle.mjs";
import { writePtcProfilePatch } from "./ptc-profile.mjs";
import { resolveWindowsShell } from "./windows-shell.mjs";

export const VERSION = "0.2.6";

const PROMPT_DIR = new URL("./prompts/", import.meta.url);
const SCHEMA_PATH = new URL("./schemas/plan.schema.json", import.meta.url);

export function readPrompt(name) {
  return readFileSync(new URL(name, PROMPT_DIR), "utf8");
}

export function readPlanSchema() {
  return readFileSync(SCHEMA_PATH, "utf8");
}

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

export function dshProfile() {
  return process.env.DSH_HEADLESS_PROFILE || "headless";
}

export function headlessHome() {
  return process.env.DSH_HEADLESS_HOME || path.join(os.homedir(), ".dsh-headless");
}

export function defaultRunsDir() {
  return process.env.DSH_HEADLESS_RUNS || path.join(headlessHome(), "runs");
}

export function apiKeyStatus() {
  return authStatus({ home: dshHome(), profile: dshProfile() });
}

export function readDeepSeekKey() {
  return resolveModelCredential({ home: dshHome(), profile: dshProfile() }).deepseekKey;
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function makeRunDir(runsDir) {
  const dir = path.join(runsDir, `${stamp()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function emit(callback, payload) {
  if (typeof callback !== "function") return;
  try {
    const pending = callback(payload);
    if (pending && typeof pending.then === "function") pending.catch(() => {});
  } catch {
    // Advisory only.
  }
}

function timeoutSeconds(value, allowExpired = false) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0 || (!allowExpired && seconds === 0)) throw new RangeError("timeoutSec must be a positive number of seconds.");
  return seconds;
}

export async function runHeadless(options) {
  const {
    task,
    cwd = process.cwd(),
    permission = "workspace-write",
    sessionId,
    timeoutSec = 1800,
    runsDir = defaultRunsDir(),
    dshCli,
    env = {},
    label = "execute",
    ptc = false,
    signal,
    onEvent,
    onRunStart,
    drainGraceMs,
    killGraceMs,
  } = options;

  if (!task || !task.trim()) throw new Error("A non-empty task is required.");
  if (!existsSync(cwd)) throw new Error(`Working directory not found: ${cwd}`);
  const timeout = timeoutSeconds(timeoutSec) * 1000;

  const backend = resolveDshBackend({ explicit: dshCli });
  const runDir = makeRunDir(runsDir);
  writeFileSync(path.join(runDir, "prompt.txt"), task, "utf8");

  const auth = apiKeyStatus();
  if (!auth.ok) throw missingModelCredentialError(auth);
  const deepseekKey = readDeepSeekKey();

  const model = String(process.env.DSH_MODEL || "").trim();
  const provider = String(process.env.DSH_PROVIDER || "deepseek-official").trim();
  let modelPatch = null;
  if (model) {
    if (!/^[A-Za-z0-9._:-]+$/.test(model) || !/^[A-Za-z0-9._:-]+$/.test(provider)) {
      throw new Error("DSH_MODEL/DSH_PROVIDER may contain only letters, digits, dot, underscore, colon, and dash.");
    }
    modelPatch = path.join(runDir, "model-patch.yml");
    writeFileSync(
      modelPatch,
      `- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: ${model}\n`,
      "utf8",
    );
  }

  const ptcPatch = ptc === true ? writePtcProfilePatch(runDir) : null;

  const args = [
    ...backend.prefixArgs,
    "--profile",
    dshProfile(),
    ...(modelPatch ? ["--patch", modelPatch] : []),
    ...(ptcPatch ? ["--patch", ptcPatch] : []),
    "--json",
    "--permission-mode",
    permission,
    ...(permission === "read-only" ? ["--approval-policy", "never"] : []),
  ];
  if (sessionId) args.push("--session-id", sessionId);
  args.push("-");

  const childEnv = {
    ...process.env,
    ...(deepseekKey ? { DEEPSEEK_API_KEY: deepseekKey } : {}),
    DSH_PERMISSION_MODE: permission,
    ...env,
  };

  let stdout = "";
  let stderr = "";
  let buffer = "";
  let lifecycle = null;
  let final = null;
  let resolvedSessionId = sessionId || null;
  let sessionObserved = false;
  const tools = {};
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
  const counts = { events: 0, tools: 0, toolCalls: 0, types: {} };

  const resultFor = (summary) => {
    const exitCode = summary.exitCode ?? (summary.error ? -1 : null);
    const timedOut = summary.timedOut === true;
    const aborted = summary.aborted === true;
    const finalReason = summary.finalReason ?? final?.reason?.kind ?? null;
    const reportReceived = summary.reportReceived === true || final !== null;
    const text = final?.text ?? "";
    const reason = timedOut ? "timeout" : aborted ? "aborted" : finalReason;
    const ok =
      exitCode === 0 &&
      !timedOut &&
      !aborted &&
      reportReceived &&
      reason !== "error" &&
      reason !== "aborted" &&
      !summary.error &&
      summary.cleanupConfirmed === true &&
      !summary.drainTimedOut;
    return {
      ok,
      exitCode,
      timedOut,
      reason,
      finalReason,
      reportReceived,
      aborted,
      timings: summary.timings,
      deadlinePhase: summary.deadlinePhase,
      drainTimedOut: summary.drainTimedOut === true,
      cleanupConfirmed: summary.cleanupConfirmed === true,
      stdinError: summary.stdinError,
      sessionObserved,
      sessionId: resolvedSessionId,
      text,
      usage,
      tools,
      wallSeconds: Math.round(summary.elapsedMs / 100) / 10,
      workdir: cwd,
      permission,
      label,
      backend: backend.kind,
      runId: path.basename(runDir),
      runDir,
      logs: {
        prompt: path.join(runDir, "prompt.txt"),
        stdout: path.join(runDir, "stdout.jsonl"),
        stderr: path.join(runDir, "stderr.log"),
        result: path.join(runDir, "result.json"),
      },
      stderrTail: stderr.split(/\r?\n/).filter(Boolean).slice(-8).join("\n"),
    };
  };

  if (signal?.aborted) {
    writeFileSync(path.join(runDir, "stdout.jsonl"), "", "utf8");
    writeFileSync(path.join(runDir, "stderr.log"), "", "utf8");
    const result = resultFor({
      exitCode: null,
      timedOut: false,
      aborted: true,
      finalReason: null,
      reportReceived: false,
      elapsedMs: 0,
      timings: { spawn: 0, firstEvent: null, firstTool: null, final: null, exit: null, close: null, deadline: null },
      deadlinePhase: null,
      drainTimedOut: false,
      cleanupConfirmed: false,
      stdinError: null,
    });
    writeFileSync(path.join(runDir, "result.json"), JSON.stringify(result, null, 2), "utf8");
    return result;
  }

  let child;
  if (process.platform === "win32") {
    const quoted = args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
    const isPath = /[\\/]/.test(backend.command) || /^[A-Za-z]:/.test(backend.command);
    const commandLine = isPath ? `""${backend.command}" ${quoted}"` : `${backend.command} ${quoted}`;
    child = spawn(resolveWindowsShell(), ["/d", "/s", "/c", commandLine], {
      cwd,
      env: childEnv,
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } else {
    child = spawn(backend.command, args, {
      cwd,
      env: childEnv,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  if (child.pid) emit(onRunStart, { runId: path.basename(runDir), runDir });

  const parseEventLine = (line) => {
    const trimmed = String(line).trim();
    if (!trimmed) return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) return;
    const type = typeof event.type === "string" && event.type ? event.type : "unknown";
    lifecycle?.observeEvent(type);
    counts.events += 1;
    counts.types[type] = (counts.types[type] || 0) + 1;

    const reportedSessionId = typeof event.sessionId === "string" && event.sessionId ? event.sessionId : null;
    if ((event.type === "session" || event.type === "final") && reportedSessionId) {
      resolvedSessionId = reportedSessionId;
      sessionObserved = true;
    }
    if (event.type === "final") {
      final = event;
      lifecycle?.observeFinal(event);
    }
    if (event.type === "tool_call" && event.tool) {
      tools[event.tool] = (tools[event.tool] || 0) + 1;
      counts.tools += 1;
      counts.toolCalls += 1;
    }
    if (event.type === "status" && event.usage) {
      usage.inputTokens += Number(event.usage.inputTokens || 0);
      usage.outputTokens += Number(event.usage.outputTokens || 0);
      usage.cacheReadTokens += Number(event.usage.cacheReadTokens || 0);
      usage.cacheWriteTokens += Number(event.usage.cacheWriteTokens || 0);
      usage.totalTokens += Number(event.usage.totalTokens || 0);
    }

    const payload = {
      type,
      elapsedMs: lifecycle?.elapsedMs() ?? 0,
      counts: { ...counts, types: { ...counts.types } },
    };
    if (resolvedSessionId) payload.sessionId = resolvedSessionId;
    emit(onEvent, payload);
  };

  const handleChunk = (chunk) => {
    stdout += chunk;
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      parseEventLine(line);
    }
  };

  lifecycle = createProcessLifecycle(child, {
    timeoutMs: timeout,
    signal,
    stdinData: task,
    drainGraceMs,
    killGraceMs,
    onStdout: handleChunk,
    onStderr: (chunk) => {
      stderr += chunk;
    },
  });

  await lifecycle.done;
  if (buffer.trim()) parseEventLine(buffer);
  buffer = "";
  const summary = lifecycle.snapshot();

  writeFileSync(path.join(runDir, "stdout.jsonl"), stdout, "utf8");
  writeFileSync(path.join(runDir, "stderr.log"), stderr, "utf8");

  const result = resultFor(summary);
  writeFileSync(path.join(runDir, "result.json"), JSON.stringify(result, null, 2), "utf8");
  return result;
}

export function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== "object") errors.push("plan must be an object");
  if (typeof plan?.goal !== "string" || !plan.goal.trim()) errors.push("goal must be a non-empty string");
  if (!Array.isArray(plan?.steps) || plan.steps.length === 0) errors.push("steps must be a non-empty array");
  else {
    plan.steps.forEach((step, i) => {
      if (typeof step?.title !== "string" || !step.title.trim()) errors.push(`steps[${i}].title must be a string`);
      if (typeof step?.action !== "string" || !step.action.trim()) errors.push(`steps[${i}].action must be a string`);
      if (step?.files !== undefined && !Array.isArray(step.files)) errors.push(`steps[${i}].files must be an array`);
    });
  }
  if (!Array.isArray(plan?.acceptance) || plan.acceptance.length === 0) {
    errors.push("acceptance must be a non-empty array");
  }
  return { valid: errors.length === 0, errors };
}

function formatPlan(plan) {
  return JSON.stringify(plan, null, 2);
}

export async function runPlan(options) {
  const {
    plan,
    cwd = process.cwd(),
    permission = "workspace-write",
    mode = "strict",
    verify,
    timeoutSec = 1800,
    runsDir,
    dshCli,
    sessionId,
    signal,
    onEvent,
    onRunStart,
  } = options;
  const check = validatePlan(plan);
  if (!check.valid) throw new Error(`Invalid plan: ${check.errors.join("; ")}`);
  const template = readPrompt(mode === "adaptive" ? "executor-adaptive.md" : "executor-strict.md");
  const prompt = template
    .replaceAll("{{PLAN}}", formatPlan(plan))
    .replaceAll("{{WORKDIR}}", cwd)
    .replaceAll("{{ACCEPTANCE}}", (plan.acceptance || []).join("\n"));
  const startedAt = monotonicNow();
  const result = await runHeadless({
    task: prompt,
    cwd,
    permission,
    timeoutSec,
    runsDir,
    dshCli,
    sessionId,
    signal,
    onEvent,
    onRunStart,
    label: `run-plan:${mode}`,
  });
  const remainingSec = Math.max(0, Math.min(900, timeoutSec - (monotonicNow() - startedAt) / 1000));
  const verifyResult = verify && result.ok && result.cleanupConfirmed === true ? await runShell(verify, cwd, remainingSec, { signal }) : null;
  const legacyVerify = verifyResult
    ? {
        command: verifyResult.command,
        exitCode: verifyResult.exitCode,
        ok: verifyResult.ok,
        timedOut: verifyResult.timedOut,
        wallSeconds: verifyResult.wallSeconds,
        output: verifyResult.output,
      }
    : null;
  const verifyTimedOut = !!verifyResult?.timedOut;
  const aborted = !!(result.aborted || verifyResult?.aborted);
  const timedOut = !!(result.timedOut || verifyTimedOut);
  const cleanupConfirmed = result.cleanupConfirmed === true && (!verifyResult || verifyResult.cleanupConfirmed === true);
  const ok = result.ok && cleanupConfirmed && !timedOut && !aborted && (!legacyVerify || legacyVerify.ok);
  const combined = {
    ...result,
    ok,
    timedOut,
    aborted,
    reason: timedOut ? "timeout" : aborted ? "aborted" : result.reason,
    deadlinePhase: verifyTimedOut ? verifyResult.deadlinePhase : result.deadlinePhase,
    drainTimedOut: !!(result.drainTimedOut || verifyResult?.drainTimedOut),
    cleanupConfirmed,
    timings: verifyTimedOut
      ? { ...result.timings, deadline: (result.timings.deadline ?? result.timings.exit ?? 0) + (verifyResult.timings.deadline ?? 0) }
      : result.timings,
    plan: { goal: plan.goal, steps: plan.steps.length },
    verify: legacyVerify,
  };
  writeFileSync(result.logs.result, JSON.stringify(combined, null, 2), "utf8");
  return combined;
}

export async function scout(options) {
  const { task, cwd = process.cwd(), timeoutSec = 900, out, runsDir, dshCli, signal, onEvent, onRunStart } = options;
  const prompt = readPrompt("scout.md").replaceAll("{{TASK}}", task).replaceAll("{{WORKDIR}}", cwd);
  const result = await runHeadless({
    task: prompt,
    cwd,
    permission: "read-only",
    timeoutSec,
    runsDir,
    dshCli,
    signal,
    onEvent,
    onRunStart,
    label: "scout",
  });
  const contextPath = out || path.join(result.runDir, "CONTEXT.md");
  if (result.ok && result.text) writeFileSync(contextPath, result.text, "utf8");
  return { ...result, contextPath, context: result.text };
}

export async function runShell(command, cwd, timeoutSec = 900, options = {}) {
  const { signal, drainGraceMs, killGraceMs } = options;
  const seconds = timeoutSeconds(timeoutSec, true);
  const expired = seconds === 0;
  if (signal?.aborted || expired) {
    const aborted = signal?.aborted === true;
    const timedOut = expired && !aborted;
    return {
      command,
      exitCode: null,
      ok: false,
      timedOut,
      reason: aborted ? "aborted" : "timeout",
      aborted,
      timings: { spawn: 0, firstEvent: null, firstTool: null, final: null, exit: null, close: null, deadline: timedOut ? 0 : null },
      deadlinePhase: timedOut ? "before-first-event" : null,
      drainTimedOut: false,
      cleanupConfirmed: true,
      wallSeconds: 0,
      output: "",
    };
  }
  const isWin = process.platform === "win32";
  const child = isWin
    ? spawn(resolveWindowsShell(), ["/d", "/s", "/c", command], {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
    : spawn("/bin/sh", ["-c", command], {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
  let stdout = "";
  let stderr = "";
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: seconds * 1000,
    signal,
    drainGraceMs,
    killGraceMs,
    onStdout: (chunk) => {
      stdout += chunk;
    },
    onStderr: (chunk) => {
      stderr += chunk;
    },
  });
  const summary = await lifecycle.done;
  const exitCode = summary.exitCode ?? (summary.error ? -1 : null);
  const timedOut = summary.timedOut === true;
  const aborted = summary.aborted === true;
  const output = (stdout + (stderr ? `\n${stderr}` : "")).trim();
  return {
    command,
    exitCode,
    ok: exitCode === 0 && !timedOut && !aborted,
    timedOut,
    reason: timedOut ? "timeout" : aborted ? "aborted" : null,
    aborted,
    timings: summary.timings,
    deadlinePhase: summary.deadlinePhase,
    drainTimedOut: summary.drainTimedOut === true,
    cleanupConfirmed: summary.cleanupConfirmed === true,
    wallSeconds: Math.round(summary.elapsedMs / 100) / 10,
    output: output.length > 20000 ? `${output.slice(0, 12000)}\n...[truncated]...\n${output.slice(-4000)}` : output,
  };
}

function proxySnapshot() {
  const pick = (name) => process.env[name] ?? process.env[name.toLowerCase()] ?? null;
  const redact = (value) => (value ? value.replace(/\/\/([^/@]+)@/, "//***@") : value);
  return {
    HTTP_PROXY: redact(pick("HTTP_PROXY")),
    HTTPS_PROXY: redact(pick("HTTPS_PROXY")),
    ALL_PROXY: redact(pick("ALL_PROXY")),
    NO_PROXY: pick("NO_PROXY"),
    NODE_USE_ENV_PROXY: pick("NODE_USE_ENV_PROXY"),
  };
}

export function doctor(options = {}) {
  const report = { version: VERSION, platform: process.platform, node: process.version, ok: true, checks: {} };
  const status = runtimeStatus({ explicit: options.dshCli });
  report.checks.backend = {
    ok: status.backend !== "unavailable",
    value: {
      backend: status.backend,
      pinnedDshVersion: status.pinnedDshVersion,
      nodeSupportsDsh: status.nodeSupportsDsh,
      bootstrapEnabled: status.bootstrapEnabled,
    },
  };
  if (status.localDsh) {
    report.checks.dshCli = { ok: true, value: status.localDsh };
  } else if (status.backend === "npx-bootstrap") {
    report.checks.dshCli = { ok: true, value: `npx ${status.npmPackage}@${status.pinnedDshVersion}` };
  } else {
    report.ok = false;
    report.checks.dshCli = { ok: false, error: status.localError || "no local dsh and bootstrap unavailable" };
  }
  const keyStatus = apiKeyStatus();
  report.profile = dshProfile();
  if (keyStatus.ok) {
    report.checks.modelCredential = {
      ok: true,
      value: { source: keyStatus.source, sources: keyStatus.sources, profile: keyStatus.profile },
    };
  } else {
    report.ok = false;
    report.checks.modelCredential = {
      ok: false,
      needs_api_key: true,
      error: keyStatus.message,
      setup: keyStatus.setup,
    };
  }
  report.checks.runsDir = { ok: true, value: defaultRunsDir() };
  report.checks.ledger = {
    ok: true,
    value: process.env.DSH_HEADLESS_LEDGER || path.join(headlessHome(), "ledger.jsonl"),
  };
  report.checks.proxy = { ok: true, value: proxySnapshot() };
  return report;
}

export {
  createLifecycle,
  createLifecycleState,
  createProcessLifecycle,
  killProcessTree,
  killTree,
  monitorProcess,
  spawnExit,
} from "./run-lifecycle.mjs";
