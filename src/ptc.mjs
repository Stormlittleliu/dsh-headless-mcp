import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

/**
 * Stage 2B programmatic tool composition (PTC).
 *
 * `runProgram()` executes a small, declarative list of read/search/command
 * operations against one canonical root. It is an internal module: it does not
 * import DSH, does not open a shell, and does not expose a raw script surface.
 */

export const PTC_LIMITS = Object.freeze({
  maxOperations: 16,
  maxReadBytes: 64 * 1024,
  maxSearchBytes: 64 * 1024,
  maxSearchMatches: 100,
  maxSearchFiles: 200,
  maxSearchEntries: 2048,
  maxSearchPaths: 32,
  maxSearchFileBytes: 1024 * 1024,
  maxSearchTotalFileBytes: 8 * 1024 * 1024,
  maxSearchDepth: 32,
  maxCommandOutputBytes: 32 * 1024,
  maxCommandArgs: 32,
  maxCommandArgBytes: 4096,
  maxCommandArgvBytes: 8192,
  maxTotalOutputBytes: 256 * 1024,
  maxSnippetChars: 500,
});

const DEFAULT_SEARCH_MATCHES = 50;
const DEFAULT_SEARCH_BYTES = 16 * 1024;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ptcError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function abortError(reason) {
  const error = new Error("The program was aborted.");
  error.name = "AbortError";
  error.code = "PTC_ABORTED";
  if (reason !== undefined) error.cause = reason;
  return error;
}

function checkAbort(signal) {
  if (signal?.aborted) throw abortError(signal.reason);
}

function isFullyQualifiedPath(value) {
  if (process.platform === "win32") {
    if (/^\\\\\.\\/.test(value)) return false; // \\.\ device namespace
    if (/^[A-Za-z]:[\\/]/.test(value)) return true;
    if (/^\\\\\?\\[A-Za-z]:[\\/]/i.test(value)) return true;
    if (/^\\\\\?\\UNC\\[^\\/]+[\\/][^\\/]+/i.test(value)) return true;
    if (/^[\\/]{2}[^\\/?]+[\\/][^\\/]+/.test(value)) return true;
    return false;
  }
  return path.isAbsolute(value);
}

function stripExtendedPrefix(value) {
  if (process.platform !== "win32") return value;
  let output = value.replace(/^\\\\\?\\UNC\\/i, "\\\\");
  output = output.replace(/^\\\\\?\\/, "");
  return output;
}

function canonicalKey(value) {
  if (process.platform === "win32") {
    let output = stripExtendedPrefix(value);
    output = path.win32.normalize(output).replace(/\//g, "\\");
    output = output.replace(/\\+$/, "");
    return output.toLowerCase();
  }
  return path.normalize(value).replace(/\/+$/, "");
}

function isInside(root, target) {
  const rootKey = canonicalKey(root);
  const targetKey = canonicalKey(target);
  if (rootKey === "") return targetKey === "" || targetKey.startsWith(path.sep);
  return targetKey === rootKey || targetKey.startsWith(`${rootKey}${path.sep}`);
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function relativeDisplay(root, target) {
  return toPosix(path.relative(root, target));
}

function canonicalRoot(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw ptcError("PTC_INVALID_ROOT", "root must be a non-empty absolute path");
  }
  if (raw.includes("\0")) throw ptcError("PTC_INVALID_ROOT", "root must not contain NUL bytes");
  if (!isFullyQualifiedPath(raw)) {
    throw ptcError("PTC_INVALID_ROOT", `root must be a fully-qualified absolute path, got ${JSON.stringify(raw)}`);
  }
  const absolute = path.resolve(raw);
  let resolved;
  try {
    resolved = realpathSync.native(absolute);
  } catch (error) {
    throw ptcError(
      "PTC_INVALID_ROOT",
      `root does not exist or is not accessible: ${raw} (${error.code || error.message})`,
    );
  }
  let stats;
  try {
    stats = statSync(resolved);
  } catch (error) {
    throw ptcError("PTC_INVALID_ROOT", `root is not accessible: ${raw} (${error.code || error.message})`);
  }
  if (!stats.isDirectory()) throw ptcError("PTC_INVALID_ROOT", `root must be a directory: ${raw}`);
  return { canonical: resolved, lexical: absolute, stats };
}

/**
 * Resolve an operation path lexically inside the root, then verify the real
 * target (symlinks, junctions, short names, case aliases) still lies inside it.
 *
 * `root` is the canonical real path; `inputRoot` is the caller's supplied root
 * before realpath resolution. Absolute paths are accepted when they are
 * lexically inside either spelling: CI temp roots can be short names on
 * Windows (RUNNER~1) or /var aliases on macOS. A suffix found under the input
 * root is translated onto the canonical root before the real target is
 * checked. The lexical gate runs first, so an outside alias that merely points
 * back into the canonical root is still rejected.
 */
function resolveInside(root, inputRoot, requested, label, { kind = "any" } = {}) {
  if (typeof requested !== "string" || !requested.trim()) {
    throw ptcError("PTC_INVALID_PATH", `${label} must be a non-empty string`);
  }
  if (requested.includes("\0")) throw ptcError("PTC_INVALID_PATH", `${label} must not contain NUL bytes`);

  const platformAbsolute = path.isAbsolute(requested);
  if (process.platform === "win32") {
    if (/^[A-Za-z]:(?![\\/])/.test(requested)) {
      throw ptcError(
        "PTC_INVALID_PATH",
        `${label} must be a fully-qualified Windows path, not drive-relative: ${JSON.stringify(requested)}`,
      );
    }
    if (platformAbsolute && !isFullyQualifiedPath(requested)) {
      throw ptcError(
        "PTC_INVALID_PATH",
        `${label} must be fully qualified (drive or UNC), got ${JSON.stringify(requested)}`,
      );
    }
  }
  const absolute = platformAbsolute ? path.resolve(requested) : path.resolve(root, requested);
  let lexical;
  if (platformAbsolute) {
    const insideInput = isInside(inputRoot, absolute);
    const insideCanonical = isInside(root, absolute);
    if (!insideInput && !insideCanonical) {
      throw ptcError("PTC_PATH_ESCAPE", `${label} escapes the declared root: ${JSON.stringify(requested)}`);
    }
    if (insideCanonical) {
      lexical = absolute;
    } else {
      const suffix = path.relative(inputRoot, absolute);
      lexical = suffix ? path.join(root, suffix) : root;
    }
  } else {
    if (!isInside(root, absolute)) {
      throw ptcError("PTC_PATH_ESCAPE", `${label} escapes the declared root: ${JSON.stringify(requested)}`);
    }
    lexical = absolute;
  }

  let canonical;
  try {
    canonical = realpathSync.native(lexical);
  } catch (error) {
    throw ptcError(
      "PTC_PATH_MISSING",
      `${label} does not exist or is not accessible: ${JSON.stringify(requested)} (${error.code || error.message})`,
    );
  }
  if (!isInside(root, canonical)) {
    throw ptcError(
      "PTC_PATH_ESCAPE",
      `${label} resolves outside the declared root: ${JSON.stringify(requested)} -> ${JSON.stringify(canonical)}`,
    );
  }

  let stats;
  try {
    stats = statSync(canonical);
  } catch (error) {
    throw ptcError("PTC_PATH_MISSING", `${label} is not accessible: ${JSON.stringify(requested)} (${error.code || error.message})`);
  }
  if (kind === "file" && !stats.isFile()) {
    throw ptcError("PTC_INVALID_PATH", `${label} must be a regular file: ${JSON.stringify(requested)}`);
  }
  if (!stats.isFile() && !stats.isDirectory()) {
    throw ptcError("PTC_INVALID_PATH", `${label} must be a regular file or directory: ${JSON.stringify(requested)}`);
  }
  return { requested, absolute: lexical, canonical, stats };
}

function positiveLimit(value, fallback, maximum, label) {
  if (value === undefined || value === null) return Math.min(fallback, maximum);
  if (!Number.isInteger(value) || value < 1) {
    throw ptcError("PTC_INVALID_LIMIT", `${label} must be a positive integer`);
  }
  return Math.min(value, maximum);
}

function normalizeKind(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw ptcError("PTC_INVALID_OPERATION", "every operation needs op/type/kind/action");
  }
  const compact = value.trim().toLowerCase().replace(/[-_\s]/g, "");
  if (compact === "read" || compact === "readfile") return "read";
  if (compact === "search" || compact === "grep" || compact === "find") return "search";
  if (compact === "command" || compact === "run" || compact === "exec" || compact === "execute" || compact === "runcommand") {
    return "command";
  }
  if (compact === "shell" || compact === "script" || compact === "eval" || compact === "code") {
    throw ptcError(
      "PTC_RAW_SURFACE",
      "raw script/shell operations are not supported; declare an allowlisted command name instead",
    );
  }
  throw ptcError("PTC_INVALID_OPERATION", `unsupported operation kind: ${JSON.stringify(value)}`);
}

