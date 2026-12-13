/**
 * Stage 2C task allocation: pure validation and planning.
 *
 * This module deliberately has no filesystem, process, network, DSH, or model
 * integration. It turns already-typed requests and node graphs into immutable
 * dispatch plans. The caller (batch/host/runtime) remains responsible for
 * resolving real paths, checking permissions, invoking DSH, and persisting
 * retry/attempt state.
 */

import path from "node:path";

export const ALLOCATION_SCHEMA = "dsh-headless-mcp/allocation/v1";

const MAX_NODES = 256;
const MAX_DEPENDENCIES = 128;
const MAX_ROOTS = 32;
const MAX_TASK_CHARS = 100_000;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_CONTEXT_BYTES = 16_000;
const MAX_ID_CHARS = 128;
const MAX_ROOT_CHARS = 1_024;
const MAX_TITLE_CHARS = 200;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const PERMISSIONS = new Set(["read-only", "workspace-write", "danger-full-access"]);
// Only an explicit, independent verification result unlocks dependents. Plain
// completion/success states are terminal observations, not verification.
const VERIFIED_STATES = new Set(["verified"]);
const READY_STATES = new Set(["pending", "queued", "ready", "new"]);
const FAILED_STATES = new Set([
  "failed",
  "error",
  "errored",
  "timeout",
  "timed-out",
  "cancelled",
  "canceled",
  "stopped",
  "exited",
  "terminated",
]);
const ACTIVE_STATES = new Set([
  "running",
  "cancel_requested",
  "cancel-requested",
  "cancelling",
  "canceling",
  "stopping",
  "starting",
  "in_progress",
  "in-progress",
  "active",
]);
const UNVERIFIED_TERMINAL_STATES = new Set(["completed", "succeeded", "success", "passed", "skipped"]);
const KNOWN_STATES = new Set([
  ...VERIFIED_STATES,
  ...READY_STATES,
  ...FAILED_STATES,
  ...ACTIVE_STATES,
  ...UNVERIFIED_TERMINAL_STATES,
]);

// Only graphs produced by this module are trusted as already validated. The
// WeakSet is private and cannot be branded by callers.
const VALIDATED_GRAPHS = new WeakSet();

const REQUEST_KINDS = new Set(["command", "task", "graph", "decision"]);
const GRAPH_ALIASES = new Set(["nodes", "dag", "tasks"]);
const COMMON_REQUEST_KEYS = ["kind", "id", "readRoots", "writeRoots", "permission", "cwd"];
const NODE_KEYS = [
  "id",
  "kind",
  "operation",
  "task",
  "commandId",
  "dependsOn",
  "readRoots",
  "writeRoots",
  "permission",
  "cwd",
  "title",
];
const OPERATION_KEYS = ["kind", "task", "commandId"];

export class AllocationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AllocationError";
    this.code = code;
    this.details = deepFreeze(details);
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively freeze a value so callers cannot mutate a validated plan or graph.
 * The module only builds acyclic JSON-like data, so recursion is bounded by the
 * validation limits.
 */
function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/**
 * Clone a validated decision context. Validation has already proved that the
 * value is JSON-serializable, so a JSON round-trip preserves the bounded shape
 * without ever freezing the caller's own object.
 */
function cloneDecisionContext(value) {
  if (value === null || typeof value !== "object") return value;
  return JSON.parse(JSON.stringify(value));
}

function issue(code, message, details = {}) {
  return { code, message, ...details };
}

function errorMessages(issues) {
  return issues.map((entry) => entry.message);
}

function checkAllowedKeys(value, allowed, at, issues) {
  const keys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) {
      issues.push(issue("UNKNOWN_FIELD", `${at}.${key} is not part of the bounded allocation schema`, { field: `${at}.${key}` }));
    }
  }
}

function validateId(value, field, issues) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    issues.push(
      issue(
        "INVALID_ID",
        `${field} must be 1-${MAX_ID_CHARS} characters of letters, digits, dot, underscore, colon, or dash and start with a letter or digit`,
        { field },
      ),
    );
    return null;
  }
  return value;
}

function validateText(value, field, maxChars, issues) {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(issue("INVALID_TEXT", `${field} must be a non-empty string`, { field }));
    return null;
  }
  if (value.length > maxChars) {
    issues.push(issue("INVALID_TEXT", `${field} must be at most ${maxChars} characters`, { field }));
    return null;
  }
  return value;
}

function validateRoots(value, field, issues) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push(issue("INVALID_ROOTS", `${field} must be an array of path strings`, { field }));
    return [];
  }
  if (value.length > MAX_ROOTS) {
    issues.push(issue("INVALID_ROOTS", `${field} must contain at most ${MAX_ROOTS} roots`, { field }));
    return [];
  }
  const roots = [];
  for (let index = 0; index < value.length; index += 1) {
    const root = value[index];
    if (
      typeof root !== "string" ||
      root.trim().length === 0 ||
      root.length > MAX_ROOT_CHARS ||
      CONTROL_PATTERN.test(root)
    ) {
      issues.push(
        issue("INVALID_ROOTS", `${field}[${index}] must be a non-empty path string without control characters`, {
          field: `${field}[${index}]`,
        }),
      );
      continue;
    }
    roots.push(root);
  }
  return roots;
}

