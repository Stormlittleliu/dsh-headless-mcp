/** Compact project-facing MCP tools; execution stays with the trusted dispatcher. */
import { z } from "zod";
import { advisePtc } from "./ptc-advice.mjs";

const MAX_TASK = 100000, MAX_TIMEOUT = 86400, DEFAULT_TIMEOUT = 1800, MAX_BATCH = 8, MAX_GROUP = 2;
const MAX_ID = 128, ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const S = { type: "string", minLength: 1, maxLength: MAX_ID };
const T = { type: "string", minLength: 1, maxLength: MAX_TASK };
const B = { type: "boolean" };
const P = { type: "string", enum: ["read-only", "workspace-write"] };
const I0 = { type: "integer", minimum: 0 }, I1 = { type: "integer", minimum: 1 };
const IMAX = { type: "integer", minimum: 1, maximum: MAX_TIMEOUT };
const O = (properties, required) => ({
  type: "object", additionalProperties: false, properties, ...(required && { required }),
});
const TOOL = (name, title, description, properties, required) => ({
  name, title, description, inputSchema: O(properties, required),
});
const SIGNALS = O({
  independentReads: I0, searches: I0, estimatedBytes: I0, repeatedCalls: I0, dependentWrites: B,
});
const ITEM = O({ id: S, root: S, task: T, verifyId: S, permission: P, timeoutSec: IMAX, ptc: B }, ["id", "root", "task"]);
const OPERATION = O({
  op: { type: "string", enum: ["read", "search"] }, path: { type: "string" },
  paths: { type: "array", items: { type: "string" } }, query: { type: "string" },
  caseSensitive: B, maxMatches: I1, maxBytes: I1,
}, ["op"]);

/** Low-level MCP ListTools payload: exactly four compact tools. */
export const projectTools = Object.freeze([
  TOOL("dsh_workspace", "Workspace", "List or select a configured project.", {
    action: { type: "string", enum: ["list", "use", "clear"] }, root: S, verifyId: S,
  }, ["action"]),
  TOOL("dsh_task", "Task", "Run, advise, or plan a task; plan only allocates.", {
    action: { type: "string", enum: ["run", "advice", "plan"], default: "run" },
    task: T, root: S, verifyId: S, permission: P, timeoutSec: IMAX,
    pauseBeforeVerify: B, ptc: B, signals: SIGNALS, supervise: B, request: { type: "object" },
    items: { type: "array", minItems: 1, maxItems: MAX_BATCH, items: ITEM },
  }),
  TOOL("dsh_job", "Job", "Inspect, cancel, or resume a supervised job.", {
    action: { type: "string", enum: ["status", "cancel", "verify", "restart", "continue"] }, jobId: S, task: T,
  }, ["action", "jobId"]),
  TOOL("dsh_program", "Program", "Run bounded read/search operations.", {
    root: S, operations: { type: "array", minItems: 1, maxItems: 16, items: OPERATION },
  }, ["root", "operations"]),
]);

const fail = (code, message) => {
  const error = new Error(message);
  error.code = code;
  throw error;
};
const plain = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const own = (value, key) => plain(value) && Object.hasOwn(value, key);
const publicError = (error) => ({
  code: typeof error?.code === "string" ? error.code : "ERROR",
  message: String(error?.message || "Project tool call failed.").slice(0, 500),
});

const strict = (shape) => z.object(shape).strict();
const zid = z.string().min(1).max(MAX_ID).regex(ID_RE);
const ztask = z.string().min(1).max(MAX_TASK).refine((value) => value.trim().length > 0);
const zperm = z.enum(["read-only", "workspace-write"]);
const ztimeout = z.number().int().min(1).max(MAX_TIMEOUT);
const zcount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const zsignals = strict({
  independentReads: zcount.optional(), searches: zcount.optional(), estimatedBytes: zcount.optional(),
  repeatedCalls: zcount.optional(), dependentWrites: z.boolean().optional(),
});
const ztarget = { root: zid.optional(), verifyId: zid.optional(), permission: zperm.optional() };
const zitem = strict({
  id: z.string().min(1).max(MAX_ID), root: zid, task: ztask, verifyId: zid.optional(),
  permission: zperm.optional(), timeoutSec: ztimeout.optional(), ptc: z.boolean().optional(),
});
const zrun = strict({
  action: z.literal("run").optional(), task: ztask.optional(), ...ztarget,
  timeoutSec: ztimeout.optional(), pauseBeforeVerify: z.boolean().optional(), ptc: z.boolean().optional(),
  signals: zsignals.optional(), supervise: z.boolean().optional(), items: z.array(zitem).min(1).max(MAX_BATCH).optional(),
});
const zadvice = strict({
  action: z.literal("advice"), task: ztask.optional(), ...ztarget, ptc: z.boolean().optional(), signals: zsignals.optional(),
});
const zplan = strict({ action: z.literal("plan"), request: z.unknown() });
const zlist = strict({ action: z.literal("list") });
const zuse = strict({ action: z.literal("use"), root: zid.optional(), verifyId: zid.optional() });
const zclear = strict({ action: z.literal("clear") });
const zstatus = strict({ action: z.literal("status"), jobId: zid });
const zcancel = strict({ action: z.literal("cancel"), jobId: zid });
const zresume = strict({ action: z.enum(["verify", "restart"]), jobId: zid, task: ztask.optional() });
const zcontinue = strict({ action: z.literal("continue"), jobId: zid, task: ztask.optional() });

