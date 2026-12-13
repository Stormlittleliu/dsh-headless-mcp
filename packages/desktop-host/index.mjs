import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import { createDesktopExecution, normalizeExecutors } from "./execution.mjs";

export const name = "dsh-desktop-session-host";
export const inject = ["sessionController"];

const MESSAGE_ROUTE = "/v1/messages";
const EXECUTE_ROUTE = "/v1/execute";
const RESULT_ROUTE = "/v1/result";
const MAX_BODY_BYTES = 65536;
const MAX_TEXT_BYTES = 8192;
const MAX_OUTSTANDING = 32;
const BODY_TIMEOUT_MS = 10000;
const DELIVERY_TIMEOUT_MS = 30000;
const RECEIPT_TTL_MS = 10 * 60 * 1000;
const MAX_TRACKED_KEYS = 512;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_64 = /^[0-9a-f]{64}$/i;
const AUTH_PATTERN = /^Bearer ([0-9a-f]{64})$/i;
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

class RequestFailure extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function invalidConfig(field, expectation) {
  throw new Error(`dsh-desktop-session-host: config.${field} must be ${expectation}`);
}

function normalizeConfig(config) {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    invalidConfig("", "an object with port, token, and allowedSessionIds");
  }

  const port = config.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    invalidConfig("port", "an integer TCP port from 1 to 65535");
  }

  const token = config.token;
  if (typeof token !== "string" || !HEX_64.test(token)) {
    invalidConfig("token", "exactly 64 hexadecimal characters");
  }

  let executors;
  try {
    executors = normalizeExecutors(config.executors);
  } catch {
    invalidConfig(
      "executors",
      "an array of unique id, workspaceId, and sessionId bindings",
    );
  }

  const ids = config.allowedSessionIds;
  if (!Array.isArray(ids)) {
    invalidConfig("allowedSessionIds", "an array of session IDs");
  }
  for (const id of ids) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      invalidConfig("allowedSessionIds", "an array of valid session IDs");
    }
  }

  const allowedSessionIds = [...new Set(ids)];
  if (allowedSessionIds.length === 0 && executors.length === 0) {
    invalidConfig(
      "allowedSessionIds",
      "a non-empty array of session IDs when no executors are configured",
    );
  }

  const executorSessions = new Set(executors.map((executor) => executor.sessionId));
  if (allowedSessionIds.some((id) => executorSessions.has(id))) {
    invalidConfig(
      "allowedSessionIds",
      "an array that excludes every configured executor session ID",
    );
  }

  return { port, token, allowedSessionIds, executors };
}

