import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { doctor, runHeadless, runPlan, validatePlan } from "../src/core.mjs";
import { appendEvent, readLedger, recordAndAppend, summarize, taskHash } from "../src/ledger.mjs";
import { readRunEvents, readSessionEvents, renderRunMarkdown, renderSessionMarkdown } from "../src/transcript.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
if (process.platform !== "win32") chmodSync(mockCli, 0o755);

const savedEnv = { ...process.env };

function setup(extra = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-headless-test-"));
  process.env = {
    ...savedEnv,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
    MOCK_DSH_MODE: "ok",
    ...extra,
  };
  return root;
}

function restore() {
  process.env = { ...savedEnv };
}

test("runHeadless collects final message, usage, tools and logs", async () => {
  setup({ MOCK_DSH_MODE: "tool" });
  try {
    const result = await runHeadless({ task: "say hello", cwd: here, permission: "read-only", timeoutSec: 10 });
    assert.equal(result.ok, true);
    assert.match(result.text, /MOCK-OK: say hello/);
    assert.equal(result.sessionId, "session-mock-1234");
    assert.equal(result.usage.inputTokens, 11);
    assert.equal(result.usage.outputTokens, 7);
    assert.equal(result.tools.write, 1);
    assert.ok(existsSync(path.join(result.runDir, "stdout.jsonl")));
    assert.ok(existsSync(path.join(result.runDir, "result.json")));
    assert.ok(existsSync(path.join(result.runDir, "prompt.txt")));
    const events = readRunEvents(result.runDir);
    const markdown = renderRunMarkdown(events);
    assert.match(markdown, /Tool: write/);
    assert.match(markdown, /MOCK-OK: say hello/);
  } finally {
    restore();
  }
});

test("runHeadless accepts a third-party provider credential without a DeepSeek key", async () => {
  setup({ DEEPSEEK_API_KEY: "", ANTHROPIC_API_KEY: "test-anthropic-key" });
  try {
    const result = await runHeadless({ task: "say hello", cwd: here, permission: "read-only", timeoutSec: 10 });
    assert.equal(result.ok, true);
    assert.match(result.text, /MOCK-OK: say hello/);
  } finally {
    restore();
  }
});

