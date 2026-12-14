/** Trusted, owner-local workspace registry; the owner base config is never modified. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { validateConfigDocument } from "./execution-config.mjs";

export const WORKSPACE_REGISTRY_SCHEMA = "dsh-headless-mcp/workspace-registry/v1";

const SIDECAR_SUFFIX = ".projects.json";
const LOCK_SUFFIX = ".lock";
const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_PROJECT_BYTES = 1024 * 1024;
const MAX_PROJECTS = 256;
const MAX_PROJECT_COMMANDS = 128;
const MAX_ARGS = 64;
const MAX_ARG_CHARS = 4096;
const MAX_ARGS_BYTES = 16384;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROJECT_KEYS = ["id", "root", "commands", "defaultVerifyId"];
const COMMAND_KEYS = ["file", "args"];
const REGISTRY_KEYS = ["schema", "projects"];
const WINDOWS = process.platform === "win32";

function registryError(code, message) {
  const error = new Error(`dsh-workspace: ${message}`);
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

function isFullyQualified(value) {
  if (!nonEmptyString(value) || value.includes("\0") || !path.isAbsolute(value)) return false;
  if (!WINDOWS) return true;
  const root = path.win32.parse(value).root;
  if (root.length <= 1 || root.startsWith("\\\\.\\")) return false;
  return true;
}

function assertAbsolute(value, label) {
  if (!isFullyQualified(value)) {
    throw registryError("WORKSPACE_REGISTRY_PATH_INVALID", `${label} must be a fully-qualified absolute path.`);
  }
  return path.resolve(value);
}

function canonicalExisting(value, label) {
  const absolute = assertAbsolute(value, label);
  let real;
  try {
    real = realpathSync.native(absolute);
  } catch {
    throw registryError("WORKSPACE_REGISTRY_PATH_MISSING", `${label} does not exist.`);
  }
  let info;
  try {
    info = statSync(real);
  } catch {
    throw registryError("WORKSPACE_REGISTRY_PATH_MISSING", `${label} cannot be inspected.`);
  }
  if (!info.isFile()) {
    throw registryError("WORKSPACE_REGISTRY_PATH_INVALID", `${label} must be a regular file.`);
  }
  return real;
}

function canonicalWorkspaceRoot(value, label) {
  const absolute = assertAbsolute(value, label);
  let info;
  try {
    info = lstatSync(absolute);
  } catch {
    throw registryError("WORKSPACE_REGISTRY_PATH_MISSING", `${label} does not exist.`);
  }
  if (info.isSymbolicLink()) {
    throw registryError("WORKSPACE_REGISTRY_UNSAFE_LINK", `${label} must not be a symbolic link or junction.`);
  }
  if (!info.isDirectory()) {
    throw registryError("WORKSPACE_REGISTRY_PATH_INVALID", `${label} must be a directory.`);
  }
  let real;
  try {
    real = realpathSync.native(absolute);
  } catch {
    throw registryError("WORKSPACE_REGISTRY_PATH_INVALID", `${label} cannot be resolved.`);
  }
  if (WINDOWS && real.toLowerCase() !== absolute.toLowerCase()) {
    throw registryError("WORKSPACE_REGISTRY_UNSAFE_LINK", `${label} must not resolve through a link or junction alias.`);
  }
  return real;
}

function inspectSafeFile(file, label, limit) {
  let info;
  try {
    info = lstatSync(file);
  } catch {
    throw registryError("WORKSPACE_REGISTRY_PATH_MISSING", `${label} does not exist.`);
  }
  if (info.isSymbolicLink()) {
    throw registryError("WORKSPACE_REGISTRY_UNSAFE_LINK", `${label} must not be a symbolic link.`);
  }
  if (!info.isFile()) {
    throw registryError("WORKSPACE_REGISTRY_PATH_INVALID", `${label} must be a regular file.`);
  }
  if (info.nlink > 1) {
    throw registryError("WORKSPACE_REGISTRY_UNSAFE_LINK", `${label} must not be a hard link.`);
  }
  if (info.size > limit) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", `${label} is too large.`);
  }
  return info;
}

function isWithin(parent, candidate) {
  const parentKey = WINDOWS ? parent.toLowerCase() : parent;
  const candidateKey = WINDOWS ? candidate.toLowerCase() : candidate;
  const relative = path.relative(parentKey, candidateKey);
  if (relative === "") return true;
  return !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

function assertOutsideTrees(candidate, label, stateDir, roots) {
  if (isWithin(stateDir, candidate)) {
    throw registryError("WORKSPACE_REGISTRY_UNTRUSTED_PATH", `${label} must not be inside stateDir.`);
  }
  for (const [name, root] of Object.entries(roots)) {
    if (isWithin(root, candidate)) {
      throw registryError("WORKSPACE_REGISTRY_UNTRUSTED_PATH", `${label} must not be inside work root ${JSON.stringify(name)}.`);
    }
  }
}

function sortedRecord(value) {
  const output = {};
  for (const key of Object.keys(value).sort()) output[key] = value[key];
  return output;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    const output = {};
    for (const key of Object.keys(value).sort()) output[key] = canonicalize(value[key]);
    return output;
  }
  return value;
}

function byId(left, right) {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function inspectCommand(descriptor, label) {
  if (!isPlainObject(descriptor)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", `${label} must be an object.`);
  }
  if (Object.keys(descriptor).some((key) => !COMMAND_KEYS.includes(key))) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", `${label} has unknown fields.`);
  }
  if (!Object.hasOwn(descriptor, "file") || !Object.hasOwn(descriptor, "args")) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", `${label} requires file and args.`);
  }
  assertAbsolute(descriptor.file, `${label}.file`);
  const args = descriptor.args;
  if (!Array.isArray(args) || args.length > MAX_ARGS) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.args is invalid.`);
  }
  let totalBytes = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== "string" || arg.length > MAX_ARG_CHARS || arg.includes("\0")) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.args[${index}] is invalid.`);
    }
    totalBytes += Buffer.byteLength(arg, "utf8");
    if (totalBytes > MAX_ARGS_BYTES) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.args is too large.`);
    }
  }
}

function inspectProjects(rawProjects, baseRoots) {
  if (!Array.isArray(rawProjects)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "registry projects must be an array.");
  }
  if (rawProjects.length > MAX_PROJECTS) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the registry has too many projects.");
  }

  const shapes = [];
  const seen = new Set();
  for (let index = 0; index < rawProjects.length; index += 1) {
    const label = `projects[${index}]`;
    const raw = rawProjects[index];
    if (!isPlainObject(raw)) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", `${label} must be a plain object.`);
    }
    if (Object.keys(raw).some((key) => !PROJECT_KEYS.includes(key))) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", `${label} has unknown fields.`);
    }
    for (const key of ["id", "root", "commands"]) {
      if (!Object.hasOwn(raw, key)) {
        throw registryError("WORKSPACE_REGISTRY_INVALID", `${label} requires id, root, and commands.`);
      }
    }

    const id = raw.id;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.id is invalid.`);
    }
    if (seen.has(id)) {
      throw registryError("WORKSPACE_REGISTRY_DUPLICATE", `Project ${JSON.stringify(id)} is duplicated.`);
    }
    if (isPlainObject(baseRoots) && Object.hasOwn(baseRoots, id)) {
      throw registryError("WORKSPACE_REGISTRY_DUPLICATE", `Project ${JSON.stringify(id)} collides with a base root.`);
    }
    assertAbsolute(raw.root, `${label}.root`);

    if (!isPlainObject(raw.commands) || Object.keys(raw.commands).length === 0) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.commands must contain at least one command.`);
    }
    const localIds = Object.keys(raw.commands);
    if (localIds.length > MAX_PROJECT_COMMANDS) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.commands has too many entries.`);
    }
    for (const localId of localIds) {
      if (!ID_PATTERN.test(localId) || !ID_PATTERN.test(`${id}.${localId}`)) {
        throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.commands has an invalid command id.`);
      }
      inspectCommand(raw.commands[localId], `${label}.commands.${localId}`);
    }

    let defaultVerifyId;
    if (Object.hasOwn(raw, "defaultVerifyId")) {
      defaultVerifyId = raw.defaultVerifyId;
      if (typeof defaultVerifyId !== "string" || !Object.hasOwn(raw.commands, defaultVerifyId)) {
        throw registryError("WORKSPACE_REGISTRY_INVALID", `${label}.defaultVerifyId must name one of the project's commands.`);
      }
    } else {
      defaultVerifyId = localIds[0];
    }

    seen.add(id);
    shapes.push({ id, raw, localIds, defaultVerifyId, label });
  }
  return shapes;
}

function buildRegistry(configPath, baseConfig, rawProjects) {
  if (!isPlainObject(baseConfig)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "a prepared base config is required.");
  }
  const configAbsolute = assertAbsolute(configPath, "configPath");
  const configReal = canonicalExisting(configAbsolute, "configPath");
  const sidecar = registryPathFor(configAbsolute);
  const shapes = inspectProjects(rawProjects, baseConfig.roots);
  const roots = { ...baseConfig.roots };
  const commands = { ...baseConfig.commands };
  const projectOutputs = [];

  for (const project of shapes) {
    roots[project.id] = canonicalWorkspaceRoot(project.raw.root, `${project.label}.root`);
    const checks = {};
    for (const localId of project.localIds) {
      const globalId = `${project.id}.${localId}`;
      if (Object.hasOwn(commands, globalId)) {
        throw registryError("WORKSPACE_REGISTRY_DUPLICATE", `Command ${JSON.stringify(globalId)} collides with an existing command.`);
      }
      commands[globalId] = project.raw.commands[localId];
      checks[localId] = globalId;
    }
    projectOutputs.push({
      id: project.id,
      root: roots[project.id],
      defaultVerifyId: project.defaultVerifyId,
      checks: sortedRecord(checks),
    });
  }

  const config = validateConfigDocument({
    stateDir: baseConfig.stateDir,
    cli: baseConfig.cli,
    roots,
    commands,
    ptc: baseConfig.ptc,
    judge: baseConfig.judge,
  });

  assertOutsideTrees(configAbsolute, "configPath", config.stateDir, config.roots);
  assertOutsideTrees(configReal, "configPath", config.stateDir, config.roots);
  assertOutsideTrees(sidecar, "the workspace registry", config.stateDir, config.roots);
  try {
    assertOutsideTrees(
      realpathSync.native(sidecar),
      "the workspace registry",
      config.stateDir,
      config.roots,
    );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const baseCommandIds = Object.keys(baseConfig.commands);
  const baseChecks = {};
  for (const id of baseCommandIds) baseChecks[id] = id;
  const baseProjects = Object.entries(baseConfig.roots)
    .map(([id]) => ({
      id,
      root: config.roots[id],
      defaultVerifyId: baseCommandIds[0],
      checks: sortedRecord(baseChecks),
    }))
    .sort(byId);

  for (const project of projectOutputs) project.root = config.roots[project.id];
  const projects = [...baseProjects, ...projectOutputs.sort(byId)];
  const outputConfig = {
    stateDir: config.stateDir,
    cli: config.cli,
    roots: sortedRecord(config.roots),
    commands: sortedRecord(config.commands),
    ptc: config.ptc,
    judge: config.judge,
  };
  const revision = createHash("sha256")
    .update(
      JSON.stringify(
        canonicalize({
          schema: WORKSPACE_REGISTRY_SCHEMA,
          stateDir: outputConfig.stateDir,
          cli: outputConfig.cli,
          roots: outputConfig.roots,
          commands: outputConfig.commands,
          ptc: outputConfig.ptc,
          judge: outputConfig.judge,
          projects: [...projects].sort(byId),
        }),
      ),
      "utf8",
    )
    .digest("hex");

  return { config: outputConfig, projects, revision };
}

export function registryPathFor(configPath) {
  return `${assertAbsolute(configPath, "configPath")}${SIDECAR_SUFFIX}`;
}

export function readRegistryDocument(configPath) {
  const sidecar = registryPathFor(configPath);
  let info;
  try {
    info = lstatSync(sidecar);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { schema: WORKSPACE_REGISTRY_SCHEMA, projects: [] };
    }
    throw registryError("WORKSPACE_REGISTRY_PATH_MISSING", "the workspace registry cannot be read.");
  }
  if (info.isSymbolicLink()) {
    throw registryError("WORKSPACE_REGISTRY_UNSAFE_LINK", "the workspace registry must not be a symbolic link.");
  }
  if (!info.isFile()) {
    throw registryError("WORKSPACE_REGISTRY_PATH_INVALID", "the workspace registry must be a regular file.");
  }
  if (info.nlink > 1) {
    throw registryError("WORKSPACE_REGISTRY_UNSAFE_LINK", "the workspace registry must not be a hard link.");
  }
  if (info.size > MAX_REGISTRY_BYTES) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the workspace registry is too large.");
  }

  let text;
  try {
    text = readFileSync(sidecar, "utf8");
  } catch {
    throw registryError("WORKSPACE_REGISTRY_PATH_MISSING", "the workspace registry cannot be read.");
  }
  if (text.trim() === "") {
    return { schema: WORKSPACE_REGISTRY_SCHEMA, projects: [] };
  }

  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the workspace registry is not valid JSON.");
  }
  if (Array.isArray(document)) {
    if (document.length > MAX_PROJECTS) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", "the registry has too many projects.");
    }
    return { schema: WORKSPACE_REGISTRY_SCHEMA, projects: document };
  }
  if (!isPlainObject(document)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the workspace registry must be an object.");
  }
  if (Object.keys(document).some((key) => !REGISTRY_KEYS.includes(key))) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the workspace registry has unknown fields.");
  }
  if (document.schema !== undefined && document.schema !== WORKSPACE_REGISTRY_SCHEMA) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the workspace registry schema is not supported.");
  }
  const projects = document.projects === undefined ? [] : document.projects;
  if (!Array.isArray(projects)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "registry projects must be an array.");
  }
  if (projects.length > MAX_PROJECTS) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the registry has too many projects.");
  }
  return { schema: WORKSPACE_REGISTRY_SCHEMA, projects };
}

export function readProjectFile(projectPath) {
  const absolute = assertAbsolute(projectPath, "project path");
  inspectSafeFile(absolute, "project file", MAX_PROJECT_BYTES);
  let text;
  try {
    text = readFileSync(absolute, "utf8");
  } catch {
    throw registryError("WORKSPACE_REGISTRY_PATH_MISSING", "project file cannot be read.");
  }
  let project;
  try {
    project = JSON.parse(text);
  } catch {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "project file is not valid JSON.");
  }
  if (!isPlainObject(project)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "project file must contain one plain object.");
  }
  return project;
}

export function writeRegistryDocument(configPath, projects) {
  if (!Array.isArray(projects)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "registry projects must be an array.");
  }
  const sidecar = registryPathFor(configPath);
  const text = `${JSON.stringify({ schema: WORKSPACE_REGISTRY_SCHEMA, projects }, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_REGISTRY_BYTES) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "the workspace registry is too large.");
  }
  const temporary = `${sidecar}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, sidecar);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Best-effort cleanup of our own temporary file.
    }
    if (error?.code?.startsWith?.("WORKSPACE_REGISTRY_")) throw error;
    throw registryError("WORKSPACE_REGISTRY_WRITE_FAILED", "the workspace registry cannot be written.");
  }
  return sidecar;
}

function acquireRegistryLock(sidecar) {
  const lockPath = `${sidecar}${LOCK_SUFFIX}`;
  let descriptor;
  try {
    descriptor = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw registryError(
        "WORKSPACE_REGISTRY_LOCKED",
        "another writer is updating the workspace registry.",
      );
    }
    throw registryError("WORKSPACE_REGISTRY_WRITE_FAILED", "the workspace registry lock cannot be created.");
  }

  try {
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  } catch {
    try {
      closeSync(descriptor);
    } catch {
      // The descriptor may already be closed.
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // Best-effort cleanup of our own lock file.
    }
    throw registryError("WORKSPACE_REGISTRY_WRITE_FAILED", "the workspace registry lock cannot be written.");
  }

  return () => {
    try {
      closeSync(descriptor);
    } catch {
      // The descriptor may already be closed.
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // The lock may already be gone.
    }
  };
}

function updateProjects(configPath, baseConfig, update) {
  // Corrupt files fail closed; structure/duplicates are checked under the lock
  // without requiring old directories, then only fully validated NEXT is written.
  readRegistryDocument(configPath);
  const baseRoots = isPlainObject(baseConfig) ? baseConfig.roots : undefined;
  const release = acquireRegistryLock(registryPathFor(configPath));
  try {
    const current = readRegistryDocument(configPath);
    inspectProjects(current.projects, baseRoots);
    const next = update(current.projects).slice().sort(byId);
    const loaded = buildRegistry(configPath, baseConfig, next);
    writeRegistryDocument(configPath, next);
    return loaded;
  } finally {
    release();
  }
}

export function putProject(configPath, baseConfig, project) {
  if (!isPlainObject(project)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "project must be a plain object.");
  }
  const id = project.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "project.id is invalid.");
  }
  return updateProjects(configPath, baseConfig, (projects) => {
    const next = projects.filter((entry) => !(isPlainObject(entry) && entry.id === id));
    next.push(project);
    return next;
  });
}

export function removeProjects(configPath, baseConfig, ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw registryError("WORKSPACE_REGISTRY_INVALID", "project ids are invalid.");
  }
  const wanted = new Set();
  for (const id of ids) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      throw registryError("WORKSPACE_REGISTRY_INVALID", "project id is invalid.");
    }
    if (wanted.has(id)) {
      throw registryError("WORKSPACE_REGISTRY_DUPLICATE", `Project ${JSON.stringify(id)} is duplicated.`);
    }
    wanted.add(id);
  }
  return updateProjects(configPath, baseConfig, (projects) => {
    const present = new Set(projects.map((entry) => entry.id));
    const missing = ids.find((id) => !present.has(id));
    if (missing !== undefined) {
      throw registryError("WORKSPACE_REGISTRY_UNKNOWN_PROJECT", `Project ${JSON.stringify(missing)} is not registered.`);
    }
    return projects.filter((entry) => !wanted.has(entry.id));
  });
}

export function removeProject(configPath, baseConfig, id) {
  return removeProjects(configPath, baseConfig, [id]);
}

export function loadRegistry(configPath, baseConfig) {
  const document = readRegistryDocument(configPath);
  return buildRegistry(configPath, baseConfig, document.projects);
}
