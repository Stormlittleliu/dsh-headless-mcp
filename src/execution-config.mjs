/**
 * Isolated execution configuration and trusted verification.
 *
 * `prepareExecution()` is the single trusted entry point for the headless MCP
 * server. It reads the private JSON contract from DSH_EXECUTION_CONFIG,
 * canonicalizes every configured path, refuses shared/non-private state, and
 * installs an isolated child environment. The configuration path itself is
 * removed from the environment so a spawned worker cannot re-read or replace it.
 *
 * `verifyFixed()` runs only an owner-configured, fixed argv command. It never
 * derives a command from model output, never uses a shell, never inherits
 * secrets, and never exposes raw stdout/stderr in its bounded diagnostic.
 */

import { spawn } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { createProcessLifecycle } from "./run-lifecycle.mjs";

export const EXECUTION_CONFIG_ENV = "DSH_EXECUTION_CONFIG";
export const EXECUTION_STATE_MARKER = ".dsh-execution-state.json";
export const EXECUTION_STATE_SCHEMA = "dsh-headless-mcp/execution-state/v1";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_MARKER_BYTES = 4096;
const MAX_ARGS = 64;
const MAX_ARG_CHARS = 4096;
const MAX_ARGS_BYTES = 16384;
const MAX_SUMMARY_CHARS = 500;
const MAX_STDOUT_BYTES = 8192;
const MAX_STDERR_BYTES = 8192;
const DEFAULT_TIMEOUT_SEC = 1800;
const MAX_STATE_WALK_ENTRIES = 10000;
const MAX_STATE_WALK_DEPTH = 64;

const COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROOT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONFIG_KEYS = ["stateDir", "cli", "roots", "commands", "ptc", "judge"];
const COMMAND_KEYS = ["file", "args"];

// Only non-secret operating-system plumbing is passed to a verifier. Provider
// keys, tokens, cookies, credentials, and DSH control variables are excluded.
const SAFE_CHILD_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "OS",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
];

const WINDOWS = process.platform === "win32";

