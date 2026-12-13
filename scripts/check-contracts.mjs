#!/usr/bin/env node
/**
 * Stage 0 contract gate for dsh-headless-mcp.
 *
 * Freezes and validates the five contract axes declared in
 * docs/contracts/version-axes.md:
 *   1. RuntimeManifest  -> runtimes/manifest.json vs runtimes/manifest.schema.json
 *   2. RuntimeBackend   -> command descriptor shape produced by src/runtime.mjs
 *   3. RunResult        -> normalized output of runHeadless()/runPlan()/scout()
 *   4. LedgerEvent      -> docs/ledger-event.schema.json stays additive/v1
 *   5. Version axes     -> bridge version, DSH pin, schema ids, plugin versions
 * plus two boundary gates:
 *   - src/ must not import scripts/ or @deepseek-ai/* (bridge never imports DSH
 *     or the runtime builder; the manifest is a data boundary)
 *   - package.json version/direct-dependency baseline (<= 2 direct runtime deps,
 *     no DSH package anywhere in the dependency sections)
 *
 * Usage:
 *   node scripts/check-contracts.mjs
 *   node scripts/check-contracts.mjs --manifest <candidate-manifest.json>
 *   node scripts/check-contracts.mjs --json
 *
 * Exit code: 0 when every check passes, 1 otherwise. The default output is a
 * compact one-line-per-check report; --json emits the same data as JSON.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DSH_MIN_NODE, DSH_PACKAGE, DSH_VERSION, RUNTIME_SCHEMA, npxBootstrapPlan } from "../src/runtime.mjs";
import { VERSION as BRIDGE_VERSION } from "../src/core.mjs";
import { LEDGER_SCHEMA } from "../src/ledger.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const BASELINE = {
  name: "dsh-headless-mcp",
  bridgeVersionFloor: "0.2.0",
  node: ">=22.19.0",
  directDependencies: ["@modelcontextprotocol/sdk", "zod"],
  maxDirectDependencies: 2,
  forbiddenDependencyPrefixes: ["@deepseek-ai/"],
  forbiddenImportPrefixes: ["@deepseek-ai/"],
  forbiddenRepoPaths: ["scripts", "packages/runtime-builder"],
};

export const MANIFEST_RELATIVE = "runtimes/manifest.json";
export const MANIFEST_SCHEMA_RELATIVE = "runtimes/manifest.schema.json";
export const LEDGER_SCHEMA_RELATIVE = "docs/ledger-event.schema.json";

export const FACE_MANIFESTS = [
  "integrations/agent-plugins/plugin.json",
  "integrations/claude/.claude-plugin/plugin.json",
  "integrations/codex/.codex-plugin/plugin.json",
  "integrations/cursor/.cursor-plugin/plugin.json",
  "integrations/vscode/package.json",
];

export const MARKETPLACES = [
  ".agents/plugins/marketplace.json",
  ".claude-plugin/marketplace.json",
  ".cursor-plugin/marketplace.json",
];

export const CONTRACT_DOCS = [
  "docs/contracts/runtime-backend.md",
  "docs/contracts/run-result.md",
  "docs/contracts/version-axes.md",
  MANIFEST_SCHEMA_RELATIVE,
];

const PLUGIN_NAME = "dsh-headless-mcp";

/* -------------------------------------------------------------------------- */
/* Tiny JSON Schema (draft 2020-12 subset) validator.                         */
/* Supported: type, enum, const, required, properties, additionalProperties,  */
/* items, minItems, minLength, pattern, minimum, maximum. Unsupported         */
/* keywords are ignored; $ref is rejected so no contract silently skips.      */
/* -------------------------------------------------------------------------- */

export function validateSchema(value, schema, at = "$") {
  const errors = [];
  walkSchema(value, schema, at, errors);
  return errors;
}

function walkSchema(value, schema, at, errors) {
  if (!schema || typeof schema !== "object") return;
  if (schema.$ref !== undefined) {
    errors.push(`${at}: unsupported schema keyword $ref (${schema.$ref})`);
    return;
  }
  if (schema.const !== undefined && !jsonEqual(value, schema.const)) {
    errors.push(`${at}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => jsonEqual(value, option))) {
    errors.push(`${at}: expected one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}`);
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push(`${at}: expected type ${types.join("|")}, got ${typeName(value)}`);
      return;
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${at}: shorter than ${schema.minLength} characters`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${at}: does not match ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${at}: below minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${at}: above maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${at}: fewer than ${schema.minItems} items`);
    }
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, index) => walkSchema(item, schema.items, `${at}[${index}]`, errors));
    }
  }
  if (isPlainObject(value)) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${at}: missing required field "${key}"`);
    }
    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(properties)) {
      if (key in value) walkSchema(value[key], child, `${at}.${key}`, errors);
    }
    const additional = schema.additionalProperties;
    if (additional === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) errors.push(`${at}: unexpected field "${key}"`);
      }
    } else if (isPlainObject(additional)) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) walkSchema(value[key], additional, `${at}.${key}`, errors);
      }
    }
  }
}