function validateCwd(value, field, issues) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_ROOT_CHARS || CONTROL_PATTERN.test(value)) {
    issues.push(issue("INVALID_CWD", `${field} must be a non-empty path string without control characters`, { field }));
    return undefined;
  }
  return value;
}

function validatePermission(value, field, issues) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !PERMISSIONS.has(value)) {
    issues.push(issue("INVALID_PERMISSION", `${field} must be one of ${[...PERMISSIONS].join(", ")}`, { field }));
    return undefined;
  }
  return value;
}

function validateContext(value, field, issues) {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > MAX_CONTEXT_BYTES) {
      issues.push(issue("INVALID_CONTEXT", `${field} must be at most ${MAX_CONTEXT_BYTES} UTF-8 bytes`, { field }));
      return undefined;
    }
    return value;
  }
  if (!isPlainObject(value)) {
    issues.push(issue("INVALID_CONTEXT", `${field} must be a string or a plain object`, { field }));
    return undefined;
  }
  let bytes;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    bytes = Number.POSITIVE_INFINITY;
  }
  if (bytes > MAX_CONTEXT_BYTES) {
    issues.push(issue("INVALID_CONTEXT", `${field} must serialize to at most ${MAX_CONTEXT_BYTES} UTF-8 bytes`, { field }));
    return undefined;
  }
  return value;
}

function resolveOperation(raw, at, issues) {
  let operation = null;
  const hasShorthandCommand = raw.commandId !== undefined;
  const hasShorthandTask = raw.task !== undefined;

  if (hasShorthandCommand && hasShorthandTask) {
    issues.push(
      issue("AMBIGUOUS_OPERATION", `${at} declares both commandId and task; use one explicit operation`, {
        field: at,
      }),
    );
  }

  if (raw.operation !== undefined) {
    if (!isPlainObject(raw.operation)) {
      issues.push(issue("INVALID_OPERATION", `${at}.operation must be an object`, { field: `${at}.operation` }));
    } else {
      checkAllowedKeys(raw.operation, OPERATION_KEYS, `${at}.operation`, issues);
      const kind = raw.operation.kind;
      if (kind === "command") {
        const commandId = validateId(raw.operation.commandId, `${at}.operation.commandId`, issues);
        if (commandId !== null) operation = { kind: "command", commandId };
      } else if (kind === "task") {
        const task = validateText(raw.operation.task, `${at}.operation.task`, MAX_TASK_CHARS, issues);
        if (task !== null) operation = { kind: "task", task };
      } else {
        issues.push(
          issue("INVALID_OPERATION", `${at}.operation.kind must be "command" or "task"`, {
            field: `${at}.operation.kind`,
          }),
        );
      }
      if (hasShorthandCommand || hasShorthandTask) {
        issues.push(
          issue("AMBIGUOUS_OPERATION", `${at} must not declare operation together with commandId/task shorthand`, {
            field: at,
          }),
        );
      }
    }
  } else if (hasShorthandCommand) {
    const commandId = validateId(raw.commandId, `${at}.commandId`, issues);
    if (commandId !== null) operation = { kind: "command", commandId };
  } else if (hasShorthandTask) {
    const task = validateText(raw.task, `${at}.task`, MAX_TASK_CHARS, issues);
    if (task !== null) operation = { kind: "task", task };
  } else {
    issues.push(
      issue("INVALID_OPERATION", `${at} must declare an operation (task, commandId, or operation)`, {
        field: at,
      }),
    );
  }

  if (raw.kind !== undefined) {
    if (raw.kind !== "task" && raw.kind !== "command") {
      issues.push(issue("INVALID_OPERATION", `${at}.kind must be "task" or "command"`, { field: `${at}.kind` }));
    } else if (operation !== null && operation.kind !== raw.kind) {
      issues.push(
        issue("OPERATION_KIND_MISMATCH", `${at}.kind is "${raw.kind}" but the operation is "${operation.kind}"`, {
          field: `${at}.kind`,
        }),
      );
    }
  }

  return operation;
}