function executionError(code, message) {
  const error = new Error(`dsh-execution: ${message}`);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function boundText(value, max = MAX_SUMMARY_CHARS) {
  const text = value === undefined || value === null ? "" : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function assertFinitePositive(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw executionError("EXECUTION_CONFIG_INVALID", `${label} must be a positive number.`);
  }
  return number;
}

function isFullyQualified(value) {
  if (!nonEmptyString(value) || value.includes("\0") || !path.isAbsolute(value)) return false;
  if (!WINDOWS) return true;
  const root = path.win32.parse(value).root;
  // A rooted path such as \Windows or a device path such as \\.\PIPE is not a
  // fully-qualified drive/UNC path. Extended paths (\\?\) are accepted.
  if (root.length <= 1) return false;
  if (root.startsWith("\\\\.\\")) return false;
  return true;
}

function assertAbsolutePath(value, label) {
  if (!isFullyQualified(value)) {
    throw executionError(
      "EXECUTION_CONFIG_PATH_INVALID",
      `${label} must be a fully-qualified absolute path.`,
    );
  }
  return path.resolve(value);
}

function canonicalExisting(value, label, kind) {
  const absolute = assertAbsolutePath(value, label);
  let real;
  try {
    real = realpathSync.native(absolute);
  } catch {
    throw executionError("EXECUTION_CONFIG_PATH_MISSING", `${label} does not exist.`);
  }
  let stat;
  try {
    stat = statSync(real);
  } catch {
    throw executionError("EXECUTION_CONFIG_PATH_MISSING", `${label} cannot be inspected.`);
  }
  if (kind === "directory" && !stat.isDirectory()) {
    throw executionError("EXECUTION_CONFIG_PATH_INVALID", `${label} must be a directory.`);
  }
  if (kind === "file" && !stat.isFile()) {
    throw executionError("EXECUTION_CONFIG_PATH_INVALID", `${label} must be a regular file.`);
  }
  return real;
}

function canonicalStateDir(value) {
  const absolute = assertAbsolutePath(value, "stateDir");
  let info;
  try {
    info = lstatSync(absolute);
  } catch {
    throw executionError("EXECUTION_STATE_MISSING", "stateDir must already exist.");
  }
  if (info.isSymbolicLink()) {
    throw executionError("EXECUTION_STATE_SYMLINK", "stateDir must not be a symbolic link.");
  }
  if (!info.isDirectory()) {
    throw executionError("EXECUTION_STATE_INVALID", "stateDir must be a directory.");
  }
  let real;
  try {
    real = realpathSync.native(absolute);
  } catch {
    throw executionError("EXECUTION_STATE_INVALID", "stateDir cannot be resolved.");
  }
  // Windows junctions are reparse points that lstat does not always classify as
  // symbolic links. A canonical real path that differs from the requested path
  // proves the state tree was reached through a link/junction alias.
  if (WINDOWS && real.toLowerCase() !== absolute.toLowerCase()) {
    throw executionError("EXECUTION_STATE_SYMLINK", "stateDir must not be a symbolic link.");
  }
  if (!statSync(real).isDirectory()) {
    throw executionError("EXECUTION_STATE_INVALID", "stateDir must resolve to a directory.");
  }
  return real;
}

function isWithin(parent, candidate) {
  const parentKey = WINDOWS ? parent.toLowerCase() : parent;
  const candidateKey = WINDOWS ? candidate.toLowerCase() : candidate;
  const relative = path.relative(parentKey, candidateKey);
  if (relative === "") return true;
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  return true;
}

function overlaps(left, right) {
  return isWithin(left, right) || isWithin(right, left);
}

function assertDisjoint(left, leftLabel, right, rightLabel) {
  if (overlaps(left, right)) {
    throw executionError(
      "EXECUTION_CONFIG_OVERLAP",
      `${leftLabel} and ${rightLabel} must not overlap (including nested paths).`,
    );
  }
}

function workerTreeNames(stateDir, roots) {
  return [
    ["stateDir", stateDir],
    ...Object.entries(roots).map(([name, root]) => [`roots.${name}`, root]),
  ];
}

function assertOutsideWorkerTrees(candidate, label, stateDir, roots) {
  for (const [name, tree] of workerTreeNames(stateDir, roots)) {
    if (isWithin(tree, candidate)) {
      throw executionError(
        "EXECUTION_CONFIG_UNTRUSTED_PATH",
        `${label} must not be inside ${name}; use owner-controlled paths outside worker roots and stateDir.`,
      );
    }
  }
}

function assertConfigPathTrusted(candidate, original, stateDir, roots) {
  assertOutsideWorkerTrees(candidate, "the execution configuration", stateDir, roots);
  // A symlink/junction located inside a worker-writable tree is itself an alias
  // the worker can redirect, even when its current target is outside.
  assertOutsideWorkerTrees(path.resolve(original), "the execution configuration", stateDir, roots);
}

function assertCommandPathTrusted(candidate, original, label, stateDir, roots) {
  assertOutsideWorkerTrees(candidate, label, stateDir, roots);
  assertOutsideWorkerTrees(path.resolve(original), label, stateDir, roots);
}

function assertArgumentFilesTrusted(args, label, stateDir, roots) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!isFullyQualified(arg)) continue;
    const lexical = path.resolve(arg);
    let real;
    try {
      if (!statSync(lexical).isFile()) continue;
      real = realpathSync.native(lexical);
    } catch {
      // A missing path is not an executable dependency yet. verifyFixed()
      // revalidates the descriptor before every spawn, when it may exist.
      continue;
    }
    const entryLabel = `${label}[${index}]`;
    assertOutsideWorkerTrees(lexical, entryLabel, stateDir, roots);
    assertOutsideWorkerTrees(real, entryLabel, stateDir, roots);
  }
}