function validateArgvValue(value, label) {
  if (typeof value !== "string") throw ptcError("PTC_INVALID_COMMAND", `${label} must be a string`);
  if (value.includes("\0")) throw ptcError("PTC_INVALID_COMMAND", `${label} must not contain NUL bytes`);
  if (value.includes("\r") || value.includes("\n")) {
    throw ptcError("PTC_INVALID_COMMAND", `${label} must not contain line breaks`);
  }
  if (Buffer.byteLength(value, "utf8") > PTC_LIMITS.maxCommandArgBytes) {
    throw ptcError("PTC_INVALID_COMMAND", `${label} exceeds ${PTC_LIMITS.maxCommandArgBytes} bytes`);
  }
  return value;
}

function validateArgv(argv, label) {
  if (argv.length > PTC_LIMITS.maxCommandArgs) {
    throw ptcError("PTC_INVALID_COMMAND", `${label} has more than ${PTC_LIMITS.maxCommandArgs} arguments`);
  }
  let total = 0;
  argv.forEach((value, index) => {
    validateArgvValue(value, `${label}[${index}]`);
    total += Buffer.byteLength(value, "utf8");
  });
  if (total > PTC_LIMITS.maxCommandArgvBytes) {
    throw ptcError("PTC_INVALID_COMMAND", `${label} exceeds ${PTC_LIMITS.maxCommandArgvBytes} argv bytes`);
  }
  return argv;
}

function commandDescriptor(name, value) {
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw ptcError("PTC_INVALID_ALLOWLIST", `invalid allowed command name: ${JSON.stringify(name)}`);
  }
  let command = name;
  let argv = [];
  let allowArgs = true;

  if (value === undefined || value === true) {
    // Bare allowlist entry: the callback resolves the native command itself.
  } else if (typeof value === "string") {
    command = value;
  } else if (Array.isArray(value)) {
    argv = value;
  } else if (isPlainObject(value)) {
    if (value.script !== undefined || value.shell !== undefined) {
      throw ptcError("PTC_RAW_SURFACE", `allowedCommands.${name} must not declare a script or shell`);
    }
    command = value.command ?? value.path ?? value.executable ?? value.file ?? name;
    argv = value.argv ?? value.args ?? value.prefixArgs ?? value.fixedArgs ?? [];
    allowArgs = value.allowArgs ?? value.allowExtraArgs ?? value.fixed !== true;
  } else {
    throw ptcError(
      "PTC_INVALID_ALLOWLIST",
      `allowedCommands.${name} must be a string, string array, or descriptor object`,
    );
  }

  if (typeof command !== "string" || !command.trim()) {
    throw ptcError("PTC_INVALID_ALLOWLIST", `allowedCommands.${name} command must be a non-empty string`);
  }
  if (command.includes("\0") || command.includes("\r") || command.includes("\n")) {
    throw ptcError("PTC_INVALID_ALLOWLIST", `allowedCommands.${name} command contains invalid characters`);
  }
  if (!Array.isArray(argv)) {
    throw ptcError("PTC_INVALID_ALLOWLIST", `allowedCommands.${name} argv must be an array of strings`);
  }
  validateArgv(argv, `allowedCommands.${name}.argv`);
  if (typeof allowArgs !== "boolean") {
    throw ptcError("PTC_INVALID_ALLOWLIST", `allowedCommands.${name}.allowArgs must be a boolean`);
  }
  return { name, command, argv: [...argv], allowArgs };
}

