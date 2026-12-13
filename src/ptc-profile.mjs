import {
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/** Fixed filename; callers never choose the patch name or its contents. */
export const PTC_PROFILE_PATCH_FILENAME = "ptc-profile.patch.yml";

export const DEFAULT_MAX_PARALLEL_SUB_CALLS = 2;
export const MIN_PARALLEL_SUB_CALLS = 1;
export const MAX_PARALLEL_SUB_CALLS = 8;

function validateMaxParallelSubCalls(value) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_PARALLEL_SUB_CALLS ||
    value > MAX_PARALLEL_SUB_CALLS
  ) {
    throw new RangeError(
      `maxParallelSubCalls must be an integer between ${MIN_PARALLEL_SUB_CALLS} and ${MAX_PARALLEL_SUB_CALLS}.`,
    );
  }
  return value;
}

function validateWindowsRunDir(resolved) {
  const { root } = path.parse(resolved);
  const parts = resolved
    .slice(root.length)
    .split(path.sep)
    .filter((part) => part.length > 0);

  let current = root;
  let finalInfo = null;
  for (const part of parts) {
    current = path.join(current, part);

    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      throw new Error(`runDir must be an existing generated run directory: ${resolved}`, { cause: error });
    }
    if (info.isSymbolicLink()) {
      throw new Error(`runDir must not be a symbolic link or junction: ${resolved}`);
    }
    if (!info.isDirectory()) {
      throw new Error(`runDir must be a directory: ${resolved}`);
    }
    finalInfo = info;

    let canonical;
    try {
      canonical = realpathSync.native(current);
    } catch (error) {
      throw new Error(`runDir must be an existing generated run directory: ${resolved}`, { cause: error });
    }
    if (canonical.toLowerCase() === current.toLowerCase()) continue;

    // Windows can spell the same directory differently, for example an 8.3
    // short name in TEMP. lstat() follows junctions, so inspect the parent's
    // directory entry to distinguish a benign spelling difference from a
    // symlink or junction anywhere in the chain.
    let entries;
    try {
      entries = readdirSync(path.dirname(current), { withFileTypes: true });
    } catch (error) {
      throw new Error(`runDir must not be a symbolic link or junction: ${resolved}`, { cause: error });
    }
    const name = path.basename(current).toLowerCase();
    if (entries.some((entry) => entry.name.toLowerCase() === name && entry.isSymbolicLink())) {
      throw new Error(`runDir must not be a symbolic link or junction: ${resolved}`);
    }
  }

  let canonical;
  try {
    canonical = realpathSync.native(resolved);
  } catch (error) {
    throw new Error(`runDir must be an existing generated run directory: ${resolved}`, { cause: error });
  }
  // A different canonical spelling is allowed only when it still names the
  // same directory; a different dev+ino means a link target was followed.
  const canonicalInfo = lstatSync(canonical);
  const originalInfo = finalInfo ?? lstatSync(resolved);
  if (originalInfo.dev !== canonicalInfo.dev || originalInfo.ino !== canonicalInfo.ino) {
    throw new Error(`runDir must not be a symbolic link or junction: ${resolved}`);
  }
}

function resolveRunDir(runDir) {
  if (typeof runDir !== "string" || !runDir.trim()) {
    throw new TypeError("runDir must be a non-empty string naming an existing generated run directory.");
  }
  if (runDir.includes("\0")) {
    throw new TypeError("runDir must not contain NUL bytes.");
  }

  const resolved = path.resolve(runDir);
  if (process.platform === "win32") {
    validateWindowsRunDir(resolved);
    return resolved;
  }

  let info;
  try {
    info = lstatSync(resolved);
  } catch (error) {
    throw new Error(`runDir must be an existing generated run directory: ${resolved}`, { cause: error });
  }
  if (info.isSymbolicLink()) {
    throw new Error(`runDir must not be a symbolic link or junction: ${resolved}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`runDir must be a directory: ${resolved}`);
  }
  return resolved;
}

function buildPatch(maxParallelSubCalls) {
  return [
    "- id: tool-executor-native",
    "  disabled: true",
    "- id: tool-executor-ptc",
    "  disabled: false",
    "  config:",
    `    maxParallelSubCalls: ${maxParallelSubCalls}`,
    "",
  ].join("\n");
}

/**
 * Write the fixed, opt-in PTC profile patch into an existing run directory.
 *
 * The caller chooses only the bounded parallelism value; the patch contents,
 * filename, and location are fixed. The function never creates the run
 * directory and never writes outside it. Returns the absolute patch path.
 */
export function writePtcProfilePatch(runDir, options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("options must be an object containing only maxParallelSubCalls.");
  }
  const extra = Object.keys(options).filter((key) => key !== "maxParallelSubCalls");
  if (extra.length > 0) {
    throw new TypeError(
      `writePtcProfilePatch does not accept raw patch input (unexpected option: ${extra[0]}).`,
    );
  }

  const maxParallelSubCalls = validateMaxParallelSubCalls(
    options.maxParallelSubCalls === undefined ? DEFAULT_MAX_PARALLEL_SUB_CALLS : options.maxParallelSubCalls,
  );
  const resolvedRunDir = resolveRunDir(runDir);
  const patchPath = path.join(resolvedRunDir, PTC_PROFILE_PATCH_FILENAME);

  let existing = null;
  try {
    existing = lstatSync(patchPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite a symbolic link at the PTC profile patch path: ${patchPath}`);
    }
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite a non-regular file at the PTC profile patch path: ${patchPath}`);
    }
    if (existing.nlink > 1) {
      throw new Error(`Refusing to overwrite a multiply-linked file at the PTC profile patch path: ${patchPath}`);
    }
  }

  const temporaryPath = path.join(
    resolvedRunDir,
    `.${PTC_PROFILE_PATCH_FILENAME}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`,
  );
  writeFileSync(temporaryPath, buildPatch(maxParallelSubCalls), {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  try {
    renameSync(temporaryPath, patchPath);
  } catch (error) {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // Preserve the rename error.
    }
    throw error;
  }
  return patchPath;
}