function validateArgs(value, label) {
  if (!Array.isArray(value)) {
    throw executionError("EXECUTION_CONFIG_INVALID", `${label} must be an array of strings.`);
  }
  if (value.length > MAX_ARGS) {
    throw executionError("EXECUTION_CONFIG_INVALID", `${label} has too many entries.`);
  }
  let totalBytes = 0;
  const args = [];
  for (let index = 0; index < value.length; index += 1) {
    const arg = value[index];
    if (typeof arg !== "string") {
      throw executionError("EXECUTION_CONFIG_INVALID", `${label}[${index}] must be a string.`);
    }
    if (arg.includes("\0")) {
      throw executionError("EXECUTION_CONFIG_INVALID", `${label}[${index}] must not contain NUL.`);
    }
    if (arg.length > MAX_ARG_CHARS) {
      throw executionError("EXECUTION_CONFIG_INVALID", `${label}[${index}] is too long.`);
    }
    totalBytes += Buffer.byteLength(arg, "utf8");
    if (totalBytes > MAX_ARGS_BYTES) {
      throw executionError("EXECUTION_CONFIG_INVALID", `${label} is too large.`);
    }
    args.push(arg);
  }
  return args;
}

function normalizeCommand(id, descriptor, label, trusted) {
  if (typeof id !== "string" || !COMMAND_ID_PATTERN.test(id)) {
    throw executionError("EXECUTION_CONFIG_INVALID", "command ids must be stable safe identifiers.");
  }
  if (!isPlainObject(descriptor)) {
    throw executionError("EXECUTION_CONFIG_INVALID", `${label} must be an object.`);
  }
  if (Object.keys(descriptor).some((key) => !COMMAND_KEYS.includes(key))) {
    throw executionError("EXECUTION_CONFIG_INVALID", `${label} has unknown fields.`);
  }
  if (!Object.hasOwn(descriptor, "file") || !Object.hasOwn(descriptor, "args")) {
    throw executionError("EXECUTION_CONFIG_INVALID", `${label} requires file and args.`);
  }
  const file = canonicalExisting(descriptor.file, `${label}.file`, "file");
  const args = validateArgs(descriptor.args, `${label}.args`);
  if (trusted) {
    assertCommandPathTrusted(file, descriptor.file, `${label}.file`, trusted.stateDir, trusted.roots);
    assertArgumentFilesTrusted(args, `${label}.args`, trusted.stateDir, trusted.roots);
  }
  return { file, args };
}

function normalizeRoots(value) {
  if (!isPlainObject(value)) {
    throw executionError("EXECUTION_CONFIG_INVALID", "roots must be an object.");
  }
  const keys = Object.keys(value);
  if (keys.length === 0) {
    throw executionError("EXECUTION_CONFIG_INVALID", "roots must contain at least one named root.");
  }
  const roots = {};
  for (const key of keys) {
    if (!ROOT_KEY_PATTERN.test(key)) {
      throw executionError("EXECUTION_CONFIG_INVALID", "root names must be stable safe identifiers.");
    }
    roots[key] = canonicalExisting(value[key], `roots.${key}`, "directory");
  }
  const entries = Object.entries(roots);
  for (let left = 0; left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      assertDisjoint(
        entries[left][1],
        `roots.${entries[left][0]}`,
        entries[right][1],
        `roots.${entries[right][0]}`,
      );
    }
  }
  return roots;
}

