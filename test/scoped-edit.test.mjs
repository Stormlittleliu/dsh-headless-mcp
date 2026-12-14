import assert from "node:assert/strict";
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";

import { prepareEdit } from "../src/scoped-edit.mjs";

const WINDOWS = process.platform === "win32";
const SOURCE = fileURLToPath(new URL("../src/scoped-edit.mjs", import.meta.url));
const SOURCE_URL = pathToFileURL(SOURCE).href;
const TEMP = [];

function makeRoot(){
  const root=mkdtempSync(path.join(os.tmpdir(),"dsh-scoped-edit-"));
  TEMP.push(root);
  return root;
}
function put(root,rel,data=""){
  const target=path.join(root,rel);
  mkdirSync(path.dirname(target),{recursive:true});
  writeFileSync(target,data,"utf8");
  return target;
}
function response(edits,report="done"){return JSON.stringify({edits,report});}
function edit(file,content){return {path:file,content};}
function throwsCode(fn,code){
  assert.throws(fn,(error)=>{assert.equal(error.code,code);return true;});
}
function unlock(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) unlock(target);
    else { try { chmodSync(target, 0o666); } catch {} }
  }
  try { chmodSync(dir, 0o777); } catch {}
}
function tempNames(root) {
  return readdirSync(root).filter((name) => name.endsWith(".tmp"));
}