/** Normalize array/Set/Map/object allowlists into a name -> descriptor Map. */
function normalizeAllowedCommands(input) {
  const commands = new Map();
  if (input === undefined || input === null) return commands;

  const add = (name, value) => {
    if (commands.has(name)) throw ptcError("PTC_INVALID_ALLOWLIST", `duplicate allowed command name: ${name}`);
    commands.set(name, commandDescriptor(name, value));
  };

  if (Array.isArray(input)) {
    for (const name of input) add(name, undefined);
  } else if (input instanceof Set) {
    for (const name of input) add(name, undefined);
  } else if (input instanceof Map) {
    for (const [name, value] of input) add(name, value);
  } else if (isPlainObject(input)) {
    for (const [name, value] of Object.entries(input)) add(name, value);
  } else {
    throw ptcError("PTC_INVALID_ALLOWLIST", "allowedCommands must be an array, Set, Map, or object");
  }
  return commands;
}

function normalizeOperation(raw, index, { allowedCommands, runCommand }) {
  if (!isPlainObject(raw)) throw ptcError("PTC_INVALID_OPERATION", `operations[${index}] must be an object`);
  if (raw.script !== undefined || raw.shell !== undefined || raw.code !== undefined) {
    throw ptcError(
      "PTC_RAW_SURFACE",
      `operations[${index}] declares a raw script/shell field; only read, search, and allowlisted commands are supported`,
    );
  }
  const kind = normalizeKind(raw.op ?? raw.type ?? raw.kind ?? raw.action);

  if (kind === "read") {
    const requested = raw.path ?? raw.file ?? raw.target ?? raw.filename;
    if (typeof requested !== "string" || !requested.trim()) {
      throw ptcError("PTC_INVALID_OPERATION", `operations[${index}].path must be a non-empty string`);
    }
    return {
      index,
      kind,
      requested,
      maxBytes: positiveLimit(raw.maxBytes, PTC_LIMITS.maxReadBytes, PTC_LIMITS.maxReadBytes, `operations[${index}].maxBytes`),
    };
  }

  if (kind === "search") {
    const requestedRaw = raw.paths ?? raw.files ?? raw.file ?? raw.path ?? raw.target ?? raw.dir ?? raw.root;
    const requested = Array.isArray(requestedRaw) ? requestedRaw : [requestedRaw];
    if (requested.length === 0 || requested.some((value) => typeof value !== "string" || !value.trim())) {
      throw ptcError("PTC_INVALID_OPERATION", `operations[${index}] needs one or more explicit paths`);
    }
    if (requested.length > PTC_LIMITS.maxSearchPaths) {
      throw ptcError(
        "PTC_INVALID_OPERATION",
        `operations[${index}] exceeds ${PTC_LIMITS.maxSearchPaths} search paths`,
      );
    }
    const query = raw.query ?? raw.pattern ?? raw.needle ?? raw.text;
    if (typeof query !== "string" || !query.length) {
      throw ptcError("PTC_INVALID_OPERATION", `operations[${index}].query must be a non-empty string`);
    }
    if (query.length > 1024) {
      throw ptcError("PTC_INVALID_OPERATION", `operations[${index}].query is too long`);
    }
    const caseSensitive = raw.caseSensitive ?? (raw.ignoreCase === true ? false : true);
    if (typeof caseSensitive !== "boolean") {
      throw ptcError("PTC_INVALID_OPERATION", `operations[${index}].caseSensitive must be a boolean`);
    }
    return {
      index,
      kind,
      requested,
      query,
      caseSensitive,
      maxMatches: positiveLimit(
        raw.maxMatches,
        DEFAULT_SEARCH_MATCHES,
        PTC_LIMITS.maxSearchMatches,
        `operations[${index}].maxMatches`,
      ),
      maxBytes: positiveLimit(
        raw.maxBytes,
        DEFAULT_SEARCH_BYTES,
        PTC_LIMITS.maxSearchBytes,
        `operations[${index}].maxBytes`,
      ),
    };
  }

  // Command operation. It can only name an entry in the caller-provided
  // allowlist; there is no field that accepts a shell command string.
  const name = raw.name ?? raw.command ?? raw.cmd;
  if (typeof name !== "string" || !name.trim()) {
    throw ptcError("PTC_INVALID_OPERATION", `operations[${index}] needs an allowlisted command name`);
  }
  if (!allowedCommands.has(name)) {
    throw ptcError(
      "PTC_COMMAND_DENIED",
      `operations[${index}].command ${JSON.stringify(name)} is not in the caller-provided allowlist`,
    );
  }
  if (typeof runCommand !== "function") {
    throw ptcError("PTC_COMMAND_DENIED", "command operations require a runCommand callback");
  }
  const rawArgs = raw.args ?? raw.argv ?? [];
  if (!Array.isArray(rawArgs)) {
    throw ptcError("PTC_INVALID_COMMAND", `operations[${index}].args must be an array of strings`);
  }
  validateArgv(rawArgs, `operations[${index}].args`);
  const descriptor = allowedCommands.get(name);
  if (!descriptor.allowArgs && rawArgs.length > 0) {
    throw ptcError(
      "PTC_COMMAND_DENIED",
      `operations[${index}] may not add argv to fixed command ${JSON.stringify(name)}`,
    );
  }
  const fullArgv = validateArgv(
    [...descriptor.argv, ...rawArgs],
    `operations[${index}] resolved argv`,
  );
  return {
    index,
    kind,
    name,
    descriptor,
    args: [...rawArgs],
    argv: fullArgv,
    maxBytes: positiveLimit(
      raw.maxBytes,
      PTC_LIMITS.maxCommandOutputBytes,
      PTC_LIMITS.maxCommandOutputBytes,
      `operations[${index}].maxBytes`,
    ),
  };
}

function preflightOperation(operation, { root, inputRoot }) {
  if (operation.kind === "read") {
    operation.resolved = resolveInside(root, inputRoot, operation.requested, `operations[${operation.index}].path`, {
      kind: "file",
    });
    return operation;
  }
  if (operation.kind === "search") {
    operation.resolved = operation.requested.map((requested, pathIndex) =>
      resolveInside(root, inputRoot, requested, `operations[${operation.index}].paths[${pathIndex}]`),
    );
    return operation;
  }
  return operation;
}

function takeUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, "utf8");
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (buffer.length <= limit) return { text, bytes: buffer.length, truncated: false };

  // Never cut through a UTF-8 code point. A naive `subarray().toString()`
  // turns the dangling prefix into U+FFFD, which can serialize to more bytes
  // than the caller's budget and corrupts the returned text.
  let end = limit;
  while (end > 0 && end < buffer.length && (buffer[end] & 0xc0) === 0x80) end -= 1;
  const clipped = buffer.subarray(0, end).toString("utf8");
  return { text: clipped, bytes: end, truncated: true };
}

