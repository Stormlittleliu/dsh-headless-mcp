import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { createLockManager } from "../src/resource-locks.mjs";

const TEMPS = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir() {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dsh-resource-lock-")));
  TEMPS.push(dir);
  return dir;
}

function linkDirectory(target, link) {
  try {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS", "EINVAL"].includes(error.code)) return false;
    throw error;
  }
}

function writeFixtureFile(root, relative) {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "x");
  return target;
}

function rejectsWithCode(promise, code) {
  return assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

afterEach(() => {
  while (TEMPS.length) {
    const dir = TEMPS.pop();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("read-only roots share nested and aliased scopes", async () => {
  const base = makeTempDir();
  const root = path.join(base, "root");
  const nested = path.join(root, "nested");
  mkdirSync(nested, { recursive: true });
  const manager = createLockManager();
  const first = await manager.acquire({ cwd: root, permission: "read-only", sessionId: "r1" });
  const second = await manager.acquire({ cwd: nested, permission: "read-only", waitMs: 0, sessionId: "r2" });
  assert.notEqual(first.id, second.id);

  const alias = path.join(base, "alias");
  if (linkDirectory(root, alias)) {
    const third = await manager.acquire({ cwd: alias, permission: "read-only", waitMs: 0, sessionId: "r3" });
    assert.notEqual(third.id, second.id);
    third.release();
  }

  await assert.rejects(
    manager.acquire({ cwd: root, permission: "workspace-write", waitMs: 0 }),
    (error) => {
      assert.equal(error.code, "WORKSPACE_BUSY");
      assert.equal(typeof error.conflict.holderId, "string");
      assert.equal(typeof error.conflict.resource, "string");
      assert.equal(typeof error.conflict.reason, "string");
      return true;
    },
  );
  first.release();
  second.release();
});

test("disjoint write files run in parallel and overlapping files do not", async () => {
  const root = makeTempDir();
  const manager = createLockManager();
  const first = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    sessionId: "one",
    writeFiles: ["a.txt"],
  });
  const second = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    sessionId: "two",
    writeFiles: ["b.txt"],
    waitMs: 0,
  });
  assert.notEqual(first.id, second.id);

  await rejectsWithCode(
    manager.acquire({ cwd: root, permission: "workspace-write", writeFiles: ["a.txt"], waitMs: 0 }),
    "WORKSPACE_BUSY",
  );
  first.release();
  const third = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
    waitMs: 0,
  });
  third.release();
  second.release();
});

test("lockDir broadens write files to its directory and must contain them", async () => {
  const root = makeTempDir();
  mkdirSync(path.join(root, "dir"));
  writeFixtureFile(root, "dir/a.txt");
  writeFixtureFile(root, "dir/b.txt");
  writeFixtureFile(root, "other.txt");
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["dir/a.txt"],
    lockDir: "dir",
  });
  await rejectsWithCode(
    manager.acquire({
      cwd: root,
      permission: "workspace-write",
      writeFiles: ["dir/b.txt"],
      lockDir: "dir",
      waitMs: 0,
    }),
    "WORKSPACE_BUSY",
  );
  const outside = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["other.txt"],
    waitMs: 0,
  });
  outside.release();
  await rejectsWithCode(
    manager.acquire({
      cwd: root,
      permission: "workspace-write",
      writeFiles: ["other.txt"],
      lockDir: "dir",
    }),
    "WORKSPACE_PATH_INVALID",
  );
  held.release();
});

test("conflicting waiters are granted in FIFO order", async () => {
  const root = makeTempDir();
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["same.txt"],
  });
  const firstWait = manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["same.txt"],
    waitMs: 1000,
  });
  const secondWait = manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["same.txt"],
    waitMs: 1000,
  });
  let secondDone = false;
  secondWait.then(() => { secondDone = true; }, () => { secondDone = true; });

  held.release();
  const first = await firstWait;
  await pause(25);
  assert.equal(secondDone, false);
  first.release();
  const second = await secondWait;
  assert.notEqual(first.id, second.id);
  second.release();
});

