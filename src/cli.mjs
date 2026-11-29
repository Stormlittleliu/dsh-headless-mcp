#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { VERSION, apiKeyStatus, doctor, runHeadless, runPlan, scout } from "./core.mjs";
import { listModels } from "./models.mjs";
import { bootstrapRuntime, runtimeStatus } from "./runtime.mjs";
import { ledgerInfo, readLedger, recordAndAppend, summarize } from "./ledger.mjs";
import {
  listSessions,
  readRunEvents,
  readSessionEvents,
  renderRunMarkdown,
  renderSessionMarkdown,
} from "./transcript.mjs";

const CLIENT = { name: "dsh-headless CLI", version: VERSION };

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    const equal = arg.indexOf("=");
    if (equal > 0) {
      flags[arg.slice(2, equal)] = arg.slice(equal + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { flags, rest };
}

function readTask(flags) {
  if (flags.task) return String(flags.task);
  if (flags["task-file"]) return readFileSync(path.resolve(String(flags["task-file"])), "utf8");
  throw new Error("Pass --task or --task-file.");
}

function printAuthStatus(status) {
  console.log(`Model provider credential: ${status.configured ? `configured (${status.source})` : "MISSING"}`);
  console.log(`DSH profile: ${status.profile}`);
  for (const item of status.checked) {
    if (item.source === "env") {
      console.log(`  - env ${item.name}: ${item.present ? "present" : "not set"}`);
    } else if (item.source === "file") {
      const names = item.names?.length ? ` (${item.names.join(", ")})` : "";
      console.log(`  - file ${item.path}: ${item.present ? `present${names}` : "not found"}`);
    } else {
      console.log(`  - profile ${item.name}: ${item.present ? "configured" : "not detected"}`);
    }
  }
  if (!status.configured) {
    console.log("\nThis package does not bundle a model provider key. Use whichever provider DSH is configured for:");
    console.log(`  DeepSeek:  ${status.setup.deepseek}`);
    console.log(`  Anthropic: ${status.setup.anthropic}`);
    console.log(`  OpenAI:    ${status.setup.openai}`);
    console.log(`  Custom:    ${status.setup.custom}`);
    console.log(`  PowerShell: ${status.setup.env_powershell}`);
    console.log(`  DSH file:   ${status.setup.credentials_file}`);
    for (const line of status.setup.credentials_yaml.split("\n")) console.log(`              ${line}`);
    console.log(`\nVerify with: ${status.setup.verify}`);
  }
}

function usage() {
  return `dsh-headless ${VERSION}

Headless DeepSeek Harness executor for MCP agents and scripts.

Usage:
  dsh-headless doctor [--json]
  dsh-headless auth [status] [--json]
  dsh-headless models [--json]
  dsh-headless execute --task <text> | --task-file <file> [--cwd <dir>] [--permission <preset>]
                       [--session-id <id>] [--timeout-sec <n>] [--json]
  dsh-headless run-plan --plan-file <plan.json> [--cwd <dir>] [--verify <command>]
                       [--permission <preset>] [--mode strict|adaptive] [--timeout-sec <n>] [--json]
  dsh-headless scout --task <text> | --task-file <file> [--cwd <dir>] [--out <CONTEXT.md>] [--json]
  dsh-headless sessions [--limit <n>]
  dsh-headless runtime [status|bootstrap] [--json]
  dsh-headless transcript --session-id <id> | --run-dir <dir> [--out <file.md>] [--json]
  dsh-headless usage [summary|events] [--since-days <n>] [--client <name>] [--tool <name>] [--limit <n>] [--json]
  dsh-headless mcp

Permissions: read-only | workspace-write | danger-full-access
Defaults: cwd=current directory, permission=workspace-write, timeout=1800s
`;
}

function humanResult(result) {
  console.log(result.text?.trim() || "(no final message)");
  console.log(
    `\n[dsh-headless] ok=${result.ok} exit=${result.exitCode} wall=${result.wallSeconds}s ` +
      `tokens=${result.usage?.inputTokens ?? 0}+${result.usage?.outputTokens ?? 0} ` +
      `session=${result.sessionId || "-"}\n[dsh-headless] run dir: ${result.runDir}`,
  );
}

function record(args) {
  try {
    recordAndAppend({ client: CLIENT, ...args });
  } catch (error) {
    console.error(`[dsh-headless] ledger write failed: ${error.message}`);
  }
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const { flags, rest } = parseArgs(argv);
  const asJson = Boolean(flags.json);

  if (!command || command === "--help" || command === "help" || flags.help) {
    console.log(usage());
    return 0;
  }

  if (command === "mcp") {
    await import("./mcp.mjs");
    return null;
  }

  if (command === "runtime") {
    const action = rest[0] || "status";
    if (action === "bootstrap") {
      const result = await bootstrapRuntime({
        timeoutSec: Number(flags["timeout-sec"] || 900),
        env: flags["dsh-home"] ? { DSH_HOME: String(flags["dsh-home"]) } : {},
      });
      if (asJson) console.log(JSON.stringify(result, null, 2));
      else console.log(`bootstrapped ${result.version} via ${result.plan.label}`);
      return 0;
    }
    if (action !== "status") throw new Error(`Unknown runtime action: ${action}`);
    const status = runtimeStatus({ explicit: flags["dsh-cli"] ? String(flags["dsh-cli"]) : undefined });
    if (asJson) console.log(JSON.stringify(status, null, 2));
    else {
      console.log(`pinned DSH: ${status.npmPackage}@${status.pinnedDshVersion}`);
      console.log(`backend: ${status.backend}`);
      console.log(`node: ${status.node} (supports DSH: ${status.nodeSupportsDsh})`);
      console.log(`bootstrap: ${status.bootstrapEnabled ? "enabled" : "disabled"}`);
      console.log(`force npx: ${status.forceNpx ? "yes" : "no"}`);
      console.log(`local dsh: ${status.localDsh || "(none)"}`);
      console.log(`runtime dir: ${status.runtimeDir}`);
      console.log(`prebuilt artifacts: ${status.prebuilt.length}`);
    }
    return status.backend === "unavailable" ? 1 : 0;
  }

  if (command === "auth") {
    const status = apiKeyStatus();
    if (asJson) console.log(JSON.stringify(status, null, 2));
    else printAuthStatus(status);
    return status.ok ? 0 : 1;
  }

  if (command === "doctor") {
    const report = { ...doctor({ dshCli: flags["dsh-cli"] }), ledger: ledgerInfo() };
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`dsh-headless ${report.version} (node ${report.node}, ${report.platform})`);
      for (const [name, check] of Object.entries(report.checks)) {
        const value = check.value && typeof check.value === "object" ? JSON.stringify(check.value) : check.value ?? "";
        console.log(`  ${check.ok ? "ok  " : "FAIL"} ${name}${check.ok ? ` ${value}` : ` ERROR: ${check.error}`}`);
        if (!check.ok && check.needs_api_key && check.setup) {
          console.log(`       fix: ${check.setup.env_powershell}`);
          console.log(`       or:  ${check.setup.credentials_file} (refs.DEEPSEEK_API_KEY)`);
        }
      }
      console.log(`  ledger ${report.ledger.path} (${report.ledger.bytes} bytes)`);
      console.log(report.ok ? "doctor: all checks passed" : "doctor: something is missing");
    }
    return report.ok ? 0 : 1;
  }

  if (command === "models") {
    const report = await listModels({ dshCli: flags["dsh-cli"] ? String(flags["dsh-cli"]) : undefined });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`profile: ${report.profile}`);
      console.log(`default: ${report.default.provider} / ${report.default.model}`);
      for (const model of report.models) {
        console.log(`  ${model.id}${model.default ? " (default)" : ""}  [${model.source}]`);
      }
      if (report.warning) console.log(`warning: ${report.warning}`);
    }
    return 0;
  }

  if (command === "execute") {
    const task = readTask(flags);
    const cwd = path.resolve(String(flags.cwd || process.cwd()));
    const permission = String(flags.permission || "workspace-write");
    const result = await runHeadless({
      task,
      cwd,
      permission,
      sessionId: flags["session-id"] ? String(flags["session-id"]) : undefined,
      timeoutSec: Number(flags["timeout-sec"] || 1800),
      dshCli: flags["dsh-cli"] ? String(flags["dsh-cli"]) : undefined,
      runsDir: flags["runs-dir"] ? String(flags["runs-dir"]) : undefined,
    });
    record({ tool: "dsh_execute", task, cwd, permission, result });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else humanResult(result);
    return result.ok ? 0 : 1;
  }

  if (command === "run-plan") {
    if (!flags["plan-file"]) throw new Error("Pass --plan-file <plan.json>.");
    const plan = JSON.parse(readFileSync(path.resolve(String(flags["plan-file"])), "utf8"));
    const cwd = path.resolve(String(flags.cwd || process.cwd()));
    const permission = String(flags.permission || "workspace-write");
    const result = await runPlan({
      plan,
      cwd,
      permission,
      mode: String(flags.mode || "strict"),
      verify: flags.verify ? String(flags.verify) : undefined,
      timeoutSec: Number(flags["timeout-sec"] || 1800),
      dshCli: flags["dsh-cli"] ? String(flags["dsh-cli"]) : undefined,
      runsDir: flags["runs-dir"] ? String(flags["runs-dir"]) : undefined,
    });
    record({ tool: "dsh_run_plan", task: plan.goal, cwd, permission, result, plan, verify: result.verify });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else {
      humanResult(result);
      if (result.verify) {
        console.log(`\n[dsh-headless] verify: ${result.verify.ok ? "PASS" : "FAIL"} (exit ${result.verify.exitCode})`);
        if (!result.verify.ok && result.verify.output) console.log(result.verify.output);
      }
    }
    return result.ok ? 0 : 1;
  }

  if (command === "scout") {
    const task = readTask(flags);
    const cwd = path.resolve(String(flags.cwd || process.cwd()));
    const result = await scout({
      task,
      cwd,
      out: flags.out ? path.resolve(String(flags.out)) : undefined,
      timeoutSec: Number(flags["timeout-sec"] || 900),
      dshCli: flags["dsh-cli"] ? String(flags["dsh-cli"]) : undefined,
      runsDir: flags["runs-dir"] ? String(flags["runs-dir"]) : undefined,
    });
    record({ tool: "dsh_scout", task, cwd, permission: "read-only", result });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(result.context?.trim() || result.text?.trim() || "(no context)");
      console.log(`\n[dsh-headless] context: ${result.contextPath}\n[dsh-headless] run dir: ${result.runDir}`);
    }
    return result.ok ? 0 : 1;
  }

  if (command === "sessions") {
    const rows = listSessions({ limit: Number(flags.limit || 20) });
    if (asJson) console.log(JSON.stringify(rows, null, 2));
    else if (rows.length === 0) console.log("No DSH sessions found.");
    else {
      for (const row of rows) {
        console.log(
          `${new Date(row.updatedAt).toISOString()}  ${row.sessionId}  ${row.cwd}  ${(row.bytes / 1024).toFixed(1)} KB`,
        );
      }
    }
    return 0;
  }

  if (command === "transcript") {
    let events;
    let source;
    if (flags["session-id"]) {
      const session = readSessionEvents(String(flags["session-id"]));
      events = session.events;
      source = session.file;
    } else if (flags["run-dir"]) {
      const runDir = path.resolve(String(flags["run-dir"]));
      events = readRunEvents(runDir);
      source = path.join(runDir, "stdout.jsonl");
    } else {
      throw new Error("Pass --session-id <id> or --run-dir <dir>.");
    }
    if (asJson) {
      console.log(JSON.stringify({ source, events }, null, 2));
      return 0;
    }
    const markdown = flags["run-dir"]
      ? renderRunMarkdown(events, { maxChars: 200000 })
      : renderSessionMarkdown(events, { maxChars: 200000 });
    if (flags.out) {
      const outPath = path.resolve(String(flags.out));
      writeFileSync(outPath, markdown, "utf8");
      console.log(`wrote ${markdown.length} chars to ${outPath}`);
    } else {
      console.log(markdown);
    }
    return 0;
  }

  if (command === "usage") {
    const action = rest[0] || "summary";
    if (action === "events") {
      const rows = readLedger({
        sinceDays: Number(flags["since-days"] || 30),
        client: flags.client ? String(flags.client) : undefined,
        tool: flags.tool ? String(flags.tool) : undefined,
        limit: Number(flags.limit || 50),
      });
      if (asJson) console.log(JSON.stringify({ ...ledgerInfo(), events: rows }, null, 2));
      else {
        console.log(`ledger: ${ledgerInfo().path}`);
        for (const row of rows) {
          console.log(
            `${row.ts}  ${row.agent?.name || "?"}  ${row.tool}  ${row.outcome}  ${row.wallSeconds ?? "-"}s  ${row.sessionId || "-"}`,
          );
        }
      }
      return 0;
    }
    const report = summarize({
      sinceDays: Number(flags["since-days"] || 30),
      client: flags.client ? String(flags.client) : undefined,
      tool: flags.tool ? String(flags.tool) : undefined,
    });
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`ledger: ${report.ledger} (last ${report.sinceDays} days)`);
      console.log(
        `calls=${report.totals.calls} success=${report.totals.successRate}% ` +
          `tokens=${report.totals.inputTokens}+${report.totals.outputTokens} wall=${report.totals.wallSeconds}s`,
      );
      for (const [name, stats] of Object.entries(report.byAgent)) {
        console.log(
          `  ${name}: calls=${stats.calls} ok=${stats.ok} error=${stats.error} timeout=${stats.timeout} ` +
            `avgWall=${(stats.wallSeconds / Math.max(1, stats.calls)).toFixed(1)}s`,
        );
      }
    }
    return 0;
  }

  console.error(`Unknown command: ${command}\n`);
  console.error(usage());
  return 1;
}

main()
  .then((code) => {
    if (typeof code === "number") process.exitCode = code;
  })
  .catch((error) => {
    console.error(`dsh-headless: ${error.message}`);
    if (error.code === "MISSING_API_KEY" && error.auth?.setup) {
      console.error("\nProvide a model provider key, then retry:");
      console.error(`  DeepSeek:  ${error.auth.setup.deepseek}`);
      console.error(`  Anthropic: ${error.auth.setup.anthropic}`);
      console.error(`  OpenAI:    ${error.auth.setup.openai}`);
      console.error(`  Custom:    ${error.auth.setup.custom}`);
      console.error(`  PowerShell: ${error.auth.setup.env_powershell}`);
      console.error(`  DSH file:   ${error.auth.setup.credentials_file}`);
      for (const line of error.auth.setup.credentials_yaml.split("\n")) console.error(`              ${line}`);
      console.error(`\nVerify with: ${error.auth.setup.verify}`);
    }
    process.exitCode = 1;
  });
