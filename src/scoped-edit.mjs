import {
  closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";

const MAX_FILES = 16, MAX_BYTES = 16 * 1024 * 1024, WINDOWS = process.platform === "win32";
const MAX_SNAPSHOT_BYTES = 1024 * 1024, MAX_SNAPSHOT_TOTAL = 2 * 1024 * 1024;
const DEVICE = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9]|lpt[1-9])[ .]*(?:\.|$)/i;
const BAD_NAME = /[\u0000-\u001f<>:"|?*]/;
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const fail = (code, message, extra) => {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  throw error;
};
const plain = (value) => value !== null && typeof value === "object" &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fold = (value) => (WINDOWS ? value.toLowerCase() : value);
const idOf = (stat) => `${stat.dev}:${stat.ino}`;
const text = (value) => typeof value === "string" && !value.includes("\0") && value.isWellFormed();

function normalizeRelative(value) {
  if (typeof value !== "string" || !value || value.length > 1024 || !value.isWellFormed() || value.includes("\0")) {
    fail("INVALID_PATH", "Invalid file path.");
  }
  const rel = value.replace(/\\/g, "/");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) fail("INVALID_PATH", "Absolute path.");
  for (const part of rel.split("/")) {
    if (!part || part === "." || part === "..") fail("INVALID_PATH", "Traversal path.");
    if (part.includes(":")) fail("ADS_FORBIDDEN", "ADS path.");
    if (part.length > 255 || BAD_NAME.test(part) || /[ .]$/.test(part)) fail("INVALID_PATH", "Invalid segment.");
    if (DEVICE.test(part)) fail("DEVICE_FORBIDDEN", "Device path.");
    if (part.toLowerCase() === ".git") fail("GIT_FORBIDDEN", ".git is forbidden.");
  }
  return { rel, key: rel.toLowerCase() };
}

function exactEntry(directory, name) {
  let names;
  try { names = readdirSync(directory); } catch (error) {
    fail("INVALID_PATH", `Read failed: ${error.message}`);
  }
  if (names.includes(name)) return true;
  if (names.some((entry) => entry.toLowerCase() === name.toLowerCase())) {
    fail("CASE_COLLISION", `Case collision: ${name}.`);
  }
  return false;
}

