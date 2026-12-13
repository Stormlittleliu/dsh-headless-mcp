import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createConnection, createServer as createNetServer } from "node:net";
import { test } from "node:test";

import { createDesktopExecution } from "../execution.mjs";
import { apply, inject, name } from "../index.mjs";

const SESSION_ID = "session-alpha.1:beta";

function token() {
  return randomBytes(32).toString("hex");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function freePort() {
  const server = await import("node:net").then(({ createServer }) => createServer());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(250, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitForListening(port) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await canConnect(port)) return;
    await delay(10);
  }
  throw new Error(`host did not listen on 127.0.0.1:${port}`);
}

async function waitForClosed(port) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!(await canConnect(port))) return;
    await delay(10);
  }
  throw new Error(`host still listening on 127.0.0.1:${port}`);
}

function makeContext(prompt, extras = {}) {
  const disposers = [];
  let disposal;
  let effectCalls = 0;

  const ctx = {
    sessionController: { prompt },
    async effect(factory) {
      effectCalls += 1;
      const dispose = await factory();
      assert.equal(typeof dispose, "function");
      disposers.push(dispose);
    },
    dispose() {
      if (disposal === undefined) {
        disposal = (async () => {
          while (disposers.length > 0) {
            await disposers.pop()();
          }
        })();
      }
      return disposal;
    },
  };

  const { sessionController: extraSessionController, ...rest } = extras;
  Object.assign(ctx, rest);
  Object.assign(ctx.sessionController, extraSessionController);

  Object.defineProperty(ctx, "effectCalls", { get: () => effectCalls });
  Object.defineProperty(ctx, "disposerCount", { get: () => disposers.length });
  return ctx;
}

async function startHost(prompt, config = {}, extras = {}) {
  const port = config.port ?? (await freePort());
  const authToken = config.token ?? token();
  const ctx = makeContext(prompt, extras);
  await apply(ctx, {
    port,
    token: authToken,
    allowedSessionIds: [SESSION_ID],
    ...config,
  });
  await waitForListening(port);
  return { port, token: authToken, ctx };
}

async function post(port, authToken, body, options = {}) {
  const headers = {
    "content-type": "application/json",
    ...(authToken === undefined ? {} : { authorization: `Bearer ${authToken}` }),
    ...options.headers,
  };
  const method = options.method ?? "POST";
  const path = options.path ?? "/v1/messages";
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD"
      ? {}
      : { body: options.body ?? JSON.stringify(body) }),
    redirect: "error",
  });
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

function standardBody(overrides = {}) {
  return {
    sessionId: SESSION_ID,
    requestId: "request-1",
    text: "Continue with the next step.",
    ...overrides,
  };
}

const WORKSPACE_ID = "workspace-1";
const EXECUTOR_ID = "executor-1";
const EXECUTOR_SESSION_ID = "session-exec.1";

function executorConfig(overrides = {}) {
  return {
    id: EXECUTOR_ID,
    workspaceId: WORKSPACE_ID,
    sessionId: EXECUTOR_SESSION_ID,
    ...overrides,
  };
}

function executeBody(overrides = {}) {
  return {
    executorId: EXECUTOR_ID,
    requestId: "exec-request-1",
    task: "Run the desktop task.",
    ...overrides,
  };
}

function resultBody(overrides = {}) {
  return {
    executorId: EXECUTOR_ID,
    requestId: "exec-request-1",
    ...overrides,
  };
}

function runningEvents(rpcId, turn = 1, startSeq = 0) {
  return [
    { seq: startSeq, type: "turn/start", data: { turn } },
    {
      seq: startSeq + 1,
      type: "user/message",
      data: {
        turn,
        step: 1,
        source: { kind: "user", rpcId },
        content: [{ type: "text", text: "desktop task" }],
      },
    },
  ];
}

function completedEvents(rpcId, report, turn = 1, startSeq = 0) {
  return [
    ...runningEvents(rpcId, turn, startSeq),
    {
      seq: startSeq + 2,
      type: "assistant/message",
      data: {
        turn,
        step: 1,
        message: { content: [{ type: "text", text: report }] },
      },
    },
    {
      seq: startSeq + 3,
      type: "turn/end",
      data: { turn, reason: { kind: "completed" } },
    },
  ];
}

function failedEvents(rpcId, nativeReason, turn = 1, startSeq = 0) {
  return [
    ...runningEvents(rpcId, turn, startSeq),
    {
      seq: startSeq + 2,
      type: "turn/end",
      data: { turn, reason: { kind: nativeReason } },
    },
  ];
}

function removedQueueEvents(rpcId) {
  const message = { source: { kind: "user", rpcId } };
  return [
    {
      seq: 0,
      type: "agent/inbox/spliced",
      data: { target: "next-turn", start: 0, removedCount: 0, inserted: [message] },
    },
    {
      seq: 1,
      type: "agent/inbox/spliced",
      data: { target: "next-turn", start: 0, removedCount: 1, inserted: [] },
    },
  ];
}

