/**
 * Shared process lifecycle for headless DSH runs and verification shells.
 *
 * The lifecycle has one job: turn an unreliable child process (exit/error,
 * stdout/stderr close, timeout, or abort) into a frozen outcome. The first of
 * observed exit/error, deadline, or abort wins the terminal latch. A late
 * NDJSON `final` event is still parsed and exposed as `finalReason`, but it can
 * never change the winner or turn a timeout into a success.
 *
 * The module intentionally has no dependency on DSH or core.mjs. It is safe to
 * unit test with a fake ChildProcess (see test/run-lifecycle.test.mjs).
 */
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

export const TERMINAL_WINNERS = Object.freeze(["exit", "error", "deadline", "abort"]);

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const DEFAULT_DRAIN_GRACE_MS = positiveNumber(process.env.DSH_HEADLESS_DRAIN_GRACE_MS, 1500);
export const DEFAULT_KILL_GRACE_MS = positiveNumber(process.env.DSH_HEADLESS_KILL_GRACE_MS, 5000);

export function monotonicNow() {
  return performance.now();
}

function elapsed(start, at) {
  return Math.max(0, Math.round(at - start));
}

/**
 * Pure terminal-latch state machine. Timers and child-process wiring live in
 * createProcessLifecycle(); this part only observes already-happened events.
 */
export function createLifecycleState({ now = monotonicNow, startedAt } = {}) {
  const start = Number.isFinite(startedAt) ? startedAt : now();
  const eventTypes = Object.create(null);

  let winner = null;
  let winnerAt = null;
  let deadlinePhase = null;
  let exitCode = null;
  let exitSignal = null;
  let exitAt = null;
  let closeAt = null;
  let error = null;
  let errorAt = null;
  let abortReason = null;
  let abortAt = null;
  let firstEventAt = null;
  let firstToolAt = null;
  let finalAt = null;
  let final = null;
  let finalReason = null;
  let eventCount = 0;
  let toolCount = 0;

  function relative(at) {
    return elapsed(start, Number.isFinite(at) ? at : now());
  }

  function latch(next, at) {
    if (winner !== null) return false;
    winner = next;
    winnerAt = relative(at);
    return true;
  }

  function recordExit(code, signal, at) {
    if (exitAt === null) exitAt = relative(at);
    if (exitCode === null && code !== undefined && code !== null) exitCode = code;
    if (exitSignal === null && signal !== undefined && signal !== null) exitSignal = signal;
    return latch("exit", at);
  }

  return {
    get winner() {
      return winner;
    },
    get timedOut() {
      return winner === "deadline";
    },
    get aborted() {
      return winner === "abort";
    },
    get startedAt() {
      return start;
    },
    get final() {
      return final;
    },
    get reportReceived() {
      return final !== null;
    },
    elapsedMs(at = now()) {
      return relative(at);
    },
    observeEvent(type, at = now()) {
      const atMs = relative(at);
      eventCount += 1;
      const key = typeof type === "string" && type ? type : "unknown";
      eventTypes[key] = (eventTypes[key] || 0) + 1;
      if (firstEventAt === null) firstEventAt = atMs;
      if (key === "tool_call") {
        toolCount += 1;
        if (firstToolAt === null) firstToolAt = atMs;
      }
      return atMs;
    },
    observeFinal(event, at = now()) {
      const atMs = relative(at);
      if (finalAt === null) finalAt = atMs;
      final = event && typeof event === "object" ? event : null;
      finalReason = final?.reason?.kind ?? null;
      return atMs;
    },
    observeExit(code, signal, at = now()) {
      return recordExit(code, signal, at);
    },
    observeError(cause, at = now()) {
      const atMs = relative(at);
      if (errorAt === null) errorAt = atMs;
      if (exitAt === null) exitAt = atMs;
      error = cause ?? new Error("child process error");
      return latch("error", at);
    },
    observeDeadline(at = now()) {
      if (winner !== null) return false;
      const phase = finalAt !== null ? "after-final" : firstEventAt !== null ? "before-final" : "before-first-event";
      const changed = latch("deadline", at);
      if (changed) deadlinePhase = phase;
      return changed;
    },
    observeAbort(reason, at = now()) {
      const changed = latch("abort", at);
      if (changed) {
        abortReason = reason ?? null;
        abortAt = relative(at);
      }
      return changed;
    },
    observeClose(code, signal, at = now()) {
      if (closeAt === null) closeAt = relative(at);
      if (exitAt === null) recordExit(code, signal, at);
      return closeAt;
    },
    snapshot() {
      return {
        winner,
        terminal: winner,
        terminalAt: winnerAt,
        timedOut: winner === "deadline",
        aborted: winner === "abort",
        abortReason: abortReason instanceof Error ? abortReason.message : abortReason,
        exitCode,
        exitSignal,
        error: error ?? null,
        final,
        finalReason,
        reportReceived: final !== null,
        eventCount,
        toolCount,
        counts: {
          events: eventCount,
          tools: toolCount,
          toolCalls: toolCount,
          types: { ...eventTypes },
        },
        timings: {
          spawn: 0,
          firstEvent: firstEventAt,
          firstTool: firstToolAt,
          final: finalAt,
          exit: exitAt,
          close: closeAt,
          deadline: winner === "deadline" ? winnerAt : null,
        },
        deadlinePhase,
        deadlineAt: winner === "deadline" ? winnerAt : null,
        abortAt,
        errorAt,
        elapsedMs: relative(now()),
      };
    },
  };
}