function normalizeNode(raw, index, issues) {
  const at = `nodes[${index}]`;
  if (!isPlainObject(raw)) {
    issues.push(issue("INVALID_NODE", `${at} must be an object`, { field: at }));
    return null;
  }

  checkAllowedKeys(raw, NODE_KEYS, at, issues);

  const id = validateId(raw.id, `${at}.id`, issues);
  const operation = resolveOperation(raw, at, issues);
  const node = {
    id,
    kind: operation?.kind ?? null,
    operation,
    dependsOn: [],
    readRoots: validateRoots(raw.readRoots, `${at}.readRoots`, issues),
    writeRoots: validateRoots(raw.writeRoots, `${at}.writeRoots`, issues),
  };

  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn)) {
      issues.push(issue("INVALID_DEPENDENCIES", `${at}.dependsOn must be an array of node ids`, { field: `${at}.dependsOn` }));
    } else if (raw.dependsOn.length > MAX_DEPENDENCIES) {
      issues.push(
        issue("INVALID_DEPENDENCIES", `${at}.dependsOn must contain at most ${MAX_DEPENDENCIES} ids`, {
          field: `${at}.dependsOn`,
        }),
      );
    } else {
      const seen = new Set();
      for (let depIndex = 0; depIndex < raw.dependsOn.length; depIndex += 1) {
        const field = `${at}.dependsOn[${depIndex}]`;
        const dependency =
          typeof raw.dependsOn[depIndex] === "string" ? validateId(raw.dependsOn[depIndex], field, issues) : null;
        if (dependency === null) {
          if (typeof raw.dependsOn[depIndex] !== "string") {
            issues.push(issue("INVALID_DEPENDENCIES", `${field} must be a node id string`, { field }));
          }
          continue;
        }
        if (dependency === id) {
          issues.push(issue("DEPENDENCY_SELF", `${at} must not depend on itself`, { nodeId: id, dependency }));
        }
        if (seen.has(dependency)) {
          issues.push(issue("DEPENDENCY_DUPLICATE", `${at} lists dependency "${dependency}" more than once`, {
            nodeId: id,
            dependency,
          }));
        }
        seen.add(dependency);
        node.dependsOn.push(dependency);
      }
    }
  }

  if (raw.permission !== undefined) {
    const permission = validatePermission(raw.permission, `${at}.permission`, issues);
    if (permission !== undefined) node.permission = permission;
  }
  if (raw.cwd !== undefined) {
    const cwd = validateCwd(raw.cwd, `${at}.cwd`, issues);
    if (cwd !== undefined) node.cwd = cwd;
  }
  if (raw.title !== undefined) {
    const title = validateText(raw.title, `${at}.title`, MAX_TITLE_CHARS, issues);
    if (title !== null) node.title = title;
  }

  return node;
}

function topoOrder(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const indegree = new Map(nodes.map((node) => [node.id, 0]));
  const dependents = new Map(nodes.map((node) => [node.id, []]));

  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (!byId.has(dependency)) continue;
      indegree.set(node.id, indegree.get(node.id) + 1);
      dependents.get(dependency).push(node.id);
    }
  }

  const queue = nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const order = [];
  while (queue.length > 0) {
    const id = queue.shift();
    order.push(id);
    for (const child of dependents.get(id)) {
      const next = indegree.get(child) - 1;
      indegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  return { order, dependents, complete: order.length === nodes.length };
}

function findCycle(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visiting = new Set();
  const visited = new Set();
  const stack = [];

  function visit(id) {
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      return [...stack.slice(start), id];
    }
    if (visited.has(id)) return null;
    const node = byId.get(id);
    if (!node) return null;
    visiting.add(id);
    stack.push(id);
    for (const dependency of node.dependsOn) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return null;
  }

  for (const node of nodes) {
    const cycle = visit(node.id);
    if (cycle) return cycle;
  }
  return null;
}