function matchesType(value, type) {
  if (type === "object") return isPlainObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "null") return value === null;
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "string" || type === "boolean") return typeof value === type;
  return false;
}

function typeName(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/* -------------------------------------------------------------------------- */
/* Contract schemas (kept in sync with docs/contracts/*.md).                  */
/* -------------------------------------------------------------------------- */

const NON_NEGATIVE_INTEGER = { type: "integer", minimum: 0 };
const SEMVER_PATTERN = "^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$";

export const RUNTIME_BACKEND_SCHEMA = {
  type: "object",
  required: ["kind", "command", "prefixArgs", "label", "source"],
  properties: {
    kind: { enum: ["local", "npx", "prebuilt", "embedded"] },
    command: { type: "string", minLength: 1 },
    prefixArgs: { type: "array", items: { type: "string" } },
    label: { type: "string", minLength: 1 },
    source: { type: "string", minLength: 1 },
  },
  additionalProperties: true,
};

const USAGE_SCHEMA = {
  type: "object",
  required: ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"],
  properties: {
    inputTokens: NON_NEGATIVE_INTEGER,
    outputTokens: NON_NEGATIVE_INTEGER,
    cacheReadTokens: NON_NEGATIVE_INTEGER,
    cacheWriteTokens: NON_NEGATIVE_INTEGER,
    totalTokens: NON_NEGATIVE_INTEGER,
  },
  additionalProperties: true,
};

const LOGS_SCHEMA = {
  type: "object",
  required: ["prompt", "stdout", "stderr", "result"],
  properties: {
    prompt: { type: "string", minLength: 1 },
    stdout: { type: "string", minLength: 1 },
    stderr: { type: "string", minLength: 1 },
    result: { type: "string", minLength: 1 },
  },
  additionalProperties: true,
};

const TIMINGS_SCHEMA = {
  type: "object",
  properties: {
    spawn: { type: ["integer", "null"], minimum: 0 },
    firstEvent: { type: ["integer", "null"], minimum: 0 },
    firstTool: { type: ["integer", "null"], minimum: 0 },
    final: { type: ["integer", "null"], minimum: 0 },
    exit: { type: ["integer", "null"], minimum: 0 },
    close: { type: ["integer", "null"], minimum: 0 },
    deadline: { type: ["integer", "null"], minimum: 0 },
  },
  additionalProperties: true,
};

export const RUN_RESULT_SCHEMA = {
  type: "object",
  required: [
    "ok",
    "exitCode",
    "timedOut",
    "reason",
    "sessionId",
    "text",
    "usage",
    "tools",
    "wallSeconds",
    "workdir",
    "permission",
    "label",
    "backend",
    "runId",
    "runDir",
    "logs",
    "stderrTail",
  ],
  properties: {
    ok: { type: "boolean" },
    exitCode: { type: ["integer", "null"] },
    timedOut: { type: "boolean" },
    reason: { type: ["string", "null"] },
    finalReason: { type: ["string", "null"] },
    reportReceived: { type: "boolean" },
    aborted: { type: "boolean" },
    timings: TIMINGS_SCHEMA,
    deadlinePhase: { type: ["string", "null"] },
    drainTimedOut: { type: "boolean" },
    cleanupConfirmed: { type: "boolean" },
    stdinError: { type: ["string", "null"] },
    sessionId: { type: ["string", "null"] },
    text: { type: "string" },
    usage: USAGE_SCHEMA,
    tools: { type: "object", additionalProperties: NON_NEGATIVE_INTEGER },
    wallSeconds: { type: "number", minimum: 0 },
    workdir: { type: "string", minLength: 1 },
    permission: { enum: ["read-only", "workspace-write", "danger-full-access"] },
    label: { type: "string", minLength: 1 },
    backend: { enum: ["local", "npx", "prebuilt", "embedded"] },
    runId: { type: "string", minLength: 1 },
    runDir: { type: "string", minLength: 1 },
    logs: LOGS_SCHEMA,
    stderrTail: { type: "string" },
  },
  additionalProperties: true,
};

/* -------------------------------------------------------------------------- */
/* Representative objects (frozen contract fixtures).                         */
/* -------------------------------------------------------------------------- */

export const SAMPLE_RUN_DIR = path.join("runs", "20261129-010203-ab12cd");

function sampleLogs(runDir) {
  return {
    prompt: path.join(runDir, "prompt.txt"),
    stdout: path.join(runDir, "stdout.jsonl"),
    stderr: path.join(runDir, "stderr.log"),
    result: path.join(runDir, "result.json"),
  };
}

export const REPRESENTATIVE_RUN_RESULT = {
  ok: true,
  exitCode: 0,
  timedOut: false,
  reason: "completed",
  sessionId: "session-abc123",
  text: "Implemented the requested change.",
  usage: { inputTokens: 1234, outputTokens: 567, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1801 },
  tools: { read: 3, write: 1, shell: 2 },
  wallSeconds: 12.4,
  workdir: ROOT,
  permission: "workspace-write",
  label: "execute",
  backend: "local",
  runId: "20261129-010203-ab12cd",
  runDir: SAMPLE_RUN_DIR,
  logs: sampleLogs(SAMPLE_RUN_DIR),
  stderrTail: "",
  finalReason: "completed",
  reportReceived: true,
  aborted: false,
  timings: { spawn: 0, firstEvent: 4, firstTool: 12, final: 118, exit: 122, close: 124, deadline: null },
  deadlinePhase: null,
  drainTimedOut: false,
  cleanupConfirmed: true,
  stdinError: null,
};

export const REPRESENTATIVE_TIMEOUT_RESULT = {
  ...REPRESENTATIVE_RUN_RESULT,
  ok: false,
  exitCode: null,
  timedOut: true,
  reason: "timeout",
  sessionId: null,
  text: "",
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
  tools: {},
  wallSeconds: 1800,
  finalReason: null,
  reportReceived: false,
  aborted: false,
  timings: { spawn: 0, firstEvent: null, firstTool: null, final: null, exit: null, close: null, deadline: 1800000 },
  deadlinePhase: "before-first-event",
  drainTimedOut: false,
  cleanupConfirmed: true,
  stdinError: null,
};

export const REPRESENTATIVE_RUN_PLAN_RESULT = {
  ...REPRESENTATIVE_RUN_RESULT,
  label: "run-plan:strict",
  plan: { goal: "Add the runtime manifest schema", steps: 3 },
  verify: {
    command: "node --test test/contracts.test.mjs",
    exitCode: 0,
    ok: true,
    timedOut: false,
    wallSeconds: 3.2,
    output: "",
  },
};

export const REPRESENTATIVE_SCOUT_RESULT = {
  ...REPRESENTATIVE_RUN_RESULT,
  permission: "read-only",
  label: "scout",
  contextPath: path.join(SAMPLE_RUN_DIR, "CONTEXT.md"),
  context: "# Context\n\nRepository shape and relevant files.",
};

export const REPRESENTATIVE_LEDGER_EVENT = {
  schema: LEDGER_SCHEMA,
  ts: "2026-11-29T01:09:36.000Z",
  callId: "00000000-0000-4000-8000-000000000000",
  agent: { name: "Codex", version: "1.0.0" },
  server: { name: "dsh-headless-mcp", version: BRIDGE_VERSION },
  tool: "dsh_execute",
  cwd: REPRESENTATIVE_RUN_RESULT.workdir,
  permission: REPRESENTATIVE_RUN_RESULT.permission,
  taskHash: `sha256:${"0".repeat(64)}`,
  taskChars: 42,
  sessionId: REPRESENTATIVE_RUN_RESULT.sessionId,
  runId: REPRESENTATIVE_RUN_RESULT.runId,
  outcome: "ok",
  exitCode: REPRESENTATIVE_RUN_RESULT.exitCode,
  reason: REPRESENTATIVE_RUN_RESULT.reason,
  wallSeconds: REPRESENTATIVE_RUN_RESULT.wallSeconds,
  usage: REPRESENTATIVE_RUN_RESULT.usage,
  tools: REPRESENTATIVE_RUN_RESULT.tools,
  plan: null,
  verify: null,
  runDir: REPRESENTATIVE_RUN_RESULT.runDir,
};

/* -------------------------------------------------------------------------- */
/* Contract validators.                                                       */
/* -------------------------------------------------------------------------- */

const CREDENTIAL_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,})/;

