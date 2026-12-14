import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { headlessHome, readPrompt, runHeadless, validatePlan } from "./core.mjs";
import { advisePtc } from "./ptc-advice.mjs";
import { createLockManager } from "./resource-locks.mjs";
import { prepareEdit } from "./scoped-edit.mjs";
import { createSupervisor } from "./supervisor.mjs";

const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled", "quarantined"]);
const WAITING_STATES = new Set(["waiting", "interrupted"]);
const POLL_MS = 25;
const DEFAULT_LOCK_WAIT_MS = 30000;
const resourceLocks = createLockManager();

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function lockWaitMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_LOCK_WAIT_MS;
  return Math.min(300000, Math.max(0, Math.trunc(number)));
}

async function leaseAction(lease, action, details) {
  if (!lease || typeof lease[action] !== "function") return null;
  try {
    await lease[action](details);
    return null;
  } catch (error) {
    return error;
  }
}

async function acquireResourceLock({
  cwd, permission = "workspace-write", sessionId, writeFiles, lockDir,
  verify, waitMs, signal, timeoutSec = 1800,
}) {
  const timeout = Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0 ? Number(timeoutSec) : 1800;
  const budgetMs = timeout * 1000, started = performance.now();
  let lease;
  try {
    lease = await resourceLocks.acquire({
      cwd, permission, sessionId, sid: sessionId, writeFiles, lockDir,
      verify: verify === true, waitMs: Math.min(lockWaitMs(waitMs), budgetMs), signal,
    });
  } catch (error) {
    if (error?.code === "WORKSPACE_QUARANTINED") error.code = "WORKSPACE_BUSY";
    if (error?.code === "WORKSPACE_ABORTED") Object.assign(error, { aborted: true, timedOut: false });
    throw error;
  }
  const waitedMs = Math.max(0, Math.round(performance.now() - started));
  if (signal?.aborted) {
    await leaseAction(lease, "release");
    const error = coded("CANCELLED",
      `Cancellation was requested while waiting for a resource lock (${waitedMs}ms); nothing was launched.`);
    Object.assign(error, { aborted: true, timedOut: false, waitedMs });
    throw error;
  }
  if (waitedMs >= budgetMs) {
    await leaseAction(lease, "release");
    const error = coded("BUDGET_EXHAUSTED",
      `The ${timeout}s timeout was exhausted while waiting for a resource lock (${waitedMs}ms); nothing was launched.`);
    Object.assign(error, { timedOut: true, aborted: false, waitedMs });
    throw error;
  }
  return { lease, waitedMs, timeoutSec: Math.max(0.001, timeout - waitedMs / 1000) };
}

function editApplication(error, signal) {
  const partial = Array.isArray(error?.partial) ? error.partial : [];
  const rolledBack = Array.isArray(error?.rolledBack) ? error.rolledBack : [];
  const status = error?.status ?? null;
  return {
    ok: false,
    code: signal?.aborted ? "ABORTED_BEFORE_APPLY" : error?.code || "APPLY_FAILED",
    message: error?.message || "The prepared edit could not be applied.",
    partial, rolledBack, status,
  };
}

function applyEditResult(edit, result, signal) {
  result.changedFiles = [];
  const eligible = result.ok === true && result.cleanupConfirmed === true &&
    result.aborted !== true && !signal?.aborted;
  if (!eligible) {
    if (result.ok !== true) return;
    Object.assign(result, { ok: false, timedOut: false, reason: signal?.aborted ? "aborted" : "apply-skipped",
      aborted: signal?.aborted === true || result.aborted === true, text: "" });
    const error = coded(signal?.aborted ? "ABORTED_BEFORE_APPLY" : "EDIT_NOT_APPLIED",
      "The prepared edit was not applied because cleanup was not confirmed or the run was aborted.");
    result.application = editApplication(error, signal);
    return;
  }
  try {
    const changed = edit.apply(result.text);
    result.changedFiles = Array.isArray(changed) ? changed : [];
    try { result.text = JSON.parse(result.text).report; } catch { result.text = ""; }
  } catch (error) {
    Object.assign(result, { ok: false, timedOut: false, aborted: false, reason: "apply-failed", text: "" });
    result.application = editApplication(error, signal);
  }
}