function executionStubs() {
  return {
    workspaceRegistry: {
      async get(workspaceId) {
        return workspaceId === WORKSPACE_ID
          ? { id: workspaceId, sessionIds: [EXECUTOR_SESSION_ID] }
          : null;
      },
    },
    sessionQuery: {
      async observeSession(sessionId) {
        return { header: { id: sessionId }, events: [] };
      },
    },
    sessionController: {
      async state(request) {
        assert.equal(request.sessionId, EXECUTOR_SESSION_ID);
        return { running: false, queue: [], pendingInput: [] };
      },
      async create() {
        throw new Error("an existing executor session must be reused");
      },
    },
  };
}

test("package exports the Cordis identity", () => {
  assert.equal(name, "dsh-desktop-session-host");
  assert.deepEqual(inject, ["sessionController"]);
  assert.equal(typeof apply, "function");
});

test("accepts one valid prompt and returns the queue receipt", async (t) => {
  const calls = [];
  const { port, token: authToken, ctx } = await startHost(async (request, signal) => {
    calls.push({ request, signal });
    return { accepted: true };
  });
  t.after(() => ctx.dispose());

  const body = standardBody();
  const response = await post(port, authToken, body);

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    accepted: true,
    sessionId: body.sessionId,
    requestId: body.requestId,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].request, {
    sessionId: body.sessionId,
    requestId: body.requestId,
    content: [{ type: "text", text: body.text }],
    mode: "queue",
  });
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(calls[0].signal.aborted, false);

  const unknown = await post(port, authToken, body, { method: "GET" });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { error: { code: "NOT_FOUND" } });
  assert.equal(calls.length, 1);
});

test("rejects auth, validation, and allowlist failures without side effects", async (t) => {
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(async () => {
    calls += 1;
    return { accepted: true };
  });
  t.after(() => ctx.dispose());

  const cases = [
    [await post(port, undefined, standardBody(), { body: undefined }), 401, "UNAUTHORIZED"],
    [await post(port, "a".repeat(64), standardBody()), 401, "UNAUTHORIZED"],
    [await post(port, authToken, standardBody(), { headers: { "content-type": "text/plain" } }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, null, { body: "{" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, standardBody({ extra: true })), 400, "INVALID_REQUEST"],
    [await post(port, authToken, standardBody({ text: "   " })), 400, "INVALID_REQUEST"],
    [await post(port, authToken, standardBody({ text: "x".repeat(8193) })), 400, "INVALID_REQUEST"],
    [await post(port, authToken, standardBody({ sessionId: "bad session" })), 400, "INVALID_REQUEST"],
    [await post(port, authToken, standardBody({ requestId: "r".repeat(129) })), 400, "INVALID_REQUEST"],
    [await post(port, authToken, standardBody({ sessionId: "not-allowed" })), 403, "SESSION_NOT_ALLOWED"],
    [await post(port, authToken, standardBody(), { body: JSON.stringify(standardBody()).padEnd(70000, " ") }), 413, "PAYLOAD_TOO_LARGE"],
  ];

  for (const [response, status, code] of cases) {
    assert.equal(response.status, status);
    assert.deepEqual(response.body, { error: { code } });
  }
  assert.equal(calls, 0);

  const options = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "OPTIONS",
    headers: { origin: "http://127.0.0.1", "access-control-request-method": "POST" },
  });
  assert.equal(options.status, 404);
  assert.equal(options.headers.get("access-control-allow-origin"), null);
  assert.equal(calls, 0);
});

test("shares one pending delivery for repeated session/request IDs", async (t) => {
  const gate = deferred();
  const seen = [];
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(async (request) => {
    calls += 1;
    seen.push(request);
    return gate.promise;
  });
  t.after(() => ctx.dispose());

  const body = standardBody({ requestId: "same-request" });
  const first = post(port, authToken, body);
  while (seen.length === 0) await delay(5);
  const second = post(port, authToken, body);
  await delay(100);
  assert.equal(calls, 1);

  gate.resolve({ accepted: true });
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.deepEqual(one.body, { accepted: true, sessionId: body.sessionId, requestId: body.requestId });
  assert.deepEqual(two.body, one.body);
  assert.equal(calls, 1);
  assert.equal(seen[0].requestId, "same-request");
});

test("replays an accepted receipt for sequential duplicates without redelivery", async (t) => {
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(async () => {
    calls += 1;
    return { accepted: true };
  });
  t.after(() => ctx.dispose());

  const body = standardBody({ requestId: "sequential-replay" });
  const first = await post(port, authToken, body);
  assert.equal(first.status, 200);
  assert.equal(calls, 1);

  const second = await post(port, authToken, body);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(calls, 1);
});

