import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import path from "node:path";
import { VERSION, doctor, runPlan, scout } from "./core.mjs";
import { bounded, runBridge, runWithResourceLock, summarizeResult } from "./default-supervision.mjs";
import { authStatus } from "./auth.mjs";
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
import { desktopConfig, executeDesktop, resultDesktop, sendDesktop } from "./desktop-client.mjs";

// Capture opt-in desktop config before any child process can inherit the bearer.
// Delete it immediately, even when the opt-in config is invalid.
const desktop = desktopConfig(process.env);
delete process.env.DSH_DESKTOP_TOKEN;

const log = (...args) => console.error("[dsh-headless-mcp]", ...args);
const legacyTools = process.env.DSH_LEGACY_TOOLS === "1";

const server = new McpServer(
  { name: "dsh-headless-mcp", version: VERSION },
  {
    instructions:
      "Delegate to a DeepSeek Harness executor without a desktop host. Inspect via dsh_sessions/dsh_transcript and dsh_usage. " +
      "On needs_api_key, call dsh_auth, then retry.",
  },
);

const cwdSchema = z
  .string()
  .optional()
  .describe("Absolute working directory for the executor. Defaults to the MCP server's current directory.");
const permissionSchema = z
  .enum(["read-only", "workspace-write", "danger-full-access"])
  .optional()
  .describe("DSH permission preset. Defaults to workspace-write; use read-only for inspection and danger-full-access only when necessary.");
const timeoutSchema = z
  .number()
  .int()
  .min(30)
  .max(7200)
  .optional()
  .describe("Wall-clock limit in seconds. Defaults to 1800. The command is terminated at the limit.");

function asText(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function asError(error) {
  const payload = {
    ok: false,
    error: error.message,
    code: error.code || "ERROR",
  };
  if (error.conflict !== undefined) payload.conflict = error.conflict;
  if (error.code === "MISSING_API_KEY") {
    payload.needs_api_key = true;
    payload.next_action = "Call dsh_auth, ask the user for their model provider key, configure it, then retry.";
    payload.setup = error.auth?.setup;
  }
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: true };
}

function clientIdentity() {
  const version = server.server.getClientVersion();
  return {
    name: version?.name || process.env.DSH_HEADLESS_CLIENT || "unknown",
    version: version?.version || "",
  };
}

function record({ tool, task, cwd, permission, result, plan, verify, extra }) {
  try {
    recordAndAppend({
      client: clientIdentity(),
      tool,
      task,
      cwd,
      permission,
      result,
      plan,
      verify,
      extra,
    });
  } catch (error) {
    // A ledger failure must never break the executor call.
    log("ledger write failed:", error.message);
  }
}

const stepSchema = z.object({
  id: z.number().int().optional(),
  title: z.string(),
  action: z.string(),
  files: z.array(z.string()).optional(),
});
const planSchema = z.object({
  goal: z.string(),
  steps: z.array(stepSchema).min(1),
  acceptance: z.array(z.string()).min(1),
  risks: z.array(z.string()).optional(),
});

server.registerTool(
  "dsh_execute",
  {
    title: "Delegate task or plan",
    description:
      "Run one task/plan; supervises (false=direct); scout/mode=scout read-only; PTC opt-in; advice advisory.",
    inputSchema: {
      task: z.string().min(1).optional().describe("One complete task, with every constraint the executor needs."),
      plan: planSchema.optional().describe("A validated plan; use task or plan, never both."),
      scout: z.boolean().optional().describe("Read-only context gathering for task."),
      mode: z.enum(["strict", "adaptive", "scout"]).optional().describe("Plan mode, or scout for a task. Defaults to strict."),
      cwd: cwdSchema,
      permission: permissionSchema,
      session_id: z.string().optional().describe("Continue an existing DSH session."),
      ptc: z.boolean().optional().describe("Explicitly enable native PTC; never switched automatically."),
      supervise: z.boolean().optional().describe("Defaults to true; false uses the original direct runner."),
      timeout_sec: timeoutSchema,
      write_files: z.array(z.string()).min(1).max(16).optional().describe("Relative files the executor may edit; implies a read-only executor."),
      lock_dir: z.string().optional().describe("Relative directory that broadens write_files locking."),
      lock_wait_ms: z.number().int().min(0).max(300000).optional().describe("Lock wait in milliseconds. Defaults to 30000."),
      verify_lock: z.boolean().optional().describe("Exclusive workspace-root lock."),
    },
  },
  async ({ task, plan, scout: scoutMode, mode, cwd, permission, session_id, ptc, supervise, timeout_sec, write_files, lock_dir, lock_wait_ms, verify_lock }, extra) => {
    const target = cwd ? path.resolve(cwd) : process.cwd();
    try {
      const bridge = await runBridge({
        task,
        plan,
        scout: scoutMode,
        mode,
        cwd: target,
        permission,
        sessionId: session_id,
        timeoutSec: timeout_sec,
        ptc,
        supervise: supervise !== false,
        signal: extra?.signal,
        writeFiles: write_files,
        lockDir: lock_dir,
        waitMs: lock_wait_ms,
        verify: verify_lock === true,
      });
      record({ ...bridge.ledger, result: bridge.result });
      return asText(bridge.response);
    } catch (error) {
      record({
        tool: "dsh_execute",
        task: task ?? plan?.goal,
        cwd: target,
        permission: scoutMode || mode === "scout" ? "read-only" : (permission ?? "workspace-write"),
        result: null,
        extra: { error: error.message },
      });
      return asError(error);
    }
  },
);