export function bounded(value, limit = 12000) {
  const text = String(value ?? "");
  return text.length > limit
    ? `${text.slice(0, limit - 2000)}\n\n...[truncated ${text.length - limit + 2000} chars; see runDir logs]...\n\n${text.slice(-2000)}`
    : text;
}

export function summarizeResult(result) {
  return {
    ok: result.ok, exitCode: result.exitCode,
    timedOut: result.timedOut ?? false, aborted: result.aborted === true,
    reason: result.reason ?? null, wallSeconds: result.wallSeconds,
    sessionId: result.sessionId ?? null, permission: result.permission ?? null,
    usage: result.usage ?? null, tools: result.tools ?? null,
    cleanupConfirmed: result.cleanupConfirmed === true,
    reportReceived: result.reportReceived === true,
    report: bounded(result.text ?? "", 12000),
    runDir: result.runDir, runId: result.runId, logs: result.logs ?? null,
    stderrTail: result.stderrTail ? bounded(result.stderrTail, 2000) : null,
    ...(result.lockId !== undefined ? { lockId: result.lockId, waitedMs: result.waitedMs ?? 0 } : {}),
    ...(Array.isArray(result.changedFiles) ? { changedFiles: result.changedFiles } : {}),
    ...(result.application ? { application: result.application } : {}),
    ...(result.supervision ? { supervision: result.supervision } : {}),
  };
}

function cleanupUnconfirmed({ launched, status, result, closeError }) {
  if (!launched) return false;
  if (closeError || (result && result.cleanupConfirmed === false) || !status) return true;
  return status.state === "quarantined" || status.quarantined === true ||
    status.quarantine != null || status.lastRun?.cleanupConfirmed === false;
}

export function terminalOutcome({ status, result } = {}) {
  const settled = result ?? {};
  const timeout = status?.error?.code === "BUDGET_EXHAUSTED" ||
    status?.quarantine?.reason === "timeout-cleanup-unconfirmed";
  if (timeout) return { ...settled, ok: false, reason: "timeout", timedOut: true, aborted: false };
  const cancelled = status?.state === "cancelled";
  return {
    ...settled, ok: settled.ok === true && status?.state === "succeeded",
    ...(cancelled ? { reason: "aborted", aborted: true, timedOut: false } : {}),
  };
}