export function validateConfigDocument(document) {
  if (!isPlainObject(document)) {
    throw executionError("EXECUTION_CONFIG_INVALID", "the configuration must be a JSON object.");
  }
  const keys = Object.keys(document);
  if (CONFIG_KEYS.some((key) => !Object.hasOwn(document, key))) {
    throw executionError(
      "EXECUTION_CONFIG_INVALID",
      "the configuration must contain exactly stateDir, cli, roots, commands, ptc, and judge.",
    );
  }
  if (keys.some((key) => !CONFIG_KEYS.includes(key))) {
    throw executionError("EXECUTION_CONFIG_INVALID", "the configuration has unknown fields.");
  }
  if (typeof document.ptc !== "boolean") {
    throw executionError("EXECUTION_CONFIG_INVALID", "ptc must be a boolean.");
  }
  if (typeof document.judge !== "boolean") {
    throw executionError("EXECUTION_CONFIG_INVALID", "judge must be a boolean.");
  }

  const stateDir = canonicalStateDir(document.stateDir);
  const roots = normalizeRoots(document.roots);
  for (const [name, root] of Object.entries(roots)) {
    assertDisjoint(stateDir, "stateDir", root, `roots.${name}`);
  }

  const cli = canonicalExisting(document.cli, "cli", "file");
  assertCommandPathTrusted(cli, document.cli, "cli", stateDir, roots);
  if (WINDOWS && !cli.toLowerCase().endsWith(".cmd")) {
    throw executionError("EXECUTION_CONFIG_INVALID", "cli must be an absolute .cmd file on Windows.");
  }

  if (!isPlainObject(document.commands) || Object.keys(document.commands).length === 0) {
    throw executionError(
      "EXECUTION_CONFIG_INVALID",
      "commands must contain at least one fixed verification command.",
    );
  }
  const commands = {};
  for (const id of Object.keys(document.commands)) {
    commands[id] = normalizeCommand(
      id,
      document.commands[id],
      `commands.${id}`,
      { stateDir, roots },
    );
  }

  return {
    stateDir,
    cli,
    roots,
    commands,
    ptc: document.ptc,
    judge: document.judge,
  };
}

function validateMarker(stateDir) {
  const markerPath = path.join(stateDir, EXECUTION_STATE_MARKER);
  let info;
  try {
    info = lstatSync(markerPath);
  } catch {
    throw executionError(
      "EXECUTION_STATE_UNOWNED",
      "stateDir is not empty and does not contain the execution state marker.",
    );
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw executionError("EXECUTION_STATE_INVALID", "the execution state marker must be a regular file.");
  }
  if (info.nlink > 1) {
    throw executionError("EXECUTION_STATE_HARDLINK", "the execution state marker must not be a hard link.");
  }
  if (info.size > MAX_MARKER_BYTES) {
    throw executionError("EXECUTION_STATE_INVALID", "the execution state marker is too large.");
  }
  let marker;
  try {
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    throw executionError("EXECUTION_STATE_INVALID", "the execution state marker is not valid JSON.");
  }
  if (!isPlainObject(marker) || marker.schema !== EXECUTION_STATE_SCHEMA) {
    throw executionError("EXECUTION_STATE_INVALID", "the execution state marker has an unknown schema.");
  }
}

function inspectStateEntry(stateDir, name, kind) {
  const full = path.join(stateDir, name);
  let info;
  try {
    info = lstatSync(full);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw executionError("EXECUTION_STATE_INVALID", `the execution state ${name} cannot be inspected.`);
  }
  if (info.isSymbolicLink()) {
    throw executionError("EXECUTION_STATE_SYMLINK", `the execution state ${name} must not be a symbolic link.`);
  }
  if (kind === "directory" && !info.isDirectory()) {
    throw executionError("EXECUTION_STATE_INVALID", `the execution state ${name} must be a directory.`);
  }
  if (kind === "file") {
    if (!info.isFile()) {
      throw executionError("EXECUTION_STATE_INVALID", `the execution state ${name} must be a regular file.`);
    }
    if (info.nlink > 1) {
      throw executionError("EXECUTION_STATE_HARDLINK", `the execution state ${name} must not be a hard link.`);
    }
  }
}