test("allows retry after a failed delivery but caches only explicit acceptance", async (t) => {
  let mode = "refuse";
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(async () => {
    calls += 1;
    if (mode === "throw") throw new Error("secret transport detail");
    if (mode === "refuse") return { accepted: false };
    return { accepted: true };
  });
  t.after(() => ctx.dispose());

  const body = standardBody({ requestId: "retry-request" });
  const refused = await post(port, authToken, body);
  assert.equal(refused.status, 502);
  assert.equal(calls, 1);

  mode = "accept";
  const accepted = await post(port, authToken, body);
  assert.equal(accepted.status, 200);
  assert.equal(calls, 2);

  const replayed = await post(port, authToken, body);
  assert.equal(replayed.status, 200);
  assert.equal(calls, 2);

  mode = "throw";
  const thrownBody = standardBody({ requestId: "thrown-request" });
  const thrown = await post(port, authToken, thrownBody);
  assert.equal(thrown.status, 502);
  assert.equal(calls, 3);

  mode = "accept";
  const retried = await post(port, authToken, thrownBody);
  assert.equal(retried.status, 200);
  assert.equal(calls, 4);
});

test("bounds accepted receipts and expires them monotonically", async (t) => {
  let clock = 1000;
  t.mock.method(performance, "now", () => clock);
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(async () => {
    calls += 1;
    return { accepted: true };
  });
  t.after(() => ctx.dispose());

  for (let index = 0; index < 512; index += 1) {
    const response = await post(port, authToken, standardBody({ requestId: `receipt-${index}` }));
    assert.equal(response.status, 200);
  }
  assert.equal(calls, 512);

  const overflow = await post(port, authToken, standardBody({ requestId: "receipt-overflow" }));
  assert.equal(overflow.status, 429);
  assert.deepEqual(overflow.body, { error: { code: "BUSY" } });
  assert.equal(calls, 512);

  const replay = await post(port, authToken, standardBody({ requestId: "receipt-0" }));
  assert.equal(replay.status, 200);
  assert.equal(calls, 512);

  clock += 10 * 60 * 1000;
  const expired = await post(port, authToken, standardBody({ requestId: "receipt-expired" }));
  assert.equal(expired.status, 200);
  assert.equal(calls, 513);
});

test("maps host refusal and host errors to DELIVERY_FAILED", async (t) => {
  let mode = "refuse";
  const { port, token: authToken, ctx } = await startHost(async () => {
    if (mode === "throw") throw new Error("secret transport detail");
    return { accepted: false };
  });
  t.after(() => ctx.dispose());

  const refused = await post(port, authToken, standardBody({ requestId: "refused" }));
  assert.equal(refused.status, 502);
  assert.deepEqual(refused.body, { error: { code: "DELIVERY_FAILED" } });

  mode = "throw";
  const failed = await post(port, authToken, standardBody({ requestId: "thrown" }));
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.body, { error: { code: "DELIVERY_FAILED" } });
  assert.equal(JSON.stringify(failed.body).includes("secret"), false);
});

test("bounds outstanding unique deliveries at 32 and replays settled receipts", async (t) => {
  const gate = deferred();
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(async () => {
    calls += 1;
    return gate.promise;
  });
  t.after(() => ctx.dispose());

  const requests = [];
  const started = deferred();
  const allStarted = (async () => {
    while (calls < 32) await delay(5);
    started.resolve();
    return started.promise;
  })();

  for (let index = 0; index < 32; index += 1) {
    requests.push(post(port, authToken, standardBody({ requestId: `cap-${index}` })));
  }
  await allStarted;
  assert.equal(calls, 32);

  const busy = await post(port, authToken, standardBody({ requestId: "cap-overflow" }));
  assert.equal(busy.status, 429);
  assert.deepEqual(busy.body, { error: { code: "BUSY" } });
  assert.equal(calls, 32);

  gate.resolve({ accepted: true });
  const responses = await Promise.all(requests);
  for (const response of responses) assert.equal(response.status, 200);

  const again = await post(port, authToken, standardBody({ requestId: "cap-0" }));
  assert.equal(again.status, 200);
  assert.equal(calls, 32);
});

function beginPartialPost(port, authToken, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ port, host: "127.0.0.1" }, () => {
      socket.write(
        `POST /v1/messages HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Authorization: Bearer ${authToken}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n` +
          payload.slice(0, 4),
      );
      resolve(socket);
    });
    socket.on("error", reject);
  });
}