function waitForDrain(closed, { graceMs, drainTimedOut, destroy }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (drained) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (!drained) {
        drainTimedOut.value = true;
        destroy();
      }
      resolve(drained);
    };
    timer = setTimeout(() => finish(false), Math.max(0, graceMs));
    closed.then(() => finish(true));
    if (graceMs === 0) finish(false);
  });
}

function waitForExitOrTimeout(waitForExit, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(exited);
    };
    Promise.resolve(waitForExit).then(() => finish(true), () => finish(true));
  });
}

async function raceWithTimeout(promise, timeoutMs) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function waitForKiller(killer, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code, timedOut: false, error: error ?? null });
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        killer?.kill?.();
      } catch {
        // Best effort; a hung taskkill is still an unconfirmed cleanup.
      }
      resolve({ exitCode: null, timedOut: true, error: new Error("taskkill timed out") });
    }, Math.max(0, timeoutMs));
    killer.once("close", (code) => finish(code, null));
    killer.once("error", (error) => finish(null, error));
  });
}

/**
 * Kill exactly this child's process tree, never an unrelated process.
 *
 * POSIX children must be spawned with `detached: true` so the child is its own
 * process-group leader; the group is killed through `-pid`. Windows uses an
 * asynchronous, hidden `taskkill /PID <pid> /T /F` invocation (argument array,
 * no shell and no image-name filter), then waits for the own child to report
 * termination before cleanup is considered confirmed.
 *
 * A stop is confirmed only when the stop mechanism itself demonstrably
 * succeeded and the own child's termination was observed: Windows requires
 * taskkill to exit 0 without timeout/error; POSIX requires the process-group
 * signal to succeed (a per-child fallback never counts as confirmation). A stop
 * that races an already-exited child is not proof that this invocation stopped
 * anything, so it is reported unconfirmed. This never claims anything about
 * detached grandchildren that escaped the group/tree.
 */