function parse(schema, args, label) {
  const result = schema.safeParse(args === undefined ? {} : args);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const at = issue?.path?.length ? `${label}.${issue.path.join(".")}` : label;
  fail("INVALID_INPUT", `${at}: ${issue?.message || "invalid input"}.`);
}
function actionOf(args, fallback) {
  const action = plain(args) ? args.action : undefined;
  if (action === undefined) return fallback;
  if (typeof action !== "string" || !action) fail("INVALID_INPUT", "action must be a non-empty string.");
  return action;
}

function normalize(registry) {
  if (!plain(registry) || typeof registry.revision !== "string" || !registry.revision || !Array.isArray(registry.projects)) {
    fail("REGISTRY_INVALID", "invalid registry.");
  }
  const projects = new Map();
  for (const project of registry.projects) {
    if (
      !plain(project) || typeof project.id !== "string" || !ID_RE.test(project.id) || projects.has(project.id) ||
      typeof project.root !== "string" || !project.root || !plain(project.checks) ||
      typeof project.defaultVerifyId !== "string" || !own(project.checks, project.defaultVerifyId)
    ) fail("REGISTRY_INVALID", "invalid project.");
    projects.set(project.id, project);
  }
  return { revision: registry.revision, config: registry.config ?? {}, projects };
}

function findProject(registry, id) {
  const project = registry.projects.get(id);
  if (!project) fail("UNKNOWN_ROOT", `root ${JSON.stringify(id)} is not configured.`);
  return project;
}
function selectProject(registry, selection) {
  if (!selection) fail("NO_SELECTION", "No project is selected.");
  if (selection.revision !== registry.revision) fail("STALE_SELECTION", "The selected project is stale.");
  const project = registry.projects.get(selection.root);
  if (!project) fail("STALE_SELECTION", "The selected project is no longer registered.");
  return project;
}
function check(project, verifyId) {
  if (!own(project.checks, verifyId)) fail("UNKNOWN_VERIFICATION", `verifyId ${JSON.stringify(verifyId)} is not configured.`);
  return project.checks[verifyId];
}
function resolve(registry, selection, input) {
  const project = input.root !== undefined ? findProject(registry, input.root) : selectProject(registry, selection);
  const verifyId = input.verifyId ?? (input.root === undefined ? selection.verifyId : undefined) ?? project.defaultVerifyId;
  return { project, effectiveId: check(project, verifyId) };
}
const view = (selection) =>
  selection ? { root: selection.root, verifyId: selection.verifyId, revision: selection.revision } : null;
const ownerPtc = (registry) => registry.config?.ptc === true;
const advice = (registry, extra, input) =>
  advisePtc({ ...input, signals: input.signals ?? {}, defaultPtc: ownerPtc(registry), sessionId: extra?.sessionId || undefined });
