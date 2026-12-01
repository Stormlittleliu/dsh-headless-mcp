import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createConnection, createServer as createNetServer } from "node:net";
import { test } from "node:test";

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

function makeContext(prompt) {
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

  Object.defineProperty(ctx, "effectCalls", { get: () => effectCalls });
  Object.defineProperty(ctx, "disposerCount", { get: () => disposers.length });
  return ctx;
}

async function startHost(prompt, config = {}) {
  const port = config.port ?? (await freePort());
  const authToken = config.token ?? token();
  const ctx = makeContext(prompt);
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
  const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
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
    { ...valid, allowedSessionIds: ["bad session"] },
    { ...valid, allowedSessionIds: "session-1" },
  ];

  for (const config of invalid) {
    await assert.rejects(apply(ctx, config), /dsh-desktop-session-host: config/);
  }
  assert.equal(effects, 0);
});