export async function killProcessTree(
  child,
  {
    waitForExit,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    platform = process.platform,
    spawnKiller = spawn,
    killGroup = (target, signal) => process.kill(target, signal),
    killChild = (target, signal) => target.kill(signal),
  } = {},
) {
  const pid = Number(child?.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { attempted: false, confirmed: false, terminated: false, pid: null, tool: null };
  }
  if (child.exitCode != null || child.signalCode != null) {
    // The stop lost a race with an observed exit. Termination is true, but this
    // invocation did not prove that it stopped the child.
    return { attempted: false, confirmed: false, terminated: true, pid, tool: null, alreadyExited: true };
  }

  const exitObservation =
    waitForExit ??
    new Promise((resolve) => {
      if (child.exitCode != null || child.signalCode != null) return resolve();
      const done = () => resolve();
      child.once("exit", done);
      child.once("error", done);
    });

  if (platform === "win32") {
    let killer;
    let spawnError = null;
    try {
      killer = spawnKiller("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (error) {
      spawnError = error;
    }
    const killed = killer ? await waitForKiller(killer, killGraceMs) : { exitCode: null, timedOut: false, error: spawnError };
    const terminated = await waitForExitOrTimeout(exitObservation, killGraceMs);
    const stopSucceeded = Boolean(killer) && killed.exitCode === 0 && killed.timedOut !== true && !killed.error;
    return {
      attempted: Boolean(killer),
      confirmed: terminated && stopSucceeded,
      terminated,
      pid,
      tool: "taskkill",
      exitCode: killed.exitCode,
      timedOut: killed.timedOut,
      error: killed.error,
    };
  }

  let sendError = null;
  let groupSignaled = false;
  let fallbackAttempted = false;
  let fallbackSucceeded = false;
  let sent = false;
  try {
    killGroup(-pid, "SIGKILL");
    groupSignaled = true;
    sent = true;
  } catch (error) {
    sendError = error;
    fallbackAttempted = true;
    try {
      // Best-effort only: this fallback targets the exact child pid, but it
      // cannot prove that the process group (or any grandchild) was stopped.
      const accepted = killChild(child, "SIGKILL");
      fallbackSucceeded = accepted !== false;
      sent = fallbackSucceeded;
      if (!accepted) sendError = new Error("fallback SIGKILL was not accepted");
    } catch (fallbackError) {
      sendError = fallbackError;
    }
  }
  const terminated = await waitForExitOrTimeout(exitObservation, killGraceMs);
  return {
    attempted: true,
    // Group-signal success is required. A fallback kill, even when it works,
    // leaves cleanup unconfirmed.
    confirmed: terminated && groupSignaled && !sendError,
    terminated,
    pid,
    tool: "process-group",
    signal: "SIGKILL",
    sent,
    groupSignaled,
    fallbackAttempted,
    fallbackSucceeded,
    error: sendError,
  };
}

/** Backwards-compatible alias for callers that imported `killTree` from core. */
export const killTree = killProcessTree;

/** Wait for a child's close code (or -1 on spawn error), preserving old core API. */
export function spawnExit(child) {
  return new Promise((resolve) => {
    child.once("close", (code) => resolve(code));
    child.once("error", () => resolve(-1));
  });
}

/**
 * Wire a child process into the lifecycle. Returns:
 *   state      the pure latch (also exposed through observe* helpers)
 *   done       resolves once the winner, close/drain, and cleanup settle
 *   snapshot() current summary (useful after flushing an NDJSON tail)
 */
export function createProcessLifecycle(child, options = {}) {
  if (!child || typeof child.on !== "function") {
    throw new TypeError("createProcessLifecycle requires a ChildProcess-like object");
  }
  const {
    timeoutMs = 0,
    signal,
    stdinData,
    drainGraceMs = DEFAULT_DRAIN_GRACE_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    onStdout,
    onStderr,
    now = monotonicNow,
    kill = killProcessTree,
  } = options;

  const state = createLifecycleState({ now });
  const drainTimedOut = { value: false };
  const childHandlers = [];
  let exitSeen = false;
  let closeSeen = false;
  let spawnFailed = false;
  let exitResolved = false;
  let closeResolved = false;
  let terminalResolved = false;
  let deadlineTimer = null;
  let cleanupPromise = null;
  let cleanupResult = null;
  let stdinError = null;

  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = () => {
      if (exitResolved) return;
      exitResolved = true;
      resolve();
    };
  });
  let resolveClose;
  const closed = new Promise((resolve) => {
    resolveClose = () => {
      if (closeResolved) return;
      closeResolved = true;
      resolve();
    };
  });
  let resolveTerminal;
  const terminal = new Promise((resolve) => {
    resolveTerminal = () => {
      if (terminalResolved) return;
      terminalResolved = true;
      resolve();
    };
  });

  const on = (emitter, event, handler) => {
    emitter.on(event, handler);
    childHandlers.push([emitter, event, handler]);
  };

  const clearDeadline = () => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };

  const ensureCleanup = (reason) => {
    if (cleanupPromise) return cleanupPromise;
    if (exitSeen || child.exitCode != null || child.signalCode != null || !child.pid) {
      const terminated = Boolean(child.pid) && (exitSeen || child.exitCode != null || child.signalCode != null);
      // A stop that raced an already-exited child (or had no pid to signal)
      // did not prove a stop. Ordinary exits never call ensureCleanup.
      cleanupResult = {
        attempted: false,
        confirmed: false,
        terminated,
        reason: reason ?? null,
        alreadyExited: terminated,
      };
      return Promise.resolve(cleanupResult);
    }
    cleanupResult = { attempted: false, confirmed: false, terminated: false, reason: reason ?? null, pending: true };
    cleanupPromise = Promise.resolve()
      .then(() => kill(child, { waitForExit: exited, killGraceMs }))
      .then((result) => {
        cleanupResult = { ...result, reason: reason ?? null };
        return cleanupResult;
      })
      .catch((error) => {
        cleanupResult = {
          attempted: true,
          confirmed: false,
          terminated: false,
          reason: reason ?? null,
          error: error instanceof Error ? error.message : String(error),
        };
        return cleanupResult;
      });
    return cleanupPromise;
  };

  const onDeadline = () => {
    deadlineTimer = null;
    if (!state.observeDeadline()) return;
    // Notify `done` immediately, even though cleanup/exit may take longer.
    resolveTerminal();
    ensureCleanup("deadline");
  };

  const onAbort = () => {
    if (!state.observeAbort(signal?.reason ?? "aborted")) return;
    clearDeadline();
    // Notify `done` immediately, even though cleanup/exit may take longer.
    resolveTerminal();
    ensureCleanup("abort");
  };

  const onExit = (code, exitSignal) => {
    state.observeExit(code, exitSignal);
    exitSeen = true;
    clearDeadline();
    resolveExit();
    resolveTerminal();
  };

  const onError = (error) => {
    state.observeError(error);
    clearDeadline();
    resolveTerminal();
    if (!child.pid) {
      spawnFailed = true;
      exitSeen = true;
      resolveExit();
      closeSeen = true;
      resolveClose();
    } else if (!exitSeen) {
      ensureCleanup("error");
    }
  };

  const onClose = (code, closeSignal) => {
    const hadExit = exitSeen;
    state.observeClose(code, closeSignal);
    closeSeen = true;
    clearDeadline();
    resolveClose();
    if (!hadExit) {
      exitSeen = true;
      resolveExit();
      resolveTerminal();
    }
  };

  if (child.stdout) {
    child.stdout.setEncoding?.("utf8");
    child.stdout.on("data", (chunk) => onStdout?.(chunk));
  }
  if (child.stderr) {
    child.stderr.setEncoding?.("utf8");
    child.stderr.on("data", (chunk) => onStderr?.(chunk));
  }

  on(child, "exit", onExit);
  on(child, "error", onError);
  on(child, "close", onClose);

  let abortListener = null;
  if (signal) {
    abortListener = onAbort;
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", abortListener, { once: true });
  }

  if (child.stdin) {
    const onStdinError = (error) => {
      // EPIPE is expected when a short-lived child closes stdin before the
      // prompt is fully written. Never let it become an uncaught exception.
      stdinError = error;
    };
    // Keep this listener for the life of the stream: a delayed EPIPE callback
    // can arrive after the terminal latch has already settled.
    child.stdin.on("error", onStdinError);
  }

  if (stdinData !== undefined && !state.aborted && child.stdin && !child.stdin.destroyed) {
    try {
      child.stdin.write(stdinData, (error) => {
        if (error) stdinError = error;
      });
      child.stdin.end((error) => {
        if (error) stdinError = error;
      });
    } catch (error) {
      stdinError = error;
    }
  }

  if (timeoutMs > 0 && !state.aborted) {
    deadlineTimer = setTimeout(onDeadline, Math.max(0, timeoutMs));
  }

  const destroyStreams = () => {
    for (const stream of [child.stdout, child.stderr, child.stdin]) {
      try {
        stream?.destroy?.();
      } catch {
        // A destroyed or already-closed stream is already drained enough.
      }
    }
  };

  const snapshot = () => {
    const base = state.snapshot();
    const terminated = exitSeen || child.exitCode != null || child.signalCode != null;
    const drainExpired = drainTimedOut.value;
    // Ordinary exits are confirmed by the observed exit itself. Stops (deadline,
    // abort, error, explicit kill) additionally require a confirmed stop result:
    // a failed/hung/already-exited stop or a drain timeout revokes assurance.
    const cleanupConfirmed =
      Boolean(child.pid) &&
      terminated &&
      !drainExpired &&
      (!cleanupResult || cleanupResult.confirmed === true);
    return {
      ...base,
      exitCode: base.exitCode ?? (spawnFailed ? -1 : null),
      drainTimedOut: drainExpired,
      cleanupConfirmed,
      cleanup: cleanupResult,
      stdinError: stdinError ? stdinError.code || stdinError.message || String(stdinError) : null,
      elapsedMs: state.elapsedMs(),
    };
  };

  const done = (async () => {
    // Wait for the first terminal winner (exit, error, deadline, or abort).
    // The deadline and abort paths resolve this promise too, so `done` wakes
    // as soon as a future timeout/cancellation wins the latch.
    if (!spawnFailed && state.winner === null) {
      await terminal;
    }

    // A terminal winner does not prove the child exited or that kill/cleanup
    // succeeded. Wait a bounded time for both, even if the child never exits
    // and kill() hangs or reports an unconfirmed failure.
    if (!spawnFailed) {
      const boundedExit = exitSeen ? Promise.resolve(true) : raceWithTimeout(exited, killGraceMs);
      const boundedCleanup = cleanupPromise ? raceWithTimeout(cleanupPromise, killGraceMs) : Promise.resolve(null);
      await Promise.all([boundedExit, boundedCleanup]);
    }

    if (!closeSeen && !spawnFailed) {
      await waitForDrain(closed, { graceMs: drainGraceMs, drainTimedOut, destroy: destroyStreams });
    }

    if (!cleanupResult) {
      const terminated = exitSeen || child.exitCode != null || child.signalCode != null;
      cleanupResult = { attempted: false, confirmed: terminated, terminated };
    }

    clearDeadline();
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
    for (const [emitter, event, handler] of childHandlers) {
      try {
        emitter.removeListener(event, handler);
      } catch {
        // Ignore emitters that already cleaned themselves up.
      }
    }
    // A child can emit "error" after the lifecycle settles (for example while
    // its pipes or process tree are torn down). Keep a permanent sink so a
    // late event cannot become an uncaught "error" exception.
    try {
      child.on("error", () => {});
    } catch {
      // A non-EventEmitter-like child would have failed construction already.
    }
    return snapshot();
  })();

  return {
    child,
    state,
    done,
    snapshot,
    elapsedMs: () => state.elapsedMs(),
    observeEvent: (type, at) => state.observeEvent(type, at),
    observeFinal: (event, at) => state.observeFinal(event, at),
    kill: ensureCleanup,
  };
}

export const monitorProcess = createProcessLifecycle;
export const createLifecycle = createProcessLifecycle;
