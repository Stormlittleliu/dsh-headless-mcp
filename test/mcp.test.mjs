import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveWindowsShell } from "../src/windows-shell.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, "..", "bin", "mcp.mjs");
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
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
