/**
 * Private execution MCP surface: owner-configured roots and fixed verification
 * commands only; no caller-supplied shell command, session override, or script.
 */
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { VERSION, runHeadless } from "./core.mjs";
import { verifyFixed } from "./execution-config.mjs";
import { createSupervisor } from "./supervisor.mjs";
import { createBatchScheduler } from "./batch.mjs";
import { allocateTask } from "./allocation.mjs";
import { loadRegistry } from "./workspace-registry.mjs";
import { projectTools, createProjectHandler } from "./project-tools.mjs";
import { advisePtc } from "./ptc-advice.mjs";

const MAX_TASK_CHARS = 100000;
const MAX_TIMEOUT_SEC = 86400;
const DEFAULT_TIMEOUT_SEC = 1800;
const MAX_BATCH_ITEMS = 8;
const MAX_PROGRAM_OPERATIONS = 16;
const PROGRAM_TIMEOUT_MS = 3000;
const JUDGE_TIMEOUT_MS = 60000;
const PROGRAM_WORKER_URL = new URL("./execution-program-worker.mjs", import.meta.url);

const EXECUTION_GATE_SCHEMA = "dsh-headless-mcp/execution-gate/v1";
const EXECUTION_GATE_FILE = "execution-gate.json";

const ACTIVE_SUPERVISOR_STATES = new Set([
  "queued",
  "running",
  "verifying",
  "repairing",
  "cancelling",
]);

const READ_KINDS = new Set(["read", "readfile"]);
const SEARCH_KINDS = new Set(["search", "grep", "find"]);
const COMMAND_KINDS = new Set(["command", "run", "exec", "execute", "runcommand"]);
const READ_ALIASES = ["path", "file", "target", "filename"];
const SEARCH_PATH_ALIASES = ["paths", "files", "file", "path", "target", "dir", "root"];
const SEARCH_QUERY_ALIASES = ["query", "pattern", "needle", "text"];

const PERMISSION_SCHEMA = {
  type: "string",
  enum: ["read-only", "workspace-write"],
  description: "read-only (default) or workspace-write. danger-full-access is never accepted.",
};
const TIMEOUT_SCHEMA = {
  type: "integer",
  minimum: 1,
  maximum: MAX_TIMEOUT_SEC,
  description: "Optional positive wall-clock budget in seconds.",
};

const TOOLS = Object.freeze([
  {
    name: "dsh_start",
    description:
      "Start one supervised task in a configured root. verifyId names one fixed command from the private execution config; callers never supply a command string.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: { type: "string", description: "A configured root name, never a path." },
        task: { type: "string", minLength: 1, maxLength: MAX_TASK_CHARS },
        verifyId: {
          type: "string",
          minLength: 1,
          description: "Configured verification command id.",
        },
        timeoutSec: TIMEOUT_SCHEMA,
        permission: PERMISSION_SCHEMA,
      },
      required: ["root", "task", "verifyId"],
    },
  },
  {
    name: "dsh_status",
    description: "Return the supervisor snapshot for one job id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { jobId: { type: "string", minLength: 1 } },
      required: ["jobId"],
    },
  },
  {
    name: "dsh_cancel",
    description: "Cancel one job and return the resulting supervisor snapshot.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { jobId: { type: "string", minLength: 1 } },
      required: ["jobId"],
    },
  },
  {
    name: "dsh_resume",
    description: "Resume a waiting or interrupted job with an explicit decision.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        jobId: { type: "string", minLength: 1 },
        action: { type: "string", enum: ["verify", "restart", "continue", "cancel"] },
        task: { type: "string", minLength: 1, maxLength: MAX_TASK_CHARS },
      },
      required: ["jobId", "action"],
    },
  },
  {
    name: "dsh_batch",
    description:
      "Run up to eight independent tasks with bounded parallelism. Every item names a configured root; no session or command overrides are accepted.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: MAX_BATCH_ITEMS,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string", minLength: 1 },
              root: { type: "string", minLength: 1 },
              task: { type: "string", minLength: 1, maxLength: MAX_TASK_CHARS },
              timeoutSec: TIMEOUT_SCHEMA,
              permission: PERMISSION_SCHEMA,
            },
            required: ["id", "root", "task"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "dsh_program",
    description:
      "Run a bounded read/search program inside one configured root. Command, script, shell, and code operations are rejected before any I/O.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: {
          type: "string",
          minLength: 1,
          description: "A configured root name, never a path.",
        },
        operations: {
          type: "array",
          minItems: 1,
          maxItems: MAX_PROGRAM_OPERATIONS,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              op: { type: "string", enum: ["read", "search"] },
              path: { type: "string" },
              paths: { type: "array", items: { type: "string" } },
              query: { type: "string" },
              caseSensitive: { type: "boolean" },
              maxMatches: { type: "integer", minimum: 1 },
              maxBytes: { type: "integer", minimum: 1 },
            },
            required: ["op"],
          },
        },
      },
      required: ["root", "operations"],
    },
  },
  {
    name: "dsh_allocate",
    description:
      "Validate a task-allocation request and return its immutable plan only. This tool never dispatches or executes work.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        request: {
          type: "object",
          description: "Allocation request (command, task, graph, or decision).",
        },
      },
      required: ["request"],
    },
  },
]);

class ToolError extends Error {
  constructor(code, message, extra = undefined) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.extra = extra;
  }
}

function fail(code, message, extra = undefined) {
  return new ToolError(code, message, extra);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function absoluteString(value) {
  return typeof value === "string" && path.isAbsolute(value);
}

function boundedText(value, max = 500) {
  const text = value === undefined || value === null ? "" : String(value);
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text;
}

function normalizeKind(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const compact = value.trim().toLowerCase().replace(/[-_\s]/g, "");
  if (READ_KINDS.has(compact)) return "read";
  if (SEARCH_KINDS.has(compact)) return "search";
  if (COMMAND_KINDS.has(compact)) return "command";
  if (["shell", "script", "eval", "code"].includes(compact)) return "raw";
  return null;
}

const taskSchema = z.string().min(1).max(MAX_TASK_CHARS).refine((value) => value.trim().length > 0, {
  message: "must not be whitespace only",
});
const timeoutSchema = z.number().int().min(1).max(MAX_TIMEOUT_SEC);
const permissionSchema = z.enum(["read-only", "workspace-write"]);
const jobIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, {
  message: "has an invalid shape",
});
const rootNameSchema = z.string().min(1).max(1024);