/** Decode a byte slice whose tail may fall inside a multi-byte code point. */
function decodeUtf8Prefix(buffer) {
  let start = buffer.length;
  while (start > 0 && (buffer[start - 1] & 0xc0) === 0x80) start -= 1;
  if (start === 0) return buffer.toString("utf8");

  const lead = buffer[start - 1];
  let width = 0;
  if ((lead & 0x80) === 0) width = 1;
  else if ((lead & 0xe0) === 0xc0) width = 2;
  else if ((lead & 0xf0) === 0xe0) width = 3;
  else if ((lead & 0xf8) === 0xf0) width = 4;

  const end = width > 0 && buffer.length - (start - 1) < width ? start - 1 : buffer.length;
  return buffer.subarray(0, end).toString("utf8");
}

function verifyRoot(root, expectedStats) {
  let rootNow;
  try {
    rootNow = realpathSync.native(root);
  } catch (error) {
    throw ptcError(
      "PTC_PATH_CHANGED",
      `declared root is no longer accessible: ${error.code || error.message}`,
    );
  }
  if (canonicalKey(rootNow) !== canonicalKey(root)) {
    throw ptcError("PTC_PATH_CHANGED", `declared root changed: ${root} -> ${rootNow}`);
  }

  let stats;
  try {
    stats = statSync(rootNow);
  } catch (error) {
    throw ptcError(
      "PTC_PATH_CHANGED",
      `declared root is no longer accessible: ${error.code || error.message}`,
    );
  }
  if (!stats.isDirectory()) {
    throw ptcError("PTC_PATH_CHANGED", `declared root is no longer a directory: ${root}`);
  }
  if (expectedStats && (stats.dev !== expectedStats.dev || stats.ino !== expectedStats.ino)) {
    throw ptcError("PTC_PATH_CHANGED", `declared root identity changed: ${root}`);
  }
  return rootNow;
}

function readSlice(file, limit, { root, rootStats, expectedStats } = {}) {
  if (typeof root !== "string" || !root) {
    throw ptcError("PTC_INVALID_ROOT", "read root must be a non-empty canonical path");
  }

  // Re-resolve both sides of the containment relationship immediately before
  // opening. A command operation may have swapped the preflighted target (or
  // one of its ancestors) while the program was running.
  const rootNow = verifyRoot(root, rootStats);

  let fresh;
  try {
    fresh = realpathSync.native(file);
  } catch (error) {
    throw ptcError("PTC_PATH_MISSING", `path is no longer accessible: ${error.code || error.message}`);
  }
  if (!isInside(rootNow, fresh)) {
    throw ptcError(
      "PTC_PATH_ESCAPE",
      `path now resolves outside the declared root: ${file} -> ${fresh}`,
    );
  }

  let before;
  try {
    before = lstatSync(file);
  } catch (error) {
    throw ptcError("PTC_PATH_MISSING", `path is no longer accessible: ${error.code || error.message}`);
  }
  if (!before.isFile()) {
    throw ptcError("PTC_PATH_CHANGED", `path is no longer a regular file: ${file}`);
  }
  if (expectedStats && (before.dev !== expectedStats.dev || before.ino !== expectedStats.ino)) {
    throw ptcError("PTC_PATH_CHANGED", `path identity changed after preflight: ${file}`);
  }

  let fd;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw ptcError("PTC_PATH_CHANGED", `path became a link before read: ${file}`);
    }
    throw ptcError("PTC_PATH_MISSING", `path is no longer accessible: ${error.code || error.message}`);
  }

  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw ptcError("PTC_PATH_CHANGED", `opened path is no longer a regular file: ${file}`);
    }
    if (stats.dev !== before.dev || stats.ino !== before.ino) {
      throw ptcError("PTC_PATH_CHANGED", `path identity changed while opening: ${file}`);
    }
    if (expectedStats && (stats.dev !== expectedStats.dev || stats.ino !== expectedStats.ino)) {
      throw ptcError("PTC_PATH_CHANGED", `path identity changed after preflight: ${file}`);
    }

    let after;
    try {
      after = realpathSync.native(file);
    } catch (error) {
      throw ptcError("PTC_PATH_CHANGED", `path changed after open: ${error.code || error.message}`);
    }
    if (!isInside(rootNow, after)) {
      throw ptcError(
        "PTC_PATH_ESCAPE",
        `path now resolves outside the declared root: ${file} -> ${after}`,
      );
    }
    if (canonicalKey(after) !== canonicalKey(fresh)) {
      throw ptcError("PTC_PATH_CHANGED", `path target changed while opening: ${file}`);
    }

    verifyRoot(root, rootStats);

    const wanted = Math.min(stats.size, Math.max(0, Math.floor(limit)));
    const buffer = Buffer.alloc(wanted);
    let offset = 0;
    while (offset < wanted) {
      const read = readSync(fd, buffer, offset, wanted - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { buffer: buffer.subarray(0, offset), fileBytes: stats.size, readBytes: offset };
  } finally {
    closeSync(fd);
  }
}

function executeRead(operation, { root, rootStats, budget, signal }) {
  checkAbort(signal);
  const { buffer, fileBytes, readBytes } = readSlice(
    operation.resolved.canonical,
    operation.maxBytes,
    { root, rootStats, expectedStats: operation.resolved.stats },
  );
  const rawText = decodeUtf8Prefix(buffer);
  const allowed = Math.min(operation.maxBytes, budget.remaining);
  const bounded = takeUtf8(rawText, allowed);
  budget.remaining -= bounded.bytes;
  const truncated = fileBytes > readBytes || bounded.truncated;
  return {
    index: operation.index,
    op: "read",
    type: "read",
    ok: true,
    path: operation.requested,
    relativePath: relativeDisplay(root, operation.resolved.canonical),
    resolvedPath: operation.resolved.canonical,
    content: bounded.text,
    bytes: bounded.bytes,
    truncated,
    binary: buffer.includes(0),
    measured: {
      fileBytes,
      readBytes,
      returnedBytes: bounded.bytes,
    },
  };
}