if (legacyTools) {
  server.registerTool(
    "dsh_run_plan",
    {
      title: "Run plan (legacy)",
      description: "Validate/run a plan; optional shell verify.",
      inputSchema: {
        plan: planSchema.describe("The planner's plan."),
        cwd: cwdSchema,
        permission: permissionSchema,
        mode: z.enum(["strict", "adaptive"]).optional().describe("Defaults to strict."),
        verify: z.string().optional().describe("Acceptance command to run after execution."),
        timeout_sec: timeoutSchema,
      },
    },
    async ({ plan, cwd, permission, mode, verify, timeout_sec }, extra) => {
      const target = cwd ? path.resolve(cwd) : process.cwd();
      try {
        const result = await runWithResourceLock(
          { cwd: target, permission: permission ?? "workspace-write", verify: Boolean(verify), timeoutSec: timeout_sec ?? 1800, signal: extra?.signal },
          ({ signal, onEvent, onRunStart, timeoutSec }) =>
            runPlan({ plan, cwd: target, permission: permission ?? "workspace-write", mode: mode ?? "strict", verify, signal, onEvent, onRunStart, timeoutSec }),
        );
        record({
          tool: "dsh_run_plan",
          task: plan.goal,
          cwd: target,
          permission: permission ?? "workspace-write",
          result,
          plan,
          verify: result.verify,
        });
        return asText({ ...summarizeResult(result), plan: result.plan, verify: result.verify });
      } catch (error) {
        record({ tool: "dsh_run_plan", task: plan?.goal, cwd: target, permission: permission ?? "workspace-write", result: null, plan, extra: { error: error.message } });
        return asError(error);
      }
    },
  );

  server.registerTool(
    "dsh_scout",
    {
      title: "Scout (legacy)",
      description: "Read-only bounded context.",
      inputSchema: {
        task: z.string().min(1).describe("The task the planner will make a plan for."),
        cwd: cwdSchema,
        timeout_sec: timeoutSchema,
      },
    },
    async ({ task, cwd, timeout_sec }, extra) => {
      const target = cwd ? path.resolve(cwd) : process.cwd();
      try {
        const result = await runWithResourceLock(
          { cwd: target, permission: "read-only", timeoutSec: timeout_sec ?? 900, signal: extra?.signal },
          ({ signal, onEvent, onRunStart, timeoutSec }) =>
            scout({ task, cwd: target, signal, onEvent, onRunStart, timeoutSec }),
        );
        record({ tool: "dsh_scout", task, cwd: target, permission: "read-only", result });
        return asText({
          ok: result.ok,
          wallSeconds: result.wallSeconds,
          sessionId: result.sessionId,
          runId: result.runId,
          runDir: result.runDir,
          context: bounded(result.context ?? "", 28000),
        });
      } catch (error) {
        record({ tool: "dsh_scout", task, cwd: target, permission: "read-only", result: null, extra: { error: error.message } });
        return asError(error);
      }
    },
  );
}

server.registerTool(
  "dsh_sessions",
  {
    title: "List sessions",
    description:
      "List DSH sessions newest first: id, cwd, time, size.",
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe("Maximum sessions to return. Defaults to 20."),
    },
  },
  async ({ limit }) => {
    try {
      return asText({ sessions: listSessions({ limit: limit ?? 20 }) });
    } catch (error) {
      return asError(error);
    }
  },
);

server.registerTool(
  "dsh_transcript",
  {
    title: "Read transcript",
    description:
      "Render DSH session/run: prompt, reasoning, tools, results, report; audit.",
    inputSchema: {
      session_id: z.string().optional().describe("DSH session id returned by dsh_execute or dsh_run_plan."),
      run_dir: z.string().optional().describe("Run directory containing stdout.jsonl."),
      max_chars: z.number().int().min(1000).max(100000).optional().describe("Maximum transcript characters. Defaults to 20000."),
    },
  },
  async ({ session_id, run_dir, max_chars }) => {
    try {
      let events;
      let source;
      if (session_id) {
        const session = readSessionEvents(session_id);
        events = session.events;
        source = session.file;
      } else if (run_dir) {
        const dir = path.resolve(run_dir);
        events = readRunEvents(dir);
        source = path.join(dir, "stdout.jsonl");
      } else {
        throw new Error("Pass session_id or run_dir.");
      }
      const markdown = session_id
        ? renderSessionMarkdown(events, { maxChars: max_chars ?? 20000 })
        : renderRunMarkdown(events, { maxChars: max_chars ?? 20000 });
      return asText({ source, markdown });
    } catch (error) {
      return asError(error);
    }
  },
);