/** RuntimeBackend: { kind, command, prefixArgs, label, source }. */
export function validateRuntimeBackend(backend, { at = "runtimeBackend" } = {}) {
  const errors = validateSchema(backend, RUNTIME_BACKEND_SCHEMA, at);
  if (errors.length) return errors;
  for (const field of ["command", "label", "source"]) {
    if (!backend[field].trim()) errors.push(`${at}.${field}: must not be blank`);
  }
  for (const [field, value] of [
    ["command", backend.command],
    ["label", backend.label],
    ["source", backend.source],
    ...backend.prefixArgs.map((arg, index) => [`prefixArgs[${index}]`, arg]),
  ]) {
    if (CREDENTIAL_PATTERN.test(value)) errors.push(`${at}.${field}: must not contain credentials`);
  }
  return errors;
}

/** RuntimeManifest: runtimes/manifest.json vs runtimes/manifest.schema.json. */
export function validateRuntimeManifest(manifest, { schema = loadManifestSchema(), expected = defaultManifestExpectations() } = {}) {
  const errors = validateSchema(manifest, schema, "manifest");
  if (errors.length) return errors;
  if (manifest.schema !== expected.schema) {
    errors.push(`manifest.schema: expected "${expected.schema}", got ${JSON.stringify(manifest.schema)}`);
  }
  if (manifest.dshVersion !== expected.dshVersion) {
    errors.push(`manifest.dshVersion: expected pinned "${expected.dshVersion}", got ${JSON.stringify(manifest.dshVersion)}`);
  }
  if (manifest.npmPackage !== expected.npmPackage) {
    errors.push(`manifest.npmPackage: expected "${expected.npmPackage}", got ${JSON.stringify(manifest.npmPackage)}`);
  }
  if (manifest.engines.node !== expected.enginesNode) {
    errors.push(`manifest.engines.node: expected "${expected.enginesNode}", got ${JSON.stringify(manifest.engines.node)}`);
  }
  const seen = new Set();
  manifest.prebuilt.forEach((entry, index) => {
    if (entry.version !== undefined && entry.version !== manifest.dshVersion) {
      errors.push(`manifest.prebuilt[${index}].version: expected pinned "${manifest.dshVersion}", got ${JSON.stringify(entry.version)}`);
    }
    if (seen.has(entry.platform)) {
      errors.push(`manifest.prebuilt[${index}].platform: duplicate platform "${entry.platform}"`);
    }
    seen.add(entry.platform);
  });
  return errors;
}