function validateStateTree(stateDir) {
  // Validate the paths the runtime creates first, before spending the bounded
  // walk budget on them. These are the most likely redirect/hardlink targets.
  inspectStateEntry(stateDir, "runs", "directory");
  inspectStateEntry(stateDir, "jobs", "directory");
  inspectStateEntry(stateDir, "ledger.jsonl", "file");

  const pending = [{ dir: stateDir, depth: 0 }];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current.depth > MAX_STATE_WALK_DEPTH) {
      throw executionError("EXECUTION_STATE_INVALID", "the execution state tree is too deep to validate.");
    }
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      throw executionError("EXECUTION_STATE_INVALID", "the execution state tree cannot be read.");
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_STATE_WALK_ENTRIES) {
        throw executionError(
          "EXECUTION_STATE_INVALID",
          "the execution state tree is too large to validate safely.",
        );
      }
      const full = path.join(current.dir, entry.name);
      let info;
      try {
        info = lstatSync(full);
      } catch {
        throw executionError("EXECUTION_STATE_INVALID", "the execution state tree cannot be inspected.");
      }
      if (info.isSymbolicLink()) {
        throw executionError(
          "EXECUTION_STATE_SYMLINK",
          "the execution state tree must not contain symbolic links or junctions.",
        );
      }
      // Windows junctions are reparse points that lstat does not always report
      // as symbolic links; a canonical path that differs from the traversed
      // path proves a link/junction alias.
      if (WINDOWS) {
        let real;
        try {
          real = realpathSync.native(full);
        } catch {
          throw executionError("EXECUTION_STATE_INVALID", "the execution state tree cannot be resolved.");
        }
        if (real.toLowerCase() !== full.toLowerCase()) {
          throw executionError(
            "EXECUTION_STATE_SYMLINK",
            "the execution state tree must not contain symbolic links or junctions.",
          );
        }
      }
      if (info.isDirectory()) {
        pending.push({ dir: full, depth: current.depth + 1 });
      } else if (info.isFile()) {
        if (info.nlink > 1) {
          throw executionError(
            "EXECUTION_STATE_HARDLINK",
            "the execution state tree must not contain hard-linked files.",
          );
        }
      } else {
        throw executionError(
          "EXECUTION_STATE_INVALID",
          "the execution state tree must contain only regular files and directories.",
        );
      }
    }
  }
}

function initializeStateDir(stateDir) {
  let entries;
  try {
    entries = readdirSync(stateDir);
  } catch {
    throw executionError("EXECUTION_STATE_INVALID", "stateDir cannot be read.");
  }

  if (entries.length === 0) {
    const markerPath = path.join(stateDir, EXECUTION_STATE_MARKER);
    const marker = `${JSON.stringify({
      schema: EXECUTION_STATE_SCHEMA,
      createdAt: new Date().toISOString(),
    })}\n`;
    try {
      writeFileSync(markerPath, marker, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error?.code === "EEXIST") {
        validateMarker(stateDir);
        validateStateTree(stateDir);
        return;
      }
      throw executionError("EXECUTION_STATE_UNWRITABLE", "stateDir cannot be initialized.");
    }
    return;
  }

  if (!entries.includes(EXECUTION_STATE_MARKER)) {
    throw executionError(
      "EXECUTION_STATE_UNOWNED",
      "stateDir is not empty and does not contain the execution state marker.",
    );
  }
  validateMarker(stateDir);
  validateStateTree(stateDir);
}

function applyIsolatedEnvironment(config) {
  const runsDir = path.join(config.stateDir, "runs");
  const ledgerPath = path.join(config.stateDir, "ledger.jsonl");

  process.env.DSH_HOME = config.stateDir;
  process.env.DSH_HEADLESS_HOME = config.stateDir;
  process.env.DSH_HEADLESS_RUNS = runsDir;
  process.env.DSH_HEADLESS_JOBS = path.join(config.stateDir, "jobs");
  process.env.DSH_HEADLESS_LEDGER = ledgerPath;
  process.env.DSH_HEADLESS_PROFILE = "headless";
  process.env.DSH_PROFILE = "headless";
  process.env.DSH_HEADLESS_BOOTSTRAP = "0";
  process.env.DSH_CLI = config.cli;
  process.env.DSH_HEADLESS_DESKTOP = "0";

  // A verifier or worker must never inherit a desktop session, an npm/npx
  // bootstrap override, or the private configuration pointer.
  delete process.env.DSH_HEADLESS_FORCE_NPX;
  delete process.env.DSH_DESKTOP_URL;
  delete process.env.DSH_DESKTOP_TOKEN;
  delete process.env.DSH_DESKTOP_SESSION;
}

