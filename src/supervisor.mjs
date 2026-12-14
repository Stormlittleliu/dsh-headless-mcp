/**
 * Stage 2A supervised run controller.
 *
 * The supervisor is deliberately dependency-injected: this module never
 * spawns a process, never talks to a provider, and never executes a
 * verification command itself. `runTask` and `verify` are supplied by the
 * owner of the isolated implementation session.
 *
 * Durable state is one private JSON document per job. Documents are replaced
 * atomically (same-directory temp file + rename) and every update for a job is
 * serialized, so a status reader can never observe a half-written document.
 * Raw run transcripts are never persisted: the durable record keeps bounded
 * metadata, a checkpoint, and the last known run IDs only.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const SUPERVISED_RUN_SCHEMA = "dsh-headless-mcp/supervised-run/v1";
export const MAX_REPAIRS = 2;

const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_CLEANUP_WAIT_MS = 2000;
const MAX_TIMED_ENTRIES = 20;
const MAX_SUMMARY_CHARS = 500;
const MAX_ERROR_CHARS = 500;
const MAX_REASON_CHARS = 80;
const MAX_RUN_ID_CHARS = 128;
const MAX_PATH_CHARS = 1024;
const MAX_USAGE_TOKENS = 1_000_000_000;
const MAX_TOOL_CALLS = 1_000_000;
const USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
];
const TOOL_COUNTER_FIELDS = ["read", "grep", "search", "write", "edit"];

const QUARANTINED_STATE = "quarantined";
const CANCELLING_STATE = "cancelling";
const REVIEW_WAITING_REASON = "review-requested";
const OWNER_LOCK_FILE = ".supervisor-owner.lock";
const RECOVERY_LOCK_FILE = ".supervisor-recovery.lock";
const ABANDONED_STATES = new Set([
  "queued",
  "running",
  "verifying",
  "repairing",
  CANCELLING_STATE,
  "interrupted",
]);

const ACTIVE_STATES = new Set(["queued", "running", "verifying", "repairing", CANCELLING_STATE]);
const WAITING_STATES = new Set(["waiting", "interrupted"]);
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled"]);
const PERMISSIONS = new Set(["read-only", "workspace-write", "danger-full-access"]);

const SKIP = Symbol("supervisor.skip");
const NO_PERSIST = Symbol("supervisor.no-persist");
const BUDGET_GUARD = Symbol("supervisor.budget-guard");
const CANCELLED_GUARD = Symbol("supervisor.cancelled-guard");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function boundText(value, max) {
  if (value === undefined || value === null) return "";
  const text = String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function redact(text) {
  return boundText(text, 4096)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, "gh***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "xox***")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1***");
}

function safeMessage(value, max = MAX_ERROR_CHARS) {
  return boundText(redact(value instanceof Error ? value.message : value), max);
}

function safeSummary(value) {
  return boundText(redact(value), MAX_SUMMARY_CHARS);
}

function safeReason(value) {
  return boundText(value, MAX_REASON_CHARS);
}

function safeRunId(value) {
  return nonEmptyString(value) ? boundText(value, MAX_RUN_ID_CHARS) : null;
}

function safePath(value) {
  return nonEmptyString(value) ? boundText(value, MAX_PATH_CHARS) : null;
}

function safeRunIdentity(value) {
  if (!isPlainObject(value)) return null;
  const runId =
    safeRunId(value.runId) ||
    (nonEmptyString(value.runDir) ? safeRunId(path.basename(value.runDir)) : null);
  const runDir = safePath(value.runDir);
  return runId || runDir ? { runId, runDir } : null;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function boundedCounter(value, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Math.floor(value), max);
}

function publicCounters(source, fields, max) {
  if (!isPlainObject(source)) return null;
  return Object.fromEntries(fields.map((field) => [field, boundedCounter(source[field], max)]));
}

function noPersist(value) {
  return { [NO_PERSIST]: true, value };
}

function timestamp(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return new Date(0).toISOString();
  return new Date(value).toISOString();
}

function hashTask(task) {
  return `sha256:${createHash("sha256").update(task, "utf8").digest("hex")}`;
}

function randomJobId() {
  return randomUUID();
}

function normalizeVerification(verification) {
  if (verification === undefined || verification === null) return null;
  if (!isPlainObject(verification)) {
    throw new TypeError("verification must be an owner-selected trusted command descriptor object.");
  }
  if (!nonEmptyString(verification.command)) {
    throw new TypeError("verification.command must be a non-empty string.");
  }
  let copy;
  try {
    copy = cloneJson(verification);
  } catch {
    throw new TypeError("verification must be JSON-serializable.");
  }
  return copy;
}

function normalizeRequest(request) {
  if (!isPlainObject(request)) throw new TypeError("request must be an object.");
  if (!nonEmptyString(request.task)) throw new TypeError("request.task must be a non-empty string.");
  if (!nonEmptyString(request.cwd)) throw new TypeError("request.cwd must be a non-empty string.");

  const permission = request.permission === undefined ? "workspace-write" : request.permission;
  if (!PERMISSIONS.has(permission)) {
    throw new TypeError("request.permission must be read-only, workspace-write, or danger-full-access.");
  }

  const timeoutSec = request.timeoutSec === undefined ? DEFAULT_TIMEOUT_SEC : Number(request.timeoutSec);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw new RangeError("request.timeoutSec must be a positive number of seconds.");
  }

  let maxRepairs = request.maxRepairs === undefined ? 0 : Number(request.maxRepairs);
  if (!Number.isInteger(maxRepairs) || maxRepairs < 0) {
    throw new RangeError("request.maxRepairs must be an integer from 0 to 2.");
  }
  if (maxRepairs > MAX_REPAIRS) {
    throw new RangeError(`request.maxRepairs must not exceed ${MAX_REPAIRS}.`);
  }

  const pauseBeforeVerify =
    request.pauseBeforeVerify === undefined ? false : request.pauseBeforeVerify;
  if (typeof pauseBeforeVerify !== "boolean") {
    throw new TypeError("request.pauseBeforeVerify must be a boolean.");
  }
  const ptc = request.ptc === undefined ? false : request.ptc;
  if (typeof ptc !== "boolean") throw new TypeError("request.ptc must be a boolean.");

  return {
    task: request.task,
    cwd: request.cwd,
    permission,
    timeoutSec,
    maxRepairs,
    pauseBeforeVerify,
    ptc,
    verification: normalizeVerification(request.verification),
  };
}

function requestFingerprint(request) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        task: request.task,
        cwd: request.cwd,
        permission: request.permission,
        timeoutSec: request.timeoutSec,
        maxRepairs: request.maxRepairs,
        pauseBeforeVerify: request.pauseBeforeVerify,
        ptc: request.ptc,
        verification: request.verification,
      }),
      "utf8",
    )
    .digest("hex");
}

function publicRunSummary(run) {
  const runId =
    safeRunId(run.runId) ||
    (nonEmptyString(run.runDir) ? safeRunId(path.basename(run.runDir)) : null);
  const timings = isPlainObject(run.timings)
    ? Object.fromEntries(
        Object.entries(run.timings)
          .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
          .slice(0, 16),
      )
    : null;
  return {
    ok: run.ok === true,
    exitCode: Number.isInteger(run.exitCode) ? run.exitCode : null,
    timedOut: run.timedOut === true,
    reason: typeof run.reason === "string" ? safeReason(run.reason) : null,
    sessionId: nonEmptyString(run.sessionId) ? boundText(run.sessionId, MAX_RUN_ID_CHARS) : null,
    runId,
    runDir: safePath(run.runDir),
    wallSeconds: Number.isFinite(run.wallSeconds) ? run.wallSeconds : null,
    permission: PERMISSIONS.has(run.permission) ? run.permission : null,
    backend: typeof run.backend === "string" ? boundText(run.backend, 32) : null,
    cleanupConfirmed: typeof run.cleanupConfirmed === "boolean" ? run.cleanupConfirmed : null,
    reportReceived: typeof run.reportReceived === "boolean" ? run.reportReceived : null,
    usage: publicCounters(run.usage, USAGE_FIELDS, MAX_USAGE_TOKENS),
    tools: publicCounters(run.tools, TOOL_COUNTER_FIELDS, MAX_TOOL_CALLS),
    timings,
  };
}

function classifyRun(run) {
  if (!isPlainObject(run)) {
    return {
      kind: "uncertain",
      code: "INVALID_RUN_RESULT",
      message: "runTask did not return a RunResult object.",
      cleanupConfirmed: false,
      sessionId: null,
      runId: null,
    };
  }

  const sessionId = nonEmptyString(run.sessionId) ? run.sessionId : null;
  const runId =
    safeRunId(run.runId) ||
    (nonEmptyString(run.runDir) ? safeRunId(path.basename(run.runDir)) : null);
  const cleanupConfirmed = typeof run.cleanupConfirmed === "boolean" ? run.cleanupConfirmed : null;
  const reason = typeof run.reason === "string" ? run.reason.toLowerCase() : "";

  if (run.cleanupConfirmed === false) {
    return {
      kind: "uncertain",
      code: "CLEANUP_UNCONFIRMED",
      message: "runTask did not confirm process cleanup.",
      cleanupConfirmed: false,
      sessionId,
      runId,
    };
  }
  if (run.timedOut === true || reason === "timeout") {
    return {
      kind: "timeout",
      code: "TIMEOUT",
      message: "The run stopped at its time budget.",
      cleanupConfirmed,
      sessionId,
      runId,
    };
  }
  if (reason === "aborted" || reason === "interrupted" || reason === "cancelled") {
    return {
      kind: "aborted",
      code: "ABORTED",
      message: `The run stopped with reason "${safeReason(reason)}".`,
      cleanupConfirmed,
      sessionId,
      runId,
    };
  }
  if (run.reportReceived === false) {
    return {
      kind: "uncertain",
      code: "REPORT_MISSING",
      message: "runTask did not confirm that a final report was received.",
      cleanupConfirmed,
      sessionId,
      runId,
    };
  }
  if (run.ok === true) {
    if (!Number.isInteger(run.exitCode) || run.exitCode !== 0) {
      return {
        kind: "uncertain",
        code: "INCONSISTENT_RUN_RESULT",
        message: "runTask reported ok without a zero exit code.",
        cleanupConfirmed,
        sessionId,
        runId,
      };
    }
    return { kind: "success", code: null, message: null, cleanupConfirmed, sessionId, runId };
  }
  if (reason === "error" || (Number.isInteger(run.exitCode) && run.exitCode !== 0)) {
    return {
      kind: "failed",
      code: "RUN_FAILED",
      message: `The run failed (exit ${Number.isInteger(run.exitCode) ? run.exitCode : "unknown"}).`,
      cleanupConfirmed,
      sessionId,
      runId,
    };
  }
  return {
    kind: "uncertain",
    code: "INCOMPLETE_RUN",
    message: "The run ended without a definite success or failure.",
    cleanupConfirmed,
    sessionId,
    runId,
  };
}

function classifyVerification(value, at) {
  if (!isPlainObject(value)) {
    return {
      kind: "uncertain",
      code: "INVALID_VERIFY_RESULT",
      message: "verify did not return a verification result object.",
      verification: {
        ok: false,
        exitCode: null,
        summary: "verify did not return a result object.",
        definite: false,
        at,
      },
    };
  }

  const ok = value.ok;
  const exitCode =
    Number.isInteger(value.exitCode) ? value.exitCode : value.exitCode === null ? null : undefined;
  if (typeof ok !== "boolean" || exitCode === undefined) {
    return {
      kind: "uncertain",
      code: "INVALID_VERIFY_RESULT",
      message: "verify returned an invalid ok/exitCode shape.",
      verification: {
        ok: ok === true,
        exitCode: exitCode === undefined ? null : exitCode,
        summary: safeSummary(value.summary),
        definite: false,
        at,
      },
    };
  }

  const summary = safeSummary(value.summary);
  const verifyReason =
    typeof value.reason === "string" ? value.reason.toLowerCase() : "";
  const verifyStopped =
    value.timedOut === true ||
    ["timeout", "timedout", "aborted", "interrupted", "cancelled"].includes(verifyReason);
  if (ok) {
    if (exitCode !== 0) {
      return {
        kind: "uncertain",
        code:
          exitCode === null ? "UNCERTAIN_VERIFY_RESULT" : "INCONSISTENT_VERIFY_RESULT",
        message:
          exitCode === null
            ? "verify reported ok without a known exit code; this is not a definite success."
            : "verify reported ok with a non-zero exit code.",
        verification: { ok: true, exitCode, summary, definite: false, at },
      };
    }
    return {
      kind: "success",
      code: null,
      message: null,
      verification: { ok: true, exitCode: 0, summary, definite: true, at },
    };
  }

  if (exitCode === null || exitCode <= 0 || verifyStopped) {
    return {
      kind: "uncertain",
      code:
        exitCode === null || exitCode <= 0
          ? "UNCERTAIN_VERIFY_RESULT"
          : "ABORTED_VERIFY_RESULT",
      message:
        "Verification did not produce a definite positive-exit failure; it is uncertain.",
      verification: { ok: false, exitCode, summary, definite: false, at },
    };
  }

  return {
    kind: "failure",
    code: "VERIFICATION_FAILED",
    message: `Trusted verification failed with exit code ${exitCode}.`,
    verification: { ok: false, exitCode, summary, definite: true, at },
  };
}

function workspaceCanonicalizationError(cwd, cause) {
  const suffix = cause?.code ? ` (${cause.code})` : "";
  const error = new Error(
    `The workspace path cannot be canonicalized safely${suffix}: ${boundText(cwd, MAX_PATH_CHARS)}`,
  );
  error.code = "WORKSPACE_UNCANONICAL";
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * Canonicalize a path that may not exist yet. Walk up to the nearest existing
 * ancestor, resolve that ancestor with realpath, and append the absent
 * components. This keeps aliases (macOS /var, Windows junctions, 8.3 names)
 * canonical even when the leaf is absent. Only ENOENT is treated as "absent":
 * permission failures, symlink loops, ENOTDIR, and dangling links fail closed
 * instead of falling back to an uncanonicalized lexical path.
 */
