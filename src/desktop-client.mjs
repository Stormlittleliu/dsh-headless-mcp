import { request as httpRequest } from "node:http";

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}(?![\s\S])/;
const REASON_PATTERN = /^[A-Z][A-Z0-9_]{0,63}(?![\s\S])/;
const LOWER_REASONS = new Set("aborted blocked error max-tokens interrupted forked".split(" "));
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;
const URL_PATTERN = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 8192;
const STATES = new Set("queued running needs_input completed failed conflict unknown".split(" "));
const SERVER_CODES = new Set(
  "INVALID_REQUEST UNAUTHORIZED SESSION_NOT_ALLOWED EXECUTOR_NOT_ALLOWED NOT_FOUND WORKSPACE_NOT_FOUND SESSION_NOT_FOUND PAYLOAD_TOO_LARGE BUSY DELIVERY_FAILED EXECUTION_UNAVAILABLE CANCELLED".split(" "),
);
const COMMON_ERRORS = { 400: "INVALID_REQUEST", 401: "UNAUTHORIZED", 404: "NOT_FOUND", 413: "PAYLOAD_TOO_LARGE", 429: "BUSY" };

export function desktopConfig(env = process.env) {
  const url = env.DSH_DESKTOP_URL;
  const token = env.DSH_DESKTOP_TOKEN;
  const match = typeof url === "string" ? URL_PATTERN.exec(url) : null;
  const port = match && match[0] === url ? Number(match[1]) : 0;
  if (port < 1 || port > 65535 || typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    return null;
  }
  return { port, token };
}

function failure(code) {
  return { ok: false, code };
}

function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function validReason(value) {
  return typeof value === "string" && (REASON_PATTERN.test(value) || LOWER_REASONS.has(value));
}

function fallbackCode(status, execution) {
  if (status === 403) return execution ? "EXECUTOR_NOT_ALLOWED" : "SESSION_NOT_ALLOWED";
  if (status === 502) return execution ? "EXECUTION_UNAVAILABLE" : "DELIVERY_FAILED";
  return COMMON_ERRORS[status];
}

async function readBoundedBody(response) {
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        response.destroy();
        return { ok: false };
      }
      chunks.push(chunk);
    }
    return response.complete
      ? { ok: true, raw: Buffer.concat(chunks).toString("utf8") }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

function readExecution(parsed, executorId, requestId) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (
    parsed.executorId !== executorId ||
    parsed.requestId !== requestId ||
    !validId(parsed.sessionId) ||
    !STATES.has(parsed.state)
  ) {
    return null;
  }

  const body = { executorId, sessionId: parsed.sessionId, requestId, state: parsed.state };
  if (parsed.turn !== undefined) {
    if (!Number.isSafeInteger(parsed.turn) || parsed.turn <= 0) return null;
    body.turn = parsed.turn;
  }
  if (parsed.reason !== undefined) {
    if (!validReason(parsed.reason)) return null;
    body.reason = parsed.reason;
  }
  if (parsed.state === "completed") {
    if (
      typeof parsed.report !== "string" ||
      parsed.report.trim().length === 0 ||
      Buffer.byteLength(JSON.stringify(parsed.report), "utf8") > 4096
    ) {
      return null;
    }
    body.report = parsed.report;
  }
  return body;
}

function postDesktop({ port, token, route, body, signal, execution = false, ambiguousCode, parse }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !TOKEN_PATTERN.test(token) || signal?.aborted) {
    return Promise.resolve(failure(ambiguousCode));
  }

  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    let settled = false;
    let request;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const ambiguous = () => finish(failure(ambiguousCode));
    const fallback = (status) => fallbackCode(status, execution) ?? ambiguousCode;
    const onAbort = () => {
      request?.destroy();
      ambiguous();
    };

    timer = setTimeout(() => {
      request?.destroy();
      ambiguous();
    }, REQUEST_TIMEOUT_MS);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      request = httpRequest({
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: route,
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      });
    } catch {
      ambiguous();
      return;
    }

    request.on("error", ambiguous);
    request.on("response", (response) => {
      handleResponse(response).catch(ambiguous);
    });
    request.end(payload);

    async function handleResponse(response) {
      if (settled) return;

      const status = response.statusCode;
      const declaredLength = Number(response.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        response.on("error", () => {});
        response.destroy();
        finish(failure(fallback(status)));
        return;
      }

      const reply = await readBoundedBody(response);
      if (settled) return;
      if (!reply.ok) {
        finish(failure(fallback(status)));
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(reply.raw);
      } catch {
        parsed = undefined;
      }

      if (status === 200) {
        const value = parse(parsed);
        finish(value === null ? failure(ambiguousCode) : { ok: true, value });
        return;
      }

      const serverCode = parsed?.error?.code;
      finish(failure(typeof serverCode === "string" && SERVER_CODES.has(serverCode) ? serverCode : fallback(status)));
    }
  });
}

async function postExecution({ port, token, route, body, executorId, requestId, signal, ambiguousCode }) {
  const result = await postDesktop({
    port,
    token,
    route,
    body,
    signal,
    execution: true,
    ambiguousCode,
    parse: (parsed) => readExecution(parsed, executorId, requestId),
  });
  return result.ok ? { ok: true, ...result.value } : result;
}

export async function sendDesktop({ port, token, sessionId, requestId, text, signal }) {
  if (!validId(sessionId) || !validId(requestId) || typeof text !== "string") {
    return failure("DELIVERY_UNCONFIRMED");
  }
  const result = await postDesktop({
    port,
    token,
    route: "/v1/messages",
    body: { sessionId, requestId, text },
    signal,
    ambiguousCode: "DELIVERY_UNCONFIRMED",
    parse: (parsed) =>
      parsed?.accepted === true &&
      parsed.sessionId === sessionId &&
      parsed.requestId === requestId
        ? { accepted: true, sessionId, requestId }
        : null,
  });
  return result.ok ? { ok: true, ...result.value } : result;
}

export async function executeDesktop({ port, token, executorId, requestId, task, signal }) {
  if (!validId(executorId) || !validId(requestId) || typeof task !== "string" || !task.trim() || Buffer.byteLength(task, "utf8") > 8192) {
    return failure("INVALID_REQUEST");
  }
  return postExecution({
    port,
    token,
    route: "/v1/execute",
    body: { executorId, requestId, task },
    executorId,
    requestId,
    signal,
    ambiguousCode: "DELIVERY_UNCONFIRMED",
  });
}

export async function resultDesktop({ port, token, executorId, requestId, signal }) {
  if (!validId(executorId) || !validId(requestId)) {
    return failure("INVALID_REQUEST");
  }
  return postExecution({
    port,
    token,
    route: "/v1/result",
    body: { executorId, requestId },
    executorId,
    requestId,
    signal,
    ambiguousCode: "RESULT_UNCONFIRMED",
  });
}