function checkLeaf(dir, code) {
  let stat;
  try { stat = lstatSync(dir); } catch (error) {
    fail(code, `Working directory unavailable: ${error.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail(code === "STALE" ? "STALE" : "LINK_FORBIDDEN", "The working directory must be a real directory.");
  }
}

function canonicalCwd(dir, code) {
  checkLeaf(dir, code);
  try { return realpathSync.native(dir); } catch (error) {
    fail(code, `Working directory unavailable: ${error.message}`);
  }
}

function guardRoot(root, code, expectedId) {
  let stat;
  try { stat = lstatSync(root); } catch (error) {
    fail(code, `Working directory unavailable: ${error.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail("LINK_FORBIDDEN", "The working directory must be a real directory.");
  }
  let real;
  try { real = realpathSync.native(root); } catch (error) {
    fail(code, `Working directory unavailable: ${error.message}`);
  }
  if (fold(real) !== fold(root)) fail("LINK_FORBIDDEN", "Linked working directory.");
  const id = idOf(stat);
  if (expectedId && id !== expectedId) fail(code, "Working directory changed.");
  return id;
}

function inspect(root, rel, allowMissing) {
  const parts = rel.split("/");
  let current = root, parentId = idOf(statSync(root));
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index], last = index === parts.length - 1;
    const next = path.join(current, part);
    if (!exactEntry(current, part)) {
      if (!last || !allowMissing) fail("INVALID_PATH", `Path does not exist: ${rel}.`);
      try { lstatSync(next); } catch (error) {
        if (error.code === "ENOENT") return { exists: false, abs: next, parent: current, parentId };
        fail("INVALID_PATH", `Cannot inspect ${rel}: ${error.message}`);
      }
      fail("INVALID_PATH", `Unresolved path alias: ${rel}.`);
    }
    let stat;
    try { stat = lstatSync(next); } catch (error) {
      fail("INVALID_PATH", `Cannot inspect ${rel}: ${error.message}`);
    }
    if (stat.isSymbolicLink() || fold(realpathSync.native(next)) !== fold(next)) fail("LINK_FORBIDDEN", `Link: ${rel}.`);
    if (!last) {
      if (!stat.isDirectory()) fail("INVALID_PATH", `Not a directory: ${rel}.`);
      current = next; parentId = idOf(stat);
    } else {
      if (!stat.isFile()) fail("INVALID_PATH", `Not a file: ${rel}.`);
      if (stat.nlink > 1) fail("HARDLINK_FORBIDDEN", `Hard link: ${rel}.`);
      return { exists: true, abs: next, parent: current, parentId, size: stat.size,
        fileId: idOf(stat), mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
    }
  }
  fail("INVALID_PATH", `Not a file: ${rel}.`);
}

function readSnapshot(root, rel, budget) {
  const info = inspect(root, rel, true);
  if (!info.exists) return { ...info, rel, buf: null, content: null };
  const capped = (size) => {
    if (size > MAX_SNAPSHOT_BYTES) fail("SNAPSHOT_TOO_LARGE", `File too large: ${rel}.`);
    if (budget.bytes + size > MAX_SNAPSHOT_TOTAL) fail("SNAPSHOT_TOTAL_TOO_LARGE", `Files too large: ${rel}.`);
  };
  capped(info.size);
  const buf = readFileSync(info.abs);
  capped(buf.length);
  budget.bytes += buf.length;
  if (buf.includes(0)) fail("BINARY_FILE", `Binary file: ${rel}.`);
  try { return { ...info, size: buf.length, rel, buf, content: DECODER.decode(buf) }; }
  catch { fail("INVALID_UTF8", `Not valid UTF-8: ${rel}.`); }
}

function fresh(root, snapshot) {
  const now = inspect(root, snapshot.rel, true);
  if (now.exists !== snapshot.exists || now.parentId !== snapshot.parentId) {
    fail("STALE", `Changed after snapshot: ${snapshot.rel}.`);
  }
  if (now.exists && (now.fileId !== snapshot.fileId || now.size !== snapshot.size ||
    now.mode !== snapshot.mode || now.mtimeMs !== snapshot.mtimeMs ||
    !readFileSync(now.abs).equals(snapshot.buf))) {
    fail("STALE", `Changed after snapshot: ${snapshot.rel}.`);
  }
}

function parseResponse(response, snapshots) {
  if (typeof response !== "string" || !response || response.length > 32 * 1024 * 1024) {
    fail("INVALID_RESPONSE", "Expected JSON text.");
  }
  let document;
  try { document = JSON.parse(response); }
  catch { fail("INVALID_RESPONSE", "Invalid JSON."); }
  if (!plain(document) || Object.keys(document).length !== 2 ||
    !Array.isArray(document.edits) || document.report !== "done") {
    fail("INVALID_RESPONSE", 'Expected exactly {edits, report: "done"}.');
  }
  if (document.edits.length > snapshots.length) fail("INVALID_RESPONSE", "Too many edits.");
  const allowed = new Map(snapshots.map((snapshot) => [snapshot.rel, snapshot]));
  const seen = new Set(), edits = [];
  for (const edit of document.edits) {
    if (!plain(edit) || Object.keys(edit).length !== 2 ||
      !Object.hasOwn(edit, "path") || !Object.hasOwn(edit, "content")) {
      fail("INVALID_RESPONSE", "Invalid edit shape.");
    }
    const rel = normalizeRelative(edit.path).rel;
    const snapshot = allowed.get(rel);
    if (!snapshot) fail("UNLISTED_PATH", `Unlisted path: ${rel}.`);
    if (seen.has(rel.toLowerCase())) fail("DUPLICATE_PATH", `Duplicate edit: ${rel}.`);
    if (!text(edit.content)) fail("INVALID_CONTENT", `Invalid text: ${rel}.`);
    const buf = Buffer.from(edit.content, "utf8");
    if (buf.length > MAX_BYTES) fail("INVALID_CONTENT", `Content too large: ${rel}.`);
    seen.add(rel.toLowerCase());
    edits.push({ snapshot, content: edit.content, buf });
  }
  return edits;
}

function makePrompt(root, snapshots, task) {
  const lines = [
    "Edit only the listed files. Replace a subset with complete UTF-8 contents; never delete a file.",
    `Workspace: ${root}`, `Task:\n${task}`, "", `Allowed files (${snapshots.length}):`,
  ];
  for (const snapshot of snapshots) {
    lines.push(`--- ${snapshot.rel} ${snapshot.exists ? "(existing)" : "(new file)"} ---`);
    if (snapshot.exists) lines.push(snapshot.content);
    lines.push(`--- end ${snapshot.rel} ---`);
  }
  const example = JSON.stringify({
    edits: [{ path: snapshots[0].rel, content: "full UTF-8 replacement" }],
    report: "done",
  });
  lines.push(`Use no tools and make no tool writes. Return strict JSON only: ${example}`);
  return lines.join("\n");
}

function makeTemp(snapshot) {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const temp = path.join(snapshot.parent, `.dsh-${process.pid}-${Date.now().toString(36)}-${attempt}.tmp`);
    try { return { temp, fd: openSync(temp, "wx", snapshot.exists ? snapshot.mode : 0o666) }; }
    catch (error) {
      if (error.code !== "EEXIST") fail("WRITE_FAILED", `Cannot stage: ${error.message}`);
    }
  }
  fail("WRITE_FAILED", `Cannot create staging file for ${snapshot.rel}.`);
}

function stage(snapshot, buf) {
  const { temp, fd } = makeTemp(snapshot);
  try {
    writeFileSync(fd, buf);
    try { fsyncSync(fd); } catch {}
  } catch (error) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(temp); } catch {}
    fail("WRITE_FAILED", `Cannot stage ${snapshot.rel}: ${error.message}`);
  }
  try { closeSync(fd); } catch { /* Best effort. */ }
  return { snapshot, buf, temp };
}