function collectSearchFiles(start, { root, rootStats, signal, maxFiles, maxDepth, maxEntries }) {
  if (maxFiles <= 0 || maxEntries <= 0) return { files: [], truncated: true, entriesRead: 0 };

  const rootNow = verifyRoot(root, rootStats);
  const files = [];
  const stack = [{ dir: start, depth: 0 }];
  let entriesRead = 0;
  let truncated = false;

  // Enumerate incrementally with Dir.readSync so a huge directory cannot force
  // the entire entry list into memory. The entry budget is shared by the caller
  // across every path in the search operation.
  while (stack.length > 0 && files.length < maxFiles && entriesRead < maxEntries) {
    checkAbort(signal);
    const { dir, depth } = stack.pop();

    let dirReal;
    try {
      dirReal = realpathSync.native(dir);
    } catch {
      truncated = true;
      continue;
    }
    if (!isInside(rootNow, dirReal)) {
      throw ptcError(
        "PTC_PATH_ESCAPE",
        `search directory now resolves outside the declared root: ${dir} -> ${dirReal}`,
      );
    }

    let handle;
    try {
      handle = opendirSync(dirReal);
    } catch {
      truncated = true;
      continue;
    }

    const batch = [];
    try {
      while (entriesRead < maxEntries) {
        checkAbort(signal);
        const entry = handle.readSync();
        if (entry === null) break;
        entriesRead += 1;
        batch.push(entry);
      }
    } catch {
      truncated = true;
    } finally {
      try {
        handle.closeSync();
      } catch {
        // The directory may already be closed by a failing read; nothing to do.
      }
    }
    if (entriesRead >= maxEntries) truncated = true;

    batch.sort((left, right) => left.name.localeCompare(right.name));
    const subdirectories = [];
    for (const entry of batch) {
      checkAbort(signal);
      if (entry.isSymbolicLink()) continue; // never follow links while walking
      const full = path.join(dirReal, entry.name);
      if (entry.isDirectory()) {
        if (depth + 1 > maxDepth) {
          truncated = true;
        } else {
          subdirectories.push({ dir: full, depth: depth + 1 });
        }
      } else if (entry.isFile()) {
        if (files.length < maxFiles) files.push(full);
        if (files.length >= maxFiles) {
          truncated = true;
          break;
        }
      }
    }
    for (let index = subdirectories.length - 1; index >= 0; index -= 1) {
      stack.push(subdirectories[index]);
    }
  }

  if (stack.length > 0) truncated = true;
  return { files, truncated, entriesRead };
}

function executeSearch(operation, { root, rootStats, budget, signal }) {
  checkAbort(signal);
  const query = operation.caseSensitive ? operation.query : operation.query.toLowerCase();
  const maxMatches = Math.min(operation.maxMatches, PTC_LIMITS.maxSearchMatches);
  const matches = [];
  const seen = new Set();
  let filesScanned = 0;
  let filesSkipped = 0;
  let filesTruncated = 0;
  let filesConsidered = 0;
  let entriesScanned = 0;
  let physicalBytes = 0;
  let budgetExhausted = false;
  let physicalExhausted = false;
  let scanTruncated = false;

  const budgetForOp = Math.min(operation.maxBytes, budget.remaining);
  let remaining = budgetForOp;

  const scanFile = (file, expectedStats) => {
    if (matches.length >= maxMatches || budgetExhausted || physicalExhausted) return;

    const physicalRemaining = PTC_LIMITS.maxSearchTotalFileBytes - physicalBytes;
    if (physicalRemaining <= 0) {
      physicalExhausted = true;
      scanTruncated = true;
      return;
    }

    let slice;
    try {
      slice = readSlice(file, Math.min(PTC_LIMITS.maxSearchFileBytes, physicalRemaining), {
        root,
        rootStats,
        expectedStats,
      });
    } catch (error) {
      if (error?.code === "PTC_PATH_ESCAPE" || error?.code === "PTC_PATH_CHANGED") throw error;
      filesSkipped += 1;
      return;
    }

    physicalBytes += slice.readBytes;
    if (physicalBytes >= PTC_LIMITS.maxSearchTotalFileBytes) {
      physicalExhausted = true;
      scanTruncated = true;
    }
    if (slice.fileBytes > slice.readBytes) {
      filesTruncated += 1;
      scanTruncated = true;
    }
    filesScanned += 1;

    const buffer = slice.buffer;
    if (buffer.includes(0)) {
      filesSkipped += 1;
      return;
    }

    const lines = decodeUtf8Prefix(buffer).split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      if (matches.length >= maxMatches || budgetExhausted) return;
      const line = lines[lineIndex];
      const haystack = operation.caseSensitive ? line : line.toLowerCase();
      let from = 0;
      while (from <= haystack.length) {
        const column = haystack.indexOf(query, from);
        if (column < 0) break;
        const snippet =
          line.length > PTC_LIMITS.maxSnippetChars ? line.slice(0, PTC_LIMITS.maxSnippetChars) : line;
        const bounded = takeUtf8(snippet, remaining);
        if (bounded.bytes === 0 && snippet.length > 0) {
          budgetExhausted = true;
          return;
        }
        remaining -= bounded.bytes;
        matches.push({
          path: toPosix(path.relative(root, file)),
          line: lineIndex + 1,
          column: column + 1,
          text: bounded.text,
          bytes: bounded.bytes,
          truncated: bounded.truncated || snippet.length < line.length,
        });
        if (matches.length >= maxMatches || remaining <= 0) {
          if (remaining <= 0) budgetExhausted = true;
          return;
        }
        from = column + Math.max(1, query.length);
      }
    }
  };

  for (const resolved of operation.resolved) {
    checkAbort(signal);
    if (matches.length >= maxMatches || budgetExhausted || physicalExhausted) break;

    if (resolved.stats.isFile()) {
      if (!seen.has(resolved.canonical)) {
        if (filesConsidered >= PTC_LIMITS.maxSearchFiles) {
          scanTruncated = true;
          break;
        }
        seen.add(resolved.canonical);
        filesConsidered += 1;
        scanFile(resolved.canonical, resolved.stats);
      }
      continue;
    }

    const remainingFiles = Math.max(0, PTC_LIMITS.maxSearchFiles - filesConsidered);
    const remainingEntries = Math.max(0, PTC_LIMITS.maxSearchEntries - entriesScanned);
    if (remainingFiles === 0 || remainingEntries === 0) {
      scanTruncated = true;
      break;
    }

    const { files, truncated, entriesRead } = collectSearchFiles(resolved.canonical, {
      root,
      rootStats,
      signal,
      maxFiles: remainingFiles,
      maxDepth: PTC_LIMITS.maxSearchDepth,
      maxEntries: remainingEntries,
    });
    entriesScanned += entriesRead;
    if (truncated) scanTruncated = true;

    for (const file of files) {
      checkAbort(signal);
      if (matches.length >= maxMatches || budgetExhausted || physicalExhausted) break;
      if (seen.has(file)) continue;
      if (filesConsidered >= PTC_LIMITS.maxSearchFiles) {
        scanTruncated = true;
        break;
      }
      seen.add(file);
      filesConsidered += 1;
      scanFile(file);
    }
  }

  const bytes = matches.reduce((sum, match) => sum + match.bytes, 0);
  budget.remaining -= bytes;
  return {
    index: operation.index,
    op: "search",
    type: "search",
    ok: true,
    query: operation.query,
    paths: [...operation.requested],
    matches,
    matchCount: matches.length,
    bytes,
    truncated:
      scanTruncated || budgetExhausted || physicalExhausted || matches.length >= maxMatches,
    measured: {
      filesScanned,
      filesSkipped,
      filesTruncated,
      filesConsidered,
      entriesScanned,
      physicalBytes,
      matches: matches.length,
      returnedBytes: bytes,
      budgetBytes: budgetForOp,
    },
  };
}

