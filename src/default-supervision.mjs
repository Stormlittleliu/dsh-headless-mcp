/**
 * Default bridge supervision: one private supervisor and jobs directory per
 * blocking request, with an in-process scope registry for the active cwd.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { headlessHome, readPrompt, runHeadless, validatePlan } from "./core.mjs";
import { advisePtc } from "./ptc-advice.mjs";
import { createSupervisor } from "./supervisor.mjs";

// Waiting/interrupted are nonterminal supervisor states. A blocking one-shot
// request has no user available to resume them, so it settles on that status
// instead of polling forever.
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled", "quarantined"]);
const WAITING_STATES = new Set(["waiting", "interrupted"]);
const POLL_MS = 25;
const activeScopes = new Map();

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function bounded(value, limit = 12000) {
  const text = String(value ?? "");
  return text.length > limit
    ? `${text.slice(0, limit - 2000)}\n\n...[truncated ${text.length - limit + 2000} chars; see runDir logs]...\n\n${text.slice(-2000)}`
    : text;
}

export function summarizeResult(result) {
  return {
    ok: result.ok,
    exitCode: result.exitCode,
    timedOut: result.timedOut ?? false,
    aborted: result.aborted === true,
    reason: result.reason ?? null,
    wallSeconds: result.wallSeconds,
    sessionId: result.sessionId ?? null,
    permission: result.permission ?? null,
    usage: result.usage ?? null,
    tools: result.tools ?? null,
    cleanupConfirmed: result.cleanupConfirmed === true,
    reportReceived: result.reportReceived === true,
    report: bounded(result.text ?? "", 12000),
    runDir: result.runDir,
    runId: result.runId,
    logs: result.logs ?? null,
    stderrTail: result.stderrTail ? bounded(result.stderrTail, 2000) : null,
    ...(result.supervision ? { supervision: result.supervision } : {}),
  };
}

function canonicalWorkspace(cwd) {
  let resolved;
  try {
    resolved = realpathSync.native(cwd);
  } catch {
    resolved = path.resolve(cwd);
  }
  let normalized = path.normalize(resolved);
  const parsed = path.parse(normalized);
  if (normalized.length > parsed.root.length) normalized = normalized.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function workspacesOverlap(left, right) {
  const within = (parent, child) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    );
  };
  return within(left, right) || within(right, left);
}

function activeConflict(workspace) {
  for (const entry of activeScopes.values()) {
    if (workspacesOverlap(entry.workspace, workspace)) return entry;
  }
  return null;
}

function reserveScope(workspace) {
  const conflict = activeConflict(workspace);
  if (conflict) {
    throw coded(
      "WORKSPACE_BUSY",
      `Another supervised request is active for an overlapping workspace scope: ${conflict.workspace}`,
    );
  }
  const token = randomUUID();
  activeScopes.set(token, { workspace });
  return token;
}

function blockScope(token, workspace, entry) {
  activeScopes.set(token, { workspace, blocked: true, ...entry });
}

function cleanupUnconfirmed({ launched, status, result, closeError }) {
  // Pre-launch failures have no child to clean up and must not hold the scope.
  if (!launched) return false;
  if (closeError) return true;
  if (result && result.cleanupConfirmed === false) return true;
  if (!status) return true;
  return (
    status.state === "quarantined" ||
    status.quarantined === true ||
    status.quarantine != null ||
    status.lastRun?.cleanupConfirmed === false
  );
}

export function terminalOutcome({ status, result } = {}) {
  const settled = result ?? {};
  const timeout =
    status?.error?.code === "BUDGET_EXHAUSTED" ||
    status?.quarantine?.reason === "timeout-cleanup-unconfirmed";
  // A timeout route wins over a runner abort or a missing runner result, while
  // the spread keeps any settled report and cleanup evidence intact.
  if (timeout) {
    return { ...settled, ok: false, reason: "timeout", timedOut: true, aborted: false };
  }
  // The supervisor's terminal state wins over a late caller abort.
  const cancelled = status?.state === "cancelled";
  return {
    ...settled,
    ok: settled.ok === true && status?.state === "succeeded",
    ...(cancelled ? { reason: "aborted", aborted: true, timedOut: false } : {}),
  };
}

function persistQuarantineRecord(jobsDir, record) {
  try {
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(jobsDir, "quarantine.json"), `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}

function emptyRun({ cwd, permission, sessionId, label }) {
  return {
    ok: false,
    exitCode: null,
    timedOut: false,
    reason: "error",
    reportReceived: false,
    aborted: false,
    sessionId: sessionId ?? null,
    text: "",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
    tools: {},
    wallSeconds: 0,
    workdir: cwd,
    permission,
    label,
    runId: null,
    runDir: null,
    logs: null,
    stderrTail: "",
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
      // Waiting is nonterminal, but a blocking request has no user to resume it.
      if (WAITING_STATES.has(status.state) || status.waiting) return status;
      if (signal?.aborted) cancel();
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    signal?.removeEventListener?.("abort", cancel);
  }
}

/** Run one task through a private blocking supervisor with no verification. */
export async function runSupervisedTask({
  task,
  cwd,
  permission = "workspace-write",
  sessionId,
  timeoutSec = 1800,
  ptc = false,
  signal,
  label = "mcp:execute",
  supervisorFactory = createSupervisor,
} = {}) {
  const workspace = canonicalWorkspace(cwd);
  const token = reserveScope(workspace);
  let jobsDir = null;
  let supervisor = null;
  let jobId = null;
  let run = null;
  let runError = null;
  let finalStatus = null;
  let launched = false;
  let failure = null;
  try {
    const jobsRoot = path.join(headlessHome(), "jobs");
    mkdirSync(jobsRoot, { recursive: true, mode: 0o700 });
    jobsDir = path.join(jobsRoot, `one-shot-${process.pid}-${Date.now()}-${token}`);
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 });

    supervisor = supervisorFactory({
      jobsDir,
      cleanupWaitMs: 1000,
      runTask: async (args) => {
        try {
          run = await runHeadless({
            task: args.task,
            cwd: args.cwd,
            permission: args.permission,
            sessionId,
            timeoutSec: args.timeoutSec,
            ptc: args.ptc === true,
            signal: args.signal,
            label,
            onEvent: args.onEvent,
            onRunStart: (start) => {
              launched = true;
              args.onRunStart?.(start);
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

    jobId = await supervisor.start({ task, cwd, permission, timeoutSec, ptc: ptc === true });
    finalStatus = await waitForTerminal(supervisor, jobId, signal);
    if (runError && !run) throw runError;
  } catch (error) {
    failure = error;
  }

  let closeError = null;
  try {
    if (supervisor) await supervisor.close();
  } catch (error) {
    closeError = error;
  }
  if (supervisor && jobId) {
    try {
      finalStatus = supervisor.status(jobId);
    } catch {
      finalStatus = null;
    }
  }

  const unconfirmed = jobId
    ? cleanupUnconfirmed({ launched, status: finalStatus, result: run, closeError })
    : false;
  let quarantine = null;
  if (unconfirmed) {
    const reason = finalStatus?.quarantine?.reason ?? "cleanup-unconfirmed";
    const detail =
      finalStatus?.quarantine?.detail ??
      "The default bridge could not confirm process cleanup; the workspace scope remains blocked.";
    quarantine = { reason, detail, cleanupConfirmed: false, jobId, jobsDir };
    blockScope(token, workspace, { jobId, jobsDir, reason });
    if (jobsDir) {
      persistQuarantineRecord(jobsDir, {
        schema: "dsh-headless-mcp/default-supervision-quarantine/v1",
        createdAt: new Date().toISOString(),
        jobId,
        cwd,
        workspace,
        state: finalStatus?.state ?? "unknown",
        cleanupConfirmed: false,
        quarantined: true,
        reason,
        detail,
        jobsDir,
      });
    }
  } else {
    activeScopes.delete(token);
    if (jobsDir) {
      try {
        rmSync(jobsDir, { recursive: true, force: true });
      } catch {
        // Best-effort removal of this request's private jobs directory.
      }
    }
  }

  if (failure) throw failure;
  const base = run ?? emptyRun({ cwd, permission, sessionId, label });
  const outcome = terminalOutcome({ status: finalStatus, result: base });
  return {
    ...outcome,
    ok: unconfirmed ? false : outcome.ok,
    cleanupConfirmed: !unconfirmed,
    reportReceived: base.reportReceived === true,
    ...(quarantine ? { quarantined: true, quarantine } : {}),
    supervision: {
      jobId,
      state: finalStatus?.state ?? null,
      attempts: finalStatus?.attempts,
      verified: false,
      cleanupConfirmed: !unconfirmed,
      ...(quarantine ? { quarantined: true, quarantine } : {}),
    },
  };
}

async function runDirectTask({
  task,
  cwd,
  permission = "workspace-write",
  sessionId,
  timeoutSec = 1800,
  ptc = false,
  signal,
  label = "mcp:execute",
} = {}) {
  const workspace = canonicalWorkspace(cwd);
  const token = reserveScope(workspace);
  let launched = false;
  let run = null;
  try {
    run = await runHeadless({
      task,
      cwd,
      permission,
      sessionId,
      timeoutSec,
      ptc: ptc === true,
      signal,
      label,
      onRunStart: () => {
        launched = true;
      },
    });
    return run;
  } finally {
    // Release only after a completed launch proves cleanup.
    if (launched && run?.cleanupConfirmed !== true) {
      blockScope(token, workspace, {
        jobId: run?.runId ?? null,
        jobsDir: run?.runDir ?? null,
        reason: run?.reason === "timeout" ? "timeout-cleanup-unconfirmed" : "cleanup-unconfirmed",
      });
    } else {
      activeScopes.delete(token);
    }
  }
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

/** Validate and execute one task or plan, optionally as a read-only scout. */
export async function runBridge({
  task,
  plan,
  scout,
  mode,
  cwd,
  permission,
  sessionId,
  timeoutSec,
  ptc,
  supervise = true,
  signal,
} = {}) {
  const hasTask = typeof task === "string" && task.trim().length > 0;
  const hasPlan = plan !== undefined && plan !== null;
  if (hasTask === hasPlan) throw coded("EXACTLY_ONE_TASK_OR_PLAN", "Pass exactly one of task or plan.");
  const scoutMode = !hasPlan && (scout === true || mode === "scout");
  if (hasPlan && (scout === true || mode === "scout")) {
    throw coded("INVALID_SCOUT_INPUT", "scout mode is only available with task.");
  }
  if (ptc === true && sessionId) {
    throw coded(
      "PTC_SESSION_SWITCH_FORBIDDEN",
      "Cannot switch PTC for a supplied session; start a new session instead.",
    );
  }

  const target = cwd ? path.resolve(cwd) : process.cwd();
  const effectivePermission = scoutMode ? "read-only" : (permission ?? "workspace-write");
  const planMode = mode === "adaptive" ? "adaptive" : "strict";
  const runnerTask = hasPlan
    ? renderPlanTask({ plan, mode: planMode, cwd: target })
    : scoutMode
      ? renderScoutTask({ task, cwd: target })
      : task;
  const advice = advisePtc({
    task: hasPlan ? plan.goal : task,
    permission: effectivePermission === "danger-full-access" ? "workspace-write" : effectivePermission,
    ptc,
    sessionId,
  });
  const label = hasPlan ? `mcp:plan:${planMode}` : scoutMode ? "mcp:scout" : "mcp:execute";
  const run = supervise === false ? runDirectTask : runSupervisedTask;
  const result = await run({
    task: runnerTask,
    cwd: target,
    permission: effectivePermission,
    sessionId,
    timeoutSec: timeoutSec ?? (scoutMode ? 900 : 1800),
    ptc: ptc === true,
    signal,
    label,
  });

  if (scoutMode) {
    const context = result.context ?? result.text ?? "";
    if (result.ok && result.runDir && context) {
      try {
        writeFileSync(path.join(result.runDir, "CONTEXT.md"), context, "utf8");
      } catch {
        // The bounded context remains available in the response.
      }
    }
    return {
      result,
      response: {
        ok: result.ok,
        reason: result.reason ?? null,
        timedOut: result.timedOut ?? false,
        aborted: result.aborted === true,
        wallSeconds: result.wallSeconds,
        sessionId: result.sessionId ?? null,
        runId: result.runId,
        runDir: result.runDir,
        cleanupConfirmed: result.cleanupConfirmed === true,
        reportReceived: result.reportReceived === true,
        context: bounded(context, 28000),
        ...(result.supervision ? { supervision: result.supervision } : {}),
        advice,
      },
      ledger: {
        tool: "dsh_execute",
        task,
        cwd: target,
        permission: effectivePermission,
        extra: {
          mode: "scout",
          advice,
          ...(result.supervision ? { supervision: result.supervision } : {}),
        },
      },
    };
  }
  if (hasPlan) {
    return {
      result,
      response: {
        ...summarizeResult(result),
        plan: { goal: plan.goal, steps: plan.steps.length },
        verify: null,
        advice,
      },
      ledger: {
        tool: "dsh_execute",
        task: plan.goal,
        cwd: target,
        permission: effectivePermission,
        plan,
        verify: null,
        extra: {
          mode: planMode,
          advice,
          ...(result.supervision ? { supervision: result.supervision } : {}),
        },
      },
    };
  }
  return {
    result,
    response: { ...summarizeResult(result), advice },
    ledger: {
      tool: "dsh_execute",
      task,
      cwd: target,
      permission: effectivePermission,
      extra: {
        advice,
        ...(result.supervision ? { supervision: result.supervision } : {}),
      },
    },
  };
}