const startInputSchema = z.object({
  root: rootNameSchema,
  task: taskSchema,
  verifyId: z.string().min(1).max(128),
  timeoutSec: timeoutSchema.optional(),
  permission: permissionSchema.optional(),
}).strict();
const jobInputSchema = z.object({ jobId: jobIdSchema }).strict();
const resumeInputSchema = z.object({
  jobId: jobIdSchema,
  action: z.enum(["verify", "restart", "continue", "cancel"]),
  task: taskSchema.optional(),
}).strict();
const batchItemSchema = z.object({
  id: z.string().min(1).max(128),
  root: rootNameSchema,
  task: taskSchema,
  timeoutSec: timeoutSchema.optional(),
  permission: permissionSchema.optional(),
}).strict();
const batchInputSchema = z.object({
  items: z.array(batchItemSchema).min(1).max(MAX_BATCH_ITEMS),
}).strict();

const programPathValueSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1).max(32),
]);

const programOperationSchema = z.object({
  op: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  kind: z.string().min(1).optional(),
  action: z.string().min(1).optional(),
  path: programPathValueSchema.optional(),
  paths: programPathValueSchema.optional(),
  file: programPathValueSchema.optional(),
  filename: programPathValueSchema.optional(),
  files: programPathValueSchema.optional(),
  dir: programPathValueSchema.optional(),
  root: programPathValueSchema.optional(),
  target: programPathValueSchema.optional(),
  query: z.string().min(1).max(1024).optional(),
  pattern: z.string().min(1).max(1024).optional(),
  needle: z.string().min(1).max(1024).optional(),
  text: z.string().min(1).max(1024).optional(),
  caseSensitive: z.boolean().optional(),
  ignoreCase: z.boolean().optional(),
  maxMatches: z.number().int().min(1).optional(),
  maxBytes: z.number().int().min(1).optional(),
}).strict().superRefine((operation, context) => {
  const kindFields = [operation.op, operation.type, operation.kind, operation.action].filter(
    (value) => value !== undefined,
  );
  if (kindFields.length !== 1) {
    context.addIssue({
      code: "custom",
      message: "every operation must declare exactly one of op/type/kind/action",
    });
    return;
  }
  const normalized = normalizeKind(kindFields[0]);
  if (normalized === null) {
    context.addIssue({ code: "custom", message: "unsupported operation kind" });
    return;
  }
  if (normalized !== "read" && normalized !== "search") return;
  if (normalized === "read") {
    const paths = READ_ALIASES.filter((key) => operation[key] !== undefined);
    if (paths.length !== 1) {
      context.addIssue({ code: "custom", message: "read requires exactly one path" });
    }
    if (
      SEARCH_PATH_ALIASES.some(
        (key) => key !== "path" && key !== "file" && operation[key] !== undefined,
      ) ||
      SEARCH_QUERY_ALIASES.some((key) => operation[key] !== undefined) ||
      operation.caseSensitive !== undefined ||
      operation.ignoreCase !== undefined ||
      operation.maxMatches !== undefined
    ) {
      context.addIssue({
        code: "custom",
        message: "read operations must not declare search-only fields",
      });
    }
    return;
  }
  const paths = SEARCH_PATH_ALIASES.filter((key) => operation[key] !== undefined);
  if (paths.length !== 1) {
    context.addIssue({ code: "custom", message: "search requires exactly one path source" });
  }
  const queries = SEARCH_QUERY_ALIASES.filter((key) => operation[key] !== undefined);
  if (queries.length !== 1) {
    context.addIssue({ code: "custom", message: "search requires exactly one query" });
  }
});

const programInputSchema = z.object({
  root: rootNameSchema,
  operations: z.array(programOperationSchema).min(1).max(MAX_PROGRAM_OPERATIONS),
}).strict();
const allocateInputSchema = z.object({ request: z.unknown() }).strict();

function parseInput(schema, args, label) {
  const result = schema.safeParse(args ?? {});
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const location = issue?.path?.length ? `${label}.${issue.path.join(".")}` : label;
  throw fail("INVALID_INPUT", `${location}: ${issue?.message || "invalid input"}.`);
}

function normalizeConfig(config) {
  if (!isObject(config)) throw new TypeError("A prepared execution config is required.");
  if (!absoluteString(config.stateDir) || !absoluteString(config.cli)) {
    throw new TypeError("The execution config requires absolute stateDir and cli paths.");
  }
  if (!isObject(config.roots) || !isObject(config.commands)) {
    throw new TypeError("The execution config requires roots and commands objects.");
  }
  const roots = Object.create(null);
  for (const key of Object.keys(config.roots)) {
    const value = config.roots[key];
    if (typeof value !== "string" || !path.isAbsolute(value)) {
      throw new TypeError(`Configured root ${JSON.stringify(key)} must be an absolute path.`);
    }
    roots[key] = value;
  }
  const commands = Object.create(null);
  for (const key of Object.keys(config.commands)) {
    const descriptor = config.commands[key];
    if (
      !isObject(descriptor) ||
      typeof descriptor.file !== "string" ||
      !path.isAbsolute(descriptor.file) ||
      !Array.isArray(descriptor.args) ||
      descriptor.args.some((arg) => typeof arg !== "string")
    ) {
      throw new TypeError(`Configured command ${JSON.stringify(key)} is invalid.`);
    }
    commands[key] = { file: descriptor.file, args: [...descriptor.args] };
  }
  return {
    stateDir: path.resolve(config.stateDir),
    cli: path.resolve(config.cli),
    roots,
    commands,
    ptc: config.ptc === true,
    judge: config.judge === true,
  };
}

function rootFor(config, value) {
  if (typeof value !== "string" || !value) {
    throw fail("INVALID_INPUT", "root must be a configured root name.");
  }
  if (!Object.hasOwn(config.roots, value)) {
    throw fail("UNKNOWN_ROOT", "root is not declared by the private execution config.");
  }
  return config.roots[value];
}

function isExactConfiguredRoot(config, cwd) {
  if (typeof cwd !== "string" || !cwd) return false;
  try {
    const real = realpathSync.native(cwd);
    return Object.values(config.roots).some((root) => sameCanonicalPath(root, real));
  } catch {
    return false;
  }
}