test("dispose aborts pending delivery and stops listening", async (t) => {
  let signal;
  const started = deferred();
  const { port, token: authToken, ctx } = await startHost(async (_request, promptSignal) => {
    signal = promptSignal;
    started.resolve();
    return new Promise((_resolve, reject) => {
      promptSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  t.after(() => ctx.dispose());

  const pending = post(port, authToken, standardBody()).catch((error) => error);
  await started.promise;
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);

  const first = ctx.dispose();
  const second = ctx.dispose();
  assert.equal(signal.aborted, true);
  await Promise.all([first, second]);
  await waitForClosed(port);
  await pending;
});

test("startup bind conflict rejects without leaking a listener or disposer", async (t) => {
  const occupied = createNetServer();
  await new Promise((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen(0, "127.0.0.1", resolve);
  });
  const { port } = occupied.address();
  let blockerClosed = false;
  const closeBlocker = () =>
    new Promise((resolve) => {
      if (blockerClosed) {
        resolve();
        return;
      }
      blockerClosed = true;
      occupied.close(() => resolve());
    });
  t.after(closeBlocker);

  const ctx = makeContext(async () => ({ accepted: true }));
  await assert.rejects(
    apply(ctx, {
      port,
      token: token(),
      allowedSessionIds: [SESSION_ID],
    }),
    { code: "EADDRINUSE" },
  );
  assert.equal(ctx.effectCalls, 1);
  assert.equal(ctx.disposerCount, 0);
  await ctx.dispose();

  await closeBlocker();
  const restarted = await startHost(async () => ({ accepted: true }), { port });
  t.after(() => restarted.ctx.dispose());
  assert.equal(await canConnect(port), true);
});

test("async dispose drains pending admission, refuses new ones, and reuses the port", async (t) => {
  const gate = deferred();
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(async () => {
    calls += 1;
    return gate.promise;
  });
  t.after(() => ctx.dispose());

  const reading = await beginPartialPost(
    port,
    authToken,
    standardBody({ requestId: "reading-id" }),
  );
  const pending = post(port, authToken, standardBody({ requestId: "reuse-id" })).catch(
    (error) => error,
  );
  while (calls === 0) await delay(5);

  let disposalSettled = false;
  const disposal = ctx.dispose().then(() => {
    disposalSettled = true;
  });

  await delay(50);
  assert.equal(disposalSettled, false);
  assert.equal(calls, 1);

  await waitForClosed(port);

  const refused = await post(port, authToken, standardBody({ requestId: "after-dispose" }))
    .then(() => "response", () => "refused");
  assert.equal(refused, "refused");
  assert.equal(calls, 1);

  gate.resolve({ accepted: true });
  await pending;
  await disposal;
  assert.equal(disposalSettled, true);
  assert.equal(reading.destroyed, true);
  assert.equal(calls, 1);

  const restarted = await startHost(async () => ({ accepted: true }), { port });
  t.after(() => restarted.ctx.dispose());
  const again = await post(port, restarted.token, standardBody({ requestId: "reuse-id" }));
  assert.equal(again.status, 200);
});

test("does not expose execution routes unless executors are configured", async (t) => {
  let calls = 0;
  const prompt = async () => {
    calls += 1;
    return { accepted: true };
  };
  const { port, token: authToken, ctx } = await startHost(prompt);
  t.after(() => ctx.dispose());

  for (const [path, body] of [
    ["/v1/execute", executeBody()],
    ["/v1/result", resultBody()],
  ]) {
    const response = await post(port, authToken, body, { path });
    assert.equal(response.status, 404);
    assert.deepEqual(response.body, { error: { code: "NOT_FOUND" } });
  }

  const empty = await startHost(prompt, { executors: [] });
  t.after(() => empty.ctx.dispose());
  const notOptedIn = await post(empty.port, empty.token, executeBody(), {
    path: "/v1/execute",
  });
  assert.equal(notOptedIn.status, 404);
  assert.deepEqual(notOptedIn.body, { error: { code: "NOT_FOUND" } });
  assert.equal(calls, 0);
});

test("execution routes isolate auth, paths, content, and strict bodies", async (t) => {
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(
    async () => {
      calls += 1;
      return { accepted: true };
    },
    { executors: [executorConfig()] },
    executionStubs(),
  );
  t.after(() => ctx.dispose());

  const cases = [
    [await post(port, undefined, executeBody(), { path: "/v1/execute", body: "{" }), 401, "UNAUTHORIZED"],
    [await post(port, "b".repeat(64), executeBody(), { path: "/v1/result" }), 401, "UNAUTHORIZED"],
    [await post(port, authToken, executeBody(), { path: "/v1/execute", method: "GET" }), 404, "NOT_FOUND"],
    [await post(port, authToken, executeBody(), { path: "/v1/execute/" }), 404, "NOT_FOUND"],
    [await post(port, authToken, executeBody(), { path: "/v1/execute?retry=1" }), 404, "NOT_FOUND"],
    [await post(port, authToken, resultBody(), { path: "/v1/result/extra" }), 404, "NOT_FOUND"],
    [await post(port, authToken, executeBody(), { path: "/v1/execute", headers: { "content-type": "text/plain" } }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody(), { path: "/v1/execute", body: "{" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody({ extra: true }), { path: "/v1/execute" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, standardBody(), { path: "/v1/execute" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody(), { path: "/v1/result" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody({ task: "   " }), { path: "/v1/execute" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody({ task: "x".repeat(8193) }), { path: "/v1/execute" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, resultBody({ requestId: "r".repeat(129) }), { path: "/v1/result" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody({ requestId: "exec-request-1\n" }), { path: "/v1/execute" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody({ executorId: "executor-1\n" }), { path: "/v1/execute" }), 400, "INVALID_REQUEST"],
    [await post(port, authToken, executeBody({ executorId: "not-configured" }), { path: "/v1/execute" }), 403, "EXECUTOR_NOT_ALLOWED"],
    [await post(port, authToken, executeBody(), { path: "/v1/execute", body: JSON.stringify(executeBody()).padEnd(70000, " ") }), 413, "PAYLOAD_TOO_LARGE"],
  ];

  for (const [response, status, code] of cases) {
    assert.equal(response.status, status);
    assert.deepEqual(response.body, { error: { code } });
  }
  assert.equal(calls, 0);
});

test("submits and observes an executor without widening send access", async (t) => {
  const calls = [];
  const { port, token: authToken, ctx } = await startHost(
    async (request) => {
      calls.push(request);
      return { accepted: true };
    },
    { executors: [executorConfig()] },
    executionStubs(),
  );
  t.after(() => ctx.dispose());

  const submitted = await post(port, authToken, executeBody(), { path: "/v1/execute" });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.executorId, EXECUTOR_ID);
  assert.equal(submitted.body.sessionId, EXECUTOR_SESSION_ID);
  assert.equal(submitted.body.requestId, "exec-request-1");
  assert.equal(submitted.body.state, "unknown");
  assert.equal(Object.hasOwn(submitted.body, "report"), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].requestId, "dsh-desktop-exec-v1:exec-request-1");
  assert.equal(calls[0].sessionId, EXECUTOR_SESSION_ID);
  assert.deepEqual(calls[0].content, [{ type: "text", text: "Run the desktop task." }]);
  assert.equal(calls[0].mode, "queue");

  const observed = await post(port, authToken, resultBody(), { path: "/v1/result" });
  assert.equal(observed.status, 200);
  assert.equal(observed.body.executorId, EXECUTOR_ID);
  assert.equal(observed.body.requestId, "exec-request-1");
  assert.equal(observed.body.state, "unknown");
  assert.equal(Object.hasOwn(observed.body, "report"), false);
  assert.equal(calls.length, 1);

  const executorSend = await post(
    port,
    authToken,
    standardBody({ sessionId: EXECUTOR_SESSION_ID, requestId: "send-executor" }),
  );
  assert.equal(executorSend.status, 403);
  assert.deepEqual(executorSend.body, { error: { code: "SESSION_NOT_ALLOWED" } });
  assert.equal(calls.length, 1);

  const send = await post(port, authToken, standardBody({ requestId: "legacy-still-sends" }));
  assert.equal(send.status, 200);
  assert.deepEqual(send.body, {
    accepted: true,
    sessionId: SESSION_ID,
    requestId: "legacy-still-sends",
  });
  assert.equal(calls.length, 2);

  const wrongExecutor = await post(
    port,
    authToken,
    executeBody({ executorId: SESSION_ID, requestId: "exec-via-send-id" }),
    { path: "/v1/execute" },
  );
  assert.equal(wrongExecutor.status, 403);
  assert.deepEqual(wrongExecutor.body, { error: { code: "EXECUTOR_NOT_ALLOWED" } });
  assert.equal(calls.length, 2);
});

test("permits an empty send allowlist only when executors are configured", async (t) => {
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(
    async () => {
      calls += 1;
      return { accepted: true };
    },
    { allowedSessionIds: [], executors: [executorConfig()] },
    executionStubs(),
  );
  t.after(() => ctx.dispose());

  const send = await post(port, authToken, standardBody());
  assert.equal(send.status, 403);
  assert.deepEqual(send.body, { error: { code: "SESSION_NOT_ALLOWED" } });
  assert.equal(calls, 0);

  const executed = await post(port, authToken, executeBody(), { path: "/v1/execute" });
  assert.equal(executed.status, 200);
  assert.equal(executed.body.state, "unknown");
  assert.equal(calls, 1);
});

test("requires execution services at call time, not host startup", async (t) => {
  let calls = 0;
  const { port, token: authToken, ctx } = await startHost(
    async () => {
      calls += 1;
      return { accepted: true };
    },
    { executors: [executorConfig()] },
  );
  t.after(() => ctx.dispose());

  const unavailable = await post(port, authToken, executeBody(), { path: "/v1/execute" });
  assert.equal(unavailable.status, 502);
  assert.deepEqual(unavailable.body, { error: { code: "EXECUTION_UNAVAILABLE" } });
  assert.equal(JSON.stringify(unavailable.body).includes("workspaceRegistry"), false);
  assert.equal(calls, 0);

  const send = await post(port, authToken, standardBody({ requestId: "still-legacy" }));
  assert.equal(send.status, 200);
  assert.equal(calls, 1);
});

test("replays prior native admission without delivery after restart", async (t) => {
  let calls = 0;
  const prefix = "dsh-desktop-exec-v1:";
  let events = completedEvents(`${prefix}exec-request-1`, "prior report");
  const stubs = executionStubs();
  stubs.sessionQuery.observeSession = async (sessionId) => ({
    header: { id: sessionId },
    events,
    [Symbol.dispose]() {},
  });
  const { port, token: authToken, ctx } = await startHost(
    async () => {
      calls += 1;
      return { accepted: true };
    },
    { executors: [executorConfig()] },
    stubs,
  );
  t.after(() => ctx.dispose());

  const prior = await post(port, authToken, executeBody(), { path: "/v1/execute" });
  assert.equal(prior.status, 200);
  assert.equal(prior.body.state, "completed");
  assert.equal(prior.body.turn, 1);
  assert.equal(prior.body.report, "prior report");
  assert.equal(calls, 0);

  events = failedEvents(`${prefix}exec-request-2`, "error");
  const failed = await post(
    port,
    authToken,
    executeBody({ requestId: "exec-request-2" }),
    { path: "/v1/execute" },
  );
  assert.equal(failed.status, 200);
  assert.equal(failed.body.state, "failed");
  assert.equal(failed.body.reason, "error");
  assert.equal(calls, 0);
});

test("does not resend an admission whose queue evidence was removed", async (t) => {
  let calls = 0;
  const prefix = "dsh-desktop-exec-v1:";
  const stubs = executionStubs();
  stubs.sessionQuery.observeSession = async (sessionId) => ({
    header: { id: sessionId },
    events: removedQueueEvents(`${prefix}exec-request-1`),
    [Symbol.dispose]() {},
  });
  const { port, token: authToken, ctx } = await startHost(
    async () => {
      calls += 1;
      return { accepted: true };
    },
    { executors: [executorConfig()] },
    stubs,
  );
  t.after(() => ctx.dispose());

  const submitted = await post(port, authToken, executeBody(), { path: "/v1/execute" });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.state, "unknown");
  assert.equal(submitted.body.reason, "ADMISSION_UNCONFIRMED");
  assert.equal(calls, 0);

  const observed = await post(port, authToken, resultBody(), { path: "/v1/result" });
  assert.equal(observed.status, 200);
  assert.equal(observed.body.state, "unknown");
  assert.equal(observed.body.reason, "ADMISSION_UNCONFIRMED");
  assert.equal(calls, 0);
});

test("cold native state cannot bypass durable ordinary queued input", async () => {
  let calls = 0;
  let observations = 0;
  const stubs = executionStubs();
  stubs.sessionQuery.observeSession = async (sessionId) => {
    observations += 1;
    return {
      header: { id: sessionId },
      events: [
        {
          seq: 0,
          type: "agent/inbox/spliced",
          data: {
            target: "next-turn",
            start: 0,
            removedCount: 0,
            inserted: [
              {
                source: {
                  kind: "user",
                  rpcId: "dsh-desktop-exec-v1:another-user-request",
                },
              },
            ],
          },
        },
      ],
      [Symbol.dispose]() {},
    };
  };
  // Native state reports a cold session even though the durable inbox holds
  // another user's ordinary request.
  stubs.sessionController.state = async () => ({
    active: false,
    running: false,
    queue: null,
  });
  const execution = createDesktopExecution(
    stubs,
    [executorConfig()],
    async () => {
      calls += 1;
      return true;
    },
  );

  const busy = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: "exec-request-1",
    task: "Run the desktop task.",
  });
  assert.equal(busy.status, 429);
  assert.deepEqual(busy.body, { error: { code: "BUSY" } });
  assert.equal(calls, 0);
  assert.equal(observations, 1);
});

test("a historical result cannot overwrite the active request", async () => {
  const prefix = "dsh-desktop-exec-v1:";
  const requestA = "stale-result-a";
  const requestB = "stale-result-b";
  const completedA = completedEvents(`${prefix}${requestA}`, "A report");
  let events = [];
  const deliveries = [];
  const stubs = executionStubs();
  stubs.sessionQuery.observeSession = async (sessionId) => ({
    header: { id: sessionId },
    events,
    [Symbol.dispose]() {},
  });
  const execution = createDesktopExecution(
    stubs,
    [executorConfig()],
    async (_sessionId, rpcId, task) => {
      deliveries.push({ rpcId, task });
      if (rpcId === `${prefix}${requestA}`) {
        events = runningEvents(rpcId);
      } else if (rpcId === `${prefix}${requestB}`) {
        events = [...completedA, ...runningEvents(rpcId, 2, 10)];
      }
      return true;
    },
  );

  const submittedA = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestA,
    task: "request A",
  });
  assert.equal(submittedA.status, 200);
  assert.equal(submittedA.body.state, "running");

  events = completedA;
  const completed = await execution.result({
    executorId: EXECUTOR_ID,
    requestId: requestA,
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.state, "completed");
  assert.equal(completed.body.report, "A report");

  const submittedB = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestB,
    task: "request B",
  });
  assert.equal(submittedB.status, 200);
  assert.equal(submittedB.body.state, "running");

  const historical = await execution.result({
    executorId: EXECUTOR_ID,
    requestId: requestA,
  });
  assert.equal(historical.status, 200);
  assert.equal(historical.body.state, "completed");
  assert.equal(historical.body.report, "A report");

  const replayedB = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestB,
    task: "request B",
  });
  assert.equal(replayedB.status, 200);
  assert.equal(replayedB.body.state, "running");
  assert.equal(deliveries.length, 2);
});

test("admits a new request after an unpolled completion but rejects a running prior", async () => {
  const prefix = "dsh-desktop-exec-v1:";
  const requestOne = "unpolled-r1";
  const requestTwo = "unpolled-r2";
  const requestThree = "unpolled-r3";
  const runningOne = runningEvents(`${prefix}${requestOne}`);
  const completedOne = completedEvents(`${prefix}${requestOne}`, "R1 report");
  let events = [];
  let running = false;
  const deliveries = [];
  const stubs = executionStubs();
  stubs.sessionQuery.observeSession = async (sessionId) => ({
    header: { id: sessionId },
    events,
    [Symbol.dispose]() {},
  });
  stubs.sessionController.state = async () => ({
    running,
    queue: [],
    pendingInput: [],
  });
  const execution = createDesktopExecution(
    stubs,
    [executorConfig()],
    async (_sessionId, rpcId, task) => {
      deliveries.push({ rpcId, task });
      if (rpcId === `${prefix}${requestOne}`) {
        events = runningOne;
        running = true;
      } else if (rpcId === `${prefix}${requestTwo}`) {
        events = [
          ...completedOne,
          ...runningEvents(`${prefix}${requestTwo}`, 2, 10),
        ];
        running = true;
      }
      return true;
    },
  );

  const first = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestOne,
    task: "first task",
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.state, "running");

  // R1 finishes, but its caller never polls /v1/result.
  events = completedOne;
  running = false;

  const second = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestTwo,
    task: "second task",
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.state, "running");
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[1].rpcId, `${prefix}${requestTwo}`);

  // A genuinely running prior still rejects a distinct request as busy.
  const third = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestThree,
    task: "third task",
  });
  assert.equal(third.status, 429);
  assert.deepEqual(third.body, { error: { code: "BUSY" } });
  assert.equal(deliveries.length, 2);
});