/**
 * Read and validate an owner execution configuration without mutating the
 * environment or initializing state.
 *
 * This is the pure read shared by the workspace CLI/registry. The same owner
 * config-path checks used by prepareExecution() apply: the config path and its
 * canonical alias must stay outside state and every configured root.
 *
 * @param {string} configPath absolute execution-config JSON path
 * @returns {object} canonical execution configuration
 */
export function readExecutionConfig(configPath) {
  const absolute = assertAbsolutePath(configPath, "configPath");
  const realPath = canonicalExisting(absolute, "configPath", "file");
  let size;
  try {
    size = statSync(realPath).size;
  } catch {
    throw executionError("EXECUTION_CONFIG_INVALID", "the configuration file cannot be inspected.");
  }
  if (size > MAX_CONFIG_BYTES) {
    throw executionError("EXECUTION_CONFIG_INVALID", "the configuration file is too large.");
  }

  let document;
  try {
    document = JSON.parse(readFileSync(realPath, "utf8"));
  } catch {
    throw executionError("EXECUTION_CONFIG_INVALID", "the configuration file is not valid JSON.");
  }

  const config = validateConfigDocument(document);
  assertConfigPathTrusted(realPath, absolute, config.stateDir, config.roots);
  return config;
}

/**
 * Read and validate DSH_EXECUTION_CONFIG, install an isolated environment, and
 * return the canonical configuration.
 *
 * The function is synchronous and is meant to run once at process start before
 * the MCP server is imported.
 */
export function prepareExecution() {
  const configuredPath = process.env[EXECUTION_CONFIG_ENV];
  // Read once and remove immediately. The private JSON path is not a capability
  // that any spawned process should inherit.
  delete process.env[EXECUTION_CONFIG_ENV];

  if (!nonEmptyString(configuredPath)) {
    throw executionError(
      "EXECUTION_CONFIG_MISSING",
      `${EXECUTION_CONFIG_ENV} must point to an absolute private JSON file.`,
    );
  }

  const config = readExecutionConfig(configuredPath);
  initializeStateDir(config.stateDir);
  applyIsolatedEnvironment(config);
  return config;
}

function invalidVerification(summary) {
  return {
    ok: false,
    exitCode: null,
    summary: boundText(summary),
    cleanupConfirmed: true,
  };
}

function safeChildEnvironment(config) {
  const env = {};
  if (WINDOWS) {
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH");
    if (pathKey && nonEmptyString(process.env[pathKey])) env.PATH = process.env[pathKey];
  }
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (key === "Path") continue;
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0 && !Object.hasOwn(env, key)) {
      env[key] = value;
    }
  }

  const stateDir =
    typeof config?.stateDir === "string" && isFullyQualified(config.stateDir)
      ? path.resolve(config.stateDir)
      : null;
  if (stateDir) {
    env.DSH_HOME = stateDir;
    env.DSH_HEADLESS_HOME = stateDir;
    env.DSH_HEADLESS_RUNS = path.join(stateDir, "runs");
    env.DSH_HEADLESS_JOBS = path.join(stateDir, "jobs");
    env.DSH_HEADLESS_LEDGER = path.join(stateDir, "ledger.jsonl");
  }
  env.DSH_HEADLESS_PROFILE = "headless";
  env.DSH_HEADLESS_BOOTSTRAP = "0";
  env.DSH_HEADLESS_DESKTOP = "0";

  if (typeof config?.cli === "string" && isFullyQualified(config.cli)) {
    env.DSH_CLI = path.resolve(config.cli);
  }

  return env;
}