test("runHeadless reports a failed final event", async () => {
  setup({ MOCK_DSH_MODE: "error" });
  try {
    const result = await runHeadless({ task: "fail", cwd: here, timeoutSec: 10 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.timedOut, false);
  } finally {
    restore();
  }
});

test("runHeadless kills a timed out executor", async () => {
  setup({ MOCK_DSH_MODE: "timeout" });
  try {
    const started = Date.now();
    const result = await runHeadless({ task: "slow", cwd: here, timeoutSec: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 15000);
  } finally {
    restore();
  }
});

test("runPlan validates and executes a plan, then verifies", async () => {
  setup();
  try {
    const plan = {
      goal: "mock goal",
      steps: [{ id: 1, title: "do it", action: "do the thing", files: ["x.txt"] }],
      acceptance: ["echo ok"],
      risks: [],
    };
    assert.equal(validatePlan(plan).valid, true);
    assert.equal(validatePlan({ goal: "", steps: [], acceptance: [] }).valid, false);
    const result = await runPlan({
      plan,
      cwd: here,
      permission: "read-only",
      verify: process.platform === "win32" ? "exit 0" : "true",
      timeoutSec: 10,
    });
    assert.equal(result.ok, true);
    assert.equal(result.plan.steps, 1);
    assert.equal(result.verify.exitCode, 0);
  } finally {
    restore();
  }
});

test("ledger stores task hashes, not task text, by default", () => {
  setup();
  try {
    const event = recordAndAppend({
      client: { name: "Codex", version: "1.0.0" },
      tool: "dsh_execute",
      task: "private task sk-abcdefgh12345678",
      cwd: "C:\\repo",
      permission: "workspace-write",
      result: { ok: true, exitCode: 0, wallSeconds: 1, usage: { inputTokens: 1, outputTokens: 2 }, sessionId: "s", runId: "r" },
    });
    assert.equal(event.taskHash, taskHash("private task sk-abcdefgh12345678"));
    assert.equal(event.taskPreview, undefined);
    const rows = readLedger({ limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent.name, "Codex");
  } finally {
    restore();
  }
});

test("ledger previews are opt-in and redacted", () => {
  setup({ DSH_HEADLESS_LOG_TASKS: "1" });
  try {
    const event = recordAndAppend({
      client: { name: "Claude Code", version: "2" },
      tool: "dsh_execute",
      task: "token sk-abcdefgh12345678 and ghp_abcdefgh12345678",
      cwd: "/repo",
      permission: "read-only",
      result: { ok: true, exitCode: 0, wallSeconds: 1 },
    });
    assert.match(event.taskPreview, /sk-\*\*\*/);
    assert.match(event.taskPreview, /gh\*\*\*/);
    assert.doesNotMatch(event.taskPreview, /sk-abcdefgh12345678/);
  } finally {
    restore();
  }
});

test("summarize groups by agent and tool", () => {
  setup();
  try {
    appendEvent({
      schema: "dsh-headless-mcp/ledger/v1",
      ts: new Date().toISOString(),
      agent: { name: "Codex", version: "1" },
      tool: "dsh_execute",
      outcome: "ok",
      wallSeconds: 2,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    appendEvent({
      schema: "dsh-headless-mcp/ledger/v1",
      ts: new Date().toISOString(),
      agent: { name: "Claude Code", version: "1" },
      tool: "dsh_run_plan",
      outcome: "error",
      wallSeconds: 4,
      usage: { inputTokens: 20, outputTokens: 10 },
    });
    const report = summarize({ sinceDays: 1 });
    assert.equal(report.totals.calls, 2);
    assert.equal(report.totals.ok, 1);
    assert.equal(report.totals.error, 1);
    assert.equal(report.totals.successRate, 50);
    assert.equal(report.byAgent.Codex.calls, 1);
    assert.equal(report.byTool.dsh_run_plan.error, 1);
    assert.equal(report.ledger, process.env.DSH_HEADLESS_LEDGER);
  } finally {
    restore();
  }
});

test("transcript decompresses persisted DSH sessions", { skip: typeof zlib.zstdCompressSync !== "function" }, () => {
  const root = setup();
  try {
    const home = path.join(root, "home");
    const dir = path.join(home, "sessions", "--repo--", "session-zstd");
    mkdirSync(dir, { recursive: true });
    const header = `${JSON.stringify({ type: "session", id: "session-zstd", cwd: "C:\\repo" })}\n`;
    const body = [
      { type: "session/title", data: { title: "Zstd session" } },
      { type: "assistant/message", data: { step: 1, message: { role: "assistant", content: [{ type: "text", text: "hello from zstd" }] } } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const file = path.join(dir, "session.v4.jsonl.zstd");
    writeFileSync(
      file,
      Buffer.concat([
        zlib.zstdCompressSync(Buffer.from(header, "utf8")),
        zlib.zstdCompressSync(Buffer.from(`${body}\n`, "utf8")),
      ]),
    );
    process.env.DSH_HOME = home;
    const session = readSessionEvents("session-zstd");
    assert.equal(session.file, file);
    assert.ok(session.events.length >= 2);
    const markdown = renderSessionMarkdown(session.events);
    assert.match(markdown, /Zstd session/);
    assert.match(markdown, /hello from zstd/);
  } finally {
    restore();
  }
});

test("doctor reports the executor environment", () => {
  setup();
  try {
    const report = doctor();
    assert.equal(report.ok, true);
    assert.equal(report.checks.modelCredential.ok, true);
    assert.ok(report.checks.dshCli.value.endsWith(process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh"));
  } finally {
    restore();
  }
});