function persistQuarantineRecord(jobsDir, record) {
  try {
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(jobsDir, "quarantine.json"), `${JSON.stringify(record, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function emptyRun({ cwd, permission, sessionId, label }) {
  return {
    ok: false, exitCode: null, timedOut: false, reason: "error", reportReceived: false,
    aborted: false, sessionId: sessionId ?? null, text: "",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
    tools: {}, wallSeconds: 0, workdir: cwd, permission, label,
    runId: null, runDir: null, logs: null, stderrTail: "",
  };
}

async function waitForTerminal(supervisor, jobId, signal) {
  let cancellation = null;
  const cancel = () => {
    if (cancellation) return;
    try {
      cancellation = supervisor.cancel(jobId);
      cancellation.catch(() => {});
    } catch {
      cancellation = Promise.resolve();
    }
  };
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const status = supervisor.status(jobId);
      if (TERMINAL_STATES.has(status.state)) return status;
      if (WAITING_STATES.has(status.state) || status.waiting) return status;
      if (signal?.aborted) cancel();
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    signal?.removeEventListener?.("abort", cancel);
  }
}
async function beginLocked({
  task, cwd, permission = "workspace-write", sessionId, timeoutSec = 1800,
  writeFiles, lockDir, verify = false, waitMs = DEFAULT_LOCK_WAIT_MS, signal,
}) {
  const acquired = await acquireResourceLock({ cwd, permission, sessionId, writeFiles,
    lockDir, verify, waitMs, signal, timeoutSec });
  const editable = Array.isArray(writeFiles) && writeFiles.length > 0;
  const executionPermission = editable ? "read-only" : permission;
  let edit = null;
  try {
    if (editable) edit = prepareEdit(cwd, writeFiles, task, acquired.lease.cwd);
  } catch (error) {
    await leaseAction(acquired.lease, "release");
    throw error;
  }
  return { ...acquired, edit, executionPermission, runnerTask: edit ? edit.prompt : task };
}

function quarantineInfo({ reason, detail, lease, jobId, jobsDir }) {
  return { reason, detail, cleanupConfirmed: false, jobId: jobId ?? null,
    jobsDir: jobsDir ?? null, lockId: lease.id };
}

async function quarantineLease(lease, quarantine, { cwd, writeFiles, verify, run }) {
  await leaseAction(lease, "quarantine", {
    ...quarantine, cwd, workspace: cwd, writeFiles: writeFiles ?? null,
    verify: verify === true, runId: run?.runId ?? null, runDir: run?.runDir ?? null,
  });
}

function markQuarantined(run, quarantine, edit) {
  if (!run) return;
  Object.assign(run, { ok: false, cleanupConfirmed: false, quarantined: true, quarantine });
  if (edit) Object.assign(run, { changedFiles: [], text: "" });
}

async function settleLocked({
  lease, cwd, writeFiles, verify, edit, run, signal,
  apply, unconfirmed, reason, detail, jobId, jobsDir,
}) {
  lease.observeSession?.(run?.sessionId);
  const scope = { cwd, writeFiles, verify, run };
  const ids = { jobId: jobId ?? run?.runId, jobsDir: jobsDir ?? run?.runDir };
  if (edit && run && (!apply || unconfirmed || !run.ok)) {
    run.text = "";
    run.changedFiles = [];
  }
  if (unconfirmed) {
    const quarantine = quarantineInfo({ reason, detail, lease, ...ids });
    await quarantineLease(lease, quarantine, scope);
    markQuarantined(run, quarantine, edit);
    return quarantine;
  }
  if (apply && edit && run) applyEditResult(edit, run, signal);
  const releaseError = await leaseAction(lease, "release");
  if (!releaseError) return null;
  const quarantine = quarantineInfo({
    reason: "lock-release-unconfirmed",
    detail: `The resource lock could not be released after cleanup: ${releaseError.message}`,
    lease, ...ids,
  });
  await quarantineLease(lease, quarantine, scope);
  markQuarantined(run, quarantine, edit);
  return quarantine;
}

export async function runSupervisedTask({
  task, cwd, permission = "workspace-write", sessionId, timeoutSec = 1800,
  ptc = false, signal, label = "mcp:execute", supervisorFactory = createSupervisor,
  writeFiles, lockDir, verify = false, waitMs = DEFAULT_LOCK_WAIT_MS,
} = {}) {
  const acquired = await beginLocked({ task, cwd, permission, sessionId, timeoutSec,
    writeFiles, lockDir, verify, waitMs, signal });
  const { lease, waitedMs, edit, executionPermission, runnerTask } = acquired;
  let jobsDir = null, supervisor = null, jobId = null, run = null, runError = null;
  let finalStatus = null, launched = false, failure = null;
  try {
    const jobsRoot = path.join(headlessHome(), "jobs");
    mkdirSync(jobsRoot, { recursive: true, mode: 0o700 });
    jobsDir = path.join(jobsRoot, `one-shot-${process.pid}-${randomUUID()}`);
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 });

    supervisor = supervisorFactory({
      jobsDir,
      cleanupWaitMs: 1000,
      runTask: async (args) => {
        try {
          run = await runHeadless({
            task: args.task, cwd: args.cwd, permission: args.permission,
            sessionId, timeoutSec: args.timeoutSec, ptc: args.ptc === true,
            signal: args.signal, label, onEvent: (event) => { lease.observeSession?.(event.sessionId); args.onEvent?.(event); },
            onRunStart: (start) => {
              launched = true; lease.setRunId?.(start.runId); args.onRunStart?.(start);
            },
          });
          return run;
        } catch (error) {
          runError = error;
          throw error;
        }
      },
      verify: async () => {
        throw coded("NO_VERIFICATION", "No verification command is configured for the default bridge.");
      },
    });

    jobId = await supervisor.start({ task: runnerTask, cwd: edit ? lease.cwd : cwd, permission: executionPermission,
      timeoutSec: acquired.timeoutSec, ptc: ptc === true });
    finalStatus = await waitForTerminal(supervisor, jobId, signal);
    if (runError && !run) throw runError;
  } catch (error) {
    failure = error;
  }

  let closeError = null;
  try { if (supervisor) await supervisor.close(); } catch (error) { closeError = error; }
  if (supervisor && jobId) {
    try { finalStatus = supervisor.status(jobId); } catch { finalStatus = null; }
  }

  const unconfirmed = jobId
    ? cleanupUnconfirmed({ launched, status: finalStatus, result: run, closeError })
    : launched;
  const quarantine = await settleLocked({ lease, cwd, writeFiles, verify, edit, run, signal,
    apply: !failure && finalStatus?.state === "succeeded", unconfirmed,
    reason: finalStatus?.quarantine?.reason ?? "cleanup-unconfirmed",
    detail: finalStatus?.quarantine?.detail ??
      "The default bridge could not confirm process cleanup; the resource scope remains blocked.",
    jobId, jobsDir });
  if (quarantine && jobsDir) {
    persistQuarantineRecord(jobsDir, {
      schema: "dsh-headless-mcp/default-supervision-quarantine/v1",
      createdAt: new Date().toISOString(), jobId, cwd, workspace: cwd,
      state: finalStatus?.state ?? "unknown", cleanupConfirmed: false, quarantined: true,
      reason: quarantine.reason, detail: quarantine.detail, jobsDir, lockId: lease.id,
    });
  } else if (jobsDir) {
    try { rmSync(jobsDir, { recursive: true, force: true }); } catch {}
  }

  if (failure) throw failure;
  const base = run ?? emptyRun({ cwd, permission: executionPermission, sessionId, label });
  if (edit) base.changedFiles = Array.isArray(base.changedFiles) ? base.changedFiles : [];
  const outcome = terminalOutcome({ status: finalStatus, result: base });
  return {
    ...outcome,
    ok: quarantine ? false : outcome.ok, cleanupConfirmed: !quarantine,
    reportReceived: base.reportReceived === true,
    ...(quarantine ? { quarantined: true, quarantine } : {}),
    lockId: lease.id, waitedMs,
    supervision: {
      jobId, state: finalStatus?.state ?? null, attempts: finalStatus?.attempts,
      verified: false, cleanupConfirmed: !quarantine,
      ...(quarantine ? { quarantined: true, quarantine } : {}),
    },
  };
}

async function runDirectTask({
  task, cwd, permission = "workspace-write", sessionId, timeoutSec = 1800,
  ptc = false, signal, label = "mcp:execute", writeFiles, lockDir,
  verify = false, waitMs = DEFAULT_LOCK_WAIT_MS,
} = {}) {
  const acquired = await beginLocked({ task, cwd, permission, sessionId, timeoutSec,
    writeFiles, lockDir, verify, waitMs, signal });
  const { lease, waitedMs, edit, executionPermission, runnerTask } = acquired;
  let launched = false, run = null, failure = null;
  try {
    run = await runHeadless({
      task: runnerTask, cwd: edit ? lease.cwd : cwd, permission: executionPermission, sessionId,
      timeoutSec: acquired.timeoutSec, ptc: ptc === true, signal, label,
      onEvent: (event) => lease.observeSession?.(event.sessionId),
      onRunStart: (start) => {
        launched = true;
        lease.setRunId?.(start.runId);
      },
    });
  } catch (error) {
    failure = error;
  }

  const quarantine = await settleLocked({ lease, cwd, writeFiles, verify, edit, run, signal,
    apply: !failure, unconfirmed: launched && run?.cleanupConfirmed !== true,
    reason: run?.reason === "timeout" ? "timeout-cleanup-unconfirmed" : "cleanup-unconfirmed",
    detail: "The direct runner could not confirm process cleanup; the resource scope remains blocked.",
    jobId: run?.runId, jobsDir: run?.runDir });

  if (failure) throw failure;
  if (!run) return emptyRun({ cwd, permission: executionPermission, sessionId, label });
  if (edit) run.changedFiles = Array.isArray(run.changedFiles) ? run.changedFiles : [];
  return { ...run, lockId: lease.id, waitedMs };
}

export async function runWithResourceLock(options = {}, execute) {
  const { cwd, permission = "workspace-write", sessionId, writeFiles, lockDir,
    verify = false, timeoutSec = 1800, waitMs = DEFAULT_LOCK_WAIT_MS, signal } = options ?? {};
  const runner = execute ?? options?.execute;
  if (typeof runner !== "function") throw coded("INVALID_EXECUTE", "execute must be a function.");

  const acquired = await acquireResourceLock({ cwd, permission, sessionId, writeFiles,
    lockDir, verify, waitMs, signal, timeoutSec });
  const { lease, waitedMs } = acquired;
  let started = false, result = null, failure = null;
  try {
    result = await runner({
      signal, timeoutSec: acquired.timeoutSec,
      onEvent: (event) => lease.observeSession?.(event.sessionId),
      onRunStart: (start) => {
        started = true;
        lease.setRunId?.(start.runId);
      },
    });
  } catch (error) {
    failure = error;
  }

  const unconfirmed = Boolean(failure && started) ||
    Boolean(result && result.cleanupConfirmed !== true && result.runId);
  const quarantine = await settleLocked({ lease, cwd, writeFiles, verify, run: result, signal,
    apply: false, unconfirmed,
    reason: failure ? "cleanup-unconfirmed"
      : result?.reason === "timeout" ? "timeout-cleanup-unconfirmed" : "cleanup-unconfirmed",
    detail: failure
      ? `The legacy runner failed after launch; cleanup is unconfirmed: ${failure.message}`
      : "The legacy runner could not confirm process cleanup; the resource scope remains blocked.",
    jobId: result?.runId, jobsDir: result?.runDir });
  if (failure) throw failure;
  if (quarantine && result?.runDir) {
    persistQuarantineRecord(result.runDir, {
      schema: "dsh-headless-mcp/default-supervision-quarantine/v1",
      createdAt: new Date().toISOString(), cwd, state: result.reason ?? "unknown", ...quarantine,
    });
  }
  return {
    ...result,
    ...(quarantine ? { ok: false, cleanupConfirmed: false, quarantined: true, quarantine } : {}),
    lockId: lease.id, waitedMs,
  };
}

export function renderPlanTask({ plan, mode = "strict", cwd }) {
  const check = validatePlan(plan);
  if (!check.valid) throw coded("INVALID_PLAN", `Invalid plan: ${check.errors.join("; ")}`);
  const template = readPrompt(mode === "adaptive" ? "executor-adaptive.md" : "executor-strict.md");
  return template
    .replaceAll("{{PLAN}}", JSON.stringify(plan, null, 2))
    .replaceAll("{{WORKDIR}}", cwd)
    .replaceAll("{{ACCEPTANCE}}", (plan.acceptance || []).join("\n"));
}

export function renderScoutTask({ task, cwd }) {
  return readPrompt("scout.md").replaceAll("{{TASK}}", task).replaceAll("{{WORKDIR}}", cwd);
}

export async function runBridge({
  task, plan, scout, mode, cwd, permission, sessionId, timeoutSec, ptc,
  supervise = true, signal, writeFiles, lockDir, waitMs, verify,
} = {}) {
  const hasTask = typeof task === "string" && task.trim().length > 0;
  const hasPlan = plan !== undefined && plan !== null;
  if (hasTask === hasPlan) throw coded("EXACTLY_ONE_TASK_OR_PLAN", "Pass exactly one of task or plan.");
  const scoutMode = !hasPlan && (scout === true || mode === "scout");
  if (hasPlan && (scout === true || mode === "scout")) {
    throw coded("INVALID_SCOUT_INPUT", "scout mode is only available with task.");
  }
  if (ptc === true && sessionId) {
    throw coded("PTC_SESSION_SWITCH_FORBIDDEN", "Cannot switch PTC for a supplied session; start a new session instead.");
  }

  const hasWriteFiles = Array.isArray(writeFiles) && writeFiles.length > 0;
  if (writeFiles !== undefined && !hasWriteFiles) {
    throw coded("INVALID_WRITE_FILES", "write_files must be a non-empty array of relative file paths.");
  }
  if (hasWriteFiles && (writeFiles.length > 16 ||
    writeFiles.some((file) => typeof file !== "string" || file.trim().length === 0))) {
    throw coded("INVALID_WRITE_FILES", "write_files must contain 1-16 relative file paths.");
  }
  if (lockDir !== undefined && !hasWriteFiles) {
    throw coded("LOCK_DIR_REQUIRES_WRITE_FILES", "lock_dir is only valid with write_files.");
  }
  if (lockDir !== undefined && (typeof lockDir !== "string" || lockDir.trim().length === 0)) {
    throw coded("INVALID_LOCK_DIR", "lock_dir must be a non-empty relative directory.");
  }
  if (hasWriteFiles) {
    if (hasPlan || scoutMode) {
      throw coded("INVALID_WRITE_FILES", "write_files is only available for a task, not a plan or scout.");
    }
    if (sessionId || ptc === true || verify === true) {
      throw coded("INVALID_WRITE_FILES", "write_files cannot be combined with session_id, ptc, or verify_lock.");
    }
    if (permission != null && permission !== "workspace-write") {
      throw coded("INVALID_WRITE_FILES", "write_files requires workspace-write permission.");
    }
  }
  const effectiveWaitMs = waitMs === undefined ? DEFAULT_LOCK_WAIT_MS : waitMs;
  if (!Number.isInteger(effectiveWaitMs) || effectiveWaitMs < 0 || effectiveWaitMs > 300000) {
    throw coded("INVALID_LOCK_WAIT", "lock_wait_ms must be an integer between 0 and 300000.");
  }

  const target = cwd ? path.resolve(cwd) : process.cwd();
  const effectivePermission = scoutMode ? "read-only" : (permission ?? "workspace-write");
  const planMode = mode === "adaptive" ? "adaptive" : "strict";
  const runnerTask = hasPlan ? renderPlanTask({ plan, mode: planMode, cwd: target })
    : scoutMode ? renderScoutTask({ task, cwd: target }) : task;
  const advice = advisePtc({
    task: hasPlan ? plan.goal : task,
    permission: effectivePermission === "danger-full-access" ? "workspace-write" : effectivePermission,
    ptc, sessionId,
  });
  const label = hasPlan ? `mcp:plan:${planMode}` : scoutMode ? "mcp:scout" : "mcp:execute";
  const run = supervise === false ? runDirectTask : runSupervisedTask;
  const result = await run({
    task: runnerTask, cwd: target, permission: effectivePermission, sessionId,
    timeoutSec: timeoutSec ?? (scoutMode ? 900 : 1800), ptc: ptc === true, signal, label,
    writeFiles: hasWriteFiles ? writeFiles : undefined,
    lockDir: hasWriteFiles ? lockDir : undefined,
    waitMs: effectiveWaitMs, verify: verify === true,
  });

  const supervision = result.supervision ? { supervision: result.supervision } : {};
  const ledger = { tool: "dsh_execute", cwd: target, permission: effectivePermission };
  let context = "";
  if (scoutMode) {
    context = result.context ?? result.text ?? "";
    if (result.ok && result.runDir && context) {
      try { writeFileSync(path.join(result.runDir, "CONTEXT.md"), context, "utf8"); } catch {}
    }
  }
  const response = scoutMode ? {
    ok: result.ok, reason: result.reason ?? null, timedOut: result.timedOut ?? false,
    aborted: result.aborted === true, wallSeconds: result.wallSeconds,
    sessionId: result.sessionId ?? null, runId: result.runId, runDir: result.runDir,
    cleanupConfirmed: result.cleanupConfirmed === true,
    reportReceived: result.reportReceived === true, context: bounded(context, 28000),
    ...(result.lockId !== undefined ? { lockId: result.lockId, waitedMs: result.waitedMs } : {}),
    ...supervision, advice,
  } : {
    ...summarizeResult(result), advice,
    ...(hasPlan ? { plan: { goal: plan.goal, steps: plan.steps.length }, verify: null } : {}),
  };
  const record = scoutMode
    ? { ...ledger, task, extra: { mode: "scout", advice, ...supervision } }
    : hasPlan
      ? { ...ledger, task: plan.goal, plan, verify: null, extra: { mode: planMode, advice, ...supervision } }
      : { ...ledger, task, extra: { advice, ...supervision } };
  return { result, response, ledger: record };
}
