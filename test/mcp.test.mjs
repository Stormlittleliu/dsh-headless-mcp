import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveWindowsShell } from "../src/windows-shell.mjs";
import { desktopConfig } from "../src/desktop-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "bin", "mcp.mjs");
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
const desktopToken = "a".repeat(64);
if (process.platform !== "win32") chmodSync(mockCli, 0o755);

/**
 * Build a minimal stdio environment with no usable ComSpec. The parent env is
 * never mutated, so other tests keep their normal shell resolution.
 */
function restrictedStdioEnv(extra = {}) {
  const inherited =
    process.platform === "win32"
      ? [
          "SystemRoot",
          "SystemDrive",
          "Path",
          "PATHEXT",
          "TEMP",
          "TMP",
          "USERPROFILE",
          "HOMEDRIVE",
          "HOMEPATH",
          "APPDATA",
          "LOCALAPPDATA",
          "PROGRAMFILES",
          "PROCESSOR_ARCHITECTURE",
          "USERNAME",
        ]
      : ["HOME", "PATH", "TMPDIR", "TEMP", "TMP", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL"];
  const env = {};
  for (const key of inherited) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "comspec") delete env[key];
  }
  if (process.platform === "win32") {
    // The SDK merges its own inherited defaults; keep any ComSpec it might add
    // blank so the server must use the SystemRoot fallback.
    env.ComSpec = "";
  }
  return { ...env, ...extra };
}

function parse(result) {
  return JSON.parse(result.content?.[0]?.text ?? "{}");
}

async function connectMcp(env, name = "desktop-test") {
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: "ignore" }),
  );
  return client;
}