test("the same session is never concurrent, even on disjoint files", async () => {
  const root = makeTempDir();
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    sessionId: "session-a",
    writeFiles: ["a.txt"],
  });
  const waiting = manager.acquire({
    cwd: root,
    permission: "workspace-write",
    sessionId: "session-a",
    writeFiles: ["b.txt"],
    waitMs: 1000,
  });
  const state = await Promise.race([
    waiting.then(() => "granted", () => "rejected"),
    pause(30).then(() => "waiting"),
  ]);
  assert.equal(state, "waiting");
  held.release();
  const next = await waiting;
  next.release();
});

test("quarantine rejects overlapping waiters and future scopes and retains its holder", async () => {
  const root = makeTempDir();
  const nested = path.join(root, "nested");
  mkdirSync(nested);
  const manager = createLockManager();
  const held = await manager.acquire({ cwd: root, permission: "workspace-write", sessionId: "quarantine-holder" });
  const waiting = manager.acquire({ cwd: root, permission: "read-only", waitMs: 1000 });
  held.quarantine({ reason: "cleanup-unconfirmed" });

  await assert.rejects(waiting, (error) => {
    assert.equal(error.code, "WORKSPACE_QUARANTINED");
    assert.equal(error.conflict.holderId, held.id);
    assert.equal(error.conflict.holderRunId, null);
    assert.equal(error.conflict.reason, "cleanup-unconfirmed");
    assert.equal(error.conflict.retryAfterMs, null);
    assert.equal("task" in error.conflict, false);
    return true;
  });
  await assert.rejects(
    manager.acquire({ cwd: root, permission: "read-only", waitMs: 0 }),
    (error) => {
      assert.equal(error.code, "WORKSPACE_QUARANTINED");
      assert.equal(error.conflict.holderId, held.id);
      assert.equal(error.conflict.retryAfterMs, null);
      return true;
    },
  );
  await rejectsWithCode(
    manager.acquire({ cwd: nested, permission: "read-only", waitMs: 0 }),
    "WORKSPACE_QUARANTINED",
  );
  held.release();
  held.quarantine();
  await rejectsWithCode(
    manager.acquire({ cwd: root, permission: "read-only", waitMs: 0 }),
    "WORKSPACE_QUARANTINED",
  );
});

test("quarantine also isolates its session on disjoint queued and future cwds", async () => {
  const base = makeTempDir();
  const first = path.join(base, "first");
  const second = path.join(base, "second");
  mkdirSync(first);
  mkdirSync(second);
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: first,
    permission: "workspace-write",
    sessionId: "shared-session",
  });
  held.setRunId("run-quarantined");
  const queued = manager.acquire({
    cwd: second,
    permission: "workspace-write",
    sessionId: "shared-session",
    waitMs: 1000,
  });
  await pause(10);
  held.quarantine({ reason: "cleanup-unconfirmed" });

  await assert.rejects(queued, (error) => {
    assert.equal(error.code, "WORKSPACE_QUARANTINED");
    assert.equal(error.conflict.holderId, held.id);
    assert.equal(error.conflict.holderRunId, "run-quarantined");
    assert.equal(error.conflict.reason, "cleanup-unconfirmed");
    assert.equal(error.conflict.retryAfterMs, null);
    return true;
  });
  await assert.rejects(
    manager.acquire({
      cwd: second,
      permission: "workspace-write",
      sessionId: "shared-session",
      waitMs: 0,
    }),
    (error) => {
      assert.equal(error.code, "WORKSPACE_QUARANTINED");
      assert.equal(error.conflict.holderId, held.id);
      assert.equal(error.conflict.holderRunId, "run-quarantined");
      assert.equal(error.conflict.retryAfterMs, null);
      return true;
    },
  );
  const otherSession = await manager.acquire({
    cwd: second,
    permission: "read-only",
    sessionId: "other-session",
    waitMs: 0,
  });
  otherSession.release();
});

