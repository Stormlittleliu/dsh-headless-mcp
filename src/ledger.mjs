import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERSION, headlessHome } from "./core.mjs";

export const LEDGER_SCHEMA = "dsh-headless-mcp/ledger/v1";

export function ledgerPath() {
  return process.env.DSH_HEADLESS_LEDGER || path.join(headlessHome(), "ledger.jsonl");
}

export function taskHash(task) {
  return `sha256:${createHash("sha256").update(task, "utf8").digest("hex")}`;
}

function logTasks() {
  return process.env.DSH_HEADLESS_LOG_TASKS === "1";
}

function redact(text) {
  return String(text)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, "gh***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "xox***")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1***");
}

function preview(task) {
  if (!logTasks()) return undefined;
  return redact(String(task)).slice(0, 500);
}

export function recordCall({
  client = { name: "unknown", version: "" },
  tool,
  task,
  cwd,
  permission,
  result,
  plan,
  verify,
  extra = {},
}) {
  const event = {
    schema: LEDGER_SCHEMA,
    ts: new Date().toISOString(),
    callId: randomUUID(),
    agent: client,
    server: { name: "dsh-headless-mcp", version: VERSION },
    tool,
    cwd,
    permission,
    taskHash: task ? taskHash(task) : null,
    taskChars: task ? String(task).length : 0,
    ...(task && preview(task) ? { taskPreview: preview(task) } : {}),
    sessionId: result?.sessionId ?? null,
    runId: result?.runId ?? null,
    outcome: result ? (result.ok ? "ok" : result.timedOut ? "timeout" : "error") : "error",
    exitCode: result?.exitCode ?? null,
    reason: result?.reason ?? null,
    wallSeconds: result?.wallSeconds ?? null,
    usage: result?.usage ?? null,
    tools: result?.tools ?? null,
    plan: plan ? { goal: plan.goal, steps: plan.steps?.length ?? null } : null,
    verify: verify ? { ok: verify.ok, exitCode: verify.exitCode, wallSeconds: verify.wallSeconds } : null,
    runDir: result?.runDir ?? null,
    ...extra,
  };
  return event;
}

export function appendEvent(event) {
  const file = ledgerPath();
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(event)}\n`, "utf8");
  return event;
}

export function recordAndAppend(args) {
  return appendEvent(recordCall(args));
}

export function readLedger({ sinceDays, client, tool, limit = 200 } = {}) {
  const file = ledgerPath();
  if (!existsSync(file)) return [];
  const cutoff = sinceDays ? Date.now() - sinceDays * 86400000 : null;
  const rows = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (cutoff && Date.parse(event.ts) < cutoff) continue;
    if (client && event.agent?.name !== client) continue;
    if (tool && event.tool !== tool) continue;
    rows.push(event);
  }
  return rows.slice(-limit);
}

export function summarize({ sinceDays = 30, client, tool } = {}) {
  const events = readLedger({ sinceDays, client, tool, limit: Number.MAX_SAFE_INTEGER });
  const totals = {
    calls: 0,
    ok: 0,
    error: 0,
    timeout: 0,
    successRate: 0,
    wallSeconds: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
  };
  const byAgent = {};
  const byTool = {};
  const byDay = {};
  for (const event of events) {
    const agent = event.agent?.name || "unknown";
    const day = String(event.ts || "").slice(0, 10);
    for (const bucket of [
      ["total", totals],
      [`agent:${agent}`, (byAgent[agent] ||= { calls: 0, ok: 0, error: 0, timeout: 0, wallSeconds: 0, inputTokens: 0, outputTokens: 0 })],
      [`tool:${event.tool}`, (byTool[event.tool] ||= { calls: 0, ok: 0, error: 0, timeout: 0, wallSeconds: 0, inputTokens: 0, outputTokens: 0 })],
      [`day:${day}`, (byDay[day] ||= { calls: 0, ok: 0, error: 0, timeout: 0, wallSeconds: 0, inputTokens: 0, outputTokens: 0 })],
    ]) {
      const stats = bucket[1];
      stats.calls += 1;
      if (event.outcome === "ok") stats.ok += 1;
      else if (event.outcome === "timeout") stats.timeout += 1;
      else stats.error += 1;
      stats.wallSeconds += Number(event.wallSeconds || 0);
      stats.inputTokens += Number(event.usage?.inputTokens || 0);
      stats.outputTokens += Number(event.usage?.outputTokens || 0);
    }
  }
  totals.successRate = totals.calls ? Math.round((totals.ok / totals.calls) * 1000) / 10 : 0;
  return {
    schema: LEDGER_SCHEMA,
    ledger: ledgerPath(),
    sinceDays,
    totals,
    byAgent,
    byTool,
    byDay,
    lastCall: events.at(-1) ?? null,
  };
}

export function ledgerInfo() {
  const file = ledgerPath();
  return {
    path: file,
    exists: existsSync(file),
    bytes: existsSync(file) ? readFileSync(file).length : 0,
    logTasks: logTasks(),
    dshHome: process.env.DSH_HOME || path.join(os.homedir(), ".dsh"),
    headlessHome: headlessHome(),
  };
}