function boundedSink(limit) {
  let bytes = 0;
  return {
    write(chunk) {
      if (bytes >= limit) return;
      const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk : String(chunk);
      const size = typeof text === "string" ? Buffer.byteLength(text, "utf8") : text.length;
      bytes = Math.min(limit, bytes + size);
    },
  };
}

function normalizeVerificationRoots(roots) {
  if (!isPlainObject(roots)) return null;
  const entries = Object.entries(roots);
  if (entries.length === 0) return null;
  const normalized = {};
  for (const [name, root] of entries) {
    if (!ROOT_KEY_PATTERN.test(name) || !nonEmptyString(root)) return null;
    try {
      normalized[name] = canonicalExisting(root, `roots.${name}`, "directory");
    } catch {
      return null;
    }
  }
  return normalized;
}

/**
 * Run the fixed owner-configured verification command.
 *
 * A nonzero exit with confirmed cleanup is a definite failure. A timeout,
 * abort, spawn failure, missing exit code, or unconfirmed cleanup is uncertain
 * and is reported with `exitCode: null` so the supervisor cannot repair from it.
 *
 * @param {{verification?: {command?: string}, cwd?: string, signal?: AbortSignal, timeoutSec?: number}} request
 * @param {{stateDir?: string, cli?: string, roots?: object, commands?: object}} config
 * @returns {Promise<{ok: boolean, exitCode: number|null, summary: string, cleanupConfirmed: boolean}>}
 */