test("observed and explicit session ids block and quarantine across disjoint cwds", async () => {
  const base = makeTempDir();
  const first = path.join(base, "first");
  const second = path.join(base, "second");
  mkdirSync(first);
  mkdirSync(second);
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: first,
    permission: "workspace-write",
    sessionId: "explicit-held",
    writeFiles: ["a.txt"],
  });
  held.observeSession("runtime-observed");
  held.observeSession("");
  for (const sessionId of ["explicit-held", "runtime-observed"]) {
    await assert.rejects(
      manager.acquire({ cwd: second, permission: "workspace-write", sessionId, waitMs: 0 }),
      (error) => {
        assert.equal(error.code, "WORKSPACE_BUSY");
        assert.equal(error.conflict.holderId, held.id);
        assert.equal(error.conflict.reason, "session");
        return true;
      },
    );
  }

  held.release();
  const next = await manager.acquire({
    cwd: first,
    permission: "read-only",
    sessionId: "runtime-observed",
    waitMs: 0,
  });
  next.observeSession("explicit-held");
  const explicitWaiter = manager.acquire({
    cwd: second,
    permission: "workspace-write",
    sessionId: "explicit-held",
    waitMs: 1000,
  });
  const observedWaiter = manager.acquire({
    cwd: second,
    permission: "workspace-write",
    sessionId: "runtime-observed",
    waitMs: 1000,
  });
  await pause(10);
  next.quarantine({ reason: "cleanup-unconfirmed" });
  for (const waiting of [explicitWaiter, observedWaiter]) {
    await rejectsWithCode(waiting, "WORKSPACE_QUARANTINED");
  }
  for (const sessionId of ["explicit-held", "runtime-observed"]) {
    await rejectsWithCode(
      manager.acquire({ cwd: second, permission: "read-only", sessionId, waitMs: 0 }),
      "WORKSPACE_QUARANTINED",
    );
  }
  const other = await manager.acquire({ cwd: second, permission: "read-only", sessionId: "other", waitMs: 0 });
  other.release();
});

test("concurrent quarantined readers in one cwd retain each observed session", async () => {
  const base = makeTempDir();
  const first = path.join(base, "first");
  const second = path.join(base, "second");
  mkdirSync(first);
  mkdirSync(second);
  const manager = createLockManager();
  const readerA = await manager.acquire({ cwd: first, permission: "read-only", waitMs: 0 });
  const readerB = await manager.acquire({ cwd: first, permission: "read-only", waitMs: 0 });
  assert.notEqual(readerA.id, readerB.id);
  readerA.observeSession("reader-observed-a");
  readerB.observeSession("reader-observed-b");
  readerA.quarantine({ reason: "cleanup-unconfirmed" });
  readerB.quarantine({ reason: "cleanup-unconfirmed" });

  for (const [sessionId, holderId] of [
    ["reader-observed-a", readerA.id],
    ["reader-observed-b", readerB.id],
  ]) {
    await assert.rejects(
      manager.acquire({ cwd: second, permission: "read-only", sessionId, waitMs: 0 }),
      (error) => {
        assert.equal(error.code, "WORKSPACE_QUARANTINED");
        assert.equal(error.conflict.holderId, holderId);
        assert.equal(error.conflict.reason, "cleanup-unconfirmed");
        return true;
      },
    );
  }
  const other = await manager.acquire({ cwd: second, permission: "read-only", sessionId: "other", waitMs: 0 });
  other.release();
});

test("abort rejects promptly and removes the waiter", async () => {
  const root = makeTempDir();
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
  });
  const controller = new AbortController();
  const waiting = manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
    signal: controller.signal,
    waitMs: 5000,
  });
  await pause(15);
  const started = Date.now();
  controller.abort();
  await assert.rejects(waiting, (error) => {
    assert.equal(error.name, "AbortError");
    assert.equal(error.code, "WORKSPACE_ABORTED");
    assert.equal(typeof error.conflict.reason, "string");
    return true;
  });
  assert.ok(Date.now() - started < 1000);
  held.release();
  const next = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
    waitMs: 0,
  });
  next.release();
});