function verifyIdFor(config, value) {
  if (typeof value !== "string" || !value) {
    throw fail("INVALID_INPUT", "verifyId must be a configured command id.");
  }
  if (!Object.hasOwn(config.commands, value)) {
    throw fail("UNKNOWN_VERIFICATION", "verifyId is not declared by the private execution config.");
  }
  return value;
}

function hasConfiguredVerification(config, verification) {
  const commandId = verification?.command;
  return typeof commandId === "string" && commandId.length > 0 && Object.hasOwn(config.commands, commandId);
}

function canonicalPathOrNull(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return realpathSync.native(value);
  } catch {
    return null;
  }
}

function sameCanonicalPath(left, right) {
  return Boolean(
    typeof left === "string" &&
      typeof right === "string" &&
      left &&
      right &&
      (left === right ||
        (process.platform === "win32" && left.toLowerCase() === right.toLowerCase())),
  );
}

function rootInfoFor(config, value) {
  if (typeof value !== "string" || !Object.hasOwn(config.roots, value)) return null;
  return { name: value, path: config.roots[value] };
}

function projectForRoot(registry, rootName, rootPath) {
  const projects = Array.isArray(registry?.projects) ? registry.projects : [];
  return (
    projects.find(
      (project) =>
        isObject(project) &&
        (project.id === rootName ||
          (typeof project.root === "string" && sameCanonicalPath(project.root, rootPath))),
    ) ?? null
  );
}

function validateCompactVerification(registry, config, descriptor, cwd) {
  const invalid = (summary) => ({ ok: false, summary });
  if (!isObject(descriptor)) return invalid("The compact verification descriptor is invalid.");
  if (
    typeof descriptor.revision !== "string" ||
    !registry ||
    typeof registry.revision !== "string" ||
    descriptor.revision !== registry.revision
  ) {
    return invalid(
      "The owner registry changed after this job was registered; verification did not start.",
    );
  }
  if (typeof descriptor.root !== "string" || !descriptor.root) {
    return invalid("The compact verification root is invalid.");
  }
  const info = rootInfoFor(config, descriptor.root);
  if (!info || info.name !== descriptor.root) {
    return invalid(
      "The verification root is no longer an exact configured root; verification did not start.",
    );
  }
  const realCwd = canonicalPathOrNull(cwd);
  if (!realCwd || !sameCanonicalPath(info.path, realCwd)) {
    return invalid(
      "The verification working directory no longer matches the registered root; verification did not start.",
    );
  }
  const commandId = descriptor.command;
  if (typeof commandId !== "string" || !commandId || !Object.hasOwn(config.commands, commandId)) {
    return invalid("The verification command is no longer configured; verification did not start.");
  }
  const project = projectForRoot(registry, info.name, info.path);
  if (project && !Object.values(isObject(project.checks) ? project.checks : {}).includes(commandId)) {
    return invalid(
      "The verification command is no longer bound to this root; verification did not start.",
    );
  }
  return { ok: true, summary: null, rootName: info.name, rootPath: info.path };
}

function compactVerificationBlocked(summary) {
  return { ok: false, exitCode: null, summary, cleanupConfirmed: true };
}

function zeroUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
}

function runFailure({
  exitCode = null,
  aborted = false,
  cleanupConfirmed = false,
  reportReceived = false,
  error = "",
} = {}) {
  return {
    ok: false,
    exitCode,
    timedOut: false,
    aborted,
    reason: "error",
    sessionId: null,
    sessionObserved: false,
    text: "",
    usage: zeroUsage(),
    tools: null,
    wallSeconds: 0,
    cleanupConfirmed,
    reportReceived,
    error: boundedText(error, 300),
  };
}

function compactPrelaunchRunFailure(message) {
  return runFailure({ exitCode: 1, cleanupConfirmed: true, reportReceived: true, error: message });
}

function normalizeProgramOperation(operation) {
  const kindField = [operation.op, operation.type, operation.kind, operation.action].find(
    (value) => value !== undefined,
  );
  const kind = normalizeKind(kindField);
  if (kind !== "read" && kind !== "search") {
    throw fail("UNSUPPORTED_OPERATION", "Only read and search operations are allowed.");
  }

  if (kind === "read") {
    const requested = READ_ALIASES.map((key) => operation[key]).find((value) => value !== undefined);
    if (typeof requested !== "string" || !requested.trim()) {
      throw fail("UNSUPPORTED_OPERATION", "A read operation requires one path.");
    }
    const normalized = { op: "read", path: requested };
    if (operation.maxBytes !== undefined) normalized.maxBytes = operation.maxBytes;
    return normalized;
  }

  const requested = SEARCH_PATH_ALIASES.map((key) => operation[key]).find(
    (value) => value !== undefined,
  );
  const paths = Array.isArray(requested) ? requested : [requested];
  if (paths.length < 1 || paths.some((value) => typeof value !== "string" || !value.trim())) {
    throw fail("UNSUPPORTED_OPERATION", "A search operation requires at least one explicit path.");
  }
  const query = SEARCH_QUERY_ALIASES.map((key) => operation[key]).find(
    (value) => value !== undefined,
  );
  if (typeof query !== "string" || !query.length) {
    throw fail("UNSUPPORTED_OPERATION", "A search operation requires a query.");
  }

  const normalized = { op: "search", paths, query };
  if (operation.caseSensitive !== undefined) {
    normalized.caseSensitive = operation.caseSensitive;
  } else if (operation.ignoreCase === true) {
    normalized.caseSensitive = false;
  }
  if (operation.maxMatches !== undefined) normalized.maxMatches = operation.maxMatches;
  if (operation.maxBytes !== undefined) normalized.maxBytes = operation.maxBytes;
  return normalized;
}

function normalizeProgramInput(config, input) {
  const root = rootFor(config, input.root);
  const operations = input.operations.map((operation) => normalizeProgramOperation(operation));
  return { root, operations };
}

