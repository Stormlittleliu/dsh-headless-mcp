import { hasDurableQueuedInput, projectDesktopTurn } from "./turn-result.mjs";

/**
 * Additive desktop execution admission/observation layer for the loopback host.
 *
 * This module owns no HTTP listener and no authentication. The host routes
 * `/v1/execute` and `/v1/result` to `submit()`/`result()` after the bearer check,
 * then writes the returned `{ status, body }` as JSON.
 */

// `$` alone would accept a terminal line terminator in JavaScript; the
// negative lookahead is the strict end anchor for these wire identifiers.
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}(?![\s\S])/;
const REASON_PATTERN = /^[A-Z][A-Z0-9_]{0,63}(?![\s\S])/;
const RPC_PREFIX = "dsh-desktop-exec-v1:";
const MAX_EXECUTORS = 32;
const MAX_TASK_BYTES = 8192;
const MAX_REPORT_JSON_BYTES = 4096;
const MAX_RESPONSE_BYTES = 8191;
const STATES = new Set([
  "queued",
  "running",
  "needs_input",
  "completed",
  "failed",
  "conflict",
  "unknown",
]);
const TERMINAL_STATES = new Set(["completed", "failed", "conflict"]);

class ExecutionFailure extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

class SessionNotFound extends Error {
  constructor() {
    super("SESSION_QUERY_SESSION_NOT_FOUND");
    this.code = "SESSION_QUERY_SESSION_NOT_FOUND";
  }
}

function configError(message) {
  return new Error(`dsh-desktop-execution: ${message}`);
}

function fail(status, code) {
  throw new ExecutionFailure(status, code);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
}

function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function validTask(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_TASK_BYTES
  );
}

// Native turn-end reasons are a closed lowercase vocabulary. Only these exact
// values may cross the wire, and each maps to an uppercase local enum. Local
// reasons from the projection are already uppercase machine enums.
const NATIVE_FAILURE_REASONS = new Set([
  "aborted",
  "blocked",
  "error",
  "forked",
  "interrupted",
  "max-tokens",
]);

function safeReason(value) {
  if (typeof value !== "string") return undefined;
  // Native reasons pass through only from the exact closed vocabulary. Local
  // projection reasons must be uppercase machine enums.
  if (NATIVE_FAILURE_REASONS.has(value)) return value;
  if (!REASON_PATTERN.test(value)) return undefined;
  return value;
}

/**
 * Normalize the opt-in executor list. `undefined` means the additive execution
 * surface is not configured. Invalid configuration throws at host startup;
 * unknown executor IDs later fail closed with 403.
 *
 * @param {unknown} value
 * @returns {ReadonlyArray<{id: string, workspaceId: string, sessionId: string}>}
 */
export function normalizeExecutors(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw configError("executors must be an array");
  }
  if (value.length > MAX_EXECUTORS) {
    throw configError(`executors must contain at most ${MAX_EXECUTORS} entries`);
  }

  const ids = new Set();
  const sessionIds = new Set();
  const normalized = [];

  for (const entry of value) {
    if (!hasExactKeys(entry, ["id", "workspaceId", "sessionId"])) {
      throw configError("each executor must have exactly id, workspaceId, and sessionId");
    }
    const { id, workspaceId, sessionId } = entry;
    if (!validId(id)) {
      throw configError("executor id must be 1-128 ASCII characters from [A-Za-z0-9._:-]");
    }
    if (!validId(workspaceId)) {
      throw configError("executor workspaceId must be 1-128 ASCII characters from [A-Za-z0-9._:-]");
    }
    if (!validId(sessionId)) {
      throw configError("executor sessionId must be 1-128 ASCII characters from [A-Za-z0-9._:-]");
    }
    if (ids.has(id)) {
      throw configError(`duplicate executor id: ${id}`);
    }
    if (sessionIds.has(sessionId)) {
      throw configError(`duplicate executor sessionId: ${sessionId}`);
    }
    ids.add(id);
    sessionIds.add(sessionId);
    normalized.push(Object.freeze({ id, workspaceId, sessionId }));
  }

  return Object.freeze(normalized);
}

