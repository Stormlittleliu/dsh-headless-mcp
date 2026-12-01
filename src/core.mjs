import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDshBackend, runtimeStatus } from "./runtime.mjs";
import { authStatus, missingModelCredentialError, resolveModelCredential } from "./auth.mjs";
import { resolveWindowsShell } from "./windows-shell.mjs";

export const VERSION = "0.2.3";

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

/** DeepSeek key only. Third-party providers use their own env/profile credentials. */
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

function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

function spawnExit(child) {
  return new Promise((resolve) => {
    child.on("close", (code) => resolve(code));
    child.on("error", () => resolve(-1));
  });
}

/** Spawn `dsh --profile headless` and collect its NDJSON event stream. */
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
  } = options;

  if (!task || !task.trim()) throw new Error("A non-empty task is required.");
  if (!existsSync(cwd)) throw new Error(`Working directory not found: ${cwd}`);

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

  const args = [
    ...backend.prefixArgs,
    "--profile",
    dshProfile(),
    ...(modelPatch ? ["--patch", modelPatch] : []),
    "--json",
    "--permission-mode",
    permission,
  ];
  if (sessionId) args.push("--session-id", sessionId);
  args.push("-");

  const childEnv = {
    ...process.env,
    ...(deepseekKey ? { DEEPSEEK_API_KEY: deepseekKey } : {}),
    DSH_PERMISSION_MODE: permission,
    ...env,
  };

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
    child = spawn(backend.command, args, { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  }

  const started = Date.now();
  let stdout = "";
  let stderr = "";
  let buffer = "";
  const events = [];
  let final = null;
  let resolvedSessionId = sessionId || null;
  const tools = {};
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        events.push(event);
        if (event.type === "session" && event.sessionId) resolvedSessionId = event.sessionId;
        if (event.type === "final") final = event;
        if (event.type === "tool_call" && event.tool) {
          tools[event.tool] = (tools[event.tool] || 0) + 1;
        }
        if (event.type === "status" && event.usage) {
          usage.inputTokens += Number(event.usage.inputTokens || 0);
          usage.outputTokens += Number(event.usage.outputTokens || 0);
          usage.cacheReadTokens += Number(event.usage.cacheReadTokens || 0);
          usage.cacheWriteTokens += Number(event.usage.cacheWriteTokens || 0);
          usage.totalTokens += Number(event.usage.totalTokens || 0);
        }
      } catch {
        // non-JSON stdout is preserved in the raw log
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let timedOut = false;
  const minimumTimeout = process.env.DSH_HEADLESS_TEST === "1" ? 1 : 30;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, Math.max(minimumTimeout, timeoutSec) * 1000);

  child.stdin.write(task);
  child.stdin.end();

  const exitCode = await spawnExit(child);
  clearTimeout(timer);

  const wallSeconds = Math.round((Date.now() - started) / 100) / 10;
  writeFileSync(path.join(runDir, "stdout.jsonl"), stdout, "utf8");
  writeFileSync(path.join(runDir, "stderr.log"), stderr, "utf8");

  const text = final?.text ?? "";
  const reason = final?.reason?.kind ?? (timedOut ? "timeout" : null);
  const ok = exitCode === 0 && !timedOut && Boolean(final) && reason !== "error" && reason !== "aborted";
  const result = {
    ok,
    exitCode,
    timedOut,
    reason,
    sessionId: resolvedSessionId,
    text,
    usage,
    tools,
    wallSeconds,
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
  } = options;
  const check = validatePlan(plan);
  if (!check.valid) throw new Error(`Invalid plan: ${check.errors.join("; ")}`);
  const template = readPrompt(mode === "adaptive" ? "executor-adaptive.md" : "executor-strict.md");
  const prompt = template
    .replaceAll("{{PLAN}}", formatPlan(plan))
    .replaceAll("{{WORKDIR}}", cwd)
    .replaceAll("{{ACCEPTANCE}}", (plan.acceptance || []).join("\n"));
  const result = await runHeadless({
    task: prompt,
    cwd,
    permission,
    timeoutSec,
    runsDir,
    dshCli,
    sessionId,
    label: `run-plan:${mode}`,
  });
  const verifyResult = verify ? await runShell(verify, cwd, Math.min(timeoutSec, 900)) : null;
  const ok = result.ok && (!verifyResult || verifyResult.exitCode === 0);
  const combined = { ...result, ok, plan: { goal: plan.goal, steps: plan.steps.length }, verify: verifyResult };
  writeFileSync(result.logs.result, JSON.stringify(combined, null, 2), "utf8");
  return combined;
}

export async function scout(options) {
  const { task, cwd = process.cwd(), timeoutSec = 900, out, runsDir, dshCli } = options;
  const prompt = readPrompt("scout.md").replaceAll("{{TASK}}", task).replaceAll("{{WORKDIR}}", cwd);
  const result = await runHeadless({
    task: prompt,
    cwd,
    permission: "read-only",
    timeoutSec,
    runsDir,
    dshCli,
    label: "scout",
  });
  const contextPath = out || path.join(result.runDir, "CONTEXT.md");
  if (result.ok && result.text) writeFileSync(contextPath, result.text, "utf8");
  return { ...result, contextPath, context: result.text };
}

export async function runShell(command, cwd, timeoutSec = 900) {
  const started = Date.now();
  const isWin = process.platform === "win32";
  const child = isWin
    ? spawn(resolveWindowsShell(), ["/d", "/s", "/c", command], {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
    : spawn("/bin/sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, Math.max(10, timeoutSec) * 1000);
  const exitCode = await spawnExit(child);
  clearTimeout(timer);
  const output = (stdout + (stderr ? `\n${stderr}` : "")).trim();
  return {
    command,
    exitCode,
    ok: exitCode === 0 && !timedOut,
    timedOut,
    wallSeconds: Math.round((Date.now() - started) / 100) / 10,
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

export { spawnExit, killTree };