async function executeCommand(operation, { root, budget, signal, runCommand }) {
  checkAbort(signal);
  const descriptor = operation.descriptor;
  const request = {
    name: operation.name,
    command: descriptor.command,
    argv: [...operation.argv],
    args: [...operation.argv],
    cwd: root,
    signal,
    index: operation.index,
  };

  let raw;
  try {
    raw =
      runCommand.length >= 2
        ? await runCommand(operation.name, request.argv, {
            command: descriptor.command,
            cwd: root,
            signal,
            index: operation.index,
          })
        : await runCommand(request);
  } catch (error) {
    if (error?.name === "AbortError" || signal?.aborted) throw abortError(signal?.reason);
    return {
      index: operation.index,
      op: "command",
      type: "command",
      ok: false,
      name: operation.name,
      command: descriptor.command,
      argv: [...operation.argv],
      exitCode: null,
      stdout: "",
      stderr: "",
      bytes: 0,
      truncated: false,
      error: { name: error?.name || "Error", message: error?.message || String(error) },
      measured: { stdoutBytes: 0, stderrBytes: 0, returnedBytes: 0 },
    };
  }
  checkAbort(signal);

  const stdout = typeof raw === "string" ? raw : typeof raw?.stdout === "string" ? raw.stdout : "";
  const stderr = typeof raw === "string" ? "" : typeof raw?.stderr === "string" ? raw.stderr : "";
  const allowed = Math.min(operation.maxBytes, budget.remaining);
  const boundedStdout = takeUtf8(stdout, allowed);
  const boundedStderr = takeUtf8(stderr, Math.max(0, allowed - boundedStdout.bytes));
  const bytes = boundedStdout.bytes + boundedStderr.bytes;
  budget.remaining -= bytes;

  const exitCode = Number.isInteger(raw?.exitCode) ? raw.exitCode : null;
  const timedOut = raw?.timedOut === true;
  const ok =
    typeof raw?.ok === "boolean"
      ? raw.ok
      : timedOut
        ? false
        : exitCode === null
          ? raw?.error === undefined
          : exitCode === 0;

  return {
    index: operation.index,
    op: "command",
    type: "command",
    ok,
    name: operation.name,
    command: descriptor.command,
    argv: [...operation.argv],
    exitCode,
    timedOut,
    stdout: boundedStdout.text,
    stderr: boundedStderr.text,
    bytes,
    truncated:
      stdout.length > boundedStdout.text.length ||
      stderr.length > boundedStderr.text.length ||
      boundedStdout.truncated ||
      boundedStderr.truncated,
    error:
      raw?.error === undefined
        ? null
        : typeof raw.error === "string"
          ? { name: "Error", message: raw.error }
          : { name: raw.error?.name || "Error", message: raw.error?.message || String(raw.error) },
    measured: {
      stdoutBytes: Buffer.byteLength(stdout, "utf8"),
      stderrBytes: Buffer.byteLength(stderr, "utf8"),
      returnedBytes: bytes,
    },
  };
}

async function executeOperation(operation, { root, rootStats, budget, signal, runCommand }) {
  if (operation.kind === "read") {
    return executeRead(operation, { root, rootStats, budget, signal });
  }
  if (operation.kind === "search") {
    return executeSearch(operation, { root, rootStats, budget, signal });
  }
  return executeCommand(operation, { root, budget, signal, runCommand });
}

/**
 * Execute a bounded, declarative program over one canonical root.
 *
 * There is deliberately no `operations[].script`, `shell`, or raw command
 * string surface. Command operations are limited to a caller-provided allowlist
 * and are delegated to `runCommand`.
 */