function pathKey(root, baseDir) {
  const resolved = path.resolve(baseDir, root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function containsPath(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function overlappingRoots(a, b) {
  return containsPath(a.key, b.key) || containsPath(b.key, a.key);
}

function checkWriteConflicts(nodes, baseCwd, dependents, issues) {
  const reachable = new Map();
  for (const node of nodes) {
    const seen = new Set();
    const pending = [...(dependents.get(node.id) ?? [])];
    while (pending.length > 0) {
      const id = pending.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...(dependents.get(id) ?? []));
    }
    reachable.set(node.id, seen);
  }

  for (let leftIndex = 0; leftIndex < nodes.length; leftIndex += 1) {
    const left = nodes[leftIndex];
    if (left.writeRoots.length === 0) continue;
    const leftBase = left.cwd ? path.resolve(baseCwd, left.cwd) : baseCwd;
    const leftRoots = left.writeRoots.map((root) => ({ raw: root, key: pathKey(root, leftBase) }));

    for (let rightIndex = leftIndex + 1; rightIndex < nodes.length; rightIndex += 1) {
      const right = nodes[rightIndex];
      if (right.writeRoots.length === 0) continue;
      const ordered =
        reachable.get(left.id)?.has(right.id) === true || reachable.get(right.id)?.has(left.id) === true;
      if (ordered) continue;

      const rightBase = right.cwd ? path.resolve(baseCwd, right.cwd) : baseCwd;
      const rightRoots = right.writeRoots.map((root) => ({ raw: root, key: pathKey(root, rightBase) }));
      let overlap = null;
      for (const leftRoot of leftRoots) {
        for (const rightRoot of rightRoots) {
          if (overlappingRoots(leftRoot, rightRoot)) {
            overlap = [leftRoot.raw, rightRoot.raw];
            break;
          }
        }
        if (overlap) break;
      }
      if (overlap) {
        issues.push(
          issue(
            "WRITE_ROOT_CONFLICT",
            `${left.id} and ${right.id} have overlapping lexical writable roots (${overlap[0]} / ${overlap[1]}) with no dependency path ordering them`,
            { nodeIds: [left.id, right.id], roots: overlap },
          ),
        );
      }
    }
  }
}

function buildBatches(nodes, order) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const level = new Map();
  const batches = [];
  for (const id of order) {
    const node = byId.get(id);
    const current =
      node.dependsOn.length === 0 ? 0 : Math.max(...node.dependsOn.map((dependency) => level.get(dependency) ?? 0)) + 1;
    level.set(id, current);
    if (!batches[current]) batches[current] = [];
    batches[current].push(id);
  }
  return batches.filter(Boolean);
}

/**
 * Validate and normalize a DAG of task/command nodes.
 *
 * Returns `{ valid, errors, issues, nodes, order, roots, batches, graph }`.
 * `errors` mirrors the existing `validatePlan()` style; `issues` carries stable
 * machine-readable codes. Invalid graphs have `nodes: null` and empty
 * order/roots/batches. The valid result is deeply frozen.
 */
export function validateTaskGraph(nodes, options = {}) {
  const issues = [];
  const declaredCwd = validateCwd(options?.cwd, "options.cwd", issues);
  const hasDeclaredCwd = options?.cwd !== undefined;
  const baseCwd = path.resolve(process.cwd(), declaredCwd ?? process.cwd());

  if (!Array.isArray(nodes)) {
    issues.push(issue("INVALID_GRAPH", "nodes must be an array", { field: "nodes" }));
  } else if (nodes.length === 0) {
    issues.push(issue("INVALID_GRAPH", "nodes must contain at least one node", { field: "nodes" }));
  } else if (nodes.length > MAX_NODES) {
    issues.push(issue("INVALID_GRAPH", `nodes must contain at most ${MAX_NODES} nodes`, { field: "nodes" }));
  }

  if (issues.length > 0) {
    return deepFreeze({
      valid: false,
      errors: errorMessages(issues),
      issues,
      nodes: null,
      order: [],
      roots: [],
      batches: [],
      graph: null,
    });
  }

  const normalized = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = normalizeNode(nodes[index], index, issues);
    if (node !== null) normalized.push(node);
  }

  // Materialize an explicitly declared graph cwd. Explicit node cwds are
  // resolved lexically against it; nodes without one inherit it. Without a
  // graph cwd, node cwds stay as declared and graph.cwd still records the
  // lexical process base used for overlap checking.
  for (const node of normalized) {
    if (node.cwd !== undefined) {
      if (hasDeclaredCwd) node.cwd = path.resolve(baseCwd, node.cwd);
    } else if (hasDeclaredCwd) {
      node.cwd = baseCwd;
    }
  }

  const byId = new Map();
  for (const node of normalized) {
    if (byId.has(node.id)) {
      issues.push(issue("DUPLICATE_NODE_ID", `duplicate node id "${node.id}"`, { nodeId: node.id }));
    } else {
      byId.set(node.id, node);
    }
  }

  for (const node of normalized) {
    for (const dependency of node.dependsOn) {
      if (!byId.has(dependency)) {
        issues.push(
          issue("UNKNOWN_DEPENDENCY", `${node.id} depends on unknown node "${dependency}"`, {
            nodeId: node.id,
            dependency,
          }),
        );
      }
    }
  }

  const uniqueNodes = [...byId.values()];
  const topology = topoOrder(uniqueNodes);
  if (!topology.complete) {
    const cycle = findCycle(uniqueNodes);
    issues.push(
      issue("DEPENDENCY_CYCLE", cycle ? `dependency cycle: ${cycle.join(" -> ")}` : "dependency cycle detected", {
        cycle: cycle ?? [],
      }),
    );
  }

  if (uniqueNodes.length === normalized.length && issues.length === 0) {
    checkWriteConflicts(uniqueNodes, baseCwd, topology.dependents, issues);
  }

  if (issues.length > 0) {
    return deepFreeze({
      valid: false,
      errors: errorMessages(issues),
      issues,
      nodes: null,
      order: [],
      roots: [],
      batches: [],
      graph: null,
    });
  }

  const roots = uniqueNodes.filter((node) => node.dependsOn.length === 0).map((node) => node.id);
  const batches = buildBatches(uniqueNodes, topology.order);
  const graph = {
    nodes: uniqueNodes,
    order: topology.order,
    roots,
    batches,
    cwd: baseCwd,
  };

  const result = {
    valid: true,
    errors: [],
    issues: [],
    ...graph,
    graph,
  };
  VALIDATED_GRAPHS.add(result);
  return deepFreeze(result);
}