function parseSubmit(input) {
  if (
    !hasExactKeys(input, ["executorId", "requestId", "task"]) ||
    !validId(input.executorId) ||
    !validId(input.requestId) ||
    !validTask(input.task)
  ) {
    fail(400, "INVALID_REQUEST");
  }
  return {
    executorId: input.executorId,
    requestId: input.requestId,
    task: input.task,
  };
}

function parseResult(input) {
  if (
    !hasExactKeys(input, ["executorId", "requestId"]) ||
    !validId(input.executorId) ||
    !validId(input.requestId)
  ) {
    fail(400, "INVALID_REQUEST");
  }
  return { executorId: input.executorId, requestId: input.requestId };
}

function assertNotAborted(signal) {
  if (signal?.aborted) fail(502, "CANCELLED");
}

function isAbort(error, signal) {
  return (
    signal?.aborted === true ||
    error?.name === "AbortError" ||
    error?.code === "SESSION_QUERY_ABORTED" ||
    error?.code === "ABORT_ERR"
  );
}

function isSessionNotFound(error) {
  return error?.code === "SESSION_QUERY_SESSION_NOT_FOUND";
}

function failureResult(error, signal) {
  if (error instanceof ExecutionFailure) {
    return { status: error.status, body: { error: { code: error.code } } };
  }
  if (isAbort(error, signal)) {
    return { status: 502, body: { error: { code: "CANCELLED" } } };
  }
  return { status: 502, body: { error: { code: "EXECUTION_UNAVAILABLE" } } };
}

async function awaitAbortable(promise, signal) {
  assertNotAborted(signal);
  if (signal === undefined || signal === null) return promise;
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(new ExecutionFailure(502, "CANCELLED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function unwrapRemote(value) {
  if (isPlainObject(value) && value.ok === false) return undefined;
  if (isPlainObject(value) && value.ok === true && isPlainObject(value.value)) {
    return value.value;
  }
  return value;
}

function projectedValue(value) {
  if (!isPlainObject(value)) {
    return { state: "unknown", turn: undefined, reason: undefined, report: undefined };
  }
  const rawState = value.state ?? value.status;
  const state = typeof rawState === "string" && STATES.has(rawState) ? rawState : "unknown";
  const turn =
    Number.isSafeInteger(value.turn) && value.turn > 0 ? value.turn : undefined;
  const reason = safeReason(value.reason);
  const report = typeof value.report === "string" ? value.report : undefined;
  return { state, turn, reason, report };
}

function boundReport(report) {
  const whole = JSON.stringify(report);
  if (Buffer.byteLength(whole, "utf8") <= MAX_REPORT_JSON_BYTES) return report;

  let output = "";
  let bytes = 2; // opening and closing JSON quotes
  for (const character of report) {
    const encoded = JSON.stringify(character);
    const add = Buffer.byteLength(encoded, "utf8") - 2;
    if (bytes + add > MAX_REPORT_JSON_BYTES) break;
    output += character;
    bytes += add;
  }
  return output;
}

function successBody(executor, requestId, projection, nativeState, unknownReason) {
  let state = projection.state;
  const pendingConfirmed =
    nativeState.running === true && nativeState.pendingInput.length > 0;

  if (state === "running" && pendingConfirmed) {
    state = "needs_input";
  } else if (state === "needs_input" && !pendingConfirmed) {
    state = "unknown";
  }

  const body = {
    executorId: executor.id,
    sessionId: executor.sessionId,
    requestId,
    state,
  };
  if (projection.turn !== undefined) body.turn = projection.turn;

  let reason = projection.reason;
  if (state === "unknown" && reason === undefined) {
    reason = unknownReason ?? "ADMISSION_UNCONFIRMED";
  }
  if (reason !== undefined) body.reason = reason;

  if (state === "completed" && projection.report !== undefined && projection.report.length > 0) {
    body.report = boundReport(projection.report);
  }

  if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_RESPONSE_BYTES) {
    delete body.report;
  }
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_RESPONSE_BYTES) {
    fail(502, "EXECUTION_UNAVAILABLE");
  }
  return { body, state };
}