export async function runProgram({ root, operations } = {}, { signal, runCommand, allowedCommands } = {}) {
  if (
    signal !== undefined &&
    (signal === null ||
      typeof signal !== "object" ||
      typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function")
  ) {
    throw new TypeError("signal must be an AbortSignal");
  }
  checkAbort(signal);

  const { canonical, lexical, stats: rootStats } = canonicalRoot(root);
  if (!Array.isArray(operations)) {
    throw ptcError("PTC_INVALID_OPERATION", "operations must be an array");
  }
  if (operations.length > PTC_LIMITS.maxOperations) {
    throw ptcError(
      "PTC_TOO_MANY_OPERATIONS",
      `at most ${PTC_LIMITS.maxOperations} operations are allowed, got ${operations.length}`,
    );
  }
  if (runCommand !== undefined && typeof runCommand !== "function") {
    throw new TypeError("runCommand must be a function");
  }

  const allowed = normalizeAllowedCommands(allowedCommands);
  const normalized = operations.map((operation, index) =>
    normalizeOperation(operation, index, { allowedCommands: allowed, runCommand }),
  );

  // Preflight every path before performing the first read/search/command. A bad
  // later operation therefore cannot execute an earlier side effect.
  const prepared = normalized.map((operation) =>
    preflightOperation(operation, { root: canonical, inputRoot: lexical }),
  );

  const startedAt = Date.now();
  const budget = { remaining: PTC_LIMITS.maxTotalOutputBytes };
  const results = [];
  for (const operation of prepared) {
    checkAbort(signal);
    try {
      results.push(
        await executeOperation(operation, { root: canonical, rootStats, budget, signal, runCommand }),
      );
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      results.push({
        index: operation.index,
        op: operation.kind,
        type: operation.kind,
        ok: false,
        bytes: 0,
        truncated: false,
        error: {
          name: error?.name || "Error",
          code: error?.code || "PTC_OPERATION_FAILED",
          message: error?.message || String(error),
        },
        measured: { returnedBytes: 0 },
      });
    }
  }

  const outputBytes = results.reduce((sum, result) => sum + (Number.isFinite(result.bytes) ? result.bytes : 0), 0);
  const truncated = results.some((result) => result.truncated === true);
  const measured = {
    operationCount: results.length,
    readOperations: results.filter((result) => result.op === "read").length,
    searchOperations: results.filter((result) => result.op === "search").length,
    commandOperations: results.filter((result) => result.op === "command").length,
    searchMatches: results.reduce(
      (sum, result) => sum + (result.op === "search" ? result.matchCount : 0),
      0,
    ),
    outputBytes,
    wallMs: Date.now() - startedAt,
  };

  return {
    ok: results.every((result) => result.ok !== false),
    root: canonical,
    operations: results,
    results,
    outputs: results,
    outputBytes,
    truncated,
    limits: { ...PTC_LIMITS },
    measured,
  };
}

const DEFAULT_RECEIPT_BYTES = 32 * 1024;
const RECEIPT_VERSION = 1;

function finiteNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function simpleMetadata(value) {
  if (!isPlainObject(value)) return undefined;
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "number") {
      if (Number.isFinite(entry)) output[key] = entry;
    } else if (typeof entry === "boolean" || typeof entry === "string") {
      output[key] = entry;
    }
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function canonicalError(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return { name: "Error", message: value };
  if (!isPlainObject(value)) return { name: "Error", message: String(value) };
  const output = { name: typeof value.name === "string" ? value.name : "Error" };
  if (typeof value.code === "string") output.code = value.code;
  output.message =
    typeof value.message === "string" ? value.message : String(value.message ?? value.name ?? "Error");
  return output;
}

function canonicalMatch(value) {
  if (!isPlainObject(value)) return undefined;
  const text = typeof value.text === "string" ? value.text : "";
  return {
    path: typeof value.path === "string" ? value.path : "",
    line: Math.max(1, Math.trunc(finiteNumber(value.line, 1))),
    column: Math.max(1, Math.trunc(finiteNumber(value.column, 1))),
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    truncated: value.truncated === true,
  };
}

/**
 * Collapse one runProgram operation into the single canonical wire shape.
 * Aliases such as `type`, `args`, and `paths` are deliberately not carried so
 * the receipt never repeats the same array under more than one key.
 */
function canonicalOperation(value, fallbackIndex) {
  const raw = isPlainObject(value) ? value : {};
  const op =
    typeof raw.op === "string" ? raw.op : typeof raw.type === "string" ? raw.type : "unknown";
  const output = {
    index: Number.isInteger(raw.index) ? raw.index : fallbackIndex,
    op,
    ok: raw.ok !== false,
    bytes: 0,
    truncated: raw.truncated === true,
  };

  if (op === "read") {
    output.path = typeof raw.path === "string" ? raw.path : "";
    if (typeof raw.relativePath === "string") output.relativePath = raw.relativePath;
    if (typeof raw.resolvedPath === "string") output.resolvedPath = raw.resolvedPath;
    output.content = typeof raw.content === "string" ? raw.content : "";
    output.bytes = Buffer.byteLength(output.content, "utf8");
    if (raw.binary === true) output.binary = true;
  } else if (op === "search") {
    output.query = typeof raw.query === "string" ? raw.query : "";
    output.matches = (Array.isArray(raw.matches) ? raw.matches : [])
      .map(canonicalMatch)
      .filter(Boolean);
    output.matchCount = output.matches.length;
    output.bytes = output.matches.reduce((sum, match) => sum + match.bytes, 0);
  } else if (op === "command") {
    output.name = typeof raw.name === "string" ? raw.name : "";
    output.command = typeof raw.command === "string" ? raw.command : "";
    output.argv = Array.isArray(raw.argv)
      ? raw.argv.filter((entry) => typeof entry === "string")
      : [];
    output.exitCode = Number.isInteger(raw.exitCode) ? raw.exitCode : null;
    output.timedOut = raw.timedOut === true;
    output.stdout = typeof raw.stdout === "string" ? raw.stdout : "";
    output.stderr = typeof raw.stderr === "string" ? raw.stderr : "";
    output.bytes =
      Buffer.byteLength(output.stdout, "utf8") + Buffer.byteLength(output.stderr, "utf8");
  }

  const error = canonicalError(raw.error);
  if (error) output.error = error;
  const measured = simpleMetadata(raw.measured);
  if (measured) output.measured = measured;
  return output;
}

function refreshOperationBytes(operation) {
  if (operation.op === "read") {
    operation.bytes = Buffer.byteLength(operation.content, "utf8");
  } else if (operation.op === "command") {
    operation.bytes =
      Buffer.byteLength(operation.stdout, "utf8") + Buffer.byteLength(operation.stderr, "utf8");
  } else if (operation.op === "search") {
    operation.bytes = operation.matches.reduce((sum, match) => sum + match.bytes, 0);
    operation.matchCount = operation.matches.length;
  }
  if (operation.measured) {
    operation.measured.returnedBytes = operation.bytes;
    if (operation.op === "search") operation.measured.matches = operation.matchCount;
  }
}

function refreshReceiptTotals(receipt) {
  receipt.outputBytes = receipt.operations.reduce(
    (sum, operation) => sum + finiteNumber(operation.bytes),
    0,
  );
  if (!receipt.measured) return;
  receipt.measured.outputBytes = receipt.outputBytes;
  receipt.measured.operationCount = receipt.operations.length;
  receipt.measured.readOperations = receipt.operations.filter(
    (operation) => operation.op === "read",
  ).length;
  receipt.measured.searchOperations = receipt.operations.filter(
    (operation) => operation.op === "search",
  ).length;
  receipt.measured.commandOperations = receipt.operations.filter(
    (operation) => operation.op === "command",
  ).length;
  receipt.measured.searchMatches = receipt.operations.reduce(
    (sum, operation) => sum + (operation.op === "search" ? operation.matchCount : 0),
    0,
  );
}

function collectTextSlots(receipt) {
  const slots = [];
  const add = (operation, owner, key, match) => {
    const value = owner[key];
    if (typeof value !== "string") return;
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > 0) slots.push({ operation, owner, key, match, bytes });
  };

  for (const operation of receipt.operations) {
    if (operation.op === "read") add(operation, operation, "content");
    else if (operation.op === "command") {
      add(operation, operation, "stdout");
      add(operation, operation, "stderr");
    } else if (operation.op === "search") {
      for (const match of operation.matches) add(operation, match, "text", match);
    }
    if (operation.error) add(operation, operation.error, "message");
  }
  return slots;
}