test("the first new submission owns the mutex across prior reconciliation", async () => {
  const prefix = "dsh-desktop-exec-v1:";
  const requestOne = "mutex-r1";
  const requestTwo = "mutex-r2";
  const requestThree = "mutex-r3";
  const runningOne = runningEvents(`${prefix}${requestOne}`);
  const completedOne = completedEvents(`${prefix}${requestOne}`, "R1 report");
  const gate = deferred();
  const entered = deferred();
  let blockObserve = false;
  let events = [];
  let running = false;
  const deliveries = [];
  const stubs = executionStubs();
  stubs.sessionQuery.observeSession = async (sessionId) => {
    if (blockObserve) {
      blockObserve = false;
      entered.resolve();
      await gate.promise;
    }
    return { header: { id: sessionId }, events, [Symbol.dispose]() {} };
  };
  stubs.sessionController.state = async () => ({
    running,
    queue: [],
    pendingInput: [],
  });
  const execution = createDesktopExecution(
    stubs,
    [executorConfig()],
    async (_sessionId, rpcId, task) => {
      deliveries.push({ rpcId, task });
      if (rpcId === `${prefix}${requestOne}`) {
        events = runningOne;
        running = true;
      } else if (rpcId === `${prefix}${requestTwo}`) {
        events = [
          ...completedOne,
          ...runningEvents(`${prefix}${requestTwo}`, 2, 10),
        ];
        running = true;
      }
      return true;
    },
  );

  const first = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestOne,
    task: "first task",
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.state, "running");

  events = completedOne;
  running = false;
  blockObserve = true;

  const second = execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestTwo,
    task: "second task",
  });
  await entered.promise;

  // A distinct concurrent submission sees the reconciliation in flight.
  const third = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestThree,
    task: "third task",
  });
  assert.equal(third.status, 429);
  assert.deepEqual(third.body, { error: { code: "BUSY" } });
  assert.equal(deliveries.length, 1);

  // Same-ID duplicates coalesce on the first new submission's operation.
  const duplicate = execution.submit({
    executorId: EXECUTOR_ID,
    requestId: requestTwo,
    task: "second task",
  });
  gate.resolve();

  const [one, two] = await Promise.all([second, duplicate]);
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.deepEqual(two.body, one.body);
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[1].rpcId, `${prefix}${requestTwo}`);
});