server.registerTool(
  "dsh_usage",
  {
    title: "DSH usage",
    description:
      "Local ledger: calls, success, wall time, tokens by caller/tool/day; hashed tasks.",
    inputSchema: {
      action: z.enum(["summary", "events"]).optional().describe("summary aggregates; events returns recent raw ledger rows. Defaults to summary."),
      since_days: z.number().int().min(1).max(3650).optional().describe("Only include calls from the last N days. Defaults to 30."),
      client: z.string().optional().describe("Filter by caller agent name, e.g. Codex or Claude Code."),
      tool: z.string().optional().describe("Filter by tool name, e.g. dsh_execute."),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum raw events to return for action=events. Defaults to 50."),
    },
  },
  async ({ action, since_days, client, tool, limit }) => {
    try {
      if (action === "events") {
        return asText({
          ...ledgerInfo(),
          events: readLedger({ sinceDays: since_days ?? 30, client, tool, limit: limit ?? 50 }),
        });
      }
      return asText(summarize({ sinceDays: since_days ?? 30, client, tool }));
    } catch (error) {
      return asError(error);
    }
  },
);

server.registerTool(
  "dsh_runtime",
  {
    title: "DSH runtime",
    description:
      "Report backend/pinned version; bootstrap installs pinned DSH via npm.",
    inputSchema: {
      action: z.enum(["status", "bootstrap"]).optional().describe("status reports the backend; bootstrap fetches the pinned DSH npm runtime. Defaults to status."),
      timeout_sec: z.number().int().min(60).max(3600).optional().describe("Bootstrap timeout in seconds. Defaults to 900."),
    },
  },
  async ({ action, timeout_sec }) => {
    try {
      if (action === "bootstrap") {
        const result = await bootstrapRuntime({ timeoutSec: timeout_sec ?? 900 });
        return asText({ ok: true, version: result.version, plan: result.plan });
      }
      return asText(runtimeStatus());
    } catch (error) {
      return asError(error);
    }
  },
);

server.registerTool(
  "dsh_models",
  {
    title: "DSH models",
    description:
      "List active profile default provider/model, ids; deepseek-flash; no key.",
    inputSchema: {},
  },
  async () => {
    try {
      return asText(await listModels());
    } catch (error) {
      return asError(error);
    }
  },
);

server.registerTool(
  "dsh_auth",
  {
    title: "Model key setup",
    description:
      "On needs_api_key: report provider availability (not key), setup; profile decides.",
    inputSchema: {},
  },
  async () => asText(authStatus()),
);

server.registerTool(
  "dsh_doctor",
  {
    title: "DSH bridge check",
    description:
      "Report CLI, credential, runs, ledger, proxy, Node.",
    inputSchema: {},
  },
  async () => {
    try {
      return asText({ ...doctor(), ledger: ledgerInfo() });
    } catch (error) {
      return asError(error);
    }
  },
);

if (desktop) {
  const idSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
  const textSchema = z
    .string()
    .refine(
      (text) => text.trim().length > 0 && Buffer.byteLength(text, "utf8") <= 8192,
      "Nonblank, max 8192 UTF-8 bytes.",
    );
  const failure = (code, extra = {}) => ({
    content: [{ type: "text", text: JSON.stringify({ error: { code }, ...extra }) }],
    isError: true,
  });
  const executionText = ({ ok, ...payload }) => asText(payload);

  server.registerTool(
    "dsh_desktop_send",
    {
      description: "Queue a message in an allowlisted DSH desktop session; no retry.",
      inputSchema: { sessionId: idSchema, requestId: idSchema, text: textSchema },
    },
    async ({ sessionId, requestId, text }, extra) => {
      const result = await sendDesktop({ ...desktop, sessionId, requestId, text, signal: extra?.signal });
      if (!result.ok) return failure(result.code, { requestId });
      return asText({ accepted: true, sessionId, requestId });
    },
  );

  server.registerTool(
    "dsh_desktop_execute",
    {
      description: "Submit one task to a configured DSH desktop executor; no polling or retry.",
      inputSchema: { executorId: idSchema, requestId: idSchema, task: textSchema },
    },
    async ({ executorId, requestId, task }, extra) => {
      const result = await executeDesktop({ ...desktop, executorId, requestId, task, signal: extra?.signal });
      return result.ok ? executionText(result) : failure(result.code);
    },
  );

  server.registerTool(
    "dsh_desktop_result",
    {
      description: "Query one DSH desktop execution; report only when completed. No polling or retry.",
      inputSchema: { executorId: idSchema, requestId: idSchema },
    },
    async ({ executorId, requestId }, extra) => {
      const result = await resultDesktop({ ...desktop, executorId, requestId, signal: extra?.signal });
      return result.ok ? executionText(result) : failure(result.code);
    },
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
const initialAuth = authStatus();
if (!initialAuth.ok) {
  log(
    "WARNING: no model provider credential found. This server does not bundle one. " +
      "Ask the user for DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY or configure a provider in the DSH profile; call dsh_auth for setup steps.",
  );
}
log(`v${VERSION} ready`);

process.on("uncaughtException", (error) => log("uncaught exception:", error));
process.on("unhandledRejection", (error) => log("unhandled rejection:", error));