/** RunResult v1, base shape produced by runHeadless(). */
export function validateRunResult(result, { at = "runResult" } = {}) {
  const errors = validateSchema(result, RUN_RESULT_SCHEMA, at);
  if (errors.length) return errors;
  if (result.ok && result.exitCode !== 0) {
    errors.push(`${at}.ok: true requires exitCode 0 (got ${JSON.stringify(result.exitCode)})`);
  }
  if (result.ok && result.timedOut) {
    errors.push(`${at}.ok: true conflicts with timedOut: true`);
  }
  if (result.ok && (result.reason === "error" || result.reason === "aborted")) {
    errors.push(`${at}.ok: true conflicts with reason "${result.reason}"`);
  }
  if (result.timedOut && result.reason !== "timeout") {
    errors.push(`${at}.reason: timedOut requires exactly "timeout" (got ${JSON.stringify(result.reason)})`);
  }
  if (!result.timedOut && result.reason === "timeout") {
    errors.push(`${at}.reason: "timeout" requires timedOut: true`);
  }
  if (result.aborted === true && result.reason !== "aborted") {
    errors.push(`${at}.reason: aborted requires exactly "aborted" (got ${JSON.stringify(result.reason)})`);
  }
  if (result.ok && result.reportReceived === false) {
    errors.push(`${at}.ok: true requires reportReceived: true`);
  }
  if (result.timings !== undefined) {
    if (!isPlainObject(result.timings)) {
      errors.push(`${at}.timings: object`);
    } else {
      if (result.timings.spawn !== 0) errors.push(`${at}.timings.spawn: must be 0`);
      for (const [key, value] of Object.entries(result.timings)) {
        if (value !== null && (!Number.isInteger(value) || value < 0)) {
          errors.push(`${at}.timings.${key}: must be a non-negative integer or null`);
        }
      }
    }
  }
  if (result.deadlinePhase !== undefined && result.deadlinePhase !== null && typeof result.deadlinePhase !== "string") {
    errors.push(`${at}.deadlinePhase: string or null`);
  }
  if (result.timedOut && result.deadlinePhase === null) {
    errors.push(`${at}.deadlinePhase: required when timedOut is true`);
  }
  const expectedLogs = { prompt: "prompt.txt", stdout: "stdout.jsonl", stderr: "stderr.log", result: "result.json" };
  for (const [key, basename] of Object.entries(expectedLogs)) {
    if (path.basename(result.logs[key]) !== basename) {
      errors.push(`${at}.logs.${key}: expected basename "${basename}"`);
    }
  }
  if (path.dirname(path.resolve(result.logs.result)) !== path.resolve(result.runDir)) {
    errors.push(`${at}.logs.result: must live inside runDir`);
  }
  if (result.runId !== path.basename(result.runDir)) {
    errors.push(`${at}.runId: must equal basename(runDir)`);
  }
  return errors;
}