test("moved or detached sessions cannot replay cached terminal reports", async () => {
  const prefix = "dsh-desktop-exec-v1:";
  const requestId = "detached-report";
  const report = "cached secret report";
  const completed = completedEvents(`${prefix}${requestId}`, report);
  let events = [];
  let member = true;
  let exists = true;
  const stubs = executionStubs();
  stubs.workspaceRegistry.get = async (workspaceId) =>
    workspaceId === WORKSPACE_ID
      ? {
          id: workspaceId,
          sessionIds: member ? [EXECUTOR_SESSION_ID] : [],
        }
      : null;
  stubs.sessionQuery.observeSession = async (sessionId) => {
    if (!exists) {
      const error = new Error("session not found");
      error.code = "SESSION_QUERY_SESSION_NOT_FOUND";
      throw error;
    }
    return { header: { id: sessionId }, events, [Symbol.dispose]() {} };
  };
  const execution = createDesktopExecution(
    stubs,
    [executorConfig()],
    async (_sessionId, rpcId) => {
      if (rpcId === `${prefix}${requestId}`) events = completed;
      return true;
    },
  );

  const submitted = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId,
    task: "detached task",
  });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.state, "completed");
  assert.equal(submitted.body.report, report);

  // The session still exists but is detached from the bound workspace.
  member = false;
  const detachedResult = await execution.result({
    executorId: EXECUTOR_ID,
    requestId,
  });
  assert.equal(detachedResult.status, 403);
  assert.deepEqual(detachedResult.body, {
    error: { code: "SESSION_NOT_ALLOWED" },
  });
  assert.equal(JSON.stringify(detachedResult.body).includes(report), false);

  const detachedSubmit = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId,
    task: "detached task",
  });
  assert.equal(detachedSubmit.status, 403);
  assert.equal(JSON.stringify(detachedSubmit.body).includes(report), false);

  // A session that no longer exists is likewise denied cached replay.
  exists = false;
  const missingResult = await execution.result({
    executorId: EXECUTOR_ID,
    requestId,
  });
  assert.equal(missingResult.status, 404);
  assert.deepEqual(missingResult.body, {
    error: { code: "SESSION_NOT_FOUND" },
  });
  assert.equal(JSON.stringify(missingResult.body).includes(report), false);

  const missingSubmit = await execution.submit({
    executorId: EXECUTOR_ID,
    requestId,
    task: "detached task",
  });
  assert.equal(missingSubmit.status, 404);
  assert.equal(JSON.stringify(missingSubmit.body).includes(report), false);
});