/**
 * Create the in-memory desktop execution coordinator.
 *
 * @param {object} ctx DSH host context with workspaceRegistry, sessionQuery,
 *   and sessionController.
 * @param {unknown} executors additive executor config.
 * @param {(sessionId: string, rpcId: string, task: string) =>
 *   Promise<boolean> | boolean | null} deliver existing admission function.
 * @returns {{submit: Function, result: Function}}
 */
export function createDesktopExecution(ctx, executors, deliver) {
  const configured = normalizeExecutors(executors);
  if (typeof deliver !== "function") {
    throw configError("deliver must be a function");
  }

  const entries = new Map();
  for (const executor of configured) {
    entries.set(executor.id, {
      executor,
      activeRequestId: null,
      inflight: null,
      last: null,
    });
  }

  function requireServices(needsCreate) {
    if (
      ctx === null ||
      typeof ctx !== "object" ||
      ctx.workspaceRegistry === null ||
      typeof ctx.workspaceRegistry !== "object" ||
      typeof ctx.workspaceRegistry.get !== "function" ||
      ctx.sessionQuery === null ||
      typeof ctx.sessionQuery !== "object" ||
      typeof ctx.sessionQuery.observeSession !== "function" ||
      ctx.sessionController === null ||
      typeof ctx.sessionController !== "object" ||
      typeof ctx.sessionController.state !== "function" ||
      (needsCreate && typeof ctx.sessionController.create !== "function")
    ) {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
  }

  async function getWorkspace(workspaceId) {
    let workspace;
    try {
      workspace = await ctx.workspaceRegistry.get(workspaceId);
    } catch {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    if (!isPlainObject(workspace) && (workspace === null || typeof workspace !== "object")) {
      fail(404, "WORKSPACE_NOT_FOUND");
    }
    const sessionIds = workspace.sessionIds;
    if (!Array.isArray(sessionIds)) {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    return workspace;
  }

  function isMember(workspace, sessionId) {
    return Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId);
  }

  async function readNativeState(sessionId, signal) {
    assertNotAborted(signal);
    let value;
    try {
      value = await ctx.sessionController.state({ sessionId }, signal);
    } catch (error) {
      if (isAbort(error, signal)) fail(502, "CANCELLED");
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    value = unwrapRemote(value);
    if (!isPlainObject(value)) fail(502, "EXECUTION_UNAVAILABLE");
    if (value.running !== undefined && typeof value.running !== "boolean") {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    if (value.queue !== undefined && value.queue !== null && !Array.isArray(value.queue)) {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    if (value.pendingInput !== undefined && !Array.isArray(value.pendingInput)) {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    const queue = Array.isArray(value.queue) ? value.queue : [];
    const pendingInput = Array.isArray(value.pendingInput) ? value.pendingInput : [];
    return {
      running: value.running === true,
      queue,
      pendingInput,
      outstanding: value.running === true || queue.length > 0 || pendingInput.length > 0,
    };
  }

  async function observeOnce(sessionId, signal) {
    assertNotAborted(signal);
    let observation;
    try {
      observation = await ctx.sessionQuery.observeSession(sessionId, {
        signal,
        projectionMode: "none",
      });
    } catch (error) {
      if (isSessionNotFound(error)) throw new SessionNotFound();
      if (isAbort(error, signal)) fail(502, "CANCELLED");
      fail(502, "EXECUTION_UNAVAILABLE");
    }

    if (observation === null || typeof observation !== "object") {
      fail(502, "EXECUTION_UNAVAILABLE");
    }

    try {
      const observedId = observation.header?.id;
      if (observedId !== undefined && observedId !== sessionId) {
        fail(502, "EXECUTION_UNAVAILABLE");
      }
      if (!Array.isArray(observation.events)) {
        fail(502, "EXECUTION_UNAVAILABLE");
      }
      return [...observation.events];
    } finally {
      const dispose = observation[Symbol.dispose];
      if (typeof dispose === "function") {
        try {
          dispose.call(observation);
        } catch {
          // Disposal is best-effort; the read result was already captured.
        }
      }
    }
  }

  async function createExactSession(workspaceId, sessionId, signal) {
    assertNotAborted(signal);
    let created;
    try {
      created = await ctx.sessionController.create({ workspaceId, sessionId });
    } catch (error) {
      if (isAbort(error, signal)) fail(502, "CANCELLED");
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    const value = unwrapRemote(created);
    if (!isPlainObject(value) || value.sessionId !== sessionId) {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    const workspace = await getWorkspace(workspaceId);
    if (!isMember(workspace, sessionId)) {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
  }

  /**
   * Verify the executor's exact binding before any read or admission. Creation
   * is attempted only for a typed SESSION_QUERY_SESSION_NOT_FOUND and only when
   * the caller permits it.
   */
  async function ensureSession(executor, { allowCreate, signal }) {
    requireServices(allowCreate);
    const workspace = await getWorkspace(executor.workspaceId);
    if (isMember(workspace, executor.sessionId)) return workspace;

    try {
      await observeOnce(executor.sessionId, signal);
    } catch (error) {
      if (!(error instanceof SessionNotFound)) throw error;
      if (!allowCreate) fail(404, "SESSION_NOT_FOUND");
      await createExactSession(executor.workspaceId, executor.sessionId, signal);
      return getWorkspace(executor.workspaceId);
    }

    const refreshed = await getWorkspace(executor.workspaceId);
    if (!isMember(refreshed, executor.sessionId)) {
      fail(403, "SESSION_NOT_ALLOWED");
    }
    return refreshed;
  }

  async function readProjection(executor, requestId, { allowCreate, signal }) {
    await ensureSession(executor, { allowCreate, signal });
    const nativeState = await readNativeState(executor.sessionId, signal);
    const events = await observeOnce(executor.sessionId, signal);
    let result;
    try {
      result = projectDesktopTurn(events, `${RPC_PREFIX}${requestId}`);
      if (result !== null && typeof result === "object" && typeof result.then === "function") {
        result = await result;
      }
    } catch (error) {
      if (isAbort(error, signal)) fail(502, "CANCELLED");
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    return { nativeState, projection: projectedValue(result) };
  }

  /**
   * Read durable admission evidence once, under the per-executor lock, before
   * any new native admission. A non-unknown projection is a prior result; an
   * unknown projection with ADMISSION_UNCONFIRMED means the prior queue entry
   * was observed and removed without a durable user message, so it is still a
   * prior admission and must not be sent again.
   *
   * The same observation also answers whether unrelated durable ordinary input
   * is already queued. Native state can be cold (`running: false, queue: null`)
   * while that durable input still exists, so pre-dispatch admission must rely
   * on these events rather than on native active state.
   */
  async function readPriorEvidence(executor, requestId, signal) {
    let events;
    try {
      events = await observeOnce(executor.sessionId, signal);
    } catch (error) {
      if (error instanceof SessionNotFound) fail(502, "EXECUTION_UNAVAILABLE");
      throw error;
    }
    let result;
    try {
      result = projectDesktopTurn(events, `${RPC_PREFIX}${requestId}`);
      if (result !== null && typeof result === "object" && typeof result.then === "function") {
        result = await result;
      }
    } catch (error) {
      if (isAbort(error, signal)) fail(502, "CANCELLED");
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    // A missing/malformed projection is ambiguous. Fail closed rather than
    // treating it as permission for a new admission.
    if (
      !isPlainObject(result) ||
      (result.state === undefined && result.status === undefined) ||
      !STATES.has(result.state ?? result.status)
    ) {
      fail(502, "EXECUTION_UNAVAILABLE");
    }
    return {
      projection: projectedValue(result),
      durableQueued: hasDurableQueuedInput(events),
    };
  }

  function hasPriorEvidence(projection) {
    return projection.state !== "unknown" || projection.reason === "ADMISSION_UNCONFIRMED";
  }

  function rememberResult(entry, requestId, task, state, body, attempted, accepted) {
    entry.last = {
      requestId,
      task,
      attempted,
      accepted,
      state,
      body,
    };
  }

  function releaseIfSettled(entry, requestId, state, nativeState) {
    if (entry.activeRequestId !== requestId) return;
    if (TERMINAL_STATES.has(state)) {
      entry.activeRequestId = null;
      return;
    }
    if (state === "queued" || state === "running" || state === "needs_input") return;
    // Only definitively idle and unknown evidence releases the current request.
    // A missing native state, or any unexpected projection state, keeps it.
    if (state === "unknown" && nativeState?.outstanding === false) {
      entry.activeRequestId = null;
    }
  }

  async function reuseKnown(entry, requestId, task, signal) {
    const last = entry.last;
    if (last === null || last.requestId !== requestId || last.task !== task) {
      fail(400, "INVALID_REQUEST");
    }
    if (TERMINAL_STATES.has(last.state)) {
      // The cached report is only replayable while the exact workspace binding
      // is still authorized. A moved or detached session grants no access.
      try {
        await ensureSession(entry.executor, { allowCreate: false, signal });
      } catch (error) {
        return failureResult(error, signal);
      }
      return { status: 200, body: { ...last.body } };
    }

    let read;
    try {
      read = await readProjection(entry.executor, requestId, {
        allowCreate: false,
        signal,
      });
    } catch (error) {
      return failureResult(error, signal);
    }

    const { body, state } = successBody(
      entry.executor,
      requestId,
      read.projection,
      read.nativeState,
      "ADMISSION_UNCONFIRMED",
    );
    if (
      entry.last === last &&
      (entry.activeRequestId === null || entry.activeRequestId === requestId)
    ) {
      rememberResult(entry, requestId, task, state, body, last.attempted, last.accepted);
      releaseIfSettled(entry, requestId, state, read.nativeState);
    }
    return { status: 200, body };
  }

  async function admit(entry, input, signal) {
    const { requestId, task } = input;
    try {
      await ensureSession(entry.executor, { allowCreate: true, signal });

      // Prior evidence is authoritative even on a freshly restarted host or
      // after an unrelated task. Read it before the busy check so a known
      // duplicate is reported, never rejected as busy, and never re-sent.
      const prior = await readPriorEvidence(entry.executor, requestId, signal);
      if (hasPriorEvidence(prior.projection)) {
        let priorNativeState;
        try {
          priorNativeState = await readNativeState(entry.executor.sessionId, signal);
        } catch (error) {
          if (error instanceof ExecutionFailure && error.code === "CANCELLED") {
            throw error;
          }
          priorNativeState = {
            running: false,
            queue: [],
            pendingInput: [],
            outstanding: false,
          };
        }
        const { body, state } = successBody(
          entry.executor,
          requestId,
          prior.projection,
          priorNativeState,
          "ADMISSION_UNCONFIRMED",
        );
        rememberResult(entry, requestId, task, state, body, true, true);
        releaseIfSettled(entry, requestId, state, priorNativeState);
        return { status: 200, body };
      }

      // A durable ordinary queued input from any request blocks a new
      // admission even when native state claims to be cold.
      if (prior.durableQueued) fail(429, "BUSY");

      const initialNativeState = await readNativeState(entry.executor.sessionId, signal);
      if (initialNativeState.outstanding) fail(429, "BUSY");

      // Mark the attempt before handing text to the existing host delivery
      // function. Once this bit is set, a duplicate submit never re-sends the
      // same rpc id, even if acceptance was not observable afterwards.
      rememberResult(entry, requestId, task, "unknown", null, true, false);
      let accepted;
      try {
        accepted = await deliver(
          entry.executor.sessionId,
          `${RPC_PREFIX}${requestId}`,
          task,
        );
      } catch {
        entry.activeRequestId = null;
        fail(502, "DELIVERY_FAILED");
      }
      if (accepted === null) {
        entry.last = null;
        entry.activeRequestId = null;
        fail(429, "BUSY");
      }
      if (accepted !== true) {
        entry.activeRequestId = null;
        fail(502, "DELIVERY_FAILED");
      }

      // Acceptance is real, but an observation failure must not turn into an
      // automatic retry. Release the lock and report unknown instead.
      let read;
      try {
        const events = await observeOnce(entry.executor.sessionId, signal);
        let result;
        try {
          result = projectDesktopTurn(events, `${RPC_PREFIX}${requestId}`);
          if (result !== null && typeof result === "object" && typeof result.then === "function") {
            result = await result;
          }
        } catch (error) {
          if (isAbort(error, signal)) fail(502, "CANCELLED");
          fail(502, "EXECUTION_UNAVAILABLE");
        }
        read = {
          nativeState: await readNativeState(entry.executor.sessionId, signal),
          projection: projectedValue(result),
        };
      } catch (error) {
        if (error instanceof ExecutionFailure && error.code === "CANCELLED") {
          entry.activeRequestId = null;
          return failureResult(error, signal);
        }
        const body = successBody(
          entry.executor,
          requestId,
          { state: "unknown" },
          { running: false, pendingInput: [] },
          "RESULT_UNCONFIRMED",
        ).body;
        rememberResult(entry, requestId, task, "unknown", body, true, true);
        entry.activeRequestId = null;
        return { status: 200, body };
      }

      const { body, state } = successBody(
        entry.executor,
        requestId,
        read.projection,
        read.nativeState,
        "RESULT_UNCONFIRMED",
      );
      rememberResult(entry, requestId, task, state, body, true, true);
      releaseIfSettled(entry, requestId, state, read.nativeState);
      return { status: 200, body };
    } catch (error) {
      if (entry.last !== null && entry.last.requestId === requestId && entry.last.attempted !== true) {
        entry.last = null;
      }
      if (entry.activeRequestId === requestId) entry.activeRequestId = null;
      return failureResult(error, signal);
    }
  }

  /**
   * Reconcile an unpolled prior request before admitting a different one. It
   * runs under the existing `entry.inflight` slot, so the first new submission
   * owns the mutex while the prior request is passively re-read; later distinct
   * submissions see BUSY and same-ID duplicates coalesce.
   *
   * The prior entry is released only on terminal evidence or a definitively
   * idle/unknown observation. A read error fails closed and keeps it active.
   */
  async function reconcileThenAdmit(entry, parsed, priorRequestId, signal) {
    try {
      const read = await readProjection(entry.executor, priorRequestId, {
        allowCreate: false,
        signal,
      });
      releaseIfSettled(
        entry,
        priorRequestId,
        read.projection.state,
        read.nativeState,
      );
      // If the prior request still owns the slot, it is genuinely outstanding
      // and the new request must not be admitted.
      if (entry.activeRequestId !== null) fail(429, "BUSY");
    } catch (error) {
      return failureResult(error, signal);
    }

    entry.activeRequestId = parsed.requestId;
    return admit(entry, parsed, signal);
  }

  function trackInflight(entry, parsed, operation) {
    entry.inflight = {
      requestId: parsed.requestId,
      task: parsed.task,
      promise: operation,
    };
    operation.finally(() => {
      if (entry.inflight?.promise === operation) entry.inflight = null;
    });
    return operation;
  }

  async function submitInner(input, signal) {
    const parsed = parseSubmit(input);
    const entry = entries.get(parsed.executorId);
    if (entry === undefined) fail(403, "EXECUTOR_NOT_ALLOWED");
    assertNotAborted(signal);

    const inflight = entry.inflight;
    if (inflight !== null) {
      if (inflight.requestId !== parsed.requestId) fail(429, "BUSY");
      if (inflight.task !== parsed.task) fail(400, "INVALID_REQUEST");
      return awaitAbortable(inflight.promise, signal);
    }

    if (entry.last !== null && entry.last.requestId === parsed.requestId) {
      if (entry.last.task !== parsed.task) fail(400, "INVALID_REQUEST");
      if (entry.last.attempted === true) {
        return awaitAbortable(reuseKnown(entry, parsed.requestId, parsed.task, signal), signal);
      }
    }

    if (entry.activeRequestId !== null) {
      if (entry.activeRequestId === parsed.requestId) {
        return awaitAbortable(
          reuseKnown(entry, parsed.requestId, parsed.task, signal),
          signal,
        );
      }
      // A different request is current. Take the inflight slot before the
      // asynchronous reconciliation so no second distinct request can race in.
      const priorRequestId = entry.activeRequestId;
      const operation = trackInflight(
        entry,
        parsed,
        Promise.resolve().then(() =>
          reconcileThenAdmit(entry, parsed, priorRequestId, signal),
        ),
      );
      return awaitAbortable(operation, signal);
    }

    entry.activeRequestId = parsed.requestId;
    const operation = trackInflight(entry, parsed, admit(entry, parsed, signal));
    return awaitAbortable(operation, signal);
  }

  async function resultInner(input, signal) {
    const parsed = parseResult(input);
    const entry = entries.get(parsed.executorId);
    if (entry === undefined) fail(403, "EXECUTOR_NOT_ALLOWED");
    assertNotAborted(signal);

    const inflight = entry.inflight;
    if (
      inflight !== null &&
      inflight.requestId === parsed.requestId &&
      entry.last?.requestId !== parsed.requestId
    ) {
      await awaitAbortable(inflight.promise, signal);
    }

    const capturedLast = entry.last;
    if (capturedLast !== null && capturedLast.requestId === parsed.requestId) {
      if (TERMINAL_STATES.has(capturedLast.state)) {
        // Revalidate the exact workspace binding before replaying cached data.
        try {
          await ensureSession(entry.executor, { allowCreate: false, signal });
        } catch (error) {
          return failureResult(error, signal);
        }
        return { status: 200, body: { ...capturedLast.body } };
      }
      let read;
      try {
        read = await readProjection(entry.executor, parsed.requestId, {
          allowCreate: false,
          signal,
        });
      } catch (error) {
        return failureResult(error, signal);
      }
      const { body, state } = successBody(
        entry.executor,
        parsed.requestId,
        read.projection,
        read.nativeState,
        "ADMISSION_UNCONFIRMED",
      );
      // A concurrent submit may have installed a newer current request while
      // this read was in flight. Only the same captured current request may
      // update memory or the per-executor lock.
      if (entry.last === capturedLast && entry.activeRequestId === parsed.requestId) {
        rememberResult(
          entry,
          parsed.requestId,
          capturedLast.task,
          state,
          body,
          capturedLast.attempted,
          capturedLast.accepted,
        );
        releaseIfSettled(entry, parsed.requestId, state, read.nativeState);
      }
      return { status: 200, body };
    }

    // Unknown request: read evidence only. This path never creates a session
    // and never sends task text.
    let read;
    try {
      read = await readProjection(entry.executor, parsed.requestId, {
        allowCreate: false,
        signal,
      });
    } catch (error) {
      return failureResult(error, signal);
    }
    const { body } = successBody(
      entry.executor,
      parsed.requestId,
      read.projection,
      read.nativeState,
      "ADMISSION_UNCONFIRMED",
    );
    // A result for a historical or unknown request is read-only: it must not
    // create/overwrite entry.last or disturb the active current request.
    return { status: 200, body };
  }

  async function submit(input, signal) {
    try {
      return await submitInner(input, signal);
    } catch (error) {
      return failureResult(error, signal);
    }
  }

  async function result(input, signal) {
    try {
      return await resultInner(input, signal);
    } catch (error) {
      return failureResult(error, signal);
    }
  }

  return { submit, result };
}