function parseRequest(request) {
  const issues = [];
  if (!isPlainObject(request)) {
    return {
      valid: false,
      kind: null,
      issues: [issue("INVALID_REQUEST", "request must be an object", { field: "request" })],
    };
  }

  let kind = request.kind;
  if (kind === undefined && Array.isArray(request.nodes)) kind = "graph";
  if (typeof kind === "string" && GRAPH_ALIASES.has(kind)) kind = "graph";
  if (typeof kind !== "string" || !REQUEST_KINDS.has(kind)) {
    return {
      valid: false,
      kind: null,
      issues: [
        issue('INVALID_REQUEST', 'request.kind must be "command", "task", "graph", or "decision"', {
          field: "request.kind",
        }),
      ],
    };
  }

  const allowed =
    kind === "graph"
      ? ["kind", "nodes", "cwd"]
      : kind === "decision"
        ? [...COMMON_REQUEST_KEYS, "summary", "context"]
        : [...COMMON_REQUEST_KEYS, kind === "command" ? "commandId" : "task"];
  checkAllowedKeys(request, allowed, "request", issues);

  const parsed = { valid: false, kind, issues };

  if (kind === "graph") {
    const cwd = validateCwd(request.cwd, "request.cwd", issues);
    if (!Array.isArray(request.nodes)) {
      issues.push(issue("INVALID_GRAPH", "request.nodes must be an array", { field: "request.nodes" }));
    }
    parsed.nodes = request.nodes;
    parsed.cwd = cwd;
  } else if (kind === "decision") {
    parsed.summary = validateText(request.summary, "request.summary", MAX_SUMMARY_CHARS, issues);
    parsed.context = validateContext(request.context, "request.context", issues);
    parsed.readRoots = validateRoots(request.readRoots, "request.readRoots", issues);
    parsed.writeRoots = validateRoots(request.writeRoots, "request.writeRoots", issues);
    parsed.permission = validatePermission(request.permission, "request.permission", issues);
    parsed.cwd = validateCwd(request.cwd, "request.cwd", issues);
    if (request.id !== undefined) parsed.id = validateId(request.id, "request.id", issues);
  } else {
    parsed.readRoots = validateRoots(request.readRoots, "request.readRoots", issues);
    parsed.writeRoots = validateRoots(request.writeRoots, "request.writeRoots", issues);
    parsed.permission = validatePermission(request.permission, "request.permission", issues);
    parsed.cwd = validateCwd(request.cwd, "request.cwd", issues);
    if (request.id !== undefined) parsed.id = validateId(request.id, "request.id", issues);
    if (kind === "command") {
      parsed.commandId = validateId(request.commandId, "request.commandId", issues);
    } else {
      parsed.task = validateText(request.task, "request.task", MAX_TASK_CHARS, issues);
    }
  }

  parsed.valid = issues.length === 0;
  return parsed;
}

function planFromGraph(kind, graph) {
  const mode = kind === "command" ? "command" : kind === "task" ? "supervision" : "graph";
  const plan = {
    schema: ALLOCATION_SCHEMA,
    mode,
    jobs: graph.nodes,
    roots: graph.roots,
    ready: graph.roots,
    order: graph.order,
    batches: graph.batches,
    cwd: graph.cwd,
  };
  if (mode === "supervision") {
    plan.supervision = { isolated: true, jobId: graph.roots[0] };
  }
  return deepFreeze(plan);
}

function planned(kind, graph) {
  return deepFreeze({
    ok: true,
    status: "planned",
    kind,
    model: false,
    plan: planFromGraph(kind, graph),
  });
}

function invalidResult(status, code, issues) {
  const frozenIssues = deepFreeze([...issues]);
  return deepFreeze({
    ok: false,
    status,
    code,
    errors: errorMessages(frozenIssues),
    issues: frozenIssues,
  });
}

function planSingle(parsed) {
  const isCommand = parsed.kind === "command";
  const node = {
    id: parsed.id ?? (isCommand ? parsed.commandId : "task"),
    operation: isCommand
      ? { kind: "command", commandId: parsed.commandId }
      : { kind: "task", task: parsed.task },
    readRoots: parsed.readRoots,
    writeRoots: parsed.writeRoots,
  };
  if (parsed.permission !== undefined) node.permission = parsed.permission;
  // Do not copy a relative request cwd onto the node as well: the graph
  // validator resolves the declared cwd once and materializes it into nodes
  // that have no explicit cwd. Copying it here would resolve it twice.
  const graph = validateTaskGraph([node], { cwd: parsed.cwd });
  if (!graph.valid) return invalidResult("invalid_request", "INVALID_REQUEST", graph.issues);
  return planned(parsed.kind, graph);
}

function planGraph(parsed) {
  const graph = validateTaskGraph(parsed.nodes, { cwd: parsed.cwd });
  if (!graph.valid) return invalidResult("invalid_request", "INVALID_REQUEST", graph.issues);
  return planned("graph", graph);
}

function buildParsed(parsed) {
  if (parsed.kind === "command" || parsed.kind === "task") return planSingle(parsed);
  if (parsed.kind === "graph") return planGraph(parsed);
  return null;
}

function decisionPayload(parsed) {
  const payload = { kind: "decision", summary: parsed.summary };
  // Clone before freezing so a caller-owned context object is never frozen or
  // otherwise mutated by plan construction.
  if (parsed.context !== undefined) payload.context = cloneDecisionContext(parsed.context);
  if (parsed.id !== undefined) payload.id = parsed.id;
  if (parsed.readRoots.length > 0) payload.readRoots = parsed.readRoots;
  if (parsed.writeRoots.length > 0) payload.writeRoots = parsed.writeRoots;
  if (parsed.permission !== undefined) payload.permission = parsed.permission;
  if (parsed.cwd !== undefined) payload.cwd = parsed.cwd;
  return deepFreeze(payload);
}

function needsDecision(parsed, reason, judgeUsed) {
  return deepFreeze({
    ok: false,
    status: "needs_decision",
    kind: "decision",
    code: "NEEDS_DECISION",
    reason,
    judgeUsed,
    model: false,
    needsDecision: true,
    summary: parsed.summary,
    decision: decisionPayload(parsed),
  });
}