test("requires explicit valid configuration", async () => {
  const valid = {
    port: 17373,
    token: "a".repeat(64),
    allowedSessionIds: [SESSION_ID],
  };
  let effects = 0;
  const ctx = {
    sessionController: { prompt: async () => ({ accepted: true }) },
    async effect() {
      effects += 1;
    },
  };

  const invalid = [
    null,
    [],
    { ...valid, port: 0 },
    { ...valid, port: 65536 },
    { ...valid, port: 1.5 },
    { ...valid, port: "17373" },
    { ...valid, token: "a".repeat(63) },
    { ...valid, token: "g".repeat(64) },
    { ...valid, token: 42 },
    { ...valid, allowedSessionIds: [] },
    { ...valid, allowedSessionIds: [], executors: [] },
    { ...valid, allowedSessionIds: ["bad session"] },
    { ...valid, allowedSessionIds: "session-1" },
    { ...valid, executors: "executor-1" },
    { ...valid, executors: [null] },
    { ...valid, executors: [{ id: EXECUTOR_ID, workspaceId: WORKSPACE_ID }] },
    { ...valid, executors: [executorConfig({ sessionId: SESSION_ID })] },
    { ...valid, allowedSessionIds: [], executors: [executorConfig({ sessionId: "bad session" })] },
  ];

  for (const config of invalid) {
    await assert.rejects(apply(ctx, config), /dsh-desktop-session-host: config/);
  }
  assert.equal(effects, 0);
});