export async function verifyFixed(request, config) {
  if (!isPlainObject(request)) return invalidVerification("Verification request is invalid.");

  const verification = request.verification;
  if (!isPlainObject(verification) || !nonEmptyString(verification.command)) {
    return invalidVerification("Verification command is invalid.");
  }
  const commandId = verification.command;
  if (!COMMAND_ID_PATTERN.test(commandId)) {
    return invalidVerification("Verification command is invalid.");
  }

  if (!isPlainObject(config) || !isPlainObject(config.commands) || !Object.hasOwn(config.commands, commandId)) {
    return invalidVerification("Verification command is not configured.");
  }

  const signal = request.signal;
  if (signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" was cancelled before it started.`,
      cleanupConfirmed: true,
    };
  }

  let stateDir;
  try {
    stateDir = assertAbsolutePath(config.stateDir, "stateDir");
  } catch {
    return invalidVerification("Verification command is not configured safely.");
  }
  const trustedRoots = normalizeVerificationRoots(config.roots);
  if (!trustedRoots) return invalidVerification("Verification command is not configured safely.");

  let descriptor;
  try {
    descriptor = normalizeCommand(
      commandId,
      config.commands[commandId],
      `commands.${commandId}`,
      { stateDir, roots: trustedRoots },
    );
  } catch {
    return invalidVerification("Verification command is not configured safely.");
  }

  let cwd;
  try {
    cwd = canonicalExisting(request.cwd, "cwd", "directory");
  } catch {
    return invalidVerification("Verification working directory is invalid.");
  }

  const roots = Object.values(trustedRoots);
  if (!roots.some((root) => isWithin(root, cwd))) {
    return invalidVerification("Verification working directory is outside the configured roots.");
  }

  let timeoutSec;
  try {
    timeoutSec =
      request.timeoutSec === undefined
        ? DEFAULT_TIMEOUT_SEC
        : assertFinitePositive(request.timeoutSec, "timeoutSec");
  } catch {
    return invalidVerification("Verification timeout is invalid.");
  }

  // Recheck immediately before spawn so an abort cannot be lost while command,
  // root, and working-directory validation performs I/O.
  if (signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" was cancelled before it started.`,
      cleanupConfirmed: true,
    };
  }

  const stdout = boundedSink(MAX_STDOUT_BYTES);
  const stderr = boundedSink(MAX_STDERR_BYTES);
  let child;
  try {
    child = spawn(descriptor.file, descriptor.args, {
      cwd,
      env: safeChildEnvironment(config),
      shell: false,
      windowsHide: true,
      // POSIX lifecycle cleanup kills the process group; Windows uses taskkill /T.
      detached: !WINDOWS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return invalidVerification(`Verification command "${commandId}" could not start.`);
  }

  let lifecycle;
  try {
    lifecycle = createProcessLifecycle(child, {
      signal,
      timeoutMs: Math.max(1, Math.ceil(timeoutSec * 1000)),
      onStdout: (chunk) => stdout.write(chunk),
      onStderr: (chunk) => stderr.write(chunk),
    });
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The child may already be gone.
    }
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" could not be supervised.`,
      cleanupConfirmed: false,
    };
  }

  let snapshot;
  try {
    snapshot = await lifecycle.done;
  } catch {
    try {
      snapshot = lifecycle.snapshot();
    } catch {
      return {
        ok: false,
        exitCode: null,
        summary: `Verification command "${commandId}" could not be supervised.`,
        cleanupConfirmed: false,
      };
    }
  }

  const launched = Number.isInteger(child.pid) && child.pid > 0;
  if (!launched) {
    // No process was created, so there is nothing left to clean up. This is not
    // a definite command failure and must not trigger an automatic repair.
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" could not start.`,
      cleanupConfirmed: true,
    };
  }

  const cleanupConfirmed = snapshot?.cleanupConfirmed === true;
  // After launch, the lifecycle latch owns the terminal classification. A
  // signal that aborts only after the child's exit has already won the latch
  // (for example during drain) must not reclassify a completed exit as
  // cancelled. The raw signal state is only a fallback when no winner exists.
  const terminalWinner = snapshot?.winner ?? null;
  const timedOut = snapshot?.timedOut === true || terminalWinner === "deadline";
  const aborted =
    terminalWinner === "abort" || (terminalWinner === null && signal?.aborted === true);

  if (!cleanupConfirmed) {
    // A failed tree kill must stay unconfirmed, but still try to terminate the
    // direct child so a verifier cannot outlive its supervisor indefinitely.
    try {
      child.kill("SIGKILL");
    } catch {
      // The child may already be gone or may not permit a direct kill.
    }
    const reason = timedOut
      ? "timed out"
      : aborted
        ? "was cancelled"
        : snapshot?.winner === "error" || snapshot?.error
          ? "ended with a process error"
          : "ended";
    return {
      ok: false,
      exitCode: null,
      summary: boundText(
        `Verification command "${commandId}" ${reason}. Process cleanup could not be confirmed.`,
      ),
      cleanupConfirmed: false,
    };
  }

  if (timedOut) {
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" timed out.`,
      cleanupConfirmed: true,
    };
  }

  if (aborted) {
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" was cancelled.`,
      cleanupConfirmed: true,
    };
  }

  if (snapshot?.winner === "error" || snapshot?.error) {
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" ended with a process error.`,
      cleanupConfirmed: true,
    };
  }

  const exitCode = Number.isInteger(snapshot?.exitCode) ? snapshot.exitCode : null;
  if (exitCode === 0) {
    return {
      ok: true,
      exitCode: 0,
      summary: `Verification command "${commandId}" passed.`,
      cleanupConfirmed: true,
    };
  }
  if (exitCode === null) {
    return {
      ok: false,
      exitCode: null,
      summary: `Verification command "${commandId}" ended without an exit code.`,
      cleanupConfirmed: true,
    };
  }

  return {
    ok: false,
    exitCode,
    summary: `Verification command "${commandId}" failed with exit code ${exitCode}.`,
    cleanupConfirmed: true,
  };
}