function invalidJudge(issues) {
  return deepFreeze({
    ...invalidResult("invalid_judge", "INVALID_JUDGE", issues),
    judgeUsed: true,
    model: false,
  });
}

async function decide(parsed, judge) {
  const payload = decisionPayload(parsed);
  if (typeof judge !== "function") return needsDecision(parsed, "judge_required", false);

  let judgedRequest;
  try {
    // Exactly one judge call. A judge that returns another decision does not
    // trigger a nested judge call.
    judgedRequest = await judge(payload);
  } catch (error) {
    return deepFreeze({
      ok: false,
      status: "judge_failed",
      kind: "decision",
      code: "JUDGE_FAILED",
      error: error instanceof Error ? error.message : String(error),
      judgeUsed: true,
      model: false,
    });
  }

  const judged = parseRequest(judgedRequest);
  if (!judged.valid) return invalidJudge(judged.issues);
  if (judged.kind === "decision") {
    return needsDecision(judged, "judge_returned_decision", true);
  }

  const result = buildParsed(judged);
  if (!result.ok) {
    return deepFreeze({
      ...result,
      status: "invalid_judge",
      code: "INVALID_JUDGE",
      judgeUsed: true,
    });
  }
  return deepFreeze({ ...result, judgeUsed: true });
}

/**
 * Turn one typed allocation request into an immutable dispatch plan.
 *
 * Request kinds:
 * - `{ kind: "command", commandId }` -> immediate command plan, never a model.
 * - `{ kind: "task", task }` -> isolated supervision plan.
 * - `{ kind: "graph", nodes }` -> validated DAG plan.
 * - `{ kind: "decision", summary }` -> one optional injected judge call.
 *
 * Validation failures resolve to `{ ok: false, status, code, errors, issues }`;
 * they do not throw. A decision with no judge resolves to `needs_decision`.
 */
export async function allocateTask(request, options = {}) {
  if (!isPlainObject(options)) {
    return invalidResult("invalid_request", "INVALID_REQUEST", [
      issue("INVALID_OPTIONS", "options must be an object containing an optional judge function", {
        field: "options",
      }),
    ]);
  }
  if (options.judge !== undefined && typeof options.judge !== "function") {
    return invalidResult("invalid_request", "INVALID_REQUEST", [
      issue("INVALID_OPTIONS", "options.judge must be a function when provided", { field: "options.judge" }),
    ]);
  }

  const parsed = parseRequest(request);
  if (!parsed.valid) return invalidResult("invalid_request", "INVALID_REQUEST", parsed.issues);
  if (parsed.kind === "decision") return decide(parsed, options.judge);

  const result = buildParsed(parsed);
  return result ?? invalidResult("invalid_request", "INVALID_REQUEST", [
    issue("INVALID_REQUEST", "request kind is not allocatable", { field: "request.kind" }),
  ]);
}

function normalizeStateEntry(entry) {
  if (typeof entry === "string") return entry.toLowerCase();
  if (isPlainObject(entry)) {
    const state = entry.state ?? entry.status;
    return typeof state === "string" ? state.toLowerCase() : null;
  }
  return null;
}

function normalizeStates(states) {
  const map = new Map();
  if (states === undefined || states === null) return map;

  let entries;
  if (states instanceof Map) {
    entries = [...states.entries()];
  } else if (Array.isArray(states)) {
    entries = states.map((entry) => {
      if (Array.isArray(entry) && entry.length === 2) return entry;
      if (isPlainObject(entry) && typeof entry.id === "string") return [entry.id, entry];
      throw new AllocationError("INVALID_STATES", "state entries must be [id, state] pairs or objects with an id");
    });
  } else if (isPlainObject(states)) {
    entries = Object.entries(states);
  } else {
    throw new AllocationError("INVALID_STATES", "states must be a Map, object, or array of state entries");
  }

  for (const [id, entry] of entries) {
    if (typeof id !== "string" || id.length === 0) {
      throw new AllocationError("INVALID_STATES", "state keys must be non-empty node ids");
    }
    map.set(id, entry);
  }
  return map;
}

function isVerified(entry) {
  const state = normalizeStateEntry(entry);
  return state !== null && VERIFIED_STATES.has(state);
}

function isReadyState(entry) {
  if (entry === undefined) return true;
  const state = normalizeStateEntry(entry);
  return state !== null && READY_STATES.has(state);
}

function validateGraphOrThrow(nodes, cwd) {
  const graph = validateTaskGraph(nodes, { cwd });
  if (!graph.valid) {
    throw new AllocationError("INVALID_GRAPH", graph.errors.join("; "), { issues: graph.issues });
  }
  return graph;
}

function normalizedGraph(input, cwd) {
  if (Array.isArray(input)) return validateGraphOrThrow(input, cwd);
  if (isPlainObject(input)) {
    // A real graph is branded by the private WeakSet above. Anything else (for
    // example a caller-crafted `{ valid: true, graph }` object) is untrusted
    // and is revalidated from its node array instead of trusting its metadata.
    if (VALIDATED_GRAPHS.has(input)) return input;
    if (Array.isArray(input.nodes)) {
      return validateGraphOrThrow(input.nodes, input.cwd !== undefined ? input.cwd : cwd);
    }
  }
  throw new AllocationError("INVALID_GRAPH", "expected a validated graph, a node array, or an object with nodes");
}