function authMatches(header, token) {
  if (typeof header !== "string") return false;
  const match = AUTH_PATTERN.exec(header.trim());
  if (match === null) return false;
  const supplied = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(token, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function isJsonContentType(header) {
  if (typeof header !== "string") return false;
  return header.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

function safeErrorCode(error) {
  const code = error?.code;
  return typeof code === "string" && SAFE_ERROR_CODE.test(code) ? code : "unknown";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish(reject, new RequestFailure(413, "PAYLOAD_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks, size));
    const onError = () => finish(reject, new RequestFailure(400, "INVALID_REQUEST"));
    const onClose = () => finish(reject, new RequestFailure(400, "INVALID_REQUEST"));
    const timer = setTimeout(
      () => finish(reject, new RequestFailure(400, "INVALID_REQUEST")),
      BODY_TIMEOUT_MS,
    );

    timer.unref?.();
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function parseInput(body) {
  let value;
  try {
    value = JSON.parse(UTF8.decode(body));
  } catch {
    return null;
  }

  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !Object.hasOwn(value, "sessionId") ||
    !Object.hasOwn(value, "requestId") ||
    !Object.hasOwn(value, "text")
  ) {
    return null;
  }

  const { sessionId, requestId, text } = value;
  if (typeof sessionId !== "string" || !ID_PATTERN.test(sessionId)) return null;
  if (typeof requestId !== "string" || !ID_PATTERN.test(requestId)) return null;
  if (typeof text !== "string" || text.trim().length === 0) return null;
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) return null;

  return { sessionId, requestId, text };
}

function parseJson(body) {
  try {
    return { ok: true, value: JSON.parse(UTF8.decode(body)) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function sendJson(res, status, value) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  res.end(body);
}

function sendError(res, status, code) {
  sendJson(res, status, { error: { code } });
}

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      server.off("listening", onListening);
      server.off("error", onError);
    };
    const onListening = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };

    server.once("listening", onListening);
    server.once("error", onError);
    try {
      server.listen(port, "127.0.0.1");
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

async function closeServer(server, sockets) {
  const closed = server.listening
    ? new Promise((resolve) => {
        server.close(() => resolve());
      })
    : Promise.resolve();

  server.closeAllConnections?.();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await closed;
}

export async function apply(ctx, config) {
  const settings = normalizeConfig(config);
  const allowed = new Set(settings.allowedSessionIds);
  const lifecycle = new AbortController();
  const pending = new Map();
  const receipts = new Map();
  let disposed = false;
  let disposal;

  const pruneReceipts = (now) => {
    for (const [key, acceptedAt] of receipts) {
      if (now - acceptedAt >= RECEIPT_TTL_MS) receipts.delete(key);
    }
  };

  const deliver = (sessionId, requestId, text) => {
    if (disposed || lifecycle.signal.aborted) return false;

    const key = `${sessionId}\u0000${requestId}`;
    const existing = pending.get(key);
    if (existing !== undefined) return existing;

    const now = performance.now();
    pruneReceipts(now);
    if (receipts.has(key)) return true;
    if (pending.size + receipts.size >= MAX_TRACKED_KEYS) return null;
    if (pending.size >= MAX_OUTSTANDING) return null;

    const controller = new AbortController();
    const abort = () => controller.abort(lifecycle.signal.reason);
    if (lifecycle.signal.aborted) abort();
    else lifecycle.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error("delivery timeout")),
      DELIVERY_TIMEOUT_MS,
    );
    timer.unref?.();

    let result;
    const settle = (accepted) => {
      if (accepted) receipts.set(key, performance.now());
      if (pending.get(key) === result) pending.delete(key);
      return accepted;
    };
    result = (async () => {
      try {
        const value = await ctx.sessionController.prompt(
          {
            sessionId,
            requestId,
            content: [{ type: "text", text }],
            mode: "queue",
          },
          controller.signal,
        );
        return value !== null && typeof value === "object" && value.accepted === true;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        lifecycle.signal.removeEventListener("abort", abort);
      }
    })().then(settle, () => settle(false));

    pending.set(key, result);
    return result;
  };

  const executionContext = {
    get sessionController() {
      return ctx.sessionController;
    },
    get workspaceRegistry() {
      return typeof ctx.get === "function"
        ? ctx.get("workspaceRegistry")
        : ctx.workspaceRegistry;
    },
    get sessionQuery() {
      return typeof ctx.get === "function"
        ? ctx.get("sessionQuery")
        : ctx.sessionQuery;
    },
  };
  const execution = createDesktopExecution(executionContext, settings.executors, deliver);
  const executionEnabled = settings.executors.length > 0;

  const handle = async (req, res) => {
    const messageRoute = req.method === "POST" && req.url === MESSAGE_ROUTE;
    const executeRoute =
      executionEnabled && req.method === "POST" && req.url === EXECUTE_ROUTE;
    const resultRoute =
      executionEnabled && req.method === "POST" && req.url === RESULT_ROUTE;

    try {
      if (disposed) return sendError(res, 502, "DELIVERY_FAILED");
      if (!messageRoute && !executeRoute && !resultRoute) {
        return sendError(res, 404, "NOT_FOUND");
      }
      if (!authMatches(req.headers.authorization, settings.token)) {
        return sendError(res, 401, "UNAUTHORIZED");
      }
      if (!isJsonContentType(req.headers["content-type"])) {
        return sendError(res, 400, "INVALID_REQUEST");
      }

      const lengthHeader = req.headers["content-length"];
      if (lengthHeader !== undefined) {
        if (typeof lengthHeader !== "string" || !/^\d+$/.test(lengthHeader)) {
          return sendError(res, 400, "INVALID_REQUEST");
        }
        if (Number(lengthHeader) > MAX_BODY_BYTES) {
          return sendError(res, 413, "PAYLOAD_TOO_LARGE");
        }
      }

      let body;
      try {
        body = await readBody(req);
      } catch (error) {
        if (error instanceof RequestFailure) return sendError(res, error.status, error.code);
        return sendError(res, 400, "INVALID_REQUEST");
      }

      if (disposed) return sendError(res, 502, "DELIVERY_FAILED");

      if (messageRoute) {
        const input = parseInput(body);
        if (input === null) return sendError(res, 400, "INVALID_REQUEST");
        if (!allowed.has(input.sessionId)) return sendError(res, 403, "SESSION_NOT_ALLOWED");
        if (disposed) return sendError(res, 502, "DELIVERY_FAILED");

        const result = deliver(input.sessionId, input.requestId, input.text);
        if (result === null) return sendError(res, 429, "BUSY");
        if (!(await result)) return sendError(res, 502, "DELIVERY_FAILED");

        return sendJson(res, 200, {
          accepted: true,
          sessionId: input.sessionId,
          requestId: input.requestId,
        });
      }

      const input = parseJson(body);
      if (!input.ok) return sendError(res, 400, "INVALID_REQUEST");
      if (disposed) return sendError(res, 502, "DELIVERY_FAILED");

      const outcome = executeRoute
        ? await execution.submit(input.value, lifecycle.signal)
        : await execution.result(input.value, lifecycle.signal);
      return sendJson(res, outcome.status, outcome.body);
    } catch {
      return sendError(
        res,
        502,
        executeRoute || resultRoute ? "EXECUTION_UNAVAILABLE" : "DELIVERY_FAILED",
      );
    }
  };

  await ctx.effect(async () => {
    const server = createServer((req, res) => {
      void handle(req, res);
    });
    const sockets = new Set();

    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.keepAliveTimeout = 5000;
    server.on("clientError", (_error, socket) => {
      if (socket.writable) {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      } else {
        socket.destroy();
      }
    });

    try {
      await listenOnce(server, settings.port);
    } catch (error) {
      await closeServer(server, sockets);
      throw error;
    }

    server.on("error", (error) => {
      if (disposed) return;
      try {
        ctx.logger?.warn?.(
          "dsh-desktop-session-host listener error: %s",
          safeErrorCode(error),
        );
      } catch {
        // Logging must never take down the host or the surrounding DSH process.
      }
    });

    return () => {
      if (disposal !== undefined) return disposal;
      disposal = (async () => {
        if (disposed) return;
        disposed = true;
        lifecycle.abort(new Error("dsh-desktop-session-host disposed"));
        await closeServer(server, sockets);
        await Promise.allSettled([...pending.values()]);
      })();
      return disposal;
    };
  }, name);
}
