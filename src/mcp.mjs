import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import path from "node:path";
import { VERSION, doctor, runPlan, scout } from "./core.mjs";
import { bounded, runBridge, summarizeResult } from "./default-supervision.mjs";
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
      "Use this server to delegate work to a DeepSeek Harness executor without a desktop host. " +
      "dsh_execute runs exactly one task or plan, optionally scout=true for read-only context, and supervises by default. " +
      "Inspect results with dsh_sessions/dsh_transcript and usage with dsh_usage. " +
      "If a tool reports needs_api_key, call dsh_auth, ask the user for the provider key, then retry. " +
      "dsh_runtime can bootstrap DSH; dsh_models shows the active profile's models.",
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
    title: "Delegate a task or plan to a DeepSeek executor",
    description:
      "Run exactly one task or plan in a headless DeepSeek Harness session. Supervises by default; supervise:false uses the direct runner. scout=true or mode=scout gathers read-only context for a task. PTC is explicit opt-in; advice is advisory only.",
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
    },
  },
  async ({ task, plan, scout: scoutMode, mode, cwd, permission, session_id, ptc, supervise, timeout_sec }, extra) => {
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
      title: "Execute a structured plan with DeepSeek (legacy)",
      description: "Validate and run a plan, optionally with an explicit shell verify command.",
      inputSchema: {
        plan: planSchema.describe("The planner's plan."),
        cwd: cwdSchema,
        permission: permissionSchema,
        mode: z.enum(["strict", "adaptive"]).optional().describe("Defaults to strict."),
        verify: z.string().optional().describe("Acceptance command to run after execution."),
        timeout_sec: timeoutSchema,
      },
    },
    async ({ plan, cwd, permission, mode, verify, timeout_sec }) => {
      const target = cwd ? path.resolve(cwd) : process.cwd();
      try {
        const result = await runPlan({
          plan,
          cwd: target,
          permission: permission ?? "workspace-write",
          mode: mode ?? "strict",
          verify,
          timeoutSec: timeout_sec ?? 1800,
        });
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
      title: "Gather bounded repository context (legacy)",
      description: "Read-only reconnaissance that returns a bounded context pack.",
      inputSchema: {
        task: z.string().min(1).describe("The task the planner will make a plan for."),
        cwd: cwdSchema,
        timeout_sec: timeoutSchema,
      },
    },
    async ({ task, cwd, timeout_sec }) => {
      const target = cwd ? path.resolve(cwd) : process.cwd();
      try {
        const result = await scout({ task, cwd: target, timeoutSec: timeout_sec ?? 900 });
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
    title: "List recent headless DSH sessions",
    description:
      "List DeepSeek Harness headless sessions persisted on this machine, newest first, with session id, working directory, update time, and log size.",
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
    title: "Read what a DeepSeek executor did",
    description:
      "Render a persisted DSH session or a run directory as a readable transcript: prompt, reasoning summaries, tool calls, tool results, and the final report. Use it after a failure or to audit an executor run.",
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
    title: "Inspect how agents have used DSH",
    description:
      "Report the local usage ledger: call counts, success rate, wall time, and token usage grouped by caller agent, tool, and day. Use it to see which MCP clients are delegating to DeepSeek and what they cost. The ledger is local-only and stores task hashes by default.",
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
    title: "Inspect or bootstrap the DSH runtime",
    description:
      "Report the selected DSH backend (local CLI, npx bootstrap, or unavailable) and the pinned DSH version. action=bootstrap downloads the pinned @deepseek-ai/dsh runtime through npm when no local dsh is installed. Use it when dsh_execute reports a missing DSH CLI.",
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
    title: "List DSH models and the default model",
    description:
      "List the active DSH profile's default provider/model and configured model ids by reading `dsh --profile <profile> --dump-config`. The stock headless profile defaults to deepseek-flash. Does not need an API key.",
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
    title: "Check or explain model provider key setup",
    description:
      "Call this first when an executor tool reports needs_api_key. Reports whether a model provider credential (DeepSeek, Anthropic, OpenAI, etc.) or a configured DSH profile provider is available, without returning the key, and returns setup instructions. DSH selects the actual provider/model from the active profile.",
    inputSchema: {},
  },
  async () => asText(authStatus()),
);

server.registerTool(
  "dsh_doctor",
  {
    title: "Check the DSH executor bridge",
    description:
      "Report whether the dsh CLI, model provider credential, runs directory, ledger path, proxy environment, and Node runtime are available.",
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