function cleanup(staged) {
  for (const item of staged) {
    if (!item.temp) continue;
    const temp = item.temp;
    item.temp = null;
    try { unlinkSync(temp); } catch { /* Best effort. */ }
  }
}

function publish(item) {
  const target = item.snapshot.abs;
  if (item.snapshot.exists) {
    renameSync(item.temp, target);
    item.temp = null;
    return;
  }
  try { linkSync(item.temp, target); }
  catch (error) {
    if (error.code === "EEXIST") fail("STALE", `Appeared after snapshot: ${item.snapshot.rel}.`);
    fail("WRITE_FAILED", `Cannot publish ${item.snapshot.rel}: ${error.message}`);
  }
  try { unlinkSync(item.temp); item.temp = null; } catch { /* cleanup() retries. */ }
}

function rollback(root, published) {
  const partial = [], rolledBack = [];
  for (const item of [...published].reverse()) {
    const rel = item.snapshot.rel;
    try {
      const current = inspect(root, rel, true);
      if (!current.exists) {
        (item.snapshot.exists ? partial : rolledBack).push(rel);
        continue;
      }
      if (current.parentId !== item.snapshot.parentId ||
        !readFileSync(current.abs).equals(item.buf)) {
        partial.push(rel);
        continue;
      }
      if (!item.snapshot.exists) unlinkSync(current.abs);
      else {
        const restored = stage(item.snapshot, item.snapshot.buf);
        try { renameSync(restored.temp, item.snapshot.abs); restored.temp = null; }
        finally { cleanup([restored]); }
      }
      rolledBack.push(rel);
    } catch {
      partial.push(rel);
    }
  }
  return { partial, rolledBack };
}

export function prepareEdit(cwd, writeFiles, task, expectedRoot) {
  if (typeof cwd !== "string" || !cwd.trim()) fail("INVALID_CWD", "cwd must be a directory.");
  const original = path.resolve(cwd);
  const root = canonicalCwd(original, "INVALID_CWD");
  if (expectedRoot != null && fold(root) !== fold(expectedRoot)) fail("STALE", "Working directory changed.");
  const rootId = guardRoot(root, "INVALID_CWD");
  if ([original, root].some((value) =>
    value.split(/[\\/]+/).some((part) => part.toLowerCase() === ".git"))) {
    fail("GIT_FORBIDDEN", "Editing inside .git is not allowed.");
  }
  if (!Array.isArray(writeFiles) || writeFiles.length < 1 || writeFiles.length > MAX_FILES) {
    fail("INVALID_FILES", `writeFiles must contain 1..${MAX_FILES} paths.`);
  }
  const files = [], keys = new Set();
  for (const value of writeFiles) {
    const file = normalizeRelative(value);
    if (keys.has(file.key)) fail("DUPLICATE_PATH", `Duplicate file: ${file.rel}.`);
    keys.add(file.key);
    files.push(file);
  }
  if (!text(task)) fail("INVALID_TASK", "task must be valid UTF-8 text.");
  const budget = { bytes: 0 };
  const snapshots = files.map((file) => readSnapshot(root, file.rel, budget));
  const prompt = makePrompt(root, snapshots, task);
  let state = "open";

  function apply(response) {
    if (state !== "open") fail("ALREADY_APPLIED", "This edit was already applied.");
    const edits = parseResponse(response, snapshots);
    state = "writing";
    const staged = [], published = [];
    try {
      if (fold(canonicalCwd(original, "STALE")) !== fold(root)) {
        fail("STALE", "Working directory changed.");
      }
      guardRoot(root, "STALE", rootId);
      for (const snapshot of snapshots) fresh(root, snapshot);
      const planned = edits.filter((edit) => !edit.snapshot.exists || edit.content !== edit.snapshot.content)
        .map((edit) => ({ snapshot: edit.snapshot, buf: edit.buf }));
      if (planned.length === 0) { state = "done"; return []; }
      for (const item of planned) staged.push(stage(item.snapshot, item.buf));
      for (const snapshot of snapshots) fresh(root, snapshot);
      for (const item of staged) {
        guardRoot(root, "STALE", rootId);
        fresh(root, item.snapshot);
        publish(item);
        published.push(item);
      }
      cleanup(staged);
      state = "done";
      return planned.map((item) => item.snapshot.rel);
    } catch (error) {
      cleanup(staged);
      const result = rollback(root, published);
      state = "done";
      if (result.partial.length > 0) {
        fail("PARTIAL_WRITE", `Edit failed and only part was rolled back: ${error.message}`, {
          cause: error, partial: result.partial, rolledBack: result.rolledBack, status: "partial",
        });
      }
      if (error && typeof error === "object") {
        error.partial = []; error.rolledBack = result.rolledBack; error.status = "rolled-back";
        if (!error.code) error.code = "WRITE_FAILED";
        throw error;
      }
      fail("WRITE_FAILED", String(error), { partial: [], rolledBack: result.rolledBack, status: "rolled-back" });
    }
  }

  return { prompt, apply };
}