const pathKey = (value) => {
  const output = value.replace(/[\\/]+/g, "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? output.toLowerCase() : output;
};
function assertDisjoint(projects) {
  for (let left = 0; left < projects.length; left += 1) {
    for (let right = left + 1; right < projects.length; right += 1) {
      const a = pathKey(projects[left].root), b = pathKey(projects[right].root);
      if (projects[left].id === projects[right].id || a === b || a.startsWith(`${b}\\`) || b.startsWith(`${a}\\`)) {
        fail("INVALID_INPUT", "Supervised items need disjoint projects and roots.");
      }
    }
  }
}
function assertIds(items) {
  const ids = new Set();
  for (const item of items) {
    if (ids.has(item.id)) fail("INVALID_INPUT", `duplicate item id ${JSON.stringify(item.id)}.`);
    ids.add(item.id);
  }
}
function jobIdOf(value) {
  const jobId = plain(value) ? value.jobId : undefined;
  if (typeof jobId !== "string" || !jobId) fail("INVALID_RESULT", "dsh_start did not return a jobId.");
  return jobId;
}

/**
 * @param {{getRegistry: () => object|Promise<object>, invoke: Function}} dependencies
 * @returns {(name: string, args?: object, extra?: object) => Promise<any>}
 */
export function createProjectHandler({ getRegistry, invoke } = {}) {
  if (typeof getRegistry !== "function") throw new TypeError("createProjectHandler requires getRegistry.");
  if (typeof invoke !== "function") throw new TypeError("createProjectHandler requires invoke.");
  let selection = null;
  const load = async () => normalize(await getRegistry());
  const start = (registry, target, task, permission, timeoutSec, ptc, pause, extra) =>
    invoke("dsh_start", { root: target.project.id, task, permission, timeoutSec, verifyId: target.effectiveId },
      extra, { revision: registry.revision, ptc, pauseBeforeVerify: pause === true });

  async function workspace(args) {
    const action = actionOf(args);
    if (action === "list") {
      parse(zlist, args, "dsh_workspace");
      const r = await load(), selected = view(selection);
      return {
        revision: r.revision,
        projects: [...r.projects.values()].map((p) => ({ id: p.id, root: p.id, defaultVerifyId: p.defaultVerifyId, checks: Object.keys(p.checks).sort() })),
        selection: selected, selected,
        stale: Boolean(selection && (selection.revision !== r.revision || !r.projects.has(selection.root))),
      };
    }
    if (action === "use") {
      const parsed = parse(zuse, args, "dsh_workspace"), r = await load();
      const project = parsed.root !== undefined ? findProject(r, parsed.root) : selectProject(r, selection);
      const verifyId = parsed.verifyId ?? project.defaultVerifyId;
      check(project, verifyId);
      selection = { root: project.id, verifyId, revision: r.revision };
      const selected = view(selection);
      return { revision: r.revision, root: selection.root, verifyId, selection: selected, selected };
    }
    if (action === "clear") {
      parse(zclear, args, "dsh_workspace");
      selection = null;
      return { selection: null, selected: null };
    }
    fail("INVALID_INPUT", `dsh_workspace.action ${JSON.stringify(action)} is not supported.`);
  }

  async function taskTool(args, extra) {
    const action = actionOf(args, "run");
    if (action === "advice") {
      const parsed = parse(zadvice, args, "dsh_task"), r = await load();
      if (parsed.root !== undefined) resolve(r, null, parsed);
      else if (selection) {
        const project = selectProject(r, selection);
        if (parsed.verifyId !== undefined) check(project, parsed.verifyId);
      } else if (parsed.verifyId !== undefined) fail("NO_SELECTION", "advice requires root or a selected project.");
      return advice(r, extra, { task: parsed.task, permission: parsed.permission ?? "read-only", signals: parsed.signals, ptc: parsed.ptc });
    }
    if (action === "plan") {
      const parsed = parse(zplan, args, "dsh_task");
      if (!plain(parsed.request)) fail("INVALID_INPUT", "request must be an allocation object.");
      return invoke("dsh_allocate", { request: parsed.request }, extra);
    }
    if (action !== "run") fail("INVALID_INPUT", `dsh_task.action ${JSON.stringify(action)} is not supported.`);

    const parsed = parse(zrun, args, "dsh_task");
    if (parsed.items) {
      if (parsed.task !== undefined) fail("INVALID_INPUT", "use task or items, not both.");
      if (parsed.root !== undefined || parsed.verifyId !== undefined) fail("INVALID_INPUT", "items name their own root and verifyId.");
    } else if (parsed.task === undefined) fail("INVALID_INPUT", "run requires task or items.");

    const r = await load();
    if (parsed.items && parsed.supervise !== false) return group(parsed, r, extra);
    if (parsed.items || parsed.supervise === false) return batch(parsed, r, extra);
    return single(parsed, r, extra);
  }

  async function single(parsed, registry, extra) {
    const target = resolve(registry, selection, parsed), permission = parsed.permission ?? "read-only";
    const guidance = advice(registry, extra, { task: parsed.task, permission, signals: parsed.signals, ptc: parsed.ptc });
    const started = await start(registry, target, parsed.task, permission, parsed.timeoutSec ?? DEFAULT_TIMEOUT,
      parsed.ptc ?? ownerPtc(registry), parsed.pauseBeforeVerify, extra);
    return { jobId: jobIdOf(started), advice: guidance, supervised: true };
  }

  async function group(parsed, registry, extra) {
    if (parsed.items.length > MAX_GROUP) fail("TOO_MANY_ITEMS", `Supervised groups accept at most ${MAX_GROUP} items.`);
    assertIds(parsed.items);
    const prepared = parsed.items.map((entry) => {
      const target = resolve(registry, null, entry), permission = entry.permission ?? parsed.permission ?? "read-only";
      const explicitPtc = entry.ptc ?? parsed.ptc;
      return {
        id: entry.id, target, task: entry.task, permission,
        timeoutSec: entry.timeoutSec ?? parsed.timeoutSec ?? DEFAULT_TIMEOUT, ptc: explicitPtc ?? ownerPtc(registry),
        advice: advice(registry, extra, { task: entry.task, permission, signals: parsed.signals, ptc: explicitPtc }),
      };
    });
    assertDisjoint(prepared.map((entry) => entry.target.project));
    const jobs = [];
    for (const entry of prepared) {
      try {
        jobs.push({ id: entry.id, advice: entry.advice, jobId: jobIdOf(await start(registry, entry.target,
          entry.task, entry.permission, entry.timeoutSec, entry.ptc, parsed.pauseBeforeVerify, extra)) });
      } catch (error) {
        if (jobs.length > 0) return { jobs, ok: false, failure: { id: entry.id, error: publicError(error) } };
        throw error;
      }
    }
    return { jobs };
  }

  async function batch(parsed, registry, extra) {
    if (parsed.pauseBeforeVerify === true) fail("INVALID_INPUT", "supervise:false cannot pause before verification.");
    if (parsed.verifyId !== undefined) fail("INVALID_INPUT", "supervise:false cannot use a verification check.");
    const source = parsed.items ?? [{ id: "single", root: parsed.root, task: parsed.task, permission: parsed.permission,
      timeoutSec: parsed.timeoutSec, ptc: parsed.ptc }];
    if (source.length > MAX_BATCH) fail("TOO_MANY_ITEMS", `A raw batch accepts at most ${MAX_BATCH} items.`);
    assertIds(source);
    const fallbackPtc = ownerPtc(registry);
    const items = source.map((entry) => {
      if (entry.verifyId !== undefined) fail("INVALID_INPUT", "supervise:false cannot use an explicit verification check.");
      const target = resolve(registry, selection, entry);
      return {
        id: entry.id, root: target.project.id, task: entry.task,
        permission: entry.permission ?? parsed.permission ?? "read-only",
        timeoutSec: entry.timeoutSec ?? parsed.timeoutSec ?? DEFAULT_TIMEOUT, ptc: (entry.ptc ?? parsed.ptc) ?? fallbackPtc,
      };
    });
    if (new Set(items.map((entry) => entry.ptc)).size > 1) fail("INVALID_INPUT", "PTC must be the same for every batch item.");
    return invoke("dsh_batch", { items: items.map(({ ptc, ...rest }) => rest) }, extra,
      { revision: registry.revision, ptc: items[0].ptc });
  }

  async function job(args, extra) {
    const action = actionOf(args);
    if (action === "status" || action === "cancel") {
      const parsed = parse(action === "status" ? zstatus : zcancel, args, "dsh_job");
      return invoke(action === "status" ? "dsh_status" : "dsh_cancel", { jobId: parsed.jobId }, extra);
    }
    if (action === "verify" || action === "restart") {
      const parsed = parse(zresume, args, "dsh_job");
      return invoke("dsh_resume", { jobId: parsed.jobId, action: parsed.action, ...(parsed.task !== undefined && { task: parsed.task }) }, extra);
    }
    if (action === "continue") {
      const parsed = parse(zcontinue, args, "dsh_job");
      if (parsed.task === undefined) fail("INVALID_INPUT", "continue requires task.");
      return invoke("dsh_resume", { jobId: parsed.jobId, action: "continue", task: parsed.task }, extra);
    }
    fail("INVALID_INPUT", `dsh_job.action ${JSON.stringify(action)} is not supported.`);
  }

  return async function projectHandler(name, args, extra) {
    if (name === "dsh_workspace") return workspace(args);
    if (name === "dsh_task") return taskTool(args, extra);
    if (name === "dsh_job") return job(args, extra);
    if (name === "dsh_program") return invoke("dsh_program", args, extra);
    fail("UNKNOWN_TOOL", `Unknown project tool ${JSON.stringify(name)}.`);
  };
}