test("timeout uses WORKSPACE_WAIT_TIMEOUT and fail-fast uses WORKSPACE_BUSY", async () => {
  const root = makeTempDir();
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
  });
  await rejectsWithCode(
    manager.acquire({ cwd: root, permission: "workspace-write", writeFiles: ["a.txt"], waitMs: 0 }),
    "WORKSPACE_BUSY",
  );
  const started = Date.now();
  await assert.rejects(
    manager.acquire({
      cwd: root,
      permission: "workspace-write",
      writeFiles: ["a.txt"],
      waitMs: 35,
    }),
    (error) => {
      assert.equal(error.code, "WORKSPACE_WAIT_TIMEOUT");
      assert.equal(typeof error.conflict.holderId, "string");
      assert.equal(typeof error.conflict.resource, "string");
      return true;
    },
  );
  assert.ok(Date.now() - started >= 25);
  held.release();
});

test("an absolute wait deadline cannot be extended by a delayed release", async () => {
  const root = makeTempDir();
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
  });
  const waiting = manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
    waitMs: 20,
  });
  await pause(5);
  const busyUntil = Date.now() + 75;
  while (Date.now() < busyUntil) {}
  held.release();

  await assert.rejects(waiting, (error) => {
    assert.equal(error.code, "WORKSPACE_WAIT_TIMEOUT");
    assert.equal(error.conflict.reason, "wait-timeout");
    assert.equal(typeof error.conflict.retryAfterMs, "number");
    return true;
  });
  const next = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    writeFiles: ["a.txt"],
    waitMs: 0,
  });
  next.release();
});

test("a lease run id is exposed on active and session conflicts when known", async () => {
  const root = makeTempDir();
  const manager = createLockManager();
  const held = await manager.acquire({
    cwd: root,
    permission: "workspace-write",
    sessionId: "run-holder",
    writeFiles: ["a.txt"],
  });
  held.setRunId("run-holder-1");

  await assert.rejects(
    manager.acquire({ cwd: root, permission: "workspace-write", writeFiles: ["a.txt"], waitMs: 0 }),
    (error) => {
      assert.equal(error.code, "WORKSPACE_BUSY");
      assert.equal(error.conflict.holderId, held.id);
      assert.equal(error.conflict.holderRunId, "run-holder-1");
      assert.equal(error.conflict.reason, "active");
      assert.equal(typeof error.conflict.retryAfterMs, "number");
      assert.equal("task" in error.conflict, false);
      return true;
    },
  );
  await assert.rejects(
    manager.acquire({
      cwd: root,
      permission: "read-only",
      sessionId: "run-holder",
      waitMs: 0,
    }),
    (error) => {
      assert.equal(error.code, "WORKSPACE_BUSY");
      assert.equal(error.conflict.holderId, held.id);
      assert.equal(error.conflict.holderRunId, "run-holder-1");
      assert.equal(error.conflict.reason, "session");
      assert.equal(typeof error.conflict.retryAfterMs, "number");
      return true;
    },
  );
  held.release();
});

test("invalid traversals, lockDir containment, and linked scopes are rejected", async () => {
  const base = makeTempDir();
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  const manager = createLockManager();

  await rejectsWithCode(
    manager.acquire({ cwd: root, permission: "workspace-write", writeFiles: ["../escape.txt"] }),
    "WORKSPACE_PATH_INVALID",
  );
  await rejectsWithCode(
    manager.acquire({ cwd: root, permission: "workspace-write", writeFiles: [path.join(root, "absolute.txt")] }),
    "WORKSPACE_PATH_INVALID",
  );
  await rejectsWithCode(
    manager.acquire({
      cwd: root,
      permission: "workspace-write",
      writeFiles: ["safe.txt"],
      lockDir: "../outside",
    }),
    "WORKSPACE_PATH_INVALID",
  );

  const linked = path.join(root, "linked");
  if (linkDirectory(outside, linked)) {
    await rejectsWithCode(
      manager.acquire({
        cwd: root,
        permission: "workspace-write",
        writeFiles: ["linked/escaped.txt"],
      }),
      "WORKSPACE_PATH_INVALID",
    );
  }
});
