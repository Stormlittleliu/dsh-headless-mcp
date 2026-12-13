import { realpathSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Stage 2B batch composition.
 *
 * This module is deliberately internal and transport-free: it owns batch
 * validation, root/scope checks, bounded concurrency, cancellation, deadlines
 * and input-ordered receipts. The actual executor is injected by the caller.
 */

export const MAX_BATCH_ITEMS = 8;
export const MAX_PARALLEL = 4;
export const DEFAULT_MAX_PARALLEL = 2;
export const BATCH_PERMISSIONS = Object.freeze([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const MAX_TIMER_MS = 2_147_483_647;
const QUEUE_TIMEOUT_CODE = "BATCH_QUEUE_TIMEOUT";
const CLEANUP_UNCONFIRMED_CODE = "BATCH_CLEANUP_UNCONFIRMED";

/** How long an aborted item may take to confirm cleanup before it is quarantined. */
export const CLEANUP_GRACE_MS = 250;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function zeroUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

function abortError(reason) {
  const error = new Error("The batch operation was aborted.");
  error.name = "AbortError";
  if (reason !== undefined) error.cause = reason;
  return error;
}

function queueTimeoutError(message) {
  const error = new Error(message);
  error.name = "BatchQueueTimeoutError";
  error.code = QUEUE_TIMEOUT_CODE;
  return error;
}

function cleanupUncertainError() {
  const error = new Error(
    `Executor cleanup was not confirmed within ${CLEANUP_GRACE_MS}ms; ` +
      "the scheduler slot and canonical cwd claim are quarantined.",
  );
  error.name = "BatchCleanupUnconfirmedError";
  error.code = CLEANUP_UNCONFIRMED_CODE;
  return error;
}

function invalid(message, details = []) {
  const error = new Error(`Invalid batch: ${[message, ...details].filter(Boolean).join("; ")}`);
  error.code = "BATCH_INVALID";
  if (details.length) error.details = details;
  return error;
}

/** Windows drive-relative (`C:foo`), rooted (`\foo`) and device paths are not batch roots. */
function isFullyQualifiedPath(value) {
  if (process.platform === "win32") {
    if (/^\\\\\.\\/.test(value)) return false; // \\.\ device namespace
    if (/^[A-Za-z]:[\\/]/.test(value)) return true; // C:\repo or C:/repo
    if (/^\\\\\?\\[A-Za-z]:[\\/]/i.test(value)) return true; // \\?\C:\repo
    if (/^\\\\\?\\UNC\\[^\\/]+[\\/][^\\/]+/i.test(value)) return true; // \\?\UNC\server\share
    if (/^[\\/]{2}[^\\/?]+[\\/][^\\/]+/.test(value)) return true; // \\server\share
    return false;
  }
  return path.isAbsolute(value);
}

function stripExtendedPrefix(value) {
  if (process.platform !== "win32") return value;
  let output = value.replace(/^\\\\\?\\UNC\\/i, "\\\\");
  output = output.replace(/^\\\\\?\\/, "");
  return output;
}

/**
 * Canonical comparison key. Windows paths are case-insensitive, may use either
 * separator, may carry an extended-length prefix, and realpath() can return
 * mixed case; all of those aliases must compare as one root here.
 */
function canonicalKey(value) {
  if (process.platform === "win32") {
    let output = stripExtendedPrefix(value);
    output = path.win32.normalize(output).replace(/\//g, "\\");
    output = output.replace(/\\+$/, "");
    return output.toLowerCase();
  }
  return path.normalize(value).replace(/\/+$/, "");
}

function overlaps(left, right) {
  const a = canonicalKey(left);
  const b = canonicalKey(right);
  if (a === b) return true;
  if (!a || !b) return true; // one of them is a filesystem root
  return a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
}

function canonicalRoot(raw, index) {
  const label = `items[${index}].cwd`;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${label} must be a non-empty absolute path`);
  }
  if (raw.includes("\0")) throw new Error(`${label} must not contain NUL bytes`);
  if (!isFullyQualifiedPath(raw)) {
    throw new Error(`${label} must be a fully-qualified absolute path (drive or UNC), got ${JSON.stringify(raw)}`);
  }
  const absolute = path.resolve(raw);
  let resolved;
  try {
    resolved = realpathSync.native(absolute);
  } catch (error) {
    throw new Error(`${label} does not exist or is not accessible: ${raw} (${error.code || error.message})`);
  }
  let stats;
  try {
    stats = statSync(resolved);
  } catch (error) {
    throw new Error(`${label} is not accessible: ${raw} (${error.code || error.message})`);
  }
  if (!stats.isDirectory()) throw new Error(`${label} must be a directory: ${raw}`);
  return resolved;
}

function normalizeDeadline(value) {
  if (value === undefined || value === null) return null;
  const millis =
    value instanceof Date
      ? value.getTime()
      : typeof value === "number"
        ? value
        : typeof value === "string"
          ? Date.parse(value)
          : Number.NaN;
  if (!Number.isFinite(millis)) {
    throw new TypeError("deadlineAt must be a Date, an epoch-millisecond number, or an ISO date string");
  }
  return millis;
}

function normalizeMaxParallel(value) {
  if (value === undefined) return DEFAULT_MAX_PARALLEL;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PARALLEL) {
    throw new RangeError(`maxParallel must be an integer from 1 to ${MAX_PARALLEL}, got ${String(value)}`);
  }
  return value;
}

/**
 * Validate every item, canonicalize every root, reject duplicate ids and
 * overlapping writable scopes. Nothing is scheduled until this returns.
 */
function validateBatch(items) {
  if (!Array.isArray(items)) throw invalid("items must be an array");
  if (items.length > MAX_BATCH_ITEMS) {
    throw invalid(`at most ${MAX_BATCH_ITEMS} items are allowed, got ${items.length}`);
  }

  const errors = [];
  const normalized = [];
  const ids = new Set();

  items.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      errors.push(`items[${index}] must be an object`);
      return;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) errors.push(`items[${index}].id must be a non-empty string`);
    else if (ids.has(id)) errors.push(`items[${index}].id duplicates an earlier id: ${JSON.stringify(id)}`);
    if (id) ids.add(id);

    if (typeof raw.task !== "string" || !raw.task.trim()) {
      errors.push(`items[${index}].task must be a non-empty string`);
    }
    if (!BATCH_PERMISSIONS.includes(raw.permission)) {
      errors.push(
        `items[${index}].permission must be one of ${BATCH_PERMISSIONS.join(", ")}, got ${JSON.stringify(raw.permission)}`,
      );
    }
    if (typeof raw.timeoutSec !== "number" || !Number.isFinite(raw.timeoutSec) || raw.timeoutSec <= 0) {
      errors.push(`items[${index}].timeoutSec must be a positive finite number`);
    }

    let cwd = null;
    try {
      cwd = canonicalRoot(raw.cwd, index);
    } catch (error) {
      errors.push(error.message);
    }

    normalized.push({
      index,
      id,
      task: raw.task,
      cwd,
      permission: raw.permission,
      timeoutSec: raw.timeoutSec,
    });
  });

  const validRoots = normalized.filter((item) => typeof item.cwd === "string");
  for (let leftIndex = 0; leftIndex < validRoots.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < validRoots.length; rightIndex += 1) {
      const left = validRoots[leftIndex];
      const right = validRoots[rightIndex];
      if (!overlaps(left.cwd, right.cwd)) continue;
      // Two read-only scopes may share a root. Any writable scope must be
      // disjoint from every other item (read-only or writable).
      if (left.permission === "read-only" && right.permission === "read-only") continue;
      errors.push(
        `items[${left.index}].cwd and items[${right.index}].cwd overlap ` +
          `(${JSON.stringify(left.cwd)} / ${JSON.stringify(right.cwd)}); ` +
          "parallel writable scopes must be independent, or both must be read-only",
      );
    }
  }

  if (errors.length) throw invalid(errors[0], errors.slice(1));
  return normalized;
}

/** A scheduler-local limiter. All run() calls on this scheduler share it. */
class Limiter {
  constructor(maxParallel) {
    this.maxParallel = maxParallel;
    this.active = 0;
    this.quarantined = 0;
    this.waiters = [];
  }

  acquire(signal, deadlineAt = null) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError(signal.reason));
        return;
      }
      if (this.active < this.maxParallel && this.waiters.length === 0) {
        this.active += 1;
        resolve(this.makeLease());
        return;
      }
      if (this.quarantined >= this.maxParallel) {
        reject(queueTimeoutError("No scheduler slot can become available: all slots are quarantined."));
        return;
      }
      if (deadlineAt !== null && deadlineAt <= Date.now()) {
        reject(queueTimeoutError("The item exceeded its queue deadline before a scheduler slot was available."));
        return;
      }

      const waiter = {
        signal,
        resolve,
        reject,
        onAbort: null,
        onDeadline: null,
        settled: false,
        timer: null,
        deadlineAt,
      };
      const settle = () => {
        if (waiter.settled) return false;
        waiter.settled = true;
        if (waiter.timer) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
        return true;
      };
      waiter.finish = settle;
      const remove = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      waiter.onAbort = () => {
        if (!settle()) return;
        remove();
        reject(abortError(signal.reason));
      };
      waiter.onDeadline = () => {
        if (!settle()) return;
        remove();
        reject(queueTimeoutError("The item exceeded its queue deadline before a scheduler slot was available."));
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      // Close the check/listener race without waiting for another abort tick.
      if (signal.aborted) {
        waiter.onAbort();
        return;
      }
      if (deadlineAt !== null) {
        const delay = deadlineAt - Date.now();
        if (delay <= 0) {
          waiter.onDeadline();
          return;
        }
        waiter.timer = setTimeout(waiter.onDeadline, Math.min(delay, MAX_TIMER_MS));
      }
      this.waiters.push(waiter);
    });
  }

  makeLease() {
    const limiter = this;
    let done = false;
    let quarantined = false;
    return {
      release() {
        if (done) return;
        done = true;
        if (quarantined) limiter.quarantined -= 1;
        limiter.active -= 1;
        limiter.drain();
      },
      quarantine() {
        if (done || quarantined) return;
        quarantined = true;
        limiter.quarantined += 1;
        limiter.rejectUnrunnableWaiters();
      },
    };
  }

  drain() {
    if (this.quarantined >= this.maxParallel) {
      this.rejectUnrunnableWaiters();
      return;
    }
    while (this.active < this.maxParallel && this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter.settled) continue;
      if (!waiter.finish()) continue;
      if (waiter.signal.aborted) {
        waiter.reject(abortError(waiter.signal.reason));
        continue;
      }
      if (waiter.deadlineAt !== null && waiter.deadlineAt <= Date.now()) {
        waiter.reject(queueTimeoutError("The item exceeded its queue deadline before a scheduler slot was available."));
        continue;
      }
      this.active += 1;
      waiter.resolve(this.makeLease());
    }
  }

  rejectUnrunnableWaiters() {
    if (this.quarantined < this.maxParallel) return;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter.settled) continue;
      if (!waiter.finish()) continue;
      if (waiter.signal.aborted) {
        waiter.reject(abortError(waiter.signal.reason));
      } else {
        waiter.reject(queueTimeoutError("No scheduler slot can become available: all slots are quarantined."));
      }
    }
  }
}

/**
 * Scheduler-wide canonical cwd claims. A claim is reserved before an item can
 * launch and is released only after its executor cleanup is confirmed. Claims
 * therefore prevent two overlapping run() calls from entering the same writable
 * scope, including after one run has already timed out or been cancelled.
 */
class ScopeClaims {
  constructor() {
    this.byKey = new Map();
  }

  *all() {
    for (const group of this.byKey.values()) {
      for (const claim of group) yield claim;
    }
  }

  assertAvailable(items) {
    const errors = [];
    for (const item of items) {
      for (const claim of this.all()) {
        if (!overlaps(claim.cwd, item.cwd)) continue;
        if (claim.permission === "read-only" && item.permission === "read-only") continue;
        errors.push(
          `items[${item.index}].cwd overlaps an in-flight scope ` +
            `(${JSON.stringify(item.cwd)} / ${JSON.stringify(claim.cwd)}, id ${JSON.stringify(claim.id)}); ` +
            "simultaneous writable scopes must be independent, or both must be read-only",
        );
      }
    }
    if (errors.length) throw invalid(errors[0], errors.slice(1));
  }

  reserve(item) {
    const key = canonicalKey(item.cwd);
    let group = this.byKey.get(key);
    if (!group) {
      group = new Set();
      this.byKey.set(key, group);
    }
    const claim = { cwd: item.cwd, permission: item.permission, id: item.id, active: true };
    group.add(claim);
    return () => {
      if (!claim.active) return;
      claim.active = false;
      group.delete(claim);
      if (group.size === 0) this.byKey.delete(key);
    };
  }
}

function usageFrom(result) {
  return isPlainObject(result?.usage) ? { ...result.usage } : zeroUsage();
}

function statusFrom(result) {
  if (typeof result?.status === "string" && result.status.trim()) return result.status;
  if (result?.timedOut === true) return "timeout";
  if (result?.ok === false) return "error";
  return "ok";
}

function okFrom(result, status) {
  if (typeof result?.ok === "boolean") return result.ok;
  if (result?.timedOut === true) return false;
  return !["error", "failed", "timeout", "cancelled", "aborted"].includes(status);
}

function makeReceipt({
  item,
  status,
  ok,
  runId,
  usage,
  startedAt,
  finishedAt,
  queuedAt,
  result,
  error,
  cleanupConfirmed = true,
  quarantined = false,
}) {
  const queueTimeMs = Math.max(0, (startedAt ?? finishedAt) - queuedAt);
  return {
    id: item.id,
    status,
    ok,
    runId: runId ?? null,
    usage: usage ?? zeroUsage(),
    queueTimeMs,
    queuedAt,
    startedAt: startedAt ?? null,
    finishedAt,
    wallTimeMs: startedAt === null || startedAt === undefined ? 0 : Math.max(0, finishedAt - startedAt),
    timedOut: status === "timeout" || result?.timedOut === true,
    cancelled: status === "cancelled" || status === "aborted",
    cleanupConfirmed,
    quarantined,
    error: error ?? null,
    // Never echo the raw executor payload: it can contain prompts, tool
    // traffic, or other model-facing content. Scalar metadata is copied above.
    result: null,
  };
}

function terminalReceipt(item, status, queuedAt, finishedAt, error = null) {
  return makeReceipt({
    item,
    status,
    ok: false,
    runId: null,
    usage: zeroUsage(),
    startedAt: null,
    finishedAt,
    queuedAt,
    result: null,
    error,
  });
}

/** Wait at most `timeoutMs` for an executor promise, observing both outcomes. */
function waitForSettlement(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(value);
    };
    timer = setTimeout(() => finish({ settled: false }), timeoutMs);
    promise.then(
      (result) => finish({ settled: true, kind: "result", result }),
      (error) => finish({ settled: true, kind: "error", error }),
    );
  });
}

export function createBatchScheduler({ execute, maxParallel = DEFAULT_MAX_PARALLEL } = {}) {
  if (typeof execute !== "function") throw new TypeError("execute must be a function");
  const parallel = normalizeMaxParallel(maxParallel);
  const limiter = new Limiter(parallel);
  const claims = new ScopeClaims();

  async function executeItem(item, { deadlineAt, state, lease, releaseClaim }) {
    const startedAt = Date.now();
    const controller = new AbortController();
    let abortKind = null;
    let timer = null;
    let detachBatch = null;
    let detachMonitor = null;
    let pending = null;
    let pendingSettled = false;
    let pendingOutcome = null;
    let cleanupState = "unstarted"; // unstarted | confirmed | quarantined

    const abortItem = (kind, reason) => {
      if (abortKind !== null) return;
      abortKind = kind;
      controller.abort(reason);
    };

    const releaseConfirmed = () => {
      if (cleanupState !== "unstarted") return;
      cleanupState = "confirmed";
      releaseClaim();
      lease.release();
    };

    const quarantine = ({ releaseOnSettlement = false } = {}) => {
      if (cleanupState !== "unstarted") return;
      cleanupState = "quarantined";
      lease.quarantine();
      // A rejection or an explicit cleanupConfirmed:false is not proof that
      // cleanup finished, so it must not release the slot or cwd claim.
      if (!releaseOnSettlement || !pending) return;
      pending.then(
        (result) => {
          if (result?.cleanupConfirmed === false) return;
          releaseClaim();
          lease.release();
        },
        () => {
          // Stop + rejection leaves cleanup unproven: stay quarantined.
        },
      );
    };

    if (state.signal.aborted) {
      abortItem(state.reason || "cancelled", state.signal.reason);
    } else {
      const onBatchAbort = () => abortItem(state.reason || "cancelled", state.signal.reason);
      state.signal.addEventListener("abort", onBatchAbort, { once: true });
      detachBatch = () => state.signal.removeEventListener("abort", onBatchAbort);
    }

    const timeoutAt = startedAt + Math.min(item.timeoutSec * 1000, MAX_TIMER_MS);
    const delay = Math.max(0, timeoutAt - Date.now());
    timer = setTimeout(() => abortItem("timeout"), Math.min(delay, MAX_TIMER_MS));
    if (delay === 0) abortItem("timeout");

    const context = { signal: controller.signal, deadlineAt: deadlineAt === null ? undefined : deadlineAt };
    try {
      if (abortKind !== null) {
        releaseConfirmed();
        return terminalReceipt(
          item,
          abortKind,
          state.queuedAt,
          Date.now(),
          abortKind === "timeout" ? null : { name: "AbortError", message: "The item was cancelled before it started." },
        );
      }

      pending = Promise.resolve()
        .then(() => execute(item, context))
        .then(
          (result) => {
            pendingSettled = true;
            pendingOutcome = { kind: "result", result };
            return result;
          },
          (error) => {
            pendingSettled = true;
            pendingOutcome = { kind: "error", error };
            throw error;
          },
        );
      const aborted = new Promise((resolve) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => resolve();
        controller.signal.addEventListener("abort", onAbort, { once: true });
        detachMonitor = () => controller.signal.removeEventListener("abort", onAbort);
      });
      const outcome = await Promise.race([
        pending.then(
          (result) => ({ kind: "result", result }),
          (error) => ({ kind: "error", error }),
        ),
        aborted.then(() => ({ kind: "abort" })),
      ]);

      if (outcome.kind === "abort") {
        // The executor may ignore its signal. Give it a bounded grace period to
        // finish cleanup so a late result can be preserved instead of forging a
        // never-started receipt. If it misses the bound, quarantine the lease.
        const late = pendingSettled
          ? { settled: true, ...pendingOutcome }
          : await waitForSettlement(pending, CLEANUP_GRACE_MS);
        const finishedAt = Date.now();
        const status = abortKind === "timeout" ? "timeout" : "cancelled";

        if (late.settled) {
          const result = late.kind === "result" ? late.result : null;
          const cleanupConfirmed = late.kind === "result" && result?.cleanupConfirmed !== false;
          if (!cleanupConfirmed) {
            // The executor settled, but either rejected after the stop or
            // explicitly reported that cleanup is not confirmed.
            quarantine();
            return makeReceipt({
              item,
              status,
              ok: false,
              runId: typeof result?.runId === "string" ? result.runId : null,
              usage: result === null ? zeroUsage() : usageFrom(result),
              startedAt,
              finishedAt,
              queuedAt: state.queuedAt,
              result,
              error: cleanupUncertainError(),
              cleanupConfirmed: false,
              quarantined: true,
            });
          }

          releaseConfirmed();
          return makeReceipt({
            item,
            status,
            ok: false,
            runId: typeof result?.runId === "string" ? result.runId : null,
            usage: result === null ? zeroUsage() : usageFrom(result),
            startedAt,
            finishedAt,
            queuedAt: state.queuedAt,
            result,
            error: status === "timeout" ? null : { name: "AbortError", message: "The item was cancelled." },
            cleanupConfirmed: true,
            quarantined: false,
          });
        }

        quarantine({ releaseOnSettlement: true });
        return makeReceipt({
          item,
          status,
          ok: false,
          runId: null,
          usage: zeroUsage(),
          startedAt,
          finishedAt,
          queuedAt: state.queuedAt,
          result: null,
          error: cleanupUncertainError(),
          cleanupConfirmed: false,
          quarantined: true,
        });
      }

      const finishedAt = Date.now();
      if (outcome.kind === "error") {
        releaseConfirmed();
        return makeReceipt({
          item,
          status: "error",
          ok: false,
          runId: null,
          usage: zeroUsage(),
          startedAt,
          finishedAt,
          queuedAt: state.queuedAt,
          result: null,
          error: { name: outcome.error?.name || "Error", message: outcome.error?.message || String(outcome.error) },
        });
      }

      const result = outcome.result;
      const cleanupConfirmed = result?.cleanupConfirmed !== false;
      const resultStatus = statusFrom(result);
      const status = cleanupConfirmed || resultStatus !== "ok" ? resultStatus : "error";
      if (!cleanupConfirmed) quarantine();
      else releaseConfirmed();
      return makeReceipt({
        item,
        status,
        ok: cleanupConfirmed ? okFrom(result, status) : false,
        runId: typeof result?.runId === "string" ? result.runId : null,
        usage: usageFrom(result),
        startedAt,
        finishedAt,
        queuedAt: state.queuedAt,
        result,
        error: cleanupConfirmed ? null : cleanupUncertainError(),
        cleanupConfirmed,
        quarantined: !cleanupConfirmed,
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (detachBatch) detachBatch();
      if (detachMonitor) detachMonitor();
      if (cleanupState === "unstarted") {
        if (pending && !pendingSettled) quarantine();
        else releaseConfirmed();
      }
    }
  }

  async function run(items, options = {}) {
    const normalized = validateBatch(items);
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("run options must be an object");
    }
    const { signal, deadlineAt: deadlineInput } = options;
    if (
      signal !== undefined &&
      (signal === null ||
        typeof signal !== "object" ||
        typeof signal.aborted !== "boolean" ||
        typeof signal.addEventListener !== "function")
    ) {
      throw new TypeError("signal must be an AbortSignal");
    }
    const deadlineAt = normalizeDeadline(deadlineInput);

    // Validation and claim reservation are synchronous, so overlapping run()
    // calls cannot both enter the same writable scope before either reserves it.
    claims.assertAvailable(normalized);
    const claimReleases = [];
    try {
      for (const item of normalized) claimReleases.push(claims.reserve(item));
    } catch (error) {
      for (const release of claimReleases) release();
      throw error;
    }

    const controller = new AbortController();
    const state = {
      controller,
      signal: controller.signal,
      reason: null,
      queuedAt: Date.now(),
    };
    let deadlineTimer = null;
    let detachExternal = null;

    const abortRun = (kind) => {
      if (state.reason !== null) return;
      state.reason = kind;
      controller.abort(kind);
    };

    if (signal) {
      if (signal.aborted) abortRun("cancelled");
      else {
        const onAbort = () => abortRun("cancelled");
        signal.addEventListener("abort", onAbort, { once: true });
        detachExternal = () => signal.removeEventListener("abort", onAbort);
      }
    }
    if (state.reason === null && deadlineAt !== null) {
      if (deadlineAt <= Date.now()) abortRun("timeout");
      else {
        deadlineTimer = setTimeout(
          () => abortRun("timeout"),
          Math.min(deadlineAt - Date.now(), MAX_TIMER_MS),
        );
      }
    }

    try {
      const receipts = await Promise.all(
        normalized.map(async (stored, sequence) => {
          const { index: _index, ...item } = stored;
          const releaseClaim = claimReleases[sequence];
          let claimReleased = false;
          const releaseClaimOnce = () => {
            if (claimReleased) return;
            claimReleased = true;
            releaseClaim();
          };

          if (state.signal.aborted) {
            releaseClaimOnce();
            return terminalReceipt(item, state.reason || "cancelled", state.queuedAt, Date.now());
          }

          // A queued item is bounded by the batch deadline and its own timeout,
          // so a permanently quarantined slot can never hang the wait forever.
          const itemTimeoutMs = Math.min(item.timeoutSec * 1000, MAX_TIMER_MS);
          const itemDeadline = state.queuedAt + itemTimeoutMs;
          const queueDeadlineAt = deadlineAt === null ? itemDeadline : Math.min(deadlineAt, itemDeadline);

          let lease;
          try {
            lease = await limiter.acquire(state.signal, queueDeadlineAt);
          } catch (error) {
            releaseClaimOnce();
            const timedOut = state.reason === "timeout" || error?.code === QUEUE_TIMEOUT_CODE;
            return terminalReceipt(item, timedOut ? "timeout" : "cancelled", state.queuedAt, Date.now());
          }

          // Cancellation/deadline may have landed between the limiter grant and
          // this line; a queued item must never reach execute() then.
          if (state.signal.aborted) {
            lease.release();
            releaseClaimOnce();
            return terminalReceipt(item, state.reason || "cancelled", state.queuedAt, Date.now());
          }

          try {
            return await executeItem(item, { deadlineAt, state, lease, releaseClaim: releaseClaimOnce });
          } catch (error) {
            // executeItem owns cleanup accounting; this is only a safety net
            // for an internal failure before it can build a receipt.
            return terminalReceipt(item, "error", state.queuedAt, Date.now(), {
              name: error?.name || "Error",
              message: error?.message || String(error),
            });
          }
        }),
      );
      return receipts;
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (detachExternal) detachExternal();
    }
  }

  return { run, maxParallel: parallel };
}

