import { request as httpRequest } from "node:http";

const STATUS_CODES = {
  400: "INVALID_REQUEST",
  401: "UNAUTHORIZED",
  403: "SESSION_NOT_ALLOWED",
  404: "NOT_FOUND",
  413: "PAYLOAD_TOO_LARGE",
  429: "BUSY",
  502: "DELIVERY_FAILED",
};
const SAFE_CODES = new Set(Object.values(STATUS_CODES));
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;
const URL_PATTERN = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 8192;

/** Opt in only for a literal loopback base URL and a dedicated 64-hex token. */
export function desktopConfig(env = process.env) {
  const url = env.DSH_DESKTOP_URL;
  const token = env.DSH_DESKTOP_TOKEN;
  const match = typeof url === "string" ? URL_PATTERN.exec(url) : null;
  const port = match && match[0] === url ? Number(match[1]) : 0;
  if (port < 1 || port > 65535 || typeof token !== "string" || token.length !== 64 || !TOKEN_PATTERN.test(token)) {
    return null;
  }
  return { port, token };
}

function failure(code) {
  return { ok: false, code };
}

/** Read at most MAX_RESPONSE_BYTES; any read failure or oversized body is invalid. */
function readBoundedBody(response) {
  return new Promise((resolve) => {
    let settled = false;
    let size = 0;
    const chunks = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    response.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        response.destroy();
        finish({ ok: false });
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => {
      finish(
        response.complete
          ? { ok: true, raw: Buffer.concat(chunks).toString("utf8") }
          : { ok: false },
      );
    });
    response.on("aborted", () => finish({ ok: false }));
    response.on("error", () => finish({ ok: false }));
    response.on("close", () => {
      if (!response.complete) finish({ ok: false });
    });
  });
}

/**
 * POST exactly one queue request. No redirects, retries, or environment proxies.
 * Any ambiguity after dispatch is reported as DELIVERY_UNCONFIRMED.
 */
export async function sendDesktop({ port, token, sessionId, requestId, text, signal }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || signal?.aborted) {
    return failure("DELIVERY_UNCONFIRMED");
  }

  const payload = JSON.stringify({ sessionId, requestId, text });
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
    const unconfirmed = () => finish(failure("DELIVERY_UNCONFIRMED"));
    const onAbort = () => {
      request?.destroy();
      unconfirmed();
    };

    timer = setTimeout(() => {
      request?.destroy();
      unconfirmed();
    }, REQUEST_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      request = httpRequest({
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: "/v1/messages",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      });
    } catch {
      unconfirmed();
      return;
    }

    request.on("error", unconfirmed);
    request.on("response", (response) => {
      handleResponse(response).catch(unconfirmed);
    });
    request.end(payload);

    async function handleResponse(response) {
      if (settled) return;

      const knownCode = STATUS_CODES[response.statusCode];
      if (knownCode) {
        response.on("error", () => {});
        finish(failure(knownCode));
        response.destroy();
        return;
      }

      const declaredLength = Number(response.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        response.destroy();
        unconfirmed();
        return;
      }

      const body = await readBoundedBody(response);
      if (settled) return;
      if (!body.ok) {
        unconfirmed();
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(body.raw);
      } catch {
        unconfirmed();
        return;
      }

      if (response.statusCode === 200) {
        if (parsed?.accepted === true && parsed.sessionId === sessionId && parsed.requestId === requestId) {
          finish({ ok: true, accepted: true, sessionId, requestId });
        } else {
          unconfirmed();
        }
        return;
      }

      const serverCode = parsed?.error?.code;
      finish(SAFE_CODES.has(serverCode) ? failure(serverCode) : failure("DELIVERY_UNCONFIRMED"));
    }
  });
}