/** runPlan() superset: base RunResult + { plan, verify }. */
export function validateRunPlanResult(result, { at = "runPlanResult" } = {}) {
  const errors = validateRunResult(result, { at });
  if (!isPlainObject(result?.plan)) {
    errors.push(`${at}.plan: required object { goal, steps }`);
  } else {
    if (typeof result.plan.goal !== "string" || !result.plan.goal.trim()) {
      errors.push(`${at}.plan.goal: non-empty string`);
    }
    if (!Number.isInteger(result.plan.steps) || result.plan.steps < 0) {
      errors.push(`${at}.plan.steps: non-negative integer`);
    }
  }
  if (result?.verify !== undefined && result.verify !== null) {
    if (!isPlainObject(result.verify)) {
      errors.push(`${at}.verify: object or null`);
    } else {
      const verify = result.verify;
      if (typeof verify.command !== "string" || !verify.command.trim()) errors.push(`${at}.verify.command: non-empty string`);
      if (!Number.isInteger(verify.exitCode)) errors.push(`${at}.verify.exitCode: integer`);
      if (typeof verify.ok !== "boolean") errors.push(`${at}.verify.ok: boolean`);
      if (typeof verify.timedOut !== "boolean") errors.push(`${at}.verify.timedOut: boolean`);
      if (!Number.isFinite(verify.wallSeconds) || verify.wallSeconds < 0) {
        errors.push(`${at}.verify.wallSeconds: non-negative number`);
      }
      if (typeof verify.output !== "string") errors.push(`${at}.verify.output: string`);
    }
  }
  return errors;
}

/** scout() superset: base RunResult + { contextPath, context }. */
export function validateScoutResult(result, { at = "scoutResult" } = {}) {
  const errors = validateRunResult(result, { at });
  if (typeof result?.contextPath !== "string" || !result.contextPath.trim()) {
    errors.push(`${at}.contextPath: non-empty string`);
  }
  if (typeof result?.context !== "string") {
    errors.push(`${at}.context: string`);
  }
  return errors;
}

/** LedgerEvent: validate one row against docs/ledger-event.schema.json. */
export function validateLedgerEvent(event, schema, { at = "ledgerEvent" } = {}) {
  return validateSchema(event, schema, at);
}

/** Additive-only rule: v1 schemas must allow unknown fields. */
export function validateAdditiveSchema(schema, { at = "schema" } = {}) {
  if (!isPlainObject(schema)) return [`${at}: must be a JSON object`];
  if (schema.additionalProperties !== true) {
    return [`${at}.additionalProperties: must be true for an additive-only v1 contract`];
  }
  return [];
}

/** Every plugin face and marketplace entry must carry the bridge version. */
export function validatePluginVersions(entries, expectedVersion) {
  const errors = [];
  for (const { file, version } of entries) {
    if (version !== expectedVersion) {
      errors.push(`${file}: version ${JSON.stringify(version)} must equal bridge version "${expectedVersion}"`);
    }
  }
  return errors;
}

/** package.json version / direct dependency baseline. */
export function validatePackageBaseline(pkg, { bridgeVersion = BRIDGE_VERSION } = {}) {
  const errors = [];
  if (pkg?.name !== BASELINE.name) {
    errors.push(`package.json name: expected "${BASELINE.name}", got ${JSON.stringify(pkg?.name)}`);
  }
  if (pkg?.type !== "module") {
    errors.push(`package.json type: expected "module", got ${JSON.stringify(pkg?.type)}`);
  }
  const parsed = parseSemver(pkg?.version);
  if (!parsed) {
    errors.push(`package.json version: ${JSON.stringify(pkg?.version)} is not semver`);
  } else if (compareSemver(parsed, parseSemver(BASELINE.bridgeVersionFloor)) < 0) {
    errors.push(`package.json version: ${pkg.version} is below the frozen Stage 0 baseline ${BASELINE.bridgeVersionFloor}`);
  }
  if (pkg?.version !== bridgeVersion) {
    errors.push(`package.json version ${JSON.stringify(pkg?.version)} != src/core.mjs VERSION ${JSON.stringify(bridgeVersion)}`);
  }
  if (pkg?.engines?.node !== BASELINE.node) {
    errors.push(`package.json engines.node: expected "${BASELINE.node}", got ${JSON.stringify(pkg?.engines?.node)}`);
  }
  const dependencies = pkg?.dependencies ?? {};
  const direct = Object.keys(dependencies).sort();
  const expected = [...BASELINE.directDependencies].sort();
  if (direct.join(",") !== expected.join(",")) {
    errors.push(`package.json direct runtime dependencies: expected exactly [${expected.join(", ")}], got [${direct.join(", ")}]`);
  }
  if (direct.length > BASELINE.maxDirectDependencies) {
    errors.push(`package.json direct runtime dependencies: ${direct.length} > budget ${BASELINE.maxDirectDependencies}`);
  }
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const name of Object.keys(pkg?.[section] ?? {})) {
      if (BASELINE.forbiddenDependencyPrefixes.some((prefix) => name.startsWith(prefix))) {
        errors.push(`package.json ${section}.${name}: the bridge must not depend on the DSH package (data boundary only)`);
      }
    }
  }
  return errors;
}