/**
 * Remove one unit of payload: trim the largest text at a UTF-8 boundary, then
 * drop matches, then drop whole operations. This keeps useful prefixes for as
 * long as possible instead of discarding the entire receipt at the first byte
 * over budget.
 */
function trimReceiptOnce(receipt) {
  const slots = collectTextSlots(receipt).sort((left, right) => right.bytes - left.bytes);
  if (slots.length > 0) {
    const slot = slots[0];
    const bounded = takeUtf8(slot.owner[slot.key], Math.floor(slot.bytes / 2));
    slot.owner[slot.key] = bounded.text;
    if (slot.match) {
      slot.match.bytes = bounded.bytes;
      slot.match.truncated = true;
    }
    slot.operation.truncated = true;
    refreshOperationBytes(slot.operation);
    refreshReceiptTotals(receipt);
    receipt.truncated = true;
    receipt.wire.truncated = true;
    return true;
  }

  let matchOperation;
  for (const operation of receipt.operations) {
    if (operation.op !== "search" || operation.matches.length === 0) continue;
    if (!matchOperation || operation.matches.length > matchOperation.matches.length) {
      matchOperation = operation;
    }
  }
  if (matchOperation) {
    matchOperation.matches.pop();
    matchOperation.truncated = true;
    receipt.wire.omittedMatches += 1;
    refreshOperationBytes(matchOperation);
    refreshReceiptTotals(receipt);
    receipt.truncated = true;
    receipt.wire.truncated = true;
    return true;
  }

  if (receipt.operations.length > 0) {
    let dropIndex = 0;
    let dropBytes = -1;
    receipt.operations.forEach((operation, index) => {
      const bytes = Buffer.byteLength(JSON.stringify(operation), "utf8");
      if (bytes > dropBytes) {
        dropBytes = bytes;
        dropIndex = index;
      }
    });
    const [removed] = receipt.operations.splice(dropIndex, 1);
    if (removed.op === "search") receipt.wire.omittedMatches += removed.matches.length;
    receipt.wire.omittedOperations += 1;
    refreshReceiptTotals(receipt);
    receipt.truncated = true;
    receipt.wire.truncated = true;
    return true;
  }

  if (receipt.measured !== undefined) {
    delete receipt.measured;
    receipt.truncated = true;
    receipt.wire.truncated = true;
    return true;
  }
  return false;
}

/**
 * Keep the self-reported wire byte count exact. The digit count of `bytes`
 * itself is part of the serialized metadata, hence the short fixed point.
 */
function settleReceiptBytes(receipt) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const next = Buffer.byteLength(JSON.stringify(receipt), "utf8");
    if (receipt.wire.bytes === next) return next;
    receipt.wire.bytes = next;
  }
  return Buffer.byteLength(JSON.stringify(receipt), "utf8");
}

/**
 * Build the canonical, bounded wire receipt for a runProgram result.
 *
 * Unlike the in-process result (`operations`/`results`/`outputs` aliases), this
 * shape contains exactly one operations array. Its size is measured from the
 * real UTF-8 encoding of the complete JSON document, including the self
 * describing wire metadata, and oversized results are explicitly truncated.
 */
export function boundedProgramReceipt(result, maxBytes = DEFAULT_RECEIPT_BYTES) {
  if (!isPlainObject(result)) {
    throw new TypeError("result must be the object returned by runProgram");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("maxBytes must be a positive safe integer");
  }

  const source = Array.isArray(result.operations)
    ? result.operations
    : Array.isArray(result.results)
      ? result.results
      : Array.isArray(result.outputs)
        ? result.outputs
        : [];

  const receipt = {
    ok: result.ok === true,
    root: typeof result.root === "string" ? result.root : "",
    operations: source.map(canonicalOperation),
    outputBytes: finiteNumber(result.outputBytes),
    truncated: result.truncated === true,
    wire: {
      version: RECEIPT_VERSION,
      maxBytes,
      bytes: 0,
      truncated: result.truncated === true,
      omittedOperations: 0,
      omittedMatches: 0,
    },
  };
  const measured = simpleMetadata(result.measured);
  if (measured) receipt.measured = measured;
  refreshReceiptTotals(receipt);

  for (;;) {
    const bytes = settleReceiptBytes(receipt);
    if (bytes <= maxBytes) return receipt;
    if (trimReceiptOnce(receipt)) continue;
    break;
  }

  // Very small budgets cannot carry the full envelope. Retain the single
  // operations array and an explicit truncation marker for as long as they
  // fit, then fall back to the smallest honest receipt rather than silently
  // returning oversized JSON.
  const omittedOperations = receipt.wire.omittedOperations + receipt.operations.length;
  const omittedMatches =
    receipt.wire.omittedMatches +
    receipt.operations.reduce(
      (sum, operation) => sum + (operation.op === "search" ? operation.matchCount : 0),
      0,
    );
  const baseWire = { maxBytes, bytes: 0, truncated: true };
  const candidates = [
    {
      ok: receipt.ok,
      truncated: true,
      operations: [],
      wire: { ...baseWire, omittedOperations, omittedMatches },
    },
    { ok: receipt.ok, truncated: true, operations: [], wire: { ...baseWire } },
    { truncated: true, operations: [], wire: { ...baseWire } },
    { truncated: true, wire: { ...baseWire } },
  ];
  let minimum = Infinity;
  for (const compact of candidates) {
    const compactBytes = settleReceiptBytes(compact);
    minimum = Math.min(minimum, compactBytes);
    if (compactBytes <= maxBytes) return compact;
  }
  throw new RangeError(
    `maxBytes ${maxBytes} is too small for a bounded program receipt (minimum ${minimum})`,
  );
}