/**
 * Return the ids that may run now.
 *
 * A node is ready only when every dependency has an explicit, independent
 * `verified` state and the node has a resolved operation descriptor. Plain
 * `completed`/`succeeded`/`success`/`passed` observations do not unlock
 * dependents. Failed branches block only their dependents; unrelated roots stay
 * ready. Nodes that are already running/terminal are not re-emitted. Unknown
 * states fail closed.
 */
export function readyTasks(nodes, states = {}, options = {}) {
  const graph = normalizedGraph(nodes, isPlainObject(options) ? options.cwd : undefined);
  const stateMap = normalizeStates(states);
  const ready = [];

  for (const node of graph.nodes) {
    const ownState = stateMap.get(node.id);
    if (!isReadyState(ownState)) continue;
    if (!node.operation || typeof node.operation.kind !== "string") continue;
    const prerequisitesVerified = node.dependsOn.every((dependency) => isVerified(stateMap.get(dependency)));
    if (prerequisitesVerified) ready.push(node.id);
  }

  return Object.freeze(ready);
}

function readAttemptInfo(entry) {
  if (!isPlainObject(entry)) return { value: 0, valid: true };
  let value = 0;
  let valid = true;
  for (const field of ["attempt", "generation"]) {
    if (entry[field] === undefined) continue;
    const candidate = entry[field];
    if (!Number.isSafeInteger(candidate) || candidate < 0) {
      valid = false;
      continue;
    }
    if (candidate > value) value = candidate;
  }
  return { value, valid };
}

/**
 * Next attempt/generation counter for a retried job. A counter that cannot
 * advance is a hard failure rather than a silently reused generation.
 */
export function nextAttempt(state) {
  const info = readAttemptInfo(state);
  if (!info.valid) {
    throw new AllocationError("INVALID_RETRY", "attempt/generation must be a non-negative safe integer");
  }
  if (info.value >= Number.MAX_SAFE_INTEGER) {
    throw new AllocationError(
      "GENERATION_EXHAUSTED",
      "cannot allocate a new attempt/generation beyond Number.MAX_SAFE_INTEGER",
    );
  }
  return info.value + 1;
}

function failedIdsFromStates(graph, stateMap) {
  return graph.order.filter((id) => {
    const state = normalizeStateEntry(stateMap.get(id));
    return state !== null && FAILED_STATES.has(state);
  });
}

const STOP_GENERATION_FIELDS = [
  "stoppedGeneration",
  "confirmedStoppedGeneration",
  "lastStoppedGeneration",
  "generationStopped",
];

function lookupConfirmation(collection, id) {
  if (collection === undefined || collection === null) return undefined;
  if (collection instanceof Map) return collection.has(id) ? collection.get(id) : undefined;
  // A Set carries only node ids. It cannot say which generation stopped, so it
  // is never current-generation evidence.
  if (collection instanceof Set) return undefined;
  if (Array.isArray(collection)) {
    for (const entry of collection) {
      if (Array.isArray(entry) && entry.length === 2 && entry[0] === id) return entry[1];
      if (isPlainObject(entry) && (entry.id === id || entry.nodeId === id)) return entry;
    }
    return undefined;
  }
  if (isPlainObject(collection) && Object.hasOwn(collection, id)) return collection[id];
  return undefined;
}

/**
 * Stop evidence is only trusted when it identifies the current generation.
 * Bare booleans (`stopped: true`), stop state strings, and Set membership are
 * stale observations: they can survive a new generation, so they never unlock
 * a retry. Accepted evidence is a numeric generation equal to the current one,
 * either directly or in a dedicated `*StoppedGeneration`/`generationStopped`
 * field.
 */
function confirmationValue(value, generation) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 && value === generation;
  }
  if (!isPlainObject(value)) return false;
  for (const field of STOP_GENERATION_FIELDS) {
    if (value[field] === undefined) continue;
    const candidate = value[field];
    return Number.isSafeInteger(candidate) && candidate >= 0 && candidate === generation;
  }
  return false;
}

function stopConfirmed(entry, id, options, generation) {
  if (isPlainObject(entry) && confirmationValue(entry, generation)) return true;
  for (const field of [
    "stopped",
    "stopConfirmed",
    "confirmedStopped",
    "stoppedGenerations",
    "confirmedStoppedGenerations",
  ]) {
    const value = lookupConfirmation(options[field], id);
    if (value !== undefined && confirmationValue(value, generation)) return true;
  }
  return false;
}