/* -------------------------------------------------------------------------- */
/* Import-boundary scanner.                                                   */
/* -------------------------------------------------------------------------- */

// Heuristic static scan: matches `import x from "..."`, `import("...")`,
// `import "..."`, `export ... from "..."`, and `require("...")`. Comments or
// strings that happen to look like imports could be flagged; src/ is small and
// reviewed, so false positives are acceptable for a freeze gate.
const IMPORT_SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

/**
 * @param {{file: string, text: string}[]} sources repo-relative file paths + contents
 * @returns {{file: string, spec: string, reason: string}[]}
 */
export function findImportViolations(sources) {
  const violations = [];
  for (const { file, text } of sources) {
    if (typeof text !== "string") continue;
    for (const match of text.matchAll(IMPORT_SPECIFIER)) {
      const spec = match[1];
      const reason = importViolationReason(file, spec);
      if (reason) violations.push({ file, spec, reason });
    }
  }
  return violations;
}

function importViolationReason(file, spec) {
  if (BASELINE.forbiddenImportPrefixes.some((prefix) => spec.startsWith(prefix))) {
    return `src/ must not import the DSH package (${spec})`;
  }
  if (spec.startsWith(".")) {
    const resolved = path.resolve(path.dirname(path.join(ROOT, file)), spec);
    for (const forbidden of BASELINE.forbiddenRepoPaths) {
      const target = path.resolve(ROOT, forbidden);
      if (resolved === target || resolved.startsWith(`${target}${path.sep}`)) {
        return `src/ must not import ${forbidden}/ (${spec})`;
      }
    }
    return null;
  }
  for (const forbidden of BASELINE.forbiddenRepoPaths) {
    if (spec === forbidden || spec.startsWith(`${forbidden}/`)) {
      return `src/ must not import ${forbidden}/ (${spec})`;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Individual checks. Each returns a compact detail string or throws.         */
/* -------------------------------------------------------------------------- */

function checkRuntimeManifest(manifestPath) {
  const schema = readJson(MANIFEST_SCHEMA_RELATIVE);
  const manifest = readJson(manifestPath);
  const schemaErrors = validateAdditiveSchema(schema, { at: MANIFEST_SCHEMA_RELATIVE });
  if (schemaErrors.length) throw new Error(schemaErrors[0]);
  const errors = validateRuntimeManifest(manifest, { schema });
  if (errors.length) throw new Error(errors[0]);
  return `${displayPath(manifestPath)} -> ${manifest.schema}, ${manifest.npmPackage}@${manifest.dshVersion}, ${manifest.prebuilt.length} prebuilt`;
}

function checkRuntimeBackend() {
  const npx = { kind: "npx", ...npxBootstrapPlan() };
  const samples = [
    ["npx", npx],
    ["local", { kind: "local", command: path.join("bin", "dsh"), prefixArgs: [], label: "local dsh", source: path.join(ROOT, "bin", "dsh") }],
    ["prebuilt", { kind: "prebuilt", command: "dsh", prefixArgs: [], label: "prebuilt win-x64", source: `prebuilt win-x64@${DSH_VERSION}` }],
    ["embedded", { kind: "embedded", command: "node", prefixArgs: [], label: "embedded (not DSH)", source: "embedded" }],
  ];
  for (const [name, sample] of samples) {
    const errors = validateRuntimeBackend(sample, { at: `runtimeBackend[${name}]` });
    if (errors.length) throw new Error(errors[0]);
  }
  const unknown = validateRuntimeBackend({ ...samples[1][1], kind: "remote" }, { at: "runtimeBackend[unknown]" });
  if (unknown.length === 0) throw new Error("runtimeBackend: unknown kind must be rejected");
  return `local|npx|prebuilt|embedded shapes ok; npx plan = ${npx.command} ${npx.prefixArgs[0]}`;
}

function checkRunResult() {
  const accepted = [
    ["success", REPRESENTATIVE_RUN_RESULT, validateRunResult],
    ["timeout", REPRESENTATIVE_TIMEOUT_RESULT, validateRunResult],
    ["run-plan", REPRESENTATIVE_RUN_PLAN_RESULT, validateRunPlanResult],
    ["scout", REPRESENTATIVE_SCOUT_RESULT, validateScoutResult],
  ];
  for (const [name, sample, validator] of accepted) {
    const errors = validator(sample, { at: `runResult[${name}]` });
    if (errors.length) throw new Error(errors[0]);
  }
  // Additive rule: unknown optional fields must be tolerated.
  const additive = { ...REPRESENTATIVE_RUN_RESULT, futureField: { nested: true } };
  const additiveErrors = validateRunResult(additive, { at: "runResult[additive]" });
  if (additiveErrors.length) throw new Error(additiveErrors[0]);
  // Negative self-check: ok: true with a non-zero exit code must be rejected.
  const broken = validateRunResult({ ...REPRESENTATIVE_RUN_RESULT, exitCode: 1 }, { at: "runResult[broken]" });
  if (broken.length === 0) throw new Error("runResult: inconsistent ok/exitCode must be rejected");
  return "success, timeout, run-plan, scout shapes ok; additive fields tolerated";
}

function checkLedgerCompat() {
  const schema = readJson(LEDGER_SCHEMA_RELATIVE);
  const errors = [];
  errors.push(...validateAdditiveSchema(schema, { at: LEDGER_SCHEMA_RELATIVE }));
  const schemaConst = schema?.properties?.schema?.const;
  if (schemaConst !== LEDGER_SCHEMA) {
    errors.push(`${LEDGER_SCHEMA_RELATIVE}: properties.schema.const ${JSON.stringify(schemaConst)} != src/ledger.mjs LEDGER_SCHEMA "${LEDGER_SCHEMA}"`);
  }
  for (const field of ["schema", "ts", "callId", "agent", "tool", "outcome"]) {
    if (!Array.isArray(schema?.required) || !schema.required.includes(field)) {
      errors.push(`${LEDGER_SCHEMA_RELATIVE}: required field "${field}" is missing (additive schema must keep v1 requirements)`);
    }
  }
  errors.push(...validateLedgerEvent(REPRESENTATIVE_LEDGER_EVENT, schema));
  if (errors.length) throw new Error(errors[0]);
  return `${LEDGER_SCHEMA} additive; RunResult example maps to a valid ledger event`;
}

function checkImportBoundary() {
  const files = listSourceFiles();
  if (files.length === 0) throw new Error("no src/*.mjs files found");
  const sources = files.map((file) => ({ file, text: readFileSync(path.join(ROOT, file), "utf8") }));
  const violations = findImportViolations(sources);
  if (violations.length) {
    throw new Error(violations.map((violation) => `${violation.file}: ${violation.reason}`).join("; "));
  }
  const selfTest = findImportViolations([
    { file: "src/__selftest__.mjs", text: 'import x from "@deepseek-ai/dsh";\nimport y from "../scripts/check-runtime.mjs";' },
  ]);
  if (selfTest.length !== 2) throw new Error("import-boundary self-test failed: scanner did not flag both forbidden imports");
  return `${files.length} src files, 0 imports of scripts/ or @deepseek-ai/*`;
}

function checkPackageBaseline() {
  const pkg = readJson("package.json");
  const errors = validatePackageBaseline(pkg);
  if (errors.length) throw new Error(errors[0]);
  return `${pkg.name}@${pkg.version}, ${Object.keys(pkg.dependencies ?? {}).length} direct deps`;
}

function checkVersionAxes() {
  const pkg = readJson("package.json");
  const entries = [];
  for (const file of FACE_MANIFESTS) {
    const face = readJson(file);
    entries.push({ file, version: face?.version });
  }
  for (const file of MARKETPLACES) {
    const market = readJson(file);
    const plugin = Array.isArray(market?.plugins) ? market.plugins.find((entry) => entry?.name === PLUGIN_NAME) : null;
    if (!plugin) throw new Error(`${file}: no "${PLUGIN_NAME}" marketplace entry`);
    entries.push({ file: `${file}#${PLUGIN_NAME}`, version: plugin.version });
  }
  const errors = validatePluginVersions(entries, pkg.version);
  if (errors.length) throw new Error(errors[0]);
  return `${FACE_MANIFESTS.length} faces + ${MARKETPLACES.length} marketplaces @ ${pkg.version}; dsh ${DSH_VERSION}; manifest ${RUNTIME_SCHEMA.split("/").pop()}; ledger ${LEDGER_SCHEMA.split("/").pop()}`;
}

function checkContractDocs() {
  const missing = CONTRACT_DOCS.filter((file) => {
    const full = path.join(ROOT, file);
    return !existsSync(full) || readFileSync(full, "utf8").trim().length === 0;
  });
  if (missing.length) throw new Error(`missing or empty contract files: ${missing.join(", ")}`);
  readJson(MANIFEST_SCHEMA_RELATIVE); // must be valid JSON
  return `${CONTRACT_DOCS.length} contract files present`;
}

/* -------------------------------------------------------------------------- */
/* Aggregate runner.                                                          */
/* -------------------------------------------------------------------------- */

export function checkAll({ manifestPath = path.join(ROOT, MANIFEST_RELATIVE) } = {}) {
  const checks = [];
  const add = (name, fn) => {
    try {
      checks.push({ name, ok: true, detail: fn() });
    } catch (error) {
      checks.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  add("runtime-manifest", () => checkRuntimeManifest(manifestPath));
  add("runtime-backend", () => checkRuntimeBackend());
  add("run-result", () => checkRunResult());
  add("ledger-compat", () => checkLedgerCompat());
  add("import-boundary", () => checkImportBoundary());
  add("package-baseline", () => checkPackageBaseline());
  add("version-axes", () => checkVersionAxes());
  add("contract-docs", () => checkContractDocs());
  const failed = checks.filter((check) => !check.ok).length;
  return { ok: failed === 0, errors: failed, checks };
}

/* -------------------------------------------------------------------------- */
/* Helpers.                                                                   */
/* -------------------------------------------------------------------------- */

export function loadManifestSchema() {
  return readJson(MANIFEST_SCHEMA_RELATIVE);
}

function defaultManifestExpectations() {
  return {
    schema: RUNTIME_SCHEMA,
    dshVersion: DSH_VERSION,
    npmPackage: DSH_PACKAGE,
    enginesNode: `>=${DSH_MIN_NODE.join(".")}`,
  };
}

function readJson(relativeOrAbsolute) {
  const file = path.isAbsolute(relativeOrAbsolute) ? relativeOrAbsolute : path.join(ROOT, relativeOrAbsolute);
  if (!existsSync(file)) throw new Error(`missing file: ${displayPath(file)}`);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`invalid JSON in ${displayPath(file)}: ${error.message}`);
  }
}

function displayPath(file) {
  const absolute = path.isAbsolute(file) ? file : path.join(ROOT, file);
  const relative = path.relative(ROOT, absolute);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : absolute;
}

function listSourceFiles() {
  const root = path.join(ROOT, "src");
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:mjs|js)$/.test(entry.name)) files.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return files.sort();
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(version));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareSemver(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/* -------------------------------------------------------------------------- */
/* CLI.                                                                       */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const options = { manifestPath: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--manifest") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("--manifest requires a file path");
      options.manifestPath = path.resolve(value);
      index += 1;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg} (try --help)`);
    }
  }
  return options;
}

function printReport(report, { json }) {
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  if (report.ok) {
    process.stdout.write(`contracts ok: ${report.checks.length} checks passed\n`);
    for (const check of report.checks) {
      process.stdout.write(`  ok   ${check.name.padEnd(18)} ${check.detail}\n`);
    }
    return;
  }
  for (const check of report.checks) {
    if (check.ok) {
      process.stdout.write(`  ok   ${check.name.padEnd(18)} ${check.detail}\n`);
    } else {
      process.stderr.write(`  FAIL ${check.name.padEnd(18)} ${check.error}\n`);
    }
  }
  process.stderr.write(`contracts failed: ${report.errors} of ${report.checks.length} checks\n`);
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/check-contracts.mjs [--manifest <file>] [--json]",
      "",
      "Validates the frozen Stage 0 contracts (see docs/contracts/version-axes.md):",
      "  runtime manifest vs runtimes/manifest.schema.json",
      "  RuntimeBackend and RunResult shapes, ledger v1 additive compatibility",
      "  src/ import boundary (no scripts/ or @deepseek-ai/* imports)",
      "  package.json version/direct-dependency baseline, version axes, contract docs",
      "",
      "Exits 0 when every check passes, 1 otherwise.",
    ].join("\n") + "\n",
  );
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`check-contracts: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  const report = checkAll({ manifestPath: options.manifestPath ?? path.join(ROOT, MANIFEST_RELATIVE) });
  printReport(report, options);
  process.exitCode = report.ok ? 0 : 1;
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
  } catch {
    return false;
  }
})();

if (invokedDirectly) main(process.argv.slice(2));