function sanitizeReceipt(receipt) {
  if (!isObject(receipt)) return receipt;
  return {
    id: receipt.id,
    status: receipt.status,
    ok: receipt.ok,
    runId: receipt.runId,
    usage: receipt.usage,
    queueTimeMs: receipt.queueTimeMs,
    queuedAt: receipt.queuedAt,
    startedAt: receipt.startedAt,
    finishedAt: receipt.finishedAt,
    wallTimeMs: receipt.wallTimeMs,
    timedOut: receipt.timedOut,
    cancelled: receipt.cancelled,
    cleanupConfirmed: receipt.cleanupConfirmed,
    quarantined: receipt.quarantined,
    error: receipt.error,
    result:
      receipt.ok === true
        ? {
            ok: true,
            exitCode: null,
            timedOut: receipt.timedOut === true,
            aborted: false,
            reason: null,
            sessionId: null,
            permission: null,
            usage: receipt.usage,
            tools: null,
            wallSeconds: null,
            runId: receipt.runId ?? null,
            runDir: null,
            cleanupConfirmed: receipt.cleanupConfirmed === true,
            reportReceived: null,
          }
        : null,
  };
}

function runResultWithLifecycleFields(result) {
  const cleanupConfirmed =
    typeof result?.cleanupConfirmed === "boolean" ? result.cleanupConfirmed : true;
  const reportReceived =
    typeof result?.reportReceived === "boolean"
      ? result.reportReceived
      : typeof result?.text === "string" && result.text.length > 0;
  // The runner-owned sessionObserved flag is passed through untouched.
  return { ...result, cleanupConfirmed, reportReceived };
}

function verificationUncertain() {
  return {
    ok: false,
    exitCode: null,
    cleanupConfirmed: false,
  };
}

function isClearlyPrelaunchRunFailure(error) {
  if (!error) return false;
  if (error.code === "MISSING_API_KEY") return true;
  const message = typeof error.message === "string" ? error.message : "";
  if (error.name === "AbortError" && /before it started/i.test(message)) return true;
  return (
    message.startsWith("A non-empty task is required.") ||
    message.startsWith("Working directory not found:") ||
    message.startsWith("DSH_MODEL/DSH_PROVIDER")
  );
}

function batchRunnerFailure(error) {
  const prelaunch = isClearlyPrelaunchRunFailure(error);
  return runFailure({
    aborted: prelaunch && error?.name === "AbortError",
    cleanupConfirmed: prelaunch,
    error: error instanceof Error ? error.message : error,
  });
}

function toolCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function withNextSessionAdvice(snapshot) {
  const tools = snapshot?.lastRun?.tools;
  if (snapshot?.state !== "succeeded" || snapshot.request?.ptc === true || !isObject(tools)) {
    return snapshot;
  }
  const independentReads = toolCount(tools.read);
  const searches = toolCount(tools.grep) + toolCount(tools.search);
  if (independentReads + searches < 2) return snapshot;
  const permission =
    snapshot.request?.permission === "read-only" ? "read-only" : "workspace-write";
  return {
    ...snapshot,
    nextSessionAdvice: advisePtc({
      task: "",
      permission,
      signals: {
        independentReads,
        searches,
        repeatedCalls: independentReads + searches,
        dependentWrites: toolCount(tools.write) + toolCount(tools.edit) > 0,
      },
    }),
  };
}

function parseJsonReport(text) {
  const source = String(text ?? "").trim();
  if (!source) throw new Error("The judge returned an empty report.");
  const fenced = source.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    return JSON.parse(fenced);
  } catch {
    const first = fenced.indexOf("{");
    const last = fenced.lastIndexOf("}");
    if (first >= 0 && last > first) return JSON.parse(fenced.slice(first, last + 1));
    throw new Error("The judge report is not one JSON object.");
  }
}

function createJudge(config, runsDir, guard) {
  const root = config.roots.a ?? config.roots[Object.keys(config.roots)[0]];
  if (typeof root !== "string") {
    return async () => {
      throw fail("JUDGE_UNAVAILABLE", "No configured root is available for the read-only judge.");
    };
  }

  return async (decisionRequest) => {
    // The judge is a fresh read-only model run. It must not overlap a
    // supervised/batch/program run, another judge, or stdio shutdown.
    guard.assertMode("judge");
    const controller = new AbortController();
    guard.activeJudges.add(controller);
    let timer = null;
    let combined = null;
    try {
      timer = setTimeout(() => {
        try {
          controller.abort(
            Object.assign(new Error("The read-only judge timed out."), { code: "JUDGE_TIMEOUT" }),
          );
        } catch {
          // Abort is best-effort; runHeadless also has its own deadline.
        }
      }, JUDGE_TIMEOUT_MS);
      combined = combineWithShutdown(guard.shutdownSignal, controller.signal);

      const prompt =
        "You are an independent task-allocation judge. Read-only context only. " +
        "Return exactly one JSON object and nothing else. The object must be one of " +
        '{"kind":"command","commandId":"..."}, ' +
        '{"kind":"task","task":"...","permission":"read-only|workspace-write"}, or ' +
        '{"kind":"graph","cwd":"...","nodes":[...]}. Do not execute work.\n' +
        `Decision request:\n${JSON.stringify(decisionRequest)}`;
      let result;
      try {
        result = await runHeadless({
          task: prompt,
          cwd: root,
          permission: "read-only",
          timeoutSec: JUDGE_TIMEOUT_MS / 1000,
          signal: combined.signal,
          dshCli: config.cli,
          ptc: config.ptc,
          runsDir,
          label: "mcp:execution:judge",
        });
      } catch (error) {
        if (!isClearlyPrelaunchRunFailure(error)) {
          guard.gate.addQuarantine(root, "judge-cleanup-unconfirmed");
        }
        throw error;
      }
      if (result.cleanupConfirmed === false) {
        guard.gate.addQuarantine(root, "judge-cleanup-unconfirmed");
        throw fail(
          "JUDGE_CLEANUP_UNCERTAIN",
          "The read-only judge did not confirm process cleanup; the plan is rejected.",
        );
      }
      if (!result.ok || typeof result.text !== "string" || !result.text.trim()) {
        throw fail("JUDGE_RUN_FAILED", "The read-only judge did not return a final report.");
      }
      return parseJsonReport(boundedText(result.text, 65536));
    } finally {
      if (timer) clearTimeout(timer);
      guard.activeJudges.delete(controller);
      combined?.dispose();
    }
  };
}