function retryBlockReason(entry, id, options) {
  const state = normalizeStateEntry(entry);
  const info = readAttemptInfo(entry);
  if (entry !== undefined && state === null) return "unknown_state";
  if (state !== null && !KNOWN_STATES.has(state)) return "unknown_state";
  // Explicitly unconfirmed cleanup blocks every status, including failed,
  // timeout, and cancelled. Current-generation stop evidence cannot override
  // an explicit cleanup failure.
  if (isPlainObject(entry) && entry.cleanupConfirmed === false) return "awaiting_stop";
  if (state !== null && ACTIVE_STATES.has(state)) {
    const generation = info.valid ? info.value : 0;
    if (!stopConfirmed(entry, id, options, generation)) return "awaiting_stop";
  }
  if (!info.valid) return "invalid_generation";
  if (info.value >= Number.MAX_SAFE_INTEGER) return "generation_exhausted";
  return null;
}

function retryReadyIds(graph, byId, stateMap, candidates) {
  const ready = [];
  for (const id of graph.order) {
    const node = byId.get(id);
    if (!candidates.has(id) && !isReadyState(stateMap.get(id))) continue;
    if (!node.operation || typeof node.operation.kind !== "string") continue;
    const prerequisitesVerified = node.dependsOn.every((dependency) => isVerified(stateMap.get(dependency)));
    if (prerequisitesVerified) ready.push(id);
  }
  return ready;
}

function verifiedDependencyIds(runIds, graph, byId, stateMap) {
  const seen = new Set();
  const pending = [];
  for (const id of runIds) pending.push(...byId.get(id).dependsOn);
  while (pending.length > 0) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node) pending.push(...node.dependsOn);
  }
  return graph.order.filter((id) => seen.has(id) && isVerified(stateMap.get(id)));
}

/**
 * Build an affected-only retry plan.
 *
 * A node is considered for a retry when it is in the failed/affected closure
 * and is not independently verified. Affected nodes that are running,
 * cancel_requested, or in an unrecognized state are blocked until the current
 * generation is explicitly confirmed stopped. Any status with
 * `cleanupConfirmed: false` is blocked as well; stale booleans or Set
 * membership are never accepted as stop evidence. An exhausted generation
 * counter is blocked too. `run` is the intersection of retry candidates with
 * readiness computed on the original validated graph and current states, so a
 * dependent never runs before its prerequisites are verified. Verified
 * dependency nodes are retained as immutable references in the plan.
 */
export function retryPlan(nodes, states = {}, options = {}) {
  if (!isPlainObject(options)) {
    throw new AllocationError("INVALID_RETRY", "retry options must be an object");
  }
  const graph = normalizedGraph(nodes, options.cwd);
  const stateMap = normalizeStates(states);
  const explicitFailed = options.failed;
  const failed =
    explicitFailed === undefined
      ? failedIdsFromStates(graph, stateMap)
      : typeof explicitFailed === "string"
        ? [explicitFailed]
        : explicitFailed;

  if (!Array.isArray(failed) || failed.some((id) => typeof id !== "string")) {
    throw new AllocationError("INVALID_RETRY", "options.failed must be a node id or an array of node ids");
  }

  const idSet = new Set(graph.order);
  for (const id of failed) {
    if (!idSet.has(id)) throw new AllocationError("INVALID_RETRY", `options.failed contains unknown node "${id}"`);
  }

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const dependents = new Map(graph.order.map((id) => [id, []]));
  for (const node of graph.nodes) {
    for (const dependency of node.dependsOn) dependents.get(dependency).push(node.id);
  }

  const affected = new Set();
  const pending = [...failed];
  while (pending.length > 0) {
    const id = pending.pop();
    if (affected.has(id)) continue;
    affected.add(id);
    pending.push(...(dependents.get(id) ?? []));
  }

  const skipped = [];
  const blockedById = new Map();
  const candidates = new Set();
  for (const id of graph.order) {
    if (!affected.has(id)) {
      skipped.push({ id, reason: "not_affected" });
      continue;
    }
    const state = stateMap.get(id);
    if (isVerified(state)) {
      skipped.push({ id, reason: "validated" });
      continue;
    }
    const reason = retryBlockReason(state, id, options);
    if (reason !== null) {
      blockedById.set(id, reason);
      continue;
    }
    candidates.add(id);
  }

  const readyIds = retryReadyIds(graph, byId, stateMap, candidates);
  const readySet = new Set(readyIds);
  for (const id of candidates) {
    if (!readySet.has(id)) blockedById.set(id, "not_ready");
  }

  const run = [];
  const attempts = {};
  for (const id of graph.order) {
    if (!candidates.has(id) || !readySet.has(id)) continue;
    run.push(id);
    attempts[id] = nextAttempt(stateMap.get(id));
  }

  const blocked = graph.order
    .filter((id) => blockedById.has(id))
    .map((id) => ({ id, reason: blockedById.get(id) }));
  const dependencyIds = verifiedDependencyIds(run, graph, byId, stateMap);
  const dependencies = dependencyIds.map((id) => byId.get(id));
  const jobs = run.map((id) => byId.get(id));

  return deepFreeze({
    ok: true,
    affected: graph.order.filter((id) => affected.has(id)),
    run,
    ready: run,
    blocked,
    skipped,
    attempts,
    plan: {
      schema: ALLOCATION_SCHEMA,
      mode: "retry",
      jobs,
      order: run,
      ready: run,
      dependencies,
      immutable: dependencyIds,
      cwd: graph.cwd,
    },
  });
}