afterEach(() => {
  while (TEMP.length > 0) {
    const dir = TEMP.pop();
    unlock(dir);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("prepareEdit replaces a subset, creates a new leaf, and skips no-ops", () => {
  const root = makeRoot();
  put(root, "a.txt", "old a\n");
  put(root, "b.txt", "old b\n");
  put(root, "sub/keep.txt", "keep\n");
  const editor = prepareEdit(root, ["a.txt", "b.txt"], "Update a only");
  assert.match(editor.prompt, /Update a only/);
  assert.match(editor.prompt, /a\.txt/);
  assert.match(editor.prompt, /old a/);
  assert.match(editor.prompt, /"report":"done"/);

  assert.deepEqual(editor.apply(response([edit("a.txt", "new a\n")])), ["a.txt"]);
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "new a\n");
  assert.equal(readFileSync(path.join(root, "b.txt"), "utf8"), "old b\n");
  assert.deepEqual(tempNames(root), []);
  throwsCode(() => editor.apply(response([edit("a.txt", "again")])), "ALREADY_APPLIED");

  const same = prepareEdit(root, ["a.txt"], "No-op");
  assert.deepEqual(same.apply(response([edit("a.txt", "new a\n")])), []);

  const created = prepareEdit(root, ["sub/new.txt"], "Create a leaf");
  assert.match(created.prompt, /new file/);
  assert.deepEqual(created.apply(response([edit("sub/new.txt", "fresh\n")])), ["sub/new.txt"]);
  assert.equal(readFileSync(path.join(root, "sub/new.txt"), "utf8"), "fresh\n");
  assert.match(editor.prompt, /--- end b\.txt ---/);
});

test("hostile paths, devices, ADS, .git, and case collisions are refused", () => {
  const root = makeRoot();
  const cases = [
    ["../escape.txt", "INVALID_PATH"],
    ["a/../../escape.txt", "INVALID_PATH"],
    ["..", "INVALID_PATH"],
    ["/absolute.txt", "INVALID_PATH"],
    ["C:\\absolute.txt", "INVALID_PATH"],
    ["\\\\server\\share\\x.txt", "INVALID_PATH"],
    ["a//b.txt", "INVALID_PATH"],
    ["a/./b.txt", "INVALID_PATH"],
    [".git/config", "GIT_FORBIDDEN"],
    ["a/.git/config", "GIT_FORBIDDEN"],
    ["a.txt:stream", "ADS_FORBIDDEN"],
    ["CON", "DEVICE_FORBIDDEN"],
    ["CON.txt", "DEVICE_FORBIDDEN"],
    ["NUL ", "INVALID_PATH"],
    ["a.", "INVALID_PATH"],
    ["a ", "INVALID_PATH"],
    ["a\u0000b", "INVALID_PATH"],
    ["missing/b.txt", "INVALID_PATH"],
  ];
  for (const [target, code] of cases) throwsCode(() => prepareEdit(root, [target], "x"), code);
  throwsCode(() => prepareEdit(root, [], "x"), "INVALID_FILES");
  throwsCode(() => prepareEdit(root, Array.from({ length: 17 }, (_, i) => `f${i}.txt`), "x"), "INVALID_FILES");
  throwsCode(() => prepareEdit(root, ["A.txt", "a.txt"], "x"), "DUPLICATE_PATH");

  put(root, "lower.txt", "x");
  throwsCode(() => prepareEdit(root, ["LOWER.txt"], "x"), "CASE_COLLISION");
  mkdirSync(path.join(root, ".git"));
  throwsCode(() => prepareEdit(path.join(root, ".git"), ["config"], "x"), "GIT_FORBIDDEN");
});

test("links, junctions, and hard links are refused", (t) => {
  const root = makeRoot(), outside = makeRoot();
  put(outside, "secret.txt", "secret");
  try {
    symlinkSync(outside, path.join(root, "linked"), WINDOWS ? "junction" : "dir");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error.code)) {
      t.skip(`link creation unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  throwsCode(() => prepareEdit(root, ["linked/secret.txt"], "x"), "LINK_FORBIDDEN");

  const target = put(root, "target.txt", "x");
  try { linkSync(target, path.join(root, "hard.txt")); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "EXDEV"].includes(error.code)) return;
    throw error;
  }
  throwsCode(() => prepareEdit(root, ["hard.txt"], "x"), "HARDLINK_FORBIDDEN");
});

test("a linked working directory is refused", (t) => {
  const root = makeRoot(), link = path.join(makeRoot(), "root-link");
  put(root, "a.txt", "x");
  try { symlinkSync(root, link, WINDOWS ? "junction" : "dir"); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error.code)) {
      t.skip(`link creation unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  throwsCode(() => prepareEdit(link, ["a.txt"], "x"), "LINK_FORBIDDEN");
});

test("a directory under an aliased parent is accepted, but a retargeted alias is refused", (t) => {
  const base = makeRoot(), realParent = path.join(base, "real-parent");
  const otherParent = path.join(base, "other-parent");
  const root = path.join(realParent, "root"), otherRoot = path.join(otherParent, "root");
  put(root, "a.txt", "a0");
  put(otherRoot, "a.txt", "b0");
  const alias = path.join(base, "alias"), aliased = path.join(alias, "root");
  try { symlinkSync(realParent, alias, WINDOWS ? "junction" : "dir"); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error.code)) {
      t.skip(`link creation unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const editor = prepareEdit(aliased, ["a.txt"], "through parent alias");
  assert.match(editor.prompt, /Allowed files \(1\)/);
  assert.match(editor.prompt, /a0/);
  assert.deepEqual(editor.apply(response([edit("a.txt", "a1")])), ["a.txt"]);
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "a1");

  const stale = prepareEdit(aliased, ["a.txt"], "retargeted alias");
  if (WINDOWS) rmdirSync(alias); else unlinkSync(alias);
  symlinkSync(otherParent, alias, WINDOWS ? "junction" : "dir");
  throwsCode(() => prepareEdit(aliased, ["a.txt"], "queued before retarget", root), "STALE");
  throwsCode(() => stale.apply(response([edit("a.txt", "a2")])), "STALE");
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "a1");
  assert.equal(readFileSync(path.join(otherRoot, "a.txt"), "utf8"), "b0");
});

test("invalid UTF-8 snapshots and stale files are refused before writing", () => {
  const root = makeRoot();
  writeFileSync(path.join(root, "bad.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
  throwsCode(() => prepareEdit(root, ["bad.txt"], "x"), "INVALID_UTF8");

  put(root, "a.txt", "a0");
  put(root, "b.txt", "b0");
  const editor = prepareEdit(root, ["a.txt", "b.txt"], "stale");
  writeFileSync(path.join(root, "b.txt"), "b1", "utf8");
  throwsCode(() => editor.apply(response([edit("a.txt", "a1")])), "STALE");
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "a0");

  put(root, "new.txt", "");
  const created = prepareEdit(root, ["new.txt"], "stale new");
  writeFileSync(path.join(root, "new.txt"), "external", "utf8");
  throwsCode(() => created.apply(response([edit("new.txt", "mine")])), "STALE");
  assert.equal(readFileSync(path.join(root, "new.txt"), "utf8"), "external");

  put(root, "sub/leaf.txt", "leaf");
  const parent = prepareEdit(root, ["sub/leaf.txt"], "stale parent");
  rmSync(path.join(root, "sub"), { recursive: true, force: true });
  mkdirSync(path.join(root, "sub"));
  throwsCode(() => parent.apply(response([edit("sub/leaf.txt", "changed")])), "STALE");
  assert.deepEqual(readdirSync(path.join(root, "sub")), []);
});

test("snapshot size limits are enforced per file and in aggregate", () => {
  const root = makeRoot(), cap = 1024 * 1024;
  put(root, "exact.txt", Buffer.alloc(cap, 0x61));
  assert.match(prepareEdit(root, ["exact.txt"], "exact snapshot").prompt, /Allowed files \(1\)/);
  put(root, "over.txt", Buffer.alloc(cap + 1, 0x61));
  throwsCode(() => prepareEdit(root, ["over.txt"], "over snapshot"), "SNAPSHOT_TOO_LARGE");

  const pair = makeRoot();
  put(pair, "a.txt", Buffer.alloc(cap, 0x61));
  put(pair, "b.txt", Buffer.alloc(cap, 0x62));
  assert.match(prepareEdit(pair, ["a.txt", "b.txt"], "exact total").prompt, /Allowed files \(2\)/);
  put(pair, "c.txt", "c");
  throwsCode(() => prepareEdit(pair, ["a.txt", "b.txt", "c.txt"], "over total"), "SNAPSHOT_TOTAL_TOO_LARGE");
});

test("NUL bytes in snapshots are refused as binary", () => {
  const root = makeRoot();
  put(root, "binary-data.txt", Buffer.from([0x61, 0x00, 0x62]));
  throwsCode(() => prepareEdit(root, ["binary-data.txt"], "binary snapshot"), "BINARY_FILE");
  put(root, "text.txt", "plain text");
  assert.match(prepareEdit(root, ["text.txt"], "text snapshot").prompt, /plain text/);
});

test("stale no-op responses are refused before returning an empty change list", () => {
  const root = makeRoot();
  put(root, "a.txt", "a0");
  put(root, "b.txt", "b0");
  const editor = prepareEdit(root, ["a.txt", "b.txt"], "stale no-op");
  writeFileSync(path.join(root, "b.txt"), "b1", "utf8");
  throwsCode(() => editor.apply(response([edit("a.txt", "a0")])), "STALE");
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "a0");
  assert.equal(readFileSync(path.join(root, "b.txt"), "utf8"), "b1");

  const direct = prepareEdit(root, ["a.txt"], "stale unchanged no-op");
  writeFileSync(path.join(root, "a.txt"), "a1", "utf8");
  throwsCode(() => direct.apply(response([edit("a.txt", "a0")])), "STALE");
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "a1");
  assert.deepEqual(tempNames(root), []);
});

test("a mode change after snapshot is refused as stale", () => {
  const root = makeRoot();
  const target = put(root, "mode.txt", "locked\n");
  const editor = prepareEdit(root, ["mode.txt"], "chmod after snapshot");
  try {
    chmodSync(target, 0o444);
    throwsCode(() => editor.apply(response([edit("mode.txt", "changed\n")])), "STALE");
    assert.equal(readFileSync(target, "utf8"), "locked\n");
  } finally {
    chmodSync(target, 0o666);
  }
  assert.deepEqual(tempNames(root), []);
});

test("invalid model responses never write, and a valid retry still works", () => {
  const root = makeRoot();
  const target = put(root, "a.txt", "original\n");
  const editor = prepareEdit(root, ["a.txt"], "invalid responses");
  const responses = [
    "{not json",
    "[]",
    JSON.stringify({ edits: [edit("a.txt", "x")], report: "ok" }),
    JSON.stringify({ edits: [edit("a.txt", "x")], report: "done", extra: true }),
    JSON.stringify({ edits: [], report: "done", extra: true }),
    JSON.stringify({ edits: [edit("a.txt", "x"), edit("a.txt", "y")], report: "done" }),
    JSON.stringify({ edits: [edit("b.txt", "x")], report: "done" }),
    JSON.stringify({ edits: [edit("../a.txt", "x")], report: "done" }),
    JSON.stringify({ edits: [{ path: "a.txt", content: 1 }], report: "done" }),
    JSON.stringify({ edits: [{ path: "a.txt", content: "\ud800" }], report: "done" }),
    JSON.stringify({ edits: [{ path: "a.txt", content: "a\u0000b" }], report: "done" }),
    JSON.stringify({ edits: [{ path: "a.txt", content: "x", extra: 1 }], report: "done" }),
  ];
  for (const text of responses) {
    assert.throws(() => editor.apply(text), (error) => {
      assert.equal(typeof error.code, "string");
      return true;
    });
    assert.equal(readFileSync(target, "utf8"), "original\n");
    assert.deepEqual(tempNames(root), []);
  }
  assert.deepEqual(editor.apply(response([edit("a.txt", "updated\n")])), ["a.txt"]);
  assert.equal(readFileSync(target, "utf8"), "updated\n");
});

test("distinct concurrent editors succeed without clobbering each other", async () => {
  const root = makeRoot();
  put(root, "a.txt", "a0");
  put(root, "b.txt", "b0");
  const code = `
    import { parentPort, workerData } from "node:worker_threads";
    (async () => {
      const { prepareEdit } = await import(workerData.source);
      const editor = prepareEdit(workerData.root, [workerData.file], "patch");
      const changed = editor.apply(JSON.stringify({
        edits: [{ path: workerData.file, content: workerData.content }], report: "done"
      }));
      parentPort.postMessage({ changed });
    })().catch((error) => parentPort.postMessage({ error: String(error.code || error.message) }));
  `;
  const run = (file, content) => new Promise((resolve, reject) => {
    const worker = new Worker(code, {
      eval: true, type: "module", workerData: { source: SOURCE_URL, root, file, content },
    });
    worker.once("message", (message) => {
      worker.terminate();
      if (message.error) reject(new Error(message.error));
      else resolve(message.changed);
    });
    worker.once("error", reject);
  });
  const results = await Promise.all([run("a.txt", "a1"), run("b.txt", "b1")]);
  assert.deepEqual(results.sort(), [["a.txt"], ["b.txt"]]);
  assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "a1");
  assert.equal(readFileSync(path.join(root, "b.txt"), "utf8"), "b1");
  assert.deepEqual(tempNames(root), []);
});

test("a publish failure rolls back earlier files and reports status", (t) => {
  if (!WINDOWS) { t.skip("read-only rename failure is Windows-specific"); return; }
  const root = makeRoot();
  const first = put(root, "a.txt", "a0");
  const second = put(root, "b.txt", "b0");
  chmodSync(second, 0o444);
  const editor = prepareEdit(root, ["a.txt", "b.txt"], "publish failure");
  let failure;
  try { editor.apply(response([edit("a.txt", "a1"), edit("b.txt", "b1")])); }
  catch (error) { failure = error; }
  assert.ok(failure, "the read-only target should fail the publish");
  assert.equal(typeof failure.code, "string");
  assert.deepEqual(failure.partial, []);
  assert.equal(failure.status, "rolled-back");
  assert.equal(readFileSync(first, "utf8"), "a0");
  assert.equal(readFileSync(second, "utf8"), "b0");
  assert.deepEqual(tempNames(root), []);
});