function createGate({ stateDir, supervisor, jobsDir }) {
  const knownJobs = new Set();
  const quarantines = new Map();
  const gateFile = path.join(stateDir, EXECUTION_GATE_FILE);

  try {
    for (const entry of readdirSync(jobsDir, { withFileTypes: true })) {
      if (entry.isFile() && /^[A-Za-z0-9-]{1,128}\.json$/.test(entry.name)) {
        knownJobs.add(entry.name.slice(0, -5));
      }
    }
  } catch {
    // Supervisor state is best-effort; a fresh jobsDir is the normal case.
  }

  try {
    const stored = JSON.parse(readFileSync(gateFile, "utf8"));
    if (isObject(stored) && stored.schema === EXECUTION_GATE_SCHEMA && Array.isArray(stored.quarantines)) {
      for (const entry of stored.quarantines) {
        if (isObject(entry) && typeof entry.root === "string") {
          quarantines.set(entry.root, {
            root: entry.root,
            reason: typeof entry.reason === "string" ? boundedText(entry.reason, 160) : "cleanup-unconfirmed",
            at: typeof entry.at === "string" ? entry.at : new Date(0).toISOString(),
          });
        }
      }
    }
  } catch {
    // A missing or unreadable private gate file means no remembered quarantine.
  }

  function persistQuarantines() {
    const value = {
      schema: EXECUTION_GATE_SCHEMA,
      quarantines: [...quarantines.values()],
    };
    const temp = path.join(stateDir, `.${EXECUTION_GATE_FILE}.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temp, gateFile);
    } catch {
      try {
        unlinkSync(temp);
      } catch {
        // Best-effort cleanup of our own private temporary file.
      }
    }
  }

  function addQuarantine(root, reason) {
    if (typeof root !== "string" || !root) return;
    if (quarantines.has(root)) return;
    quarantines.set(root, {
      root,
      reason: boundedText(reason || "cleanup-unconfirmed", 160),
      at: new Date().toISOString(),
    });
    persistQuarantines();
  }

  function snapshotJobs() {
    const snapshots = [];
    for (const jobId of knownJobs) {
      try {
        snapshots.push(supervisor.status(jobId));
      } catch {
        // A job may have been removed by an operator; it cannot block anything.
      }
    }
    return snapshots;
  }

  function activeSupervisorJob() {
    for (const snapshot of snapshotJobs()) {
      if (ACTIVE_SUPERVISOR_STATES.has(snapshot.state) || snapshot.busy === true) {
        return snapshot;
      }
    }
    return null;
  }

  function uncertainCleanup() {
    if (quarantines.size > 0) {
      return { source: "batch", reason: "a previous batch/program cleanup was not confirmed" };
    }
    for (const snapshot of snapshotJobs()) {
      if (
        snapshot.quarantined === true ||
        snapshot.state === "quarantined" ||
        isObject(snapshot.quarantine) ||
        snapshot.checkpoint?.safe === false ||
        snapshot.lastRun?.cleanupConfirmed === false
      ) {
        return { source: "supervisor", jobId: snapshot.jobId, reason: snapshot.quarantine?.reason || "cleanup-unconfirmed" };
      }
    }
    return null;
  }

  return {
    knownJobs,
    addJob(jobId) {
      if (typeof jobId === "string") knownJobs.add(jobId);
    },
    addQuarantine,
    activeSupervisorJob,
    uncertainCleanup,
  };
}

function combineWithShutdown(shutdownSignal, requestSignal) {
  const controller = new AbortController();
  const onShutdown = () => controller.abort(shutdownSignal.reason);
  const onRequest = () => controller.abort(requestSignal?.reason);

  if (shutdownSignal.aborted) onShutdown();
  else shutdownSignal.addEventListener("abort", onShutdown, { once: true });

  if (requestSignal) {
    if (requestSignal.aborted) onRequest();
    else requestSignal.addEventListener("abort", onRequest, { once: true });
  }

  return {
    signal: controller.signal,
    dispose() {
      shutdownSignal.removeEventListener("abort", onShutdown);
      requestSignal?.removeEventListener("abort", onRequest);
    },
  };
}

function startProgramWorker(root, operations, signal) {
  let worker = null;
  let settled = false;
  let timer = null;
  let onAbort = null;
  let resolvePromise;
  let rejectPromise;

  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const finish = (error, receipt) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    try {
      const termination = worker?.terminate();
      termination?.catch?.(() => {});
    } catch {
      // Termination of an already-exited worker is a no-op.
    }
    if (error) rejectPromise(error);
    else resolvePromise(receipt);
  };

  try {
    worker = new Worker(PROGRAM_WORKER_URL, { workerData: { root, operations } });
  } catch (error) {
    finish(fail("PTC_WORKER_FAILED", error instanceof Error ? error.message : String(error)));
    return { promise, terminate() {} };
  }

  worker.once("message", (message) => {
    if (!isObject(message)) {
      finish(fail("PTC_WORKER_FAILED", "The program worker returned an invalid message."));
      return;
    }
    if (message.ok === true && isObject(message.receipt)) {
      finish(null, message.receipt);
      return;
    }
    const error = isObject(message.error) ? message.error : {};
    finish(
      fail(
        typeof error.code === "string" ? error.code : "PTC_PROGRAM_FAILED",
        typeof error.message === "string" ? error.message : "The program failed.",
      ),
    );
  });
  worker.once("error", (error) => {
    finish(fail("PTC_WORKER_FAILED", error instanceof Error ? error.message : String(error)));
  });
  worker.once("exit", (code) => {
    if (!settled) {
      finish(fail("PTC_WORKER_EXIT", `The program worker exited before returning a receipt (exit ${code}).`));
    }
  });

  timer = setTimeout(() => {
    finish(fail("PTC_TIMEOUT", `The program did not finish within ${PROGRAM_TIMEOUT_MS / 1000} seconds.`));
  }, PROGRAM_TIMEOUT_MS);

  if (signal) {
    onAbort = () => {
      finish(fail("PTC_ABORTED", "The program was cancelled."));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  return {
    promise,
    terminate() {
      finish(fail("PTC_ABORTED", "The program was cancelled."));
    },
  };
}

function success(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function failure(error) {
  const payload = {
    ...(isObject(error?.extra) ? error.extra : {}),
    ok: false,
    error: {
      code: typeof error?.code === "string" ? error.code : "ERROR",
      message: boundedText(error?.message || "Tool call failed.", 1000),
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
  };
}

/**
 * Serve the private execution surface over stdio.
 * @param {object} config canonical config returned by prepareExecution()
 * @param {{transport?: object} | object} [options] optional transport for tests
 */
export async function serveExecution(config, options = {}) {
  const prepared = normalizeConfig(config);
  const configPath =
    isObject(options) && typeof options.configPath === "string" && options.configPath.length > 0
      ? options.configPath
      : null;
  // A programmatic serveExecution() without a captured config path stays on
  // the legacy surface. The configured bin entry passes both values.
  const compactEnabled = Boolean(configPath) && options.compact !== false;
  const jobsDir = path.join(prepared.stateDir, "jobs");
  const runsDir = path.join(prepared.stateDir, "runs");
  mkdirSync(prepared.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });

  function getRegistry() {
    if (!compactEnabled) {
      throw fail("LEGACY_SURFACE", "The owner registry is not available on the legacy surface.");
    }
    const registry = loadRegistry(configPath, prepared);
    if (
      !isObject(registry) ||
      typeof registry.revision !== "string" ||
      !isObject(registry.config)
    ) {
      throw fail("REGISTRY_INVALID", "The owner registry is unavailable.");
    }
    return registry;
  }

  function loadedRegistry() {
    const registry = getRegistry();
    return { registry, config: normalizeConfig(registry.config) };
  }

  function requireCompactRevision(internalOptions) {
    const loaded = loadedRegistry();
    if (
      typeof internalOptions?.revision !== "string" ||
      internalOptions.revision !== loaded.registry.revision
    ) {
      throw fail(
        "STALE_REGISTRY",
        "The owner registry changed after this request was prepared; nothing was started.",
      );
    }
    return loaded;
  }

  const supervisor = createSupervisor({
    jobsDir,
    verify: async (request) => {
      if (!compactEnabled) {
        try {
          return await verifyFixed(request, prepared);
        } catch {
          return verificationUncertain();
        }
      }
      let loaded;
      try {
        loaded = loadedRegistry();
      } catch {
        return compactVerificationBlocked(
          "The owner registry is unavailable; verification did not start.",
        );
      }
      const checked = validateCompactVerification(
        loaded.registry,
        loaded.config,
        request?.verification,
        request?.cwd,
      );
      if (!checked.ok) return compactVerificationBlocked(checked.summary);
      try {
        return await verifyFixed(request, loaded.config);
      } catch {
        // A verifier that threw after validation cannot prove cleanup.
        return verificationUncertain();
      }
    },
    runTask: async (args) => {
      const { verification, ...runArgs } = args ?? {};
      if (!compactEnabled) {
        if (!isExactConfiguredRoot(prepared, runArgs.cwd)) {
          const error = new Error(
            "The supervised working directory is no longer an exact configured root.",
          );
          error.code = "STALE_SUPERVISED_ROOT";
          throw error;
        }
        return runResultWithLifecycleFields(
          await runHeadless({
            ...runArgs,
            dshCli: prepared.cli,
            ptc: runArgs.ptc === true,
            runsDir,
            label: "mcp:execution",
          }),
        );
      }

      let loaded;
      try {
        loaded = loadedRegistry();
        const checked = validateCompactVerification(
          loaded.registry,
          loaded.config,
          verification,
          runArgs.cwd,
        );
        if (!checked.ok) return compactPrelaunchRunFailure(checked.summary);
      } catch {
        return compactPrelaunchRunFailure(
          "The owner registry is unavailable; the run did not start.",
        );
      }
      return runResultWithLifecycleFields(
        await runHeadless({
          ...runArgs,
          dshCli: loaded.config.cli,
          ptc: runArgs.ptc === true,
          runsDir,
          label: "mcp:execution",
        }),
      );
    },
  });

  const gate = createGate({ stateDir: prepared.stateDir, supervisor, jobsDir });
  const shutdownController = new AbortController();
  const activeBatches = new Set();
  const activePrograms = new Set();
  const activeJudges = new Set();
  let pendingSupervisorStarts = 0;
  let closed = false;
  let shutdownPromise = null;
  let compactBatchTail = Promise.resolve();

  const scheduler = createBatchScheduler({
    maxParallel: 2,
    execute: async (item, { signal }) => {
      try {
        return await runHeadless({
          ...item,
          signal,
          dshCli: prepared.cli,
          ptc: prepared.ptc,
          runsDir,
          label: "mcp:execution:batch",
        });
      } catch (error) {
        // A thrown runner cannot prove process cleanup. Only a clearly
        // pre-launch failure may release the batch scope without quarantine.
        return batchRunnerFailure(error);
      }
    },
  });

  // Compact batches are serialized so registry revisions cannot interleave.
  async function runCompactBatchSerial(fn, signal, items) {
    const prior = compactBatchTail;
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    compactBatchTail = prior.then(() => held, () => held);
    let onAbort = null;
    try {
      if (signal?.aborted) {
        throw fail("ABORTED", "The batch was cancelled before it could start.");
      }
      await Promise.race([
        prior,
        new Promise((_, reject) => {
          onAbort = () =>
            reject(fail("ABORTED", "The batch was cancelled while waiting to start."));
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      assertWritesAllowed(items.some((item) => item.permission !== "read-only"));
      const receipts = await fn();
      noteBatchQuarantines(receipts, items);
      return receipts;
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  function assertMode(mode) {
    if (closed) throw fail("SERVER_CLOSED", "The execution server is closed.");
    if (activeJudges.size > 0) {
      throw fail("MODE_CONFLICT", "A model judge is still running; no overlapping execution may start.");
    }
    if (mode !== "supervisor") {
      const reloaded =
        typeof supervisor.hasActiveOrQuarantined === "function"
          ? supervisor.hasActiveOrQuarantined()
          : null;
      if (reloaded) {
        throw fail(
          "MODE_CONFLICT",
          "The supervisor still has an active or quarantined job; no other execution mode may start.",
        );
      }
      const active = gate.activeSupervisorJob();
      if (active) {
        throw fail("MODE_CONFLICT", `Supervisor job ${active.jobId} is still active; no other execution mode may start.`);
      }
      if (pendingSupervisorStarts > 0) {
        throw fail("MODE_CONFLICT", "A supervisor job is still starting; no other execution mode may start.");
      }
    }
    if (mode !== "batch" && activeBatches.size > 0) {
      throw fail("MODE_CONFLICT", "A batch is still active; no other execution mode may start.");
    }
    if (mode !== "program" && activePrograms.size > 0) {
      throw fail("MODE_CONFLICT", "A program is still active; no other execution mode may start.");
    }
  }

  function assertWritesAllowed(writeRequested) {
    if (!writeRequested) return;
    const uncertain = gate.uncertainCleanup();
    if (uncertain) {
      throw fail(
        "CLEANUP_UNCERTAIN",
        `Future writes are blocked until cleanup is resolved (${uncertain.source}${uncertain.jobId ? ` job ${uncertain.jobId}` : ""}).`,
      );
    }
  }

  function buildBatchItems(input, config = prepared) {
    return input.items.map((item) => ({
      id: item.id.trim(),
      task: item.task,
      cwd: rootFor(config, item.root),
      permission: item.permission ?? "read-only",
      timeoutSec: item.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
    }));
  }

  function noteBatchQuarantines(receipts, items) {
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const receipt of receipts) {
      const uncertain =
        receipt?.quarantined === true ||
        receipt?.cleanupConfirmed === false ||
        receipt?.result?.cleanupConfirmed === false;
      if (!uncertain) continue;
      const item = byId.get(receipt.id);
      gate.addQuarantine(item?.cwd, "batch-cleanup-unconfirmed");
    }
  }

  async function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closed = true;
    shutdownController.abort(new Error("The execution stdio transport closed."));
    for (const entry of activeBatches) {
      for (const root of entry.roots) {
        gate.addQuarantine(root, "batch-shutdown-cleanup-unconfirmed");
      }
      try {
        entry.controller.abort(new Error("The execution server is shutting down."));
      } catch {
        // An already-aborted batch controller needs no further action.
      }
    }
    for (const handle of activePrograms) {
      try {
        handle.terminate();
      } catch {
        // The worker may already have exited.
      }
    }
    for (const controller of activeJudges) {
      try {
        controller.abort(new Error("The execution server is shutting down."));
      } catch {
        // The judge may already have settled.
      }
    }
    shutdownPromise = (async () => {
      try {
        if (typeof supervisor.close === "function") await supervisor.close();
        else {
          await Promise.allSettled([...gate.knownJobs].map((jobId) => supervisor.cancel(jobId)));
        }
      } catch {
        // Shutdown must never throw through the transport close callback.
      }
    })();
    return shutdownPromise;
  }

  async function handleTool(name, args, extra, internalOptions = {}) {
    const input = args ?? {};
    switch (name) {
      case "dsh_start": {
        const parsed = parseInput(startInputSchema, input, "dsh_start");
        assertMode("supervisor");
        const permission = parsed.permission ?? "read-only";
        let rootInfo;
        let descriptor;
        let ptc = internalOptions.ptc ?? prepared.ptc;
        let pauseBeforeVerify = false;
        if (compactEnabled) {
          const loaded = requireCompactRevision(internalOptions);
          rootInfo = rootInfoFor(loaded.config, parsed.root);
          if (!rootInfo) throw fail("UNKNOWN_ROOT", "root is not declared by the owner registry.");
          const verifyId = verifyIdFor(loaded.config, parsed.verifyId);
          const project = projectForRoot(loaded.registry, rootInfo.name, rootInfo.path);
          if (
            project &&
            !Object.values(isObject(project.checks) ? project.checks : {}).includes(verifyId)
          ) {
            throw fail(
              "UNKNOWN_VERIFICATION",
              "verifyId is not bound to this project in the owner registry.",
            );
          }
          descriptor = { command: verifyId, revision: loaded.registry.revision, root: rootInfo.name };
          ptc = internalOptions.ptc ?? loaded.config.ptc;
          pauseBeforeVerify = internalOptions.pauseBeforeVerify === true;
        } else {
          rootInfo = { name: parsed.root, path: rootFor(prepared, parsed.root) };
          descriptor = { command: verifyIdFor(prepared, parsed.verifyId) };
        }
        assertWritesAllowed(permission !== "read-only");
        pendingSupervisorStarts += 1;
        try {
          const jobId = await supervisor.start({
            task: parsed.task,
            cwd: rootInfo.path,
            permission,
            timeoutSec: parsed.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
            verification: descriptor,
            maxRepairs: 1,
            ptc,
            pauseBeforeVerify,
          });
          gate.addJob(jobId);
          return { jobId };
        } finally {
          pendingSupervisorStarts -= 1;
        }
      }
      case "dsh_status": {
        const parsed = parseInput(jobInputSchema, input, "dsh_status");
        return withNextSessionAdvice(supervisor.status(parsed.jobId));
      }
      case "dsh_cancel": {
        const parsed = parseInput(jobInputSchema, input, "dsh_cancel");
        return supervisor.cancel(parsed.jobId);
      }
      case "dsh_resume": {
        const parsed = parseInput(resumeInputSchema, input, "dsh_resume");
        if (parsed.action === "continue" && parsed.task === undefined) {
          throw fail("INVALID_INPUT", "action=continue requires task.");
        }
        const decision = { action: parsed.action };
        if (parsed.task !== undefined) decision.task = parsed.task;
        gate.addJob(parsed.jobId);
        if (parsed.action === "cancel") return supervisor.resume(parsed.jobId, decision);
        const current = supervisor.status(parsed.jobId);
        if (compactEnabled) {
          const loaded = loadedRegistry();
          if (
            typeof internalOptions.revision === "string" &&
            internalOptions.revision !== loaded.registry.revision
          ) {
            throw fail(
              "STALE_REGISTRY",
              "The owner registry changed after this request was prepared; nothing was resumed.",
            );
          }
          const checked = validateCompactVerification(
            loaded.registry,
            loaded.config,
            current.request?.verification,
            current.request?.cwd,
          );
          if (!checked.ok) throw fail("RESUME_VERIFICATION_STALE", checked.summary);
        } else {
          if (!isExactConfiguredRoot(prepared, current.request?.cwd)) {
            throw fail(
              "RESUME_ROOT_REMOVED",
              "The job working directory is no longer an exact configured root.",
            );
          }
          if (!hasConfiguredVerification(prepared, current.request?.verification)) {
            throw fail(
              "RESUME_VERIFICATION_REMOVED",
              "The job verification command is no longer configured.",
            );
          }
        }
        assertMode("supervisor");
        assertWritesAllowed(current.request?.permission !== "read-only");
        pendingSupervisorStarts += 1;
        try {
          return await supervisor.resume(parsed.jobId, decision);
        } finally {
          pendingSupervisorStarts -= 1;
        }
      }
      case "dsh_batch": {
        const parsed = parseInput(batchInputSchema, input, "dsh_batch");
        assertMode("batch");
        let items;
        let batchScheduler = scheduler;
        if (compactEnabled) {
          const loaded = requireCompactRevision(internalOptions);
          items = buildBatchItems(parsed, loaded.config);
          const revision = loaded.registry.revision;
          const ptc = internalOptions.ptc ?? loaded.config.ptc;
          const snapshots = new Map(
            parsed.items.map((entry, index) => {
              const info = rootInfoFor(loaded.config, entry.root);
              return [items[index].id, { revision, root: info?.name ?? null, ptc }];
            }),
          );
          batchScheduler = createBatchScheduler({
            maxParallel: 2,
            execute: async (item, { signal }) => {
              const snapshot = snapshots.get(item.id);
              if (!snapshot?.root) {
                throw fail(
                  "STALE_REGISTRY",
                  "The batch registration is unavailable; nothing was started.",
                );
              }
              let now;
              try {
                now = loadedRegistry();
              } catch {
                throw fail(
                  "STALE_REGISTRY",
                  "The owner registry is unavailable; the batch item did not start.",
                );
              }
              if (now.registry.revision !== snapshot.revision) {
                throw fail(
                  "STALE_REGISTRY",
                  "The owner registry changed after this batch was registered; the item did not start.",
                );
              }
              const info = rootInfoFor(now.config, snapshot.root);
              if (!info || !sameCanonicalPath(info.path, item.cwd)) {
                throw fail(
                  "STALE_REGISTRY",
                  "The batch root changed after registration; the item did not start.",
                );
              }
              try {
                return await runHeadless({
                  ...item,
                  signal,
                  dshCli: now.config.cli,
                  ptc: snapshot.ptc,
                  runsDir,
                  label: "mcp:execution:batch",
                });
              } catch (error) {
                return batchRunnerFailure(error);
              }
            },
          });
        } else {
          items = buildBatchItems(parsed);
        }
        assertWritesAllowed(items.some((item) => item.permission !== "read-only"));
        const controller = new AbortController();
        const sdkCombined = combineWithShutdown(shutdownController.signal, extra?.signal);
        const combined = combineWithShutdown(sdkCombined.signal, controller.signal);
        const batchEntry = {
          controller,
          roots: items.filter((item) => item.permission !== "read-only").map((item) => item.cwd),
        };
        activeBatches.add(batchEntry);
        try {
          let receipts;
          if (compactEnabled) {
            receipts = await runCompactBatchSerial(
              () => batchScheduler.run(items, { signal: combined.signal }),
              combined.signal,
              items,
            );
          } else {
            receipts = await batchScheduler.run(items, { signal: combined.signal });
            noteBatchQuarantines(receipts, items);
          }
          return { receipts: receipts.map(sanitizeReceipt) };
        } finally {
          combined.dispose();
          sdkCombined.dispose();
          activeBatches.delete(batchEntry);
        }
      }
      case "dsh_program": {
        const parsed = parseInput(programInputSchema, input, "dsh_program");
        assertMode("program");
        const program = normalizeProgramInput(
          compactEnabled ? loadedRegistry().config : prepared,
          parsed,
        );
        const combined = combineWithShutdown(shutdownController.signal, extra?.signal);
        const handle = startProgramWorker(program.root, program.operations, combined.signal);
        activePrograms.add(handle);
        try {
          return await handle.promise;
        } finally {
          activePrograms.delete(handle);
          combined.dispose();
        }
      }
      case "dsh_allocate": {
        const parsed = parseInput(allocateInputSchema, input, "dsh_allocate");
        if (!isObject(parsed.request)) {
          throw fail("INVALID_INPUT", "request must be an allocation request object.");
        }
        const judgeConfig = compactEnabled ? loadedRegistry().config : prepared;
        const optionsForAllocation = judgeConfig.judge
          ? {
              judge: createJudge(judgeConfig, runsDir, {
                assertMode,
                activeJudges,
                shutdownSignal: shutdownController.signal,
                gate,
              }),
            }
          : {};
        const result = await allocateTask(parsed.request, optionsForAllocation);
        if (result.ok) return result.plan;
        if (result.status === "needs_decision") return result;
        throw fail(
          "INVALID_ALLOCATION",
          `Allocation request was not planned (${result.status || "invalid"}).`,
          { status: result.status, error: result.error, issues: result.issues },
        );
      }
      default:
        throw fail("UNKNOWN_TOOL", "Unknown tool.");
    }
  }

  const projectHandler = compactEnabled
    ? createProjectHandler({ getRegistry, invoke: handleTool })
    : null;

  const server = new Server(
    { name: "dsh-headless-mcp-execution", version: VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "Use these owner-configured execution tools only. Every root is a configured name, and every verification is a fixed configured command id. Callers cannot supply shell commands or session ids.",
    },
  );

  server.onclose = () => {
    void shutdown();
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: compactEnabled ? projectTools : TOOLS,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params?.name;
    try {
      // The compact surface is reachable only through the project handler; no
      // legacy tool name bypasses its session/revision checks.
      const value = compactEnabled
        ? await projectHandler(name, request.params?.arguments, extra)
        : await handleTool(name, request.params?.arguments, extra);
      return success(value);
    } catch (error) {
      return failure(error);
    }
  });

  const transport =
    options?.transport ??
    (options && typeof options.start === "function" && typeof options.send === "function"
      ? options
      : new StdioServerTransport());
  await server.connect(transport);
  return server;
}

// Export the bounded receipt helper so hosts and tests can verify the same
// limit the worker applies. Importing this module on the main thread does not
// start the worker body.
export { boundedProgramReceipt } from "./execution-program-worker.mjs";