async function startLoopback(handler) {
  const httpServer = createServer(handler);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${httpServer.address().port}`,
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

async function requestBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

function desktopEnv(root, url, token) {
  return restrictedStdioEnv({
    DSH_DESKTOP_URL: url,
    DSH_DESKTOP_TOKEN: token,
    DSH_HOME: path.join(root, "dsh"),
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
  });
}

test("MCP server lists tools, executes with mock DSH, writes the ledger, and reports usage", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-test-"));
  const ledger = path.join(root, "ledger.jsonl");
  const env = {
    ...process.env,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: ledger,
    DSH_HEADLESS_TEST: "1",
    MOCK_DSH_MODE: "tool",
  };

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "smoke-client", version: "9.9.9" });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "dsh_auth",
      "dsh_doctor",
      "dsh_execute",
      "dsh_models",
      "dsh_run_plan",
      "dsh_runtime",
      "dsh_scout",
      "dsh_sessions",
      "dsh_transcript",
      "dsh_usage",
    ]);

    const doctor = parse(await client.callTool({ name: "dsh_doctor", arguments: {} }));
    assert.equal(doctor.ok, true);

    const runtime = parse(await client.callTool({ name: "dsh_runtime", arguments: { action: "status" } }));
    assert.equal(runtime.backend, "local");
    assert.equal(runtime.pinnedDshVersion, "0.2.2-rc.5");

    const auth = parse(await client.callTool({ name: "dsh_auth", arguments: {} }));
    assert.equal(auth.ok, true);
    assert.equal(auth.needs_api_key, false);
    assert.equal(auth.source, "env:DEEPSEEK_API_KEY");

    const models = parse(await client.callTool({ name: "dsh_models", arguments: {} }));
    assert.equal(models.default.model, "deepseek-flash");
    assert.equal(models.default.provider, "deepseek-official");
    assert.ok(models.models.some((model) => model.id === "deepseek-flash"));

    const executed = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "implement the thing", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(executed.ok, true);
    assert.match(executed.report, /MOCK-OK: implement the thing/);
    assert.equal(executed.sessionId, "session-mock-1234");
    assert.ok(existsSync(executed.runDir));

    assert.ok(existsSync(ledger));
    const rows = readFileSync(ledger, "utf8").trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tool, "dsh_execute");
    assert.equal(rows[0].agent.name, "smoke-client");
    assert.equal(rows[0].agent.version, "9.9.9");
    assert.equal(rows[0].outcome, "ok");
    assert.ok(rows[0].taskHash.startsWith("sha256:"));

    const usage = parse(await client.callTool({ name: "dsh_usage", arguments: { action: "summary", since_days: 1 } }));
    assert.equal(usage.totals.calls, 1);
    assert.equal(usage.byAgent["smoke-client"].calls, 1);

    const transcript = parse(
      await client.callTool({ name: "dsh_transcript", arguments: { run_dir: executed.runDir, max_chars: 5000 } }),
    );
    assert.match(transcript.markdown, /MOCK-OK/);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing API key is reported explicitly to the agent", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-noauth-"));
  const env = {
    ...process.env,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "",
    MOONSHOT_API_KEY: "",
    KIMI_API_KEY: "",
    ZAI_API_KEY: "",
    GLM_API_KEY: "",
    GEMINI_API_KEY: "",
    GOOGLE_API_KEY: "",
    DSH_HOME: path.join(root, "dsh"),
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "noauth-client", version: "1.0.0" });
  await client.connect(transport);
  try {
    const auth = parse(await client.callTool({ name: "dsh_auth", arguments: {} }));
    assert.equal(auth.ok, false);
    assert.equal(auth.needs_api_key, true);
    assert.ok(auth.setup.env_powershell.includes("DEEPSEEK_API_KEY"));

    const executed = await client.callTool({
      name: "dsh_execute",
      arguments: { task: "x", cwd: here, permission: "read-only", timeout_sec: 30 },
    });
    assert.equal(executed.isError, true);
    const payload = parse(executed);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "MISSING_API_KEY");
    assert.equal(payload.needs_api_key, true);
    assert.match(payload.next_action, /dsh_auth/);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows shell resolution prefers ComSpec, then SystemRoot, then cmd.exe", () => {
  assert.equal(
    resolveWindowsShell({ ComSpec: "C:\\custom\\cmd.exe", SystemRoot: "C:\\Windows" }),
    "C:\\custom\\cmd.exe",
  );
  assert.equal(
    resolveWindowsShell({ ComSpec: "   ", SystemRoot: "C:\\Windows" }),
    "C:\\Windows\\System32\\cmd.exe",
  );
  assert.equal(resolveWindowsShell({ ComSpec: "", SystemRoot: "" }), "cmd.exe");
});

test("MCP survives a stripped ComSpec and reaches every mock DSH subprocess path", { timeout: 60000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-mcp-nocomspec-"));
  const env = restrictedStdioEnv({
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HOME: path.join(root, "dsh"),
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
    MOCK_DSH_MODE: "ok",
    MOCK_DSH_DUMP_CONFIG: [
      "- id: agent-default-model",
      "  config:",
      "    provider: deepseek-official",
      "    model: deepseek-flash",
      "- id: llm-pi-ai",
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      "  config:",
      "    providers:",
      "      restricted-gateway:",
      "        models:",
      "          - id: restricted-model",
      "",
    ].join("\n"),
  });
  assert.equal(
    Object.keys(env).filter((key) => key.toLowerCase() === "comspec" && env[key] !== "").length,
    0,
    "restricted env must not leak a usable ComSpec",
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "no-comspec-client", version: "1.0.0" });
  await client.connect(transport);
  try {
    // dsh_models -> runDumpConfig. A fallback would hide the spawn regression.
    const models = parse(await client.callTool({ name: "dsh_models", arguments: {} }));
    assert.equal(models.source, "dsh --dump-config");
    assert.equal(models.warning, undefined);
    assert.equal(models.default.model, "deepseek-flash");
    assert.ok(models.models.some((model) => model.id === "restricted-model"));

    // dsh_execute -> runHeadless, then a session_id continuation through the same path.
    const first = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "restricted env execute", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(first.ok, true);
    assert.match(first.report, /MOCK-OK: restricted env execute/);
    assert.equal(first.sessionId, "session-mock-1234");

    const resumed = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: {
          task: "restricted env resume",
          session_id: first.sessionId,
          cwd: here,
          permission: "read-only",
          timeout_sec: 30,
        },
      }),
    );
    assert.equal(resumed.ok, true);
    assert.match(resumed.report, /MOCK-OK: restricted env resume/);
    assert.equal(resumed.sessionId, first.sessionId);

    // dsh_run_plan -> runShell verification through the same stripped environment.
    const plan = {
      goal: "restricted env plan",
      steps: [{ id: 1, title: "inert step", action: "do nothing" }],
      acceptance: ["inert"],
    };
    const verified = parse(
      await client.callTool({
        name: "dsh_run_plan",
        arguments: { plan, cwd: here, permission: "read-only", timeout_sec: 30, verify: "exit 0" },
      }),
    );
    assert.equal(verified.ok, true);
    assert.equal(verified.verify.exitCode, 0);

    const failedVerify = parse(
      await client.callTool({
        name: "dsh_run_plan",
        arguments: { plan, cwd: here, permission: "read-only", timeout_sec: 30, verify: "exit 1" },
      }),
    );
    assert.equal(failedVerify.ok, false);
    assert.equal(failedVerify.verify.exitCode, 1);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop config keeps an explicit loopback port 80 numeric without binding it", () => {
  const config = desktopConfig({
    DSH_DESKTOP_URL: "http://127.0.0.1:80",
    DSH_DESKTOP_TOKEN: desktopToken,
  });
  assert.deepEqual(config, { port: 80, token: desktopToken });
  assert.equal(typeof config.port, "number");
  assert.equal(
    desktopConfig({ DSH_DESKTOP_URL: "http://127.0.0.1", DSH_DESKTOP_TOKEN: desktopToken }),
    null,
  );
});

test("desktop send stays unregistered without valid opt-in config", { timeout: 60000 }, async () => {
  const cases = [
    {},
    { DSH_DESKTOP_URL: "http://127.0.0.1:17373", DSH_DESKTOP_TOKEN: "a".repeat(63) },
    { DSH_DESKTOP_URL: "http://127.0.0.1:17373/path", DSH_DESKTOP_TOKEN: desktopToken },
    { DSH_DESKTOP_URL: "http://localhost:17373", DSH_DESKTOP_TOKEN: desktopToken },
    { DSH_DESKTOP_URL: "https://127.0.0.1:17373", DSH_DESKTOP_TOKEN: desktopToken },
  ];
  for (const config of cases) {
    const client = await connectMcp(restrictedStdioEnv(config));
    try {
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 10);
      assert.equal(tools.tools.some((tool) => tool.name === "dsh_desktop_send"), false);
    } finally {
      await client.close();
    }
  }
});

test("desktop send forwards the original queue IDs and token exactly once", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-send-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const raw = await requestBody(req);
    const body = JSON.parse(raw);
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
  });
  const client = await connectMcp(desktopEnv(root, mock.url, desktopToken));
  try {
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "dsh_desktop_send"));

    const result = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session.1:alpha", requestId: "req-001", text: "continue ✓" },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(parse(result), { accepted: true, sessionId: "session.1:alpha", requestId: "req-001" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/v1/messages");
    assert.equal(requests[0].headers.authorization, `Bearer ${desktopToken}`);
    assert.match(requests[0].headers["content-type"], /^application\/json/);
    assert.deepEqual(requests[0].body, {
      sessionId: "session.1:alpha",
      requestId: "req-001",
      text: "continue ✓",
    });
    assert.equal(result.content[0].text.includes(desktopToken), false);
    assert.equal(result.content[0].text.includes(mock.url), false);
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop bearer is captured for send and deleted before headless children start", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-token-isolation-"));
  const requests = [];
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
  });
  const env = {
    ...desktopEnv(root, mock.url, desktopToken),
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    MOCK_DSH_REPORT_DESKTOP_TOKEN_PRESENCE: "1",
  };
  const client = await connectMcp(env);
  try {
    // The captured bearer still authenticates desktop sends after deletion.
    const sent = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-token-isolation", requestId: "req-token-isolation", text: "still works" },
    });
    assert.notEqual(sent.isError, true);
    assert.deepEqual(parse(sent), {
      accepted: true,
      sessionId: "session-token-isolation",
      requestId: "req-token-isolation",
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/v1/messages");
    assert.equal(requests[0].headers.authorization, `Bearer ${desktopToken}`);

    // A real headless child must not inherit the bearer. The mock only reports presence.
    const executed = parse(
      await client.callTool({
        name: "dsh_execute",
        arguments: { task: "token isolation", cwd: here, permission: "read-only", timeout_sec: 30 },
      }),
    );
    assert.equal(executed.ok, true);
    assert.match(executed.report, /MOCK-OK: token isolation/);
    assert.match(executed.report, /DSH_DESKTOP_TOKEN_PRESENT=false/);
    assert.equal(executed.report.includes(desktopToken), false);
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop rejection and transport ambiguity return safe codes with one send", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-errors-"));
  const bodies = [];
  let mode = "reject";
  const mock = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    bodies.push(body);
    if (mode === "reject" && bodies.length === 1) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end('{"error":{"code":"DELIVERY_FAILED"}}');
      return;
    }
    if (mode === "reject") {
      // A retry must never happen; if it does, accept it so the count assertion fails clearly.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
      return;
    }
    if (mode === "mismatch") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: "different-id" }));
      return;
    }
    if (mode === "invalid") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"accepted":');
      return;
    }
    if (mode === "oversized") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId, pad: "x".repeat(9000) }));
      return;
    }
    req.socket.destroy();
  });
  const client = await connectMcp(desktopEnv(root, mock.url, desktopToken));
  try {
    const rejected = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-reject", requestId: "req-reject", text: "no retry" },
    });
    assert.equal(rejected.isError, true);
    assert.deepEqual(parse(rejected), {
      error: { code: "DELIVERY_FAILED" },
      requestId: "req-reject",
    });
    assert.equal(bodies.length, 1);
    assert.equal(rejected.content[0].text.includes(desktopToken), false);

    mode = "reset";
    const before = bodies.length;
    const unconfirmed = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-reset", requestId: "req-reset", text: "ambiguous" },
    });
    assert.equal(unconfirmed.isError, true);
    assert.deepEqual(parse(unconfirmed), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-reset",
    });
    assert.equal(bodies.length, before + 1);
    assert.equal(unconfirmed.content[0].text.includes(desktopToken), false);

    mode = "mismatch";
    const mismatch = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-mismatch", requestId: "req-mismatch", text: "wrong ack" },
    });
    assert.equal(mismatch.isError, true);
    assert.deepEqual(parse(mismatch), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-mismatch",
    });

    mode = "invalid";
    const invalid = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-invalid", requestId: "req-invalid", text: "bad json" },
    });
    assert.equal(invalid.isError, true);
    assert.deepEqual(parse(invalid), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-invalid",
    });

    mode = "oversized";
    const oversized = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-oversized", requestId: "req-oversized", text: "too big" },
    });
    assert.equal(oversized.isError, true);
    assert.deepEqual(parse(oversized), {
      error: { code: "DELIVERY_UNCONFIRMED" },
      requestId: "req-oversized",
    });
  } finally {
    await client.close();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop send bypasses NODE_USE_ENV_PROXY and HTTP_PROXY", { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-proxy-"));
  const directRequests = [];
  const direct = await startLoopback(async (req, res) => {
    const body = JSON.parse(await requestBody(req));
    directRequests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, sessionId: body.sessionId, requestId: body.requestId }));
  });
  const proxyRequests = [];
  const proxy = await startLoopback(async (req, res) => {
    proxyRequests.push({ method: req.method, url: req.url });
    await requestBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"accepted":true,"sessionId":"proxy","requestId":"proxy"}');
  });
  const env = desktopEnv(root, direct.url, desktopToken);
  env.NODE_USE_ENV_PROXY = "1";
  env.HTTP_PROXY = proxy.url;
  env.NO_PROXY = "";
  const client = await connectMcp(env);
  try {
    const result = await client.callTool({
      name: "dsh_desktop_send",
      arguments: { sessionId: "session-direct", requestId: "req-direct", text: "direct only" },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(parse(result), {
      accepted: true,
      sessionId: "session-direct",
      requestId: "req-direct",
    });
    assert.equal(directRequests.length, 1);
    assert.equal(directRequests[0].method, "POST");
    assert.equal(directRequests[0].headers.authorization, `Bearer ${desktopToken}`);
    assert.equal(proxyRequests.length, 0);
  } finally {
    await client.close();
    await proxy.close();
    await direct.close();
    rmSync(root, { recursive: true, force: true });
  }
});