function canonicalMissingWorkspace(cwd) {
  // Preserve an absolute path's own ".." semantics while walking; only a
  // relative path needs to be anchored to the process directory first.
  const absolute = path.isAbsolute(cwd) ? cwd : path.resolve(process.cwd(), cwd);
  const missing = [];
  let current = absolute;
  let resolved = null;

  for (;;) {
    try {
      resolved = realpathSync.native(current);
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw workspaceCanonicalizationError(cwd, error);

      let entry = null;
      try {
        entry = lstatSync(current);
      } catch (entryError) {
        if (entryError?.code !== "ENOENT") {
          throw workspaceCanonicalizationError(cwd, entryError);
        }
      }
      // The entry exists but cannot be resolved: a dangling symlink/junction,
      // or an otherwise ambiguous parent. Never treat it as merely missing.
      if (entry) throw workspaceCanonicalizationError(cwd, error);

      const parent = path.dirname(current);
      const name = path.basename(current);
      if (parent === current || !name || name === "." || name === "..") {
        throw workspaceCanonicalizationError(cwd, error);
      }
      missing.push(name);
      current = parent;
    }
  }

  // Re-check the anchor and every absent component. If the filesystem changed
  // while walking (including a newly created alias), the canonical scope is
  // ambiguous and must fail closed rather than risk an overlapping job.
  let anchor;
  try {
    anchor = realpathSync.native(current);
  } catch (error) {
    throw workspaceCanonicalizationError(cwd, error);
  }
  const sameAnchor =
    process.platform === "win32"
      ? anchor.toLowerCase() === resolved.toLowerCase()
      : anchor === resolved;
  if (!sameAnchor) {
    throw workspaceCanonicalizationError(cwd, new Error("Workspace ancestor changed."));
  }

  let probe = resolved;
  for (let index = missing.length - 1; index >= 0; index -= 1) {
    probe = path.join(probe, missing[index]);
    let exists = true;
    try {
      lstatSync(probe);
    } catch (error) {
      if (error?.code !== "ENOENT") throw workspaceCanonicalizationError(cwd, error);
      exists = false;
    }
    if (exists) {
      throw workspaceCanonicalizationError(cwd, new Error("Workspace component appeared."));
    }
  }
  return probe;
}

function canonicalWorkspace(cwd) {
  let resolved;
  try {
    resolved = realpathSync.native(cwd);
  } catch (error) {
    if (error?.code !== "ENOENT") throw workspaceCanonicalizationError(cwd, error);
    resolved = canonicalMissingWorkspace(cwd);
  }
  let normalized = path.normalize(resolved);
  const parsed = path.parse(normalized);
  if (normalized.length > parsed.root.length) {
    normalized = normalized.replace(/[\\/]+$/, "");
  }
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function workspacesOverlap(left, right) {
  if (!left || !right) return false;
  const within = (parent, child) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`))
    );
  };
  return within(left, right) || within(right, left);
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readLockRecord(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return isPlainObject(raw) ? raw : null;
  } catch {
    return null;
  }
}

function createLockRecord(file, record) {
  let fd;
  try {
    fd = openSync(file, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The lock content, not the descriptor, is authoritative.
      }
    }
  }
}

function releaseLockRecord(file, token) {
  const current = readLockRecord(file);
  if (current && current.token === token) {
    try {
      unlinkSync(file);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

function cleanupConfirmedBy(value) {
  if (!isPlainObject(value)) return null;
  if (value.cleanupConfirmed === true) return true;
  if (value.cleanupConfirmed === false) return false;
  return null;
}

function settledCleanup(outcome) {
  if (!outcome || outcome.settled !== true) return null;
  if (outcome.error) return false;
  let value = outcome.value;
  if (isPlainObject(value) && value.type === "error") return false;
  if (isPlainObject(value) && value.type === "value") value = value.value;
  return cleanupConfirmedBy(value);
}

function unwrapSettledValue(value) {
  if (isPlainObject(value) && value.type === "error") return null;
  if (isPlainObject(value) && value.type === "value") return value.value ?? null;
  return value;
}

/** @param {Promise<any>} promise @param {number} ms */
async function settleWithin(promise, ms) {
  let timer = null;
  const bounded = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), Math.max(1, ms));
  });
  const observed = promise.then(
    (value) => ({ settled: true, value }),
    (error) => ({ settled: true, error }),
  );
  try {
    return await Promise.race([observed, bounded]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Create a supervised-run controller.
 *
 * @param {{
 *   runTask: (options: {
 *     task: string, cwd: string, permission: string, timeoutSec: number,
 *     sessionId?: string, ptc: boolean, signal: AbortSignal,
 *     onEvent: (event: unknown) => void,
 *     onRunStart: (start: {runId: string|null, runDir: string|null}) => void
 *   }) => Promise<object>,
 *   verify: (options: {
 *     verification: object, cwd: string, timeoutSec: number, signal: AbortSignal
 *   }) => Promise<{ok: boolean, exitCode: number|null, summary?: string}>,
 *   jobsDir: string,
 *   now?: () => number
 * }} dependencies
 */
export function createSupervisor({
  runTask,
  verify,
  jobsDir,
  now = Date.now,
  cleanupWaitMs = DEFAULT_CLEANUP_WAIT_MS,
} = {}) {
  if (typeof runTask !== "function") throw new TypeError("createSupervisor requires a runTask function.");
  if (typeof verify !== "function") throw new TypeError("createSupervisor requires a verify function.");
  if (!nonEmptyString(jobsDir)) throw new TypeError("createSupervisor requires a jobsDir path.");
  if (typeof now !== "function") throw new TypeError("createSupervisor now must be a function.");
  if (!Number.isFinite(Number(cleanupWaitMs)) || Number(cleanupWaitMs) < 0) {
    throw new RangeError("createSupervisor cleanupWaitMs must be a non-negative number.");
  }

  const storeDir = path.resolve(jobsDir);
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const cleanupWait = Math.max(0, Number(cleanupWaitMs));
  const ownerLockPath = path.join(storeDir, OWNER_LOCK_FILE);
  const recoveryLockPath = path.join(storeDir, RECOVERY_LOCK_FILE);
  const hostname = os.hostname();
  const owner = {
    schema: "dsh-headless-mcp/supervisor-owner/v1",
    pid: process.pid,
    hostname,
    token: randomUUID(),
    createdAt: Date.now(),
  };
  let closed = false;
  let ownsLock = false;

  function ownerIsAlive(record) {
    if (!record) return false;
    // A lock written on another host cannot be proven dead from here.
    if (record.hostname && record.hostname !== hostname) return true;
    return pidIsAlive(record.pid);
  }

  function canProveOwnerDead(record) {
    if (!record) return false;
    if (record.hostname && record.hostname !== hostname) return false;
    if (!Number.isInteger(record.pid) || record.pid <= 0) return false;
    return !pidIsAlive(record.pid);
  }

  function ownershipError(record) {
    const error = new Error(
      `Another supervisor owns this jobsDir${record?.pid ? ` (pid ${record.pid})` : ""}.`,
    );
    error.code = "ELOCKED";
    error.ownerPid = Number.isInteger(record?.pid) ? record.pid : null;
    return error;
  }

  function unprovenLockError() {
    const error = new Error(
      "An existing supervisor lock is empty, unparsable, or lacks a provably dead owner PID; refusing to reclaim it.",
    );
    error.code = "ELOCKED";
    error.ownerPid = null;
    return error;
  }

  function acquireOwnership() {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (createLockRecord(ownerLockPath, owner)) {
        ownsLock = true;
        return;
      }

      const snapshot = readLockRecord(ownerLockPath);
      if (!existsSync(ownerLockPath)) continue;
      if (!snapshot) throw unprovenLockError();
      if (ownerIsAlive(snapshot)) throw ownershipError(snapshot);
      if (!canProveOwnerDead(snapshot)) throw unprovenLockError();

      if (!createLockRecord(recoveryLockPath, owner)) {
        // Never inspect or unlink another recovery lock: a read/unlink race
        // could delete a newly acquired live lock. Fail closed for manual
        // intervention instead.
        throw unprovenLockError();
      }

      try {
        const latest = readLockRecord(ownerLockPath);
        if (!existsSync(ownerLockPath)) continue;
        if (!latest) throw unprovenLockError();
        if (ownerIsAlive(latest)) throw ownershipError(latest);
        if (!canProveOwnerDead(latest)) throw unprovenLockError();
        if (latest.token !== snapshot.token) continue;
        try {
          unlinkSync(ownerLockPath);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
        if (createLockRecord(ownerLockPath, owner)) {
          ownsLock = true;
          return;
        }
      } finally {
        releaseLockRecord(recoveryLockPath, owner.token);
      }
    }
    const error = new Error("Could not acquire the supervisor jobsDir lock.");
    error.code = "ELOCKED";
    throw error;
  }

  function releaseOwnership() {
    if (!ownsLock) return;
    ownsLock = false;
    releaseLockRecord(ownerLockPath, owner.token);
  }

  acquireOwnership();

  const jobs = new Map();
  const runtime = new Map();
  const chains = new Map();

  function clock() {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }

  function assertOpen() {
    if (!closed) return;
    const error = new Error("Supervisor is closed.");
    error.code = "ECLOSED";
    throw error;
  }

  function jobFile(jobId) {
    if (typeof jobId !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(jobId)) {
      throw new TypeError("Invalid supervised job id.");
    }
    return path.join(storeDir, `${jobId}.json`);
  }

  function ensureRuntime(jobId) {
    let state = runtime.get(jobId);
    if (!state) {
      state = {
        busy: false,
        controller: null,
        cancelWait: null,
        invocation: null,
        orphan: null,
        budgetTimer: null,
        lastCleanupConfirmed: null,
        attemptToken: 0,
        invocationKind: null,
        invocationToken: null,
        eventCount: 0,
        lastEventType: null,
        lastEventAt: null,
      };
      runtime.set(jobId, state);
    }
    return state;
  }

  function jobWorkspace(job) {
    if (job.workspace) return job.workspace;
    job.workspace = canonicalWorkspace(job.request.cwd);
    return job.workspace;
  }

  function holdsWorkspace(job) {
    if (!job) return false;
    if (job.state === QUARANTINED_STATE) return true;
    if (!TERMINAL_STATES.has(job.state)) return true;
    return job.cleanupConfirmed === false;
  }

  function workspaceConflict(workspace) {
    for (const job of jobs.values()) {
      if (holdsWorkspace(job) && workspacesOverlap(jobWorkspace(job), workspace)) return job;
    }
    return null;
  }

  function workspaceBusyError(job) {
    const error = new Error(
      `Another supervised job (${job.jobId}) still owns an overlapping workspace scope.`,
    );
    error.code = "WORKSPACE_BUSY";
    error.jobId = job.jobId;
    return error;
  }

  function persistJob(job) {
    const target = jobFile(job.jobId);
    const temp = path.join(
      storeDir,
      `.${job.jobId}.${process.pid}.${randomUUID()}.tmp`,
    );
    const text = `${JSON.stringify(job, null, 2)}\n`;
    try {
      writeFileSync(temp, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temp, target);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Best-effort cleanup of our own temp file.
      }
      throw error;
    }
  }

  function remainingMs(job) {
    if (!job || !isPlainObject(job.budget)) return 0;
    const elapsed = Math.max(0, clock() - job.budget.startedAt);
    job.budget.consumedMs = Math.max(Number(job.budget.consumedMs) || 0, elapsed);
    return Math.max(0, job.budget.totalMs - job.budget.consumedMs);
  }

  function remainingSeconds(job) {
    const ms = remainingMs(job);
    return ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : 0;
  }

  function currentRunIdentity(job) {
    return (
      safeRunIdentity(job.currentRun) ||
      safeRunIdentity(job.lastRun) ||
      (job.runIds.length > 0 ? { runId: job.runIds[job.runIds.length - 1], runDir: null } : null)
    );
  }

  function buildCheckpoint(job, { safe = true, recoverable = false, stopReason = null } = {}) {
    const identity = currentRunIdentity(job);
    return {
      sessionId: job.sessionId ?? null,
      runId: identity?.runId ?? null,
      runDir: identity?.runDir ?? null,
      lastKnownRunIds: [...job.runIds],
      attempts: job.attempts,
      repairs: job.repairs,
      safe: Boolean(safe),
      recoverable: Boolean(recoverable),
      stopReason: stopReason === null ? null : safeReason(stopReason),
      verification: job.verification ? cloneJson(job.verification) : null,
      capturedAt: clock(),
    };
  }

  function isCancelled(job) {
    return (
      closed ||
      !job ||
      job.cancelRequested === true ||
      job.state === "cancelled" ||
      job.state === QUARANTINED_STATE
    );
  }

  function update(jobId, mutator) {
    const previous = chains.get(jobId) || Promise.resolve();
    const run = previous.then(
      () => {
        const job = jobs.get(jobId);
        if (!job) return { skipped: true, value: undefined, job: null };
        const result = mutator(job);
        if (result === SKIP) {
          return { skipped: true, value: undefined, job };
        }
        if (result && result[NO_PERSIST]) {
          return { skipped: true, value: result.value, job };
        }
        job.updatedAt = clock();
        persistJob(job);
        return { skipped: false, value: result, job };
      },
      () => {
        const job = jobs.get(jobId);
        if (!job) return { skipped: true, value: undefined, job: null };
        const result = mutator(job);
        if (result === SKIP) return { skipped: true, value: undefined, job };
        if (result && result[NO_PERSIST]) return { skipped: true, value: result.value, job };
        job.updatedAt = clock();
        persistJob(job);
        return { skipped: false, value: result, job };
      },
    );
    chains.set(
      jobId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  function snapshot(job, extra = {}) {
    if (!job) return null;
    const rt = ensureRuntime(job.jobId);
    const identity = currentRunIdentity(job);
    const remaining = remainingMs(job);
    const waiting = WAITING_STATES.has(job.state);
    const resumable =
      waiting &&
      !rt.busy &&
      job.checkpoint?.safe !== false &&
      job.checkpoint?.recoverable === true &&
      remaining > 0;
    const status = {
      schema: SUPERVISED_RUN_SCHEMA,
      jobId: job.jobId,
      state: job.state,
      ok:
        job.state === "succeeded"
          ? true
          : TERMINAL_STATES.has(job.state) || job.state === QUARANTINED_STATE
            ? false
            : null,
      busy:
        !TERMINAL_STATES.has(job.state) &&
        job.state !== QUARANTINED_STATE &&
        (rt.busy || ACTIVE_STATES.has(job.state)),
      resumable,
      cancelRequested: job.cancelRequested === true,
      quarantined: job.state === QUARANTINED_STATE,
      createdAt: timestamp(job.createdAt),
      updatedAt: timestamp(job.updatedAt),
      request: {
        taskHash: hashTask(job.request.task),
        taskChars: job.request.task.length,
        cwd: job.request.cwd,
        permission: job.request.permission,
        timeoutSec: job.request.timeoutSec,
        maxRepairs: job.request.maxRepairs,
        pauseBeforeVerify: job.request.pauseBeforeVerify === true,
        ptc: job.request.ptc === true,
        verification: job.request.verification ? cloneJson(job.request.verification) : null,
      },
      attempts: job.attempts,
      repairs: job.repairs,
      maxRepairs: job.request.maxRepairs,
      sessionId: job.sessionId ?? null,
      runIds: [...job.runIds],
      lastRunId: identity?.runId ?? null,
      lastRunDir: identity?.runDir ?? null,
      lastRun: job.lastRun ? cloneJson(job.lastRun) : null,
      verification: job.verification ? cloneJson(job.verification) : null,
      checkpoint: job.checkpoint
        ? {
            ...cloneJson(job.checkpoint),
            capturedAt: timestamp(job.checkpoint.capturedAt),
          }
        : null,
      waiting: job.waiting
        ? {
            ...cloneJson(job.waiting),
            since: timestamp(job.waiting.since),
          }
        : null,
      quarantine: job.quarantine
        ? {
            ...cloneJson(job.quarantine),
            since: timestamp(job.quarantine.since),
          }
        : null,
      error: job.error ? cloneJson(job.error) : null,
      budget: {
        totalSec: job.budget.totalMs / 1000,
        remainingSec: Math.round(remaining / 100) / 10,
        consumedSec: Math.round(job.budget.consumedMs / 100) / 10,
        exhausted: remaining <= 0,
      },
      progress: {
        events: rt.eventCount,
        lastEventType: rt.lastEventType,
        lastEventAt: rt.lastEventAt === null ? null : timestamp(rt.lastEventAt),
      },
      ...extra,
    };
    return cloneJson(status);
  }

  function recordEvent(jobId, event) {
    const rt = runtime.get(jobId);
    if (!rt) return;
    try {
      rt.eventCount += 1;
      rt.lastEventType = isPlainObject(event) && typeof event.type === "string"
        ? boundText(event.type, 64)
        : "unknown";
      rt.lastEventAt = clock();
    } catch {
      // Event observation must never break the run.
    }
  }

  function cancelWaiter(jobId) {
    const rt = ensureRuntime(jobId);
    return new Promise((resolve) => {
      rt.cancelWait = () => resolve({ [CANCELLED_GUARD]: true });
    });
  }

  async function invokeWithBudget(jobId, fn, kind = "run", token = null) {
    const job = jobs.get(jobId);
    if (!job || isCancelled(job)) return { kind: "cancelled", cleanupConfirmed: null };

    const rt = ensureRuntime(jobId);
    // Never let a prior dependency's cleanup confirmation leak into this one.
    rt.lastCleanupConfirmed = null;
    const initialRemaining = remainingMs(job);
    if (initialRemaining <= 0) return { kind: "budget" };

    rt.invocationKind = kind;
    rt.invocationToken = token;
    const controller = new AbortController();
    rt.controller = controller;
    let timedOut = false;
    let timer = null;

    const guard = new Promise((resolve) => {
      const wait = Math.min(initialRemaining, 2_147_483_647);
      timer = setTimeout(() => {
        timedOut = true;
        try {
          controller.abort(
            Object.assign(new Error("Supervised run budget exhausted."), {
              code: "BUDGET_EXHAUSTED",
            }),
          );
        } catch {
          // The settlement path below still records the timeout.
        }
        resolve({ [BUDGET_GUARD]: true });
      }, Math.max(1, wait));
    });
    rt.budgetTimer = timer;
    const cancelled = cancelWaiter(jobId);

    // Keep one observable settlement promise for this dependency. Cancellation
    // and timeout both wait for it (bounded) instead of abandoning it.
    const invocation = Promise.resolve()
      .then(() => fn(controller.signal))
      .then(
        (value) => ({ type: "value", value }),
        (error) => ({ type: "error", error }),
      );
    rt.invocation = invocation;

    try {
      const raced = await Promise.race([invocation, guard, cancelled]);
      if (timer) {
        clearTimeout(timer);
        timer = null;
        rt.budgetTimer = null;
      }

      if (raced && raced[BUDGET_GUARD]) {
        const settled = await settleWithin(invocation, cleanupWait);
        if (kind === "run") await captureSettledRun(jobId, settled.value, token);
        const cleanupConfirmed = settledCleanup(settled);
        rt.lastCleanupConfirmed = cleanupConfirmed;
        if (!settled.settled) {
          rt.orphan = invocation;
          invocation.then(() => {
            if (rt.orphan === invocation) rt.orphan = null;
          });
        }
        return {
          kind: "timeout",
          settled: settled.settled,
          cleanupConfirmed,
          value: settled.value,
          error: settled.error,
        };
      }

      if (raced && raced[CANCELLED_GUARD]) {
        try {
          controller.abort(
            Object.assign(new Error("Supervised job cancelled."), { code: "CANCELLED" }),
          );
        } catch {
          // Abort is best-effort; the persisted cancel request is authoritative.
        }
        const settled = await settleWithin(invocation, cleanupWait);
        if (kind === "run") await captureSettledRun(jobId, settled.value, token);
        const cleanupConfirmed = settledCleanup(settled);
        rt.lastCleanupConfirmed = cleanupConfirmed;
        if (!settled.settled) {
          rt.orphan = invocation;
          invocation.then(() => {
            if (rt.orphan === invocation) rt.orphan = null;
          });
        }
        return {
          kind: "cancelled",
          settled: settled.settled,
          cleanupConfirmed,
          value: settled.value,
          error: settled.error,
        };
      }

      if (raced.type === "error") {
        rt.lastCleanupConfirmed = false;
        if (isCancelled(jobs.get(jobId))) {
          return { kind: "cancelled", settled: true, cleanupConfirmed: false };
        }
        if (timedOut) return { kind: "timeout", settled: true, cleanupConfirmed: false };
        return { kind: "error", error: raced.error };
      }
      rt.lastCleanupConfirmed = cleanupConfirmedBy(raced.value);
      if (isCancelled(jobs.get(jobId))) {
        if (kind === "run") await captureSettledRun(jobId, raced.value, token);
        return {
          kind: "cancelled",
          settled: true,
          cleanupConfirmed: rt.lastCleanupConfirmed,
          value: raced.value,
        };
      }
      return { kind: "value", value: raced.value };
    } finally {
      if (timer) clearTimeout(timer);
      if (rt.budgetTimer === timer) rt.budgetTimer = null;
      if (rt.controller === controller) rt.controller = null;
      rt.cancelWait = null;
      if (rt.invocation === invocation) rt.invocation = null;
      if (rt.invocationToken === token) {
        rt.invocationToken = null;
        rt.invocationKind = null;
      }
    }
  }

  function addRunId(job, runId) {
    if (!runId) return;
    const ids = [...job.runIds.filter((item) => item !== runId), runId];
    job.runIds = ids.slice(-MAX_TIMED_ENTRIES);
  }

  function applySettledRun(job, summary) {
    job.lastRun = summary;
    job.currentRun = null;
    addRunId(job, summary.runId);
  }

  function applyRun(job, verdict) {
    applySettledRun(job, publicRunSummary(verdict._run));
    if (verdict.cleanupConfirmed === true) job.cleanupConfirmed = true;
    if (verdict.cleanupConfirmed === false) job.cleanupConfirmed = false;
    if (verdict.sessionId) job.sessionId = verdict.sessionId;
  }

  function recordRunStart(jobId, start, token) {
    const identity = safeRunIdentity(start);
    if (!identity) return false;
    update(jobId, (job) => {
      const rt = ensureRuntime(jobId);
      // Only the active invocation for this exact attempt may claim identity.
      if (
        token === null ||
        rt.attemptToken !== token ||
        rt.invocationToken !== token ||
        rt.invocationKind !== "run"
      ) {
        return noPersist(false);
      }
      if (TERMINAL_STATES.has(job.state) || job.state === QUARANTINED_STATE) {
        return noPersist(false);
      }
      job.currentRun = identity;
      addRunId(job, identity.runId);
      job.checkpoint = buildCheckpoint(job, {
        safe: job.checkpoint?.safe !== false,
        recoverable: job.checkpoint?.recoverable === true,
        stopReason: job.checkpoint?.stopReason ?? null,
      });
      return true;
    }).catch(() => {
      // Identity persistence is advisory; cancellation/finalization retries it
      // from the settled runner result where one is available.
    });
    return true;
  }

  async function captureSettledRun(jobId, value, token) {
    value = unwrapSettledValue(value);
    if (!isPlainObject(value)) return false;
    const summary = publicRunSummary(value);
    if (!summary.runId && !summary.runDir) return false;
    try {
      const result = await update(jobId, (job) => {
        const rt = ensureRuntime(jobId);
        if (token !== null && token !== undefined && rt.attemptToken !== token) {
          return noPersist(false);
        }
        if (TERMINAL_STATES.has(job.state) || job.state === QUARANTINED_STATE) {
          return noPersist(false);
        }
        applySettledRun(job, summary);
        job.checkpoint = buildCheckpoint(job, {
          safe: job.checkpoint?.safe !== false,
          recoverable: job.checkpoint?.recoverable === true,
          stopReason: job.checkpoint?.stopReason ?? null,
        });
        return true;
      });
      return result.value === true;
    } catch {
      return false;
    }
  }

  async function succeed(jobId, stopReason) {
    await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      job.state = "succeeded";
      job.ok = true;
      job.waiting = null;
      job.error = null;
      job.checkpoint = buildCheckpoint(job, {
        safe: true,
        recoverable: false,
        stopReason,
      });
    });
  }

  async function failJob(jobId, code, message) {
    await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      job.state = "failed";
      job.ok = false;
      job.waiting = null;
      job.error = { code: safeReason(code), message: safeMessage(message) };
      job.checkpoint = buildCheckpoint(job, {
        safe: job.checkpoint?.safe !== false,
        recoverable: false,
        stopReason: code,
      });
    });
  }

  function applyQuarantine(job, reason, detail) {
    const message =
      detail ||
      "The supervisor could not confirm process cleanup; the workspace scope stays quarantined.";
    job.cancelRequested = true;
    job.state = QUARANTINED_STATE;
    job.ok = false;
    job.waiting = null;
    job.cleanupConfirmed = false;
    job.quarantine = {
      reason: safeReason(reason),
      cleanupConfirmed: false,
      since: clock(),
      detail: safeMessage(message, MAX_SUMMARY_CHARS),
    };
    job.error = {
      code: "QUARANTINED",
      message: safeMessage(message, MAX_SUMMARY_CHARS),
    };
    job.checkpoint = buildCheckpoint(job, {
      safe: false,
      recoverable: false,
      stopReason: reason,
    });
  }

  function finalizeCancelled(job) {
    job.cancelRequested = true;
    job.state = "cancelled";
    job.ok = false;
    job.waiting = null;
    job.cleanupConfirmed = true;
    job.quarantine = null;
    job.error = { code: "CANCELLED", message: "Cancelled by the caller." };
    job.checkpoint = buildCheckpoint(job, {
      safe: true,
      recoverable: false,
      stopReason: "cancelled",
    });
  }

  async function markCancelled(jobId) {
    return update(jobId, (job) => {
      if (TERMINAL_STATES.has(job.state) || job.state === QUARANTINED_STATE) {
        return noPersist(null);
      }
      finalizeCancelled(job);
      return null;
    });
  }

  async function quarantineJob(jobId, reason, detail) {
    return update(jobId, (job) => {
      if (TERMINAL_STATES.has(job.state) || job.state === QUARANTINED_STATE) {
        return noPersist(null);
      }
      applyQuarantine(job, reason, detail);
      return null;
    });
  }

  async function settleCancellationOutcome(jobId, outcome) {
    if (outcome?.cleanupConfirmed === true) {
      await markCancelled(jobId);
      return;
    }
    await quarantineJob(
      jobId,
      "cancel-cleanup-unconfirmed",
      "Cancellation was requested, but the runner or verifier did not confirm cleanup in time.",
    );
  }

  async function settleStop(jobId, reason, { cleanupConfirmed = false, code, message } = {}) {
    await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      if (cleanupConfirmed !== true) {
        applyQuarantine(
          job,
          reason === "timeout" ? "timeout-cleanup-unconfirmed" : "cleanup-unconfirmed",
          message ||
            "The dependency stopped without confirming process cleanup; the job is quarantined.",
        );
        return;
      }
      job.cleanupConfirmed = true;
      if (remainingMs(job) <= 0) {
        job.state = "failed";
        job.ok = false;
        job.waiting = null;
        job.error = {
          code: "BUDGET_EXHAUSTED",
          message: safeMessage(
            message || "The supervised budget was exhausted when the stop was observed.",
            MAX_SUMMARY_CHARS,
          ),
        };
        job.checkpoint = buildCheckpoint(job, {
          safe: true,
          recoverable: false,
          stopReason: "budget-exhausted",
        });
        return;
      }
      const recoverable =
        cleanupConfirmed === true && Boolean(job.request.task) && remainingMs(job) > 0;
      job.state = "waiting";
      job.ok = null;
      job.waiting = {
        reason: safeReason(reason),
        recoverable,
        since: clock(),
        detail: safeMessage(message, MAX_SUMMARY_CHARS),
      };
      job.error = {
        code: safeReason(code || String(reason).toUpperCase()),
        message: safeMessage(message, MAX_SUMMARY_CHARS),
      };
      job.checkpoint = buildCheckpoint(job, {
        safe: true,
        recoverable,
        stopReason: reason,
      });
    });
  }

  function assertNotCancelled(jobId) {
    return !isCancelled(jobs.get(jobId));
  }

  async function attemptPhase(jobId, plan) {
    const initial = jobs.get(jobId);
    if (!initial || isCancelled(initial)) return;
    if (remainingMs(initial) <= 0) {
      await failJob(
        jobId,
        "BUDGET_EXHAUSTED",
        "No supervised time budget remains for another attempt.",
      );
      return;
    }

    const task = typeof plan.task === "string" ? plan.task : initial.request.task;
    const nextState = plan.kind === "repair" ? "repairing" : "running";
    const prepared = await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      if (plan.kind === "repair") job.repairs += 1;
      job.attempts += 1;
      job.state = nextState;
      job.ok = null;
      job.waiting = null;
      job.error = null;
      job.currentRun = null;
      if (plan.resetSession) {
        job.sessionId = plan.sessionId ?? null;
      } else if (plan.sessionId) {
        job.sessionId = plan.sessionId;
      }
      job.checkpoint = buildCheckpoint(job, {
        safe: true,
        recoverable: false,
        stopReason: null,
      });
    });
    if (prepared.skipped) return;

    const current = jobs.get(jobId);
    if (!current || isCancelled(current)) return;
    const attemptToken = ensureRuntime(jobId).attemptToken + 1;
    ensureRuntime(jobId).attemptToken = attemptToken;
    const outcome = await invokeWithBudget(
      jobId,
      (signal) =>
        runTask({
          task,
          cwd: current.request.cwd,
          permission: current.request.permission,
          timeoutSec: remainingSeconds(current),
          sessionId: current.sessionId ?? undefined,
          signal,
          ptc: current.request.ptc === true,
          verification: current.request.verification
            ? cloneJson(current.request.verification)
            : null,
          onEvent: (event) => recordEvent(jobId, event),
          onRunStart: (start) => recordRunStart(jobId, start, attemptToken),
        }),
      "run",
      attemptToken,
    );
    if (outcome.kind === "cancelled") {
      await settleCancellationOutcome(jobId, outcome);
      return;
    }
    if (!assertNotCancelled(jobId)) return;
    if (outcome.kind === "budget") {
      await failJob(
        jobId,
        "BUDGET_EXHAUSTED",
        "No supervised time budget remains for this attempt.",
      );
      return;
    }
    if (outcome.kind === "timeout") {
      await settleStop(jobId, "timeout", {
        cleanupConfirmed: outcome.cleanupConfirmed === true,
        code: "BUDGET_EXHAUSTED",
        message: "The supervised budget expired while the run was active; no automatic replay was attempted.",
      });
      return;
    }
    if (outcome.kind === "error") {
      await settleStop(jobId, "uncertain", {
        cleanupConfirmed: false,
        code: outcome.error?.code ? String(outcome.error.code) : "RUN_ERROR",
        message: safeMessage(outcome.error, MAX_SUMMARY_CHARS),
      });
      return;
    }

    let verdict = classifyRun(outcome.value);
    verdict._run = outcome.value;
    if (
      (plan.kind === "repair" || plan.kind === "continue") &&
      verdict.cleanupConfirmed !== false
    ) {
      const expectedSessionId = plan.sessionId;
      const sessionObserved = !(
        isPlainObject(outcome.value) && outcome.value.sessionObserved === false
      );
      if (
        !sessionObserved ||
        !nonEmptyString(expectedSessionId) ||
        !nonEmptyString(verdict.sessionId) ||
        verdict.sessionId !== expectedSessionId
      ) {
        verdict = {
          kind: "failed",
          code: "SESSION_MISMATCH",
          message:
            "The runner did not return a trusted observed resume session; refusing to continue.",
          cleanupConfirmed: verdict.cleanupConfirmed,
          sessionId: null,
          runId: verdict.runId,
          _run: outcome.value,
        };
      }
    }
    const applied = await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      applyRun(job, verdict);
      job.checkpoint = buildCheckpoint(job, {
        safe: verdict.cleanupConfirmed !== false,
        recoverable: false,
        stopReason: verdict.kind,
      });
    });
    if (applied.skipped || !assertNotCancelled(jobId)) return;

    if (verdict.kind === "success") {
      const job = jobs.get(jobId);
      if (!job.request.verification) {
        await succeed(jobId, "completed");
        return;
      }
      if (job.request.pauseBeforeVerify === true && job.reviewPaused !== true) {
        const paused = await update(jobId, (current) => {
          if (isCancelled(current)) return SKIP;
          if (current.reviewPaused === true) return SKIP;
          current.reviewPaused = true;
          current.state = "waiting";
          current.ok = null;
          current.waiting = {
            reason: REVIEW_WAITING_REASON,
            recoverable: true,
            since: clock(),
            detail: "The first run is complete; explicit resume is required before trusted verification.",
          };
          current.error = null;
          current.verification = null;
          current.checkpoint = buildCheckpoint(current, {
            safe: true,
            recoverable: true,
            stopReason: REVIEW_WAITING_REASON,
          });
        });
        if (paused.skipped || !assertNotCancelled(jobId)) return;
        return;
      }
      await verifyPhase(jobId);
      return;
    }
    if (verdict.kind === "timeout" || verdict.kind === "aborted" || verdict.kind === "uncertain") {
      await settleStop(jobId, verdict.kind === "timeout" ? "timeout" : verdict.kind, {
        cleanupConfirmed: verdict.cleanupConfirmed === true,
        code: verdict.code,
        message: verdict.message,
      });
      return;
    }
    await failJob(jobId, verdict.code || "RUN_FAILED", verdict.message || "The run failed.");
  }

  function repairTask(job) {
    const exitCode = job.verification?.exitCode;
    const summary = job.verification?.summary
      ? `\nTrusted verification summary:\n${safeSummary(job.verification.summary)}\n`
      : "";
    return (
      `The trusted verification for the previous attempt failed` +
      `${exitCode === null || exitCode === undefined ? "" : ` (exit code ${exitCode})`}. ` +
      `Continue this same session and repair the implementation; do not start over.\n` +
      `${summary}\nOriginal task:\n${job.request.task}`
    );
  }

  async function maybeRepair(jobId) {
    const job = jobs.get(jobId);
    if (!job || isCancelled(job)) return;

    if (job.request.maxRepairs <= 0) {
      await failJob(
        jobId,
        "VERIFICATION_FAILED",
        "Trusted verification failed and repairs were not opted in.",
      );
      return;
    }
    if (job.repairs >= Math.min(job.request.maxRepairs, MAX_REPAIRS)) {
      await failJob(
        jobId,
        "REPAIRS_EXHAUSTED",
        "Trusted verification failed and all opted-in repairs were used.",
      );
      return;
    }
    if (!nonEmptyString(job.sessionId)) {
      await failJob(
        jobId,
        "SESSION_UNKNOWN",
        "Trusted verification failed but no existing session is known; refusing to repair.",
      );
      return;
    }
    if (job.lastRun?.ok !== true || job.lastRun?.reportReceived === false) {
      await failJob(
        jobId,
        "UNCERTAIN_RUN_STATE",
        "Trusted verification failed but the run state is not safe for a same-session repair.",
      );
      return;
    }
    if (remainingMs(job) <= 0) {
      await failJob(
        jobId,
        "BUDGET_EXHAUSTED",
        "Trusted verification failed and no supervised time budget remains for a repair.",
      );
      return;
    }

    const sessionId = job.sessionId;
    const nextTask = repairTask(job);
    const prepared = await update(jobId, (current) => {
      if (isCancelled(current)) return SKIP;
      current.state = "queued";
      current.ok = null;
      current.waiting = null;
      current.error = null;
      current.checkpoint = buildCheckpoint(current, {
        safe: true,
        recoverable: false,
        stopReason: null,
      });
    });
    if (prepared.skipped || !assertNotCancelled(jobId)) return;

    await attemptPhase(jobId, {
      kind: "repair",
      task: nextTask,
      sessionId,
    });
  }

  async function verifyPhase(jobId) {
    const initial = jobs.get(jobId);
    if (!initial || isCancelled(initial)) return;
    if (!initial.request.verification) {
      await succeed(jobId, "completed");
      return;
    }
    if (remainingMs(initial) <= 0) {
      await failJob(
        jobId,
        "BUDGET_EXHAUSTED",
        "No supervised time budget remains for verification.",
      );
      return;
    }

    const prepared = await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      job.state = "verifying";
      job.ok = null;
      job.waiting = null;
      job.error = null;
      job.checkpoint = buildCheckpoint(job, {
        safe: true,
        recoverable: false,
        stopReason: null,
      });
    });
    if (prepared.skipped) return;

    const current = jobs.get(jobId);
    if (!current || isCancelled(current)) return;
    ensureRuntime(jobId).attemptToken += 1;
    const outcome = await invokeWithBudget(
      jobId,
      (signal) =>
        verify({
          verification: cloneJson(current.request.verification),
          cwd: current.request.cwd,
          timeoutSec: remainingSeconds(current),
          signal,
        }),
      "verify",
    );
    if (outcome.kind === "cancelled") {
      await settleCancellationOutcome(jobId, outcome);
      return;
    }
    if (!assertNotCancelled(jobId)) return;
    if (outcome.kind === "budget") {
      await failJob(
        jobId,
        "BUDGET_EXHAUSTED",
        "No supervised time budget remains for verification.",
      );
      return;
    }
    if (outcome.kind === "timeout") {
      if (outcome.cleanupConfirmed !== true) {
        await quarantineJob(
          jobId,
          "timeout-cleanup-unconfirmed",
          "Verification timed out and did not confirm process cleanup; the job is quarantined.",
        );
        return;
      }
      await failJob(
        jobId,
        "BUDGET_EXHAUSTED",
        "The supervised budget expired during verification; no automatic replay was attempted.",
      );
      return;
    }
    if (outcome.kind === "error") {
      const message = safeMessage(outcome.error, MAX_SUMMARY_CHARS);
      await update(jobId, (job) => {
        if (isCancelled(job)) return SKIP;
        job.verification = {
          ok: false,
          exitCode: null,
          summary: message,
          definite: false,
          at: timestamp(clock()),
        };
        const recoverable =
          Boolean(job.sessionId && job.lastRun?.ok === true) && remainingMs(job) > 0;
        job.state = "waiting";
        job.ok = null;
        job.waiting = {
          reason: "verification-uncertain",
          recoverable,
          since: clock(),
          detail: "Verification did not produce a definite result.",
        };
        job.error = {
          code: safeReason(outcome.error?.code ? String(outcome.error.code) : "VERIFY_ERROR"),
          message,
        };
        job.checkpoint = buildCheckpoint(job, {
          safe: true,
          recoverable,
          stopReason: "verification-uncertain",
        });
      });
      return;
    }

    if (isPlainObject(outcome.value) && outcome.value.cleanupConfirmed === false) {
      // Unconfirmed verification cleanup blocks any success or repair path.
      await quarantineJob(
        jobId,
        "verify-cleanup-unconfirmed",
        "Verification returned cleanupConfirmed:false; the job is quarantined with no repair.",
      );
      return;
    }

    const verdict = classifyVerification(outcome.value, timestamp(clock()));
    const applied = await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      job.verification = verdict.verification;
      job.checkpoint = buildCheckpoint(job, {
        safe: true,
        recoverable: false,
        stopReason: "verification",
      });
    });
    if (applied.skipped || !assertNotCancelled(jobId)) return;

    if (verdict.kind === "success") {
      await succeed(jobId, "verified");
      return;
    }
    if (verdict.kind === "failure") {
      await maybeRepair(jobId);
      return;
    }

    await update(jobId, (job) => {
      if (isCancelled(job)) return SKIP;
      const recoverable =
        Boolean(job.sessionId && job.lastRun?.ok === true) && remainingMs(job) > 0;
      job.state = "waiting";
      job.ok = null;
      job.waiting = {
        reason: "verification-uncertain",
        recoverable,
        since: clock(),
        detail: "Verification did not produce a definite result.",
      };
      job.error = { code: safeReason(verdict.code), message: safeMessage(verdict.message) };
      job.checkpoint = buildCheckpoint(job, {
        safe: true,
        recoverable,
        stopReason: "verification-uncertain",
      });
    });
  }

  async function drive(jobId, plan) {
    const rt = ensureRuntime(jobId);
    if (rt.busy) return;
    const job = jobs.get(jobId);
    if (!job || isCancelled(job)) return;
    rt.busy = true;
    try {
      if (plan.kind === "verify") {
        await verifyPhase(jobId);
      } else {
        await attemptPhase(jobId, plan);
      }
    } catch (error) {
      await settleStop(jobId, "uncertain", {
        cleanupConfirmed: false,
        code: error?.code ? String(error.code) : "SUPERVISOR_ERROR",
        message: safeMessage(error, MAX_SUMMARY_CHARS),
      });
    } finally {
      rt.busy = false;
    }
  }

  function schedule(jobId, plan) {
    queueMicrotask(() => {
      drive(jobId, plan).catch(() => {
        // drive() catches its own failures; this is a final guard.
      });
    });
  }

  function defaultResumeAction(job) {
    if (
      job.waiting?.reason === "verification-uncertain" ||
      job.waiting?.reason === REVIEW_WAITING_REASON
    ) {
      return "verify";
    }
    return "restart";
  }

  function normalizeDecision(job, decision) {
    if (decision === undefined || decision === null) {
      return { action: defaultResumeAction(job) };
    }
    if (typeof decision === "string") return { action: decision };
    if (!isPlainObject(decision) || typeof decision.action !== "string") return null;
    return {
      action: decision.action,
      task: typeof decision.task === "string" ? decision.task : undefined,
      sessionId: nonEmptyString(decision.sessionId) ? decision.sessionId : undefined,
    };
  }

  function evaluateResume(job, decision) {
    const rt = ensureRuntime(job.jobId);
    if (job.state === QUARANTINED_STATE || job.quarantine) {
      return { accepted: false, reason: "quarantined" };
    }
    if (rt.busy || ACTIVE_STATES.has(job.state)) {
      return { accepted: false, reason: "busy" };
    }
    if (!WAITING_STATES.has(job.state)) {
      return { accepted: false, reason: "not-waiting" };
    }
    if (job.checkpoint?.safe === false || job.checkpoint?.recoverable !== true) {
      return { accepted: false, reason: "not-recoverable" };
    }
    if (remainingMs(job) <= 0) {
      return { accepted: false, reason: "budget-exhausted" };
    }

    const normalized = normalizeDecision(job, decision);
    if (!normalized) return { accepted: false, reason: "invalid-decision" };
    if (normalized.sessionId !== undefined && normalized.sessionId !== job.sessionId) {
      return { accepted: false, reason: "session-override" };
    }
    let action = normalized.action;
    if (action === "resume") action = "continue";
    if (action === "retry") action = "verify";

    if (action === "cancel") {
      return { accepted: true, action: "cancel", plan: null };
    }
    if (action === "verify") {
      if (!job.request.verification) return { accepted: false, reason: "no-verification" };
      if (job.lastRun?.ok !== true) return { accepted: false, reason: "last-run-not-successful" };
      return { accepted: true, action: "verify", plan: { kind: "verify" } };
    }
    if (action === "restart") {
      return {
        accepted: true,
        action: "restart",
        plan: {
          kind: "attempt",
          task: normalized.task || job.request.task,
          sessionId: undefined,
          resetSession: true,
        },
      };
    }
    if (action === "continue") {
      if (!nonEmptyString(normalized.task)) {
        return { accepted: false, reason: "continue-requires-task" };
      }
      if (!nonEmptyString(job.sessionId)) {
        return { accepted: false, reason: "session-unknown" };
      }
      return {
        accepted: true,
        action: "continue",
        plan: {
          kind: "continue",
          task: normalized.task,
          sessionId: job.sessionId,
          resetSession: false,
        },
      };
    }
    return { accepted: false, reason: "unsupported-decision" };
  }

  async function start(request) {
    assertOpen();
    const normalized = normalizeRequest(request);
    const fingerprint = requestFingerprint(normalized);
    const workspace = canonicalWorkspace(normalized.cwd);

    // Quiet duplicate suppression for the same active/waiting request.
    for (const job of jobs.values()) {
      if (
        job.fingerprint === fingerprint &&
        !TERMINAL_STATES.has(job.state) &&
        job.state !== QUARANTINED_STATE
      ) {
        return job.jobId;
      }
    }

    // A job keeps its canonical workspace scope until the runner/verifier has
    // confirmed cleanup. Never start an overlapping scope, including nested
    // working directories and quarantined scopes.
    const conflict = workspaceConflict(workspace);
    if (conflict) throw workspaceBusyError(conflict);

    const at = clock();
    const totalMs = Math.max(1, Math.round(normalized.timeoutSec * 1000));
    const job = {
      schema: SUPERVISED_RUN_SCHEMA,
      jobId: randomJobId(),
      fingerprint,
      workspace,
      state: "queued",
      ok: null,
      createdAt: at,
      updatedAt: at,
      request: normalized,
      attempts: 0,
      repairs: 0,
      sessionId: null,
      runIds: [],
      currentRun: null,
      lastRun: null,
      reviewPaused: false,
      verification: null,
      cleanupConfirmed: null,
      quarantine: null,
      checkpoint: {
        sessionId: null,
        runId: null,
        runDir: null,
        lastKnownRunIds: [],
        attempts: 0,
        repairs: 0,
        safe: true,
        recoverable: false,
        stopReason: null,
        verification: null,
        capturedAt: at,
      },
      waiting: null,
      error: null,
      cancelRequested: false,
      budget: {
        totalMs,
        startedAt: at,
        consumedMs: 0,
      },
    };

    jobs.set(job.jobId, job);
    ensureRuntime(job.jobId);
    try {
      persistJob(job);
    } catch (error) {
      jobs.delete(job.jobId);
      runtime.delete(job.jobId);
      throw error;
    }
    schedule(job.jobId, { kind: "attempt" });
    return job.jobId;
  }

  function status(jobId) {
    const job = jobs.get(jobId);
    if (!job) {
      const error = new Error(`Unknown supervised job: ${String(jobId)}`);
      error.code = "ENOENT";
      throw error;
    }
    return snapshot(job);
  }

  /**
   * Synchronous batch-safety probe for integrations: true when this owner has
   * any active job, any pending stop, or any quarantined job (including jobs
   * loaded from disk). The MCP layer uses this to prevent mixed-mode batches.
   */
  function hasActiveOrQuarantined() {
    for (const job of jobs.values()) {
      if (job.state === QUARANTINED_STATE) return true;
      if (ACTIVE_STATES.has(job.state)) return true;
      if (job.cancelRequested === true && !TERMINAL_STATES.has(job.state)) return true;
      const rt = runtime.get(job.jobId);
      if (rt && (rt.invocation || rt.orphan)) return true;
    }
    return false;
  }

  async function cancel(jobId) {
    assertOpen();
    const job = jobs.get(jobId);
    if (!job) {
      const error = new Error(`Unknown supervised job: ${String(jobId)}`);
      error.code = "ENOENT";
      throw error;
    }
    const result = await update(jobId, (current) => {
      if (TERMINAL_STATES.has(current.state) || current.state === QUARANTINED_STATE) {
        return noPersist(null);
      }
      const rt = ensureRuntime(jobId);
      if (!rt.invocation && !rt.orphan) {
        // No dependency is in flight, so there is no cleanup to wait for.
        finalizeCancelled(current);
        return { final: true };
      }
      // Keep the job non-terminal and its workspace scope held until the
      // runner/verifier settles and confirms cleanup.
      current.cancelRequested = true;
      current.state = CANCELLING_STATE;
      current.ok = null;
      current.waiting = null;
      current.cleanupConfirmed = false;
      current.error = { code: "CANCEL_REQUESTED", message: "Cancellation requested by the caller." };
      current.checkpoint = buildCheckpoint(current, {
        safe: false,
        recoverable: false,
        stopReason: "cancel-requested",
      });
      return { final: false };
    });
    if (result.skipped || result.value?.final) return snapshot(jobs.get(jobId));

    const rt = ensureRuntime(jobId);
    try {
      rt.controller?.abort(
        Object.assign(new Error("Supervised job cancelled."), { code: "CANCELLED" }),
      );
    } catch {
      // Abort is best-effort; the durable cancel request is authoritative.
    }
    rt.cancelWait?.();

    // Bound the caller's wait. The dependency promise is still observed and
    // referenced; if it cannot confirm cleanup we quarantine rather than
    // pretending cancellation completed.
    const pending = rt.invocation;
    const pendingKind = rt.invocationKind;
    const pendingToken = rt.invocationToken;
    let cleanupConfirmed;
    if (pending) {
      const settled = await settleWithin(pending, cleanupWait);
      // Only the runner may claim run identity; never the verifier.
      if (pendingKind === "run") {
        await captureSettledRun(jobId, settled.value, pendingToken);
      }
      cleanupConfirmed = settledCleanup(settled);
    } else {
      cleanupConfirmed = rt.lastCleanupConfirmed;
    }
    if (cleanupConfirmed === true) {
      await markCancelled(jobId);
    } else {
      await quarantineJob(
        jobId,
        "cancel-cleanup-unconfirmed",
        "Cancellation was requested, but the runner or verifier did not confirm cleanup in time.",
      );
    }
    return snapshot(jobs.get(jobId));
  }

  async function resume(jobId, decision) {
    assertOpen();
    const existing = jobs.get(jobId);
    if (!existing) {
      const error = new Error(`Unknown supervised job: ${String(jobId)}`);
      error.code = "ENOENT";
      throw error;
    }

    const result = await update(jobId, (job) => {
      const check = evaluateResume(job, decision);
      if (!check.accepted) return noPersist(check);

      if (check.action === "cancel") {
        finalizeCancelled(job);
        return check;
      }

      job.cancelRequested = false;
      job.state = "queued";
      job.ok = null;
      job.waiting = null;
      job.error = null;
      if (check.action === "restart") {
        job.sessionId = null;
        job.verification = null;
      }
      if (check.action === "continue") {
        job.sessionId = check.plan.sessionId;
        job.verification = null;
      }
      job.checkpoint = buildCheckpoint(job, {
        safe: true,
        recoverable: false,
        stopReason: null,
      });
      return check;
    });

    if (result.skipped) {
      return snapshot(jobs.get(jobId), {
        resume: { accepted: false, reason: result.value?.reason || "not-recoverable" },
      });
    }

    if (result.value?.plan) schedule(jobId, result.value.plan);
    return snapshot(jobs.get(jobId), {
      resume: { accepted: true, reason: null, action: result.value?.action || null },
    });
  }

  function loadJobs() {
    let entries;
    try {
      entries = readdirSync(storeDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = path.join(storeDir, entry.name);
      let raw;
      try {
        raw = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      if (!isPlainObject(raw) || raw.schema !== SUPERVISED_RUN_SCHEMA) continue;
      if (!nonEmptyString(raw.jobId) || entry.name !== `${raw.jobId}.json`) continue;
      if (!isPlainObject(raw.request) || !nonEmptyString(raw.request.task)) continue;
      if (!nonEmptyString(raw.request.cwd)) continue;

      const at = clock();
      const timeoutSec =
        Number.isFinite(raw.request.timeoutSec) && raw.request.timeoutSec > 0
          ? raw.request.timeoutSec
          : DEFAULT_TIMEOUT_SEC;
      const budget = isPlainObject(raw.budget)
        ? {
            totalMs:
              Number.isFinite(raw.budget.totalMs) && raw.budget.totalMs > 0
                ? raw.budget.totalMs
                : Math.max(1, Math.round(timeoutSec * 1000)),
            startedAt:
              Number.isFinite(raw.budget.startedAt) ? raw.budget.startedAt : at,
            consumedMs:
              Number.isFinite(raw.budget.consumedMs) && raw.budget.consumedMs >= 0
                ? raw.budget.consumedMs
                : 0,
          }
        : {
            totalMs: Math.max(1, Math.round(timeoutSec * 1000)),
            startedAt: at,
            consumedMs: 0,
          };
      const state = typeof raw.state === "string" ? raw.state : "interrupted";
      let fingerprint = typeof raw.fingerprint === "string" ? raw.fingerprint : null;
      if (!fingerprint) {
        try {
          fingerprint = requestFingerprint(normalizeRequest(raw.request));
        } catch {
          fingerprint = createHash("sha256")
            .update(JSON.stringify({ jobId: raw.jobId, cwd: raw.request.cwd ?? null }), "utf8")
            .digest("hex");
        }
      }
      const job = {
        schema: SUPERVISED_RUN_SCHEMA,
        jobId: raw.jobId,
        fingerprint,
        workspace: nonEmptyString(raw.workspace)
          ? raw.workspace
          : canonicalWorkspace(raw.request.cwd),
        state,
        ok: typeof raw.ok === "boolean" ? raw.ok : null,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : at,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : at,
        request: {
          task: raw.request.task,
          cwd: nonEmptyString(raw.request.cwd) ? raw.request.cwd : "",
          permission: PERMISSIONS.has(raw.request.permission)
            ? raw.request.permission
            : "workspace-write",
          timeoutSec,
          maxRepairs:
            Number.isInteger(raw.request.maxRepairs) &&
            raw.request.maxRepairs >= 0 &&
            raw.request.maxRepairs <= MAX_REPAIRS
              ? raw.request.maxRepairs
              : 0,
          pauseBeforeVerify: raw.request.pauseBeforeVerify === true,
          ptc: raw.request.ptc === true,
          verification: isPlainObject(raw.request.verification)
            ? cloneJson(raw.request.verification)
            : null,
        },
        attempts:
          Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
        repairs:
          Number.isInteger(raw.repairs) && raw.repairs >= 0 ? raw.repairs : 0,
        sessionId: nonEmptyString(raw.sessionId) ? raw.sessionId : null,
        runIds: Array.isArray(raw.runIds)
          ? raw.runIds.filter(nonEmptyString).slice(-MAX_TIMED_ENTRIES)
          : [],
        currentRun: safeRunIdentity(raw.currentRun),
        lastRun: isPlainObject(raw.lastRun) ? cloneJson(raw.lastRun) : null,
        reviewPaused: raw.reviewPaused === true,
        verification: isPlainObject(raw.verification) ? cloneJson(raw.verification) : null,
        checkpoint: isPlainObject(raw.checkpoint) ? cloneJson(raw.checkpoint) : null,
        waiting: isPlainObject(raw.waiting) ? cloneJson(raw.waiting) : null,
        quarantine: isPlainObject(raw.quarantine) ? cloneJson(raw.quarantine) : null,
        error: isPlainObject(raw.error) ? cloneJson(raw.error) : null,
        cancelRequested: raw.cancelRequested === true,
        cleanupConfirmed:
          typeof raw.cleanupConfirmed === "boolean" ? raw.cleanupConfirmed : null,
        budget,
      };

      jobs.set(job.jobId, job);
      ensureRuntime(job.jobId);

      if (job.state === QUARANTINED_STATE) {
        // A quarantined job never becomes safely resumable on load.
        job.cancelRequested = true;
        job.cleanupConfirmed = false;
        job.quarantine = job.quarantine || {
          reason: "abandoned-active",
          cleanupConfirmed: false,
          since: at,
          detail: "The previous supervisor did not confirm cleanup.",
        };
        job.checkpoint = buildCheckpoint(job, {
          safe: false,
          recoverable: false,
          stopReason: job.quarantine.reason || "abandoned-active",
        });
        job.updatedAt = clock();
        persistJob(job);
        continue;
      }

      const abandoned =
        ABANDONED_STATES.has(job.state) ||
        (!WAITING_STATES.has(job.state) && !TERMINAL_STATES.has(job.state)) ||
        (job.cancelRequested === true && !TERMINAL_STATES.has(job.state));
      if (abandoned) {
        applyQuarantine(
          job,
          "abandoned-active",
          "The supervisor restarted while this job was active; cleanup is unconfirmed, so the workspace scope stays quarantined.",
        );
        job.updatedAt = clock();
        persistJob(job);
      } else if (job.state === "cancelled" && job.cleanupConfirmed !== true) {
        // Older documents marked cancellation terminal before cleanup was
        // confirmed. Treat that legacy state as an unconfirmed stop.
        applyQuarantine(
          job,
          "legacy-cancel-cleanup-unconfirmed",
          "This cancelled job was persisted without a cleanup confirmation and cannot be resumed safely.",
        );
        job.updatedAt = clock();
        persistJob(job);
      }
    }
  }

  async function close() {
    if (closed) return;
    closed = true;

    const pending = [];
    for (const [jobId, rt] of runtime) {
      if (rt.budgetTimer) {
        clearTimeout(rt.budgetTimer);
        rt.budgetTimer = null;
      }
      try {
        rt.controller?.abort(
          Object.assign(new Error("Supervisor closed."), { code: "SUPERVISOR_CLOSED" }),
        );
      } catch {
        // Best-effort; the owned lock is released below only after the wait.
      }
      rt.cancelWait?.();
      const invocation = rt.invocation;
      if (invocation) {
        pending.push({
          jobId,
          invocation,
          kind: rt.invocationKind,
          token: rt.invocationToken,
          settled: settleWithin(invocation, cleanupWait),
        });
      }
    }

    const cleanupByJob = new Map();
    for (const item of pending) {
      const outcome = await item.settled;
      if (item.kind === "run") {
        await captureSettledRun(item.jobId, outcome.value, item.token);
      }
      const rt = runtime.get(item.jobId);
      // Trust only the exact invocation that was current when close started.
      // A newer invocation or missing current identity means this result is
      // stale and cannot confirm cleanup for the active job.
      if (rt && rt.invocation && rt.invocation !== item.invocation) {
        cleanupByJob.set(item.jobId, null);
      } else {
        cleanupByJob.set(item.jobId, settledCleanup(outcome));
      }
    }

    for (const job of jobs.values()) {
      if (!ACTIVE_STATES.has(job.state)) continue;
      const cleanupConfirmed = cleanupByJob.get(job.jobId) === true;
      if (cleanupConfirmed) {
        await markCancelled(job.jobId);
      } else {
        await quarantineJob(
          job.jobId,
          "owner-closed",
          "The supervisor closed while this job was active and the current dependency did not confirm cleanup.",
        );
      }
    }

    releaseOwnership();
  }

  try {
    loadJobs();
  } catch (error) {
    releaseOwnership();
    throw error;
  }

  return { start, status, cancel, resume, close, hasActiveOrQuarantined };
}
