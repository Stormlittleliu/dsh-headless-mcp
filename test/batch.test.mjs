import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BATCH_PERMISSIONS,
  CLEANUP_GRACE_MS,
  DEFAULT_MAX_PARALLEL,
  MAX_BATCH_ITEMS,
  MAX_PARALLEL,
  createBatchScheduler,
} from "../src/batch.mjs";

const workspace = mkdtempSync(path.join(os.tmpdir(), "dsh-stage2b-batch-"));
let rootSequence = 0;

after(() => {
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {
    // A locked leftover in the OS temp dir must not fail the suite.
  }
});

function makeRoot(name = "root") {
  const dir = path.join(workspace, `${name}-${rootSequence++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function item(id, cwd, extra = {}) {
  return {
    id,
    task: `task-${id}`,
    cwd,
    permission: "read-only",
    timeoutSec: 5,
    ...extra,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, message, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("scheduler exposes the documented limits and rejects out-of-range parallelism", () => {
  const scheduler = createBatchScheduler({ execute: async () => ({ ok: true }) });
  assert.equal(DEFAULT_MAX_PARALLEL, 2);
  assert.equal(MAX_PARALLEL, 4);
  assert.equal(MAX_BATCH_ITEMS, 8);
  assert.deepEqual(BATCH_PERMISSIONS, ["read-only", "workspace-write", "danger-full-access"]);
  assert.equal(scheduler.maxParallel, 2);

  assert.equal(createBatchScheduler({ execute: async () => ({ ok: true }), maxParallel: 4 }).maxParallel, 4);
  assert.throws(() => createBatchScheduler({ execute: async () => ({ ok: true }), maxParallel: 0 }), /maxParallel/);
  assert.throws(() => createBatchScheduler({ execute: async () => ({ ok: true }), maxParallel: 5 }), /maxParallel/);
  assert.throws(() => createBatchScheduler({ execute: undefined }), /execute/);
});

test("validates the complete batch before the first execute call", async () => {
  const root = makeRoot("validation");
  let calls = 0;
  const scheduler = createBatchScheduler({
    execute: async () => {
      calls += 1;
      return { ok: true, runId: "run" };
    },
  });

  await assert.rejects(
    scheduler.run([item("one", root), item("one", root)]),
    /duplicates an earlier id/,
  );
  assert.equal(calls, 0);

  const tooMany = Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, index) =>
    item(`item-${index}`, path.join(root, `missing-${index}`)),
  );
  await assert.rejects(scheduler.run(tooMany), /at most 8 items/);
  assert.equal(calls, 0);

  await assert.rejects(
    scheduler.run([item("ok", root), item("bad", path.join(root, "does-not-exist"))]),
    /does not exist/,
  );
  assert.equal(calls, 0);

  await assert.rejects(scheduler.run([item("relative", "relative/path")]), /fully-qualified/);
  assert.equal(calls, 0);

  await assert.rejects(
    scheduler.run([item("bad-permission", root, { permission: "root" })]),
    /permission must be one of/,
  );
  await assert.rejects(scheduler.run([item("bad-timeout", root, { timeoutSec: 0 })]), /timeoutSec/);
  await assert.rejects(scheduler.run([item("missing-task", root, { task: "  " })]), /task/);
});

test("canonical roots reject aliases that overlap a writable scope", async () => {
  const root = makeRoot("canonical");
  const nested = path.join(root, "nested");
  mkdirSync(nested);
  let calls = 0;
  const scheduler = createBatchScheduler({
    execute: async () => {
      calls += 1;
      return { ok: true, runId: "run" };
    },
  });

  // Same directory with a redundant segment/trailing separator.
  await assert.rejects(
    scheduler.run([
      item("a", root, { permission: "workspace-write" }),
      item("b", path.join(root, ".", path.sep), { permission: "read-only" }),
    ]),
    /overlap/,
  );
  assert.equal(calls, 0);

  // Writable parent and read-only child still overlap.
  await assert.rejects(
    scheduler.run([
      item("a", root, { permission: "workspace-write" }),
      item("b", nested, { permission: "read-only" }),
    ]),
    /overlap/,
  );
  assert.equal(calls, 0);

  // Two read-only items may share/overlap a root.
  const receipts = await scheduler.run([
    item("a", root),
    item("b", path.join(root, ".")),
    item("c", nested),
  ]);
  assert.deepEqual(receipts.map((receipt) => receipt.id), ["a", "b", "c"]);
  assert.equal(calls, 3);

  // Disjoint writable scopes are the intended parallelism case.
  const writableA = makeRoot("writable-a");
  const writableB = makeRoot("writable-b");
  const writable = await scheduler.run([
    item("w1", writableA, { permission: "workspace-write" }),
    item("w2", writableB, { permission: "danger-full-access" }),
  ]);
  assert.deepEqual(writable.map((receipt) => receipt.id), ["w1", "w2"]);
  assert.equal(calls, 5);
});

test("detects directory aliases through links when the platform allows them", async (t) => {
  const root = makeRoot("alias-target");
  const alias = path.join(workspace, `alias-link-${rootSequence++}`);
  try {
    symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`cannot create a directory alias on this host: ${error.code || error.message}`);
    return;
  }

  const scheduler = createBatchScheduler({ execute: async () => ({ ok: true, runId: "run" }) });
  await assert.rejects(
    scheduler.run([
      item("direct", root, { permission: "workspace-write" }),
      item("alias", alias, { permission: "workspace-write" }),
    ]),
    /overlap/,
  );

  const receipts = await scheduler.run([
    item("direct", root),
    item("alias", alias),
  ]);
  assert.deepEqual(receipts.map((receipt) => receipt.id), ["direct", "alias"]);
});

test("Windows scoped paths are handled explicitly", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only path scoping");
    return;
  }
  const root = makeRoot("win-scope");
  let calls = 0;
  const scheduler = createBatchScheduler({
    execute: async () => {
      calls += 1;
      return { ok: true, runId: "run" };
    },
  });

  const driveRelative = `${root.slice(0, 1)}:relative`;
  await assert.rejects(scheduler.run([item("drive-relative", driveRelative)]), /fully-qualified/);
  await assert.rejects(scheduler.run([item("rooted", "\\Windows")]), /fully-qualified/);
  await assert.rejects(scheduler.run([item("device", "\\\\.\\C:\\Windows")]), /fully-qualified/);
  assert.equal(calls, 0);

  // Extended-length and ordinary spellings of the same directory are aliases.
  await assert.rejects(
    scheduler.run([
      item("plain", root, { permission: "workspace-write" }),
      item("extended", path.toNamespacedPath(root), { permission: "workspace-write" }),
    ]),
    /overlap/,
  );
});

test("bounds concurrency, isolates failures, and returns input-order receipts", async () => {
  const roots = [makeRoot("order-a"), makeRoot("order-b"), makeRoot("order-c"), makeRoot("order-d")];
  const gates = new Map();
  const starts = [];
  let active = 0;
  let maxActive = 0;

  const scheduler = createBatchScheduler({
    maxParallel: 2,
    execute: async (received) => {
      starts.push(received.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gates.get(received.id).promise;
      active -= 1;
      if (received.id === "b") throw new Error("boom");
      if (received.id === "c") {
        return { ok: false, runId: "run-c", usage: { totalTokens: 3 } };
      }
      return {
        ok: true,
        runId: `run-${received.id}`,
        usage: { totalTokens: 1, inputTokens: 1 },
      };
    },
  });

  for (const [index, id] of ["a", "b", "c", "d"].entries()) {
    gates.set(id, deferred());
  }
  const items = ["a", "b", "c", "d"].map((id, index) => item(id, roots[index]));
  const pending = scheduler.run(items);

  await waitFor(() => starts.length === 2, "the first two items");
  assert.equal(starts.length, 2);
  assert.equal(maxActive, 2);

  gates.get(starts[0]).resolve();
  await waitFor(() => starts.length === 3, "the third item");
  gates.get(starts[1]).resolve();
  await waitFor(() => starts.length === 4, "the fourth item");
  gates.get("c").resolve();
  gates.get("d").resolve();

  const receipts = await pending;
  assert.deepEqual(receipts.map((receipt) => receipt.id), ["a", "b", "c", "d"]);
  assert.equal(maxActive, 2);
  assert.equal(receipts[0].status, "ok");
  assert.equal(receipts[0].runId, "run-a");
  assert.equal(receipts[0].usage.totalTokens, 1);
  assert.ok(receipts[0].queueTimeMs >= 0);
  assert.equal(receipts[1].status, "error");
  assert.equal(receipts[1].ok, false);
  assert.equal(receipts[1].runId, null);
  assert.match(receipts[1].error.message, /boom/);
  assert.equal(receipts[2].status, "error");
  assert.equal(receipts[2].runId, "run-c");
  assert.equal(receipts[2].usage.totalTokens, 3);
  assert.equal(receipts[3].status, "ok");
  assert.equal(receipts[3].runId, "run-d");
});

test("repeated executor failures stay isolated and the scheduler remains reusable", async () => {
  const roots = Array.from({ length: 4 }, (_, index) => makeRoot(`repeat-${index}`));
  let attempts = 0;
  const scheduler = createBatchScheduler({
    maxParallel: 2,
    execute: async (received) => {
      attempts += 1;
      if (received.id.startsWith("throw")) throw new Error(`boom-${received.id}`);
      if (received.id.startsWith("report")) return { ok: false, runId: `run-${received.id}` };
      return { ok: true, runId: `run-${received.id}`, usage: { totalTokens: 2 } };
    },
  });

  for (let round = 0; round < 2; round += 1) {
    const receipts = await scheduler.run([
      item(`throw-${round}`, roots[0]),
      item(`report-${round}`, roots[1]),
      item(`ok-${round}`, roots[2]),
    ]);
    assert.deepEqual(
      receipts.map((receipt) => receipt.status),
      ["error", "error", "ok"],
    );
    assert.equal(receipts[2].runId, `run-ok-${round}`);
    assert.equal(receipts[2].usage.totalTokens, 2);
  }
  assert.equal(attempts, 6);
});

test("the concurrency cap is scheduler-wide across overlapping run() calls", async () => {
  const roots = Array.from({ length: 4 }, (_, index) => makeRoot(`shared-${index}`));
  const gates = new Map();
  let active = 0;
  let maxActive = 0;
  let starts = 0;

  const scheduler = createBatchScheduler({
    maxParallel: 2,
    execute: async (received) => {
      starts += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gates.get(received.id).promise;
      active -= 1;
      return { ok: true, runId: `run-${received.id}` };
    },
  });
  for (const id of ["a", "b", "c", "d"]) gates.set(id, deferred());

  const first = scheduler.run([item("a", roots[0]), item("b", roots[1])]);
  const second = scheduler.run([item("c", roots[2]), item("d", roots[3])]);

  await waitFor(() => starts === 2, "the shared limiter to fill");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(starts, 2);
  assert.equal(maxActive, 2);

  gates.get("a").resolve();
  await waitFor(() => starts === 3, "the third shared item");
  gates.get("b").resolve();
  await waitFor(() => starts === 4, "the fourth shared item");
  gates.get("c").resolve();
  gates.get("d").resolve();

  const [firstReceipts, secondReceipts] = await Promise.all([first, second]);
  assert.deepEqual(firstReceipts.map((receipt) => receipt.id), ["a", "b"]);
  assert.deepEqual(secondReceipts.map((receipt) => receipt.id), ["c", "d"]);
  assert.equal(maxActive, 2);
});

test("a per-item timeout quarantines a stuck executor and never starts the next item", async () => {
  const rootA = makeRoot("timeout-a");
  const rootB = makeRoot("timeout-b");
  const started = [];
  let slowSignal = null;
  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received, { signal }) => {
      started.push(received.id);
      if (received.id === "slow") {
        slowSignal = signal;
        return new Promise(() => {}); // ignores abort on purpose
      }
      return { ok: true, runId: "run-fast" };
    },
  });

  const receipts = await scheduler.run([
    item("slow", rootA, { timeoutSec: 0.02 }),
    item("fast", rootB),
  ]);

  assert.deepEqual(started, ["slow"]);
  assert.equal(slowSignal.aborted, true);
  assert.deepEqual(receipts.map((receipt) => receipt.id), ["slow", "fast"]);
  assert.equal(receipts[0].status, "timeout");
  assert.equal(receipts[0].timedOut, true);
  assert.notEqual(receipts[0].startedAt, null);
  assert.ok(receipts[0].wallTimeMs >= 0);
  assert.equal(receipts[0].runId, null);
  assert.equal(receipts[0].cleanupConfirmed, false);
  assert.equal(receipts[0].quarantined, true);
  assert.equal(receipts[0].error.code, "BATCH_CLEANUP_UNCONFIRMED");
  assert.equal(receipts[1].status, "timeout");
  assert.equal(receipts[1].runId, null);
  assert.equal(receipts[1].cleanupConfirmed, true);
  assert.equal(receipts[1].quarantined, false);
});

test("late cleanup after a timeout preserves true timing, runId, usage, and the slot", async () => {
  const rootA = makeRoot("late-timeout-a");
  const rootB = makeRoot("late-timeout-b");
  const started = [];
  let active = 0;
  let maxActive = 0;
  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received, { signal }) => {
      started.push(received.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (received.id === "late") {
        await waitFor(() => signal.aborted, "the timeout abort");
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      active -= 1;
      return {
        ok: true,
        runId: `run-${received.id}`,
        usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      };
    },
  });

  const receipts = await scheduler.run([
    item("late", rootA, { permission: "workspace-write", timeoutSec: 0.02 }),
    item("next", rootB),
  ]);

  assert.deepEqual(started, ["late", "next"]);
  assert.equal(maxActive, 1);
  assert.equal(receipts[0].status, "timeout");
  assert.equal(receipts[0].ok, false);
  assert.equal(receipts[0].runId, "run-late");
  assert.equal(receipts[0].usage.totalTokens, 7);
  assert.equal(receipts[0].result, null);
  assert.notEqual(receipts[0].startedAt, null);
  assert.ok(receipts[0].wallTimeMs >= 40);
  assert.equal(receipts[0].cleanupConfirmed, true);
  assert.equal(receipts[0].quarantined, false);
  assert.equal(receipts[1].status, "ok");
  assert.equal(receipts[1].runId, "run-next");

  // Confirmed cleanup releases the canonical cwd claim for a later run.
  const again = await scheduler.run([item("again", rootA, { permission: "workspace-write" })]);
  assert.equal(again[0].status, "ok");
  assert.equal(again[0].runId, "run-again");
});

test("late cleanup after external cancellation is bounded and preserves known result fields", async () => {
  const root = makeRoot("late-cancel");
  const controller = new AbortController();
  let startedAt = null;
  const scheduler = createBatchScheduler({
    execute: async (_received, { signal }) => {
      startedAt = Date.now();
      await waitFor(() => signal.aborted, "the cancellation abort");
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { ok: false, runId: "run-cancelled", usage: { totalTokens: 5 } };
    },
  });

  const pending = scheduler.run([item("running", root)], { signal: controller.signal });
  await waitFor(() => startedAt !== null, "the item to start");
  const abortedAt = Date.now();
  controller.abort();
  const receipts = await pending;

  assert.equal(receipts[0].status, "cancelled");
  assert.equal(receipts[0].cancelled, true);
  assert.equal(receipts[0].runId, "run-cancelled");
  assert.equal(receipts[0].usage.totalTokens, 5);
  assert.equal(receipts[0].result, null);
  assert.notEqual(receipts[0].startedAt, null);
  assert.ok(receipts[0].finishedAt - abortedAt >= 25);
  assert.ok(receipts[0].wallTimeMs >= 25);
  assert.equal(receipts[0].cleanupConfirmed, true);
  assert.equal(receipts[0].quarantined, false);
});

test("a settled result with cleanupConfirmed:false quarantines and hides the raw payload", async () => {
  const rootA = makeRoot("explicit-unconfirmed-a");
  const rootB = makeRoot("explicit-unconfirmed-b");
  const started = [];
  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received) => {
      started.push(received.id);
      return {
        ok: true,
        runId: "run-unconfirmed",
        usage: { inputTokens: 5, totalTokens: 11 },
        cleanupConfirmed: false,
        prompt: "SECRET PROMPT",
        text: "raw result text",
        tools: [{ name: "secret-tool" }],
      };
    },
  });

  const receipts = await scheduler.run([
    item("unconfirmed", rootA, { permission: "workspace-write" }),
  ]);
  const receipt = receipts[0];
  assert.equal(receipt.status, "error");
  assert.equal(receipt.ok, false);
  assert.equal(receipt.runId, "run-unconfirmed");
  assert.equal(receipt.usage.totalTokens, 11);
  assert.notEqual(receipt.startedAt, null);
  assert.ok(receipt.wallTimeMs >= 0);
  assert.equal(receipt.cleanupConfirmed, false);
  assert.equal(receipt.quarantined, true);
  assert.equal(receipt.result, null);
  assert.equal(receipt.error.code, "BATCH_CLEANUP_UNCONFIRMED");
  const serialized = JSON.stringify(receipt);
  assert.doesNotMatch(serialized, /SECRET PROMPT|raw result text|secret-tool/);

  // Settlement is not cleanup proof: the cwd claim and only slot stay held.
  await assert.rejects(
    scheduler.run([item("same", rootA, { permission: "workspace-write" })]),
    /in-flight scope/,
  );
  const queued = await scheduler.run([item("next", rootB)]);
  assert.equal(queued[0].status, "timeout");
  assert.deepEqual(started, ["unconfirmed"]);
});

test("a late result reporting cleanupConfirmed:false quarantines instead of releasing", async () => {
  const rootA = makeRoot("late-unconfirmed-a");
  const rootB = makeRoot("late-unconfirmed-b");
  const started = [];
  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received, { signal }) => {
      started.push(received.id);
      if (received.id === "late") {
        await waitFor(() => signal.aborted, "the timeout abort");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          ok: false,
          runId: "run-late-unconfirmed",
          usage: { totalTokens: 9 },
          cleanupConfirmed: false,
          prompt: "LATE SECRET",
          tools: [{ name: "late-tool" }],
        };
      }
      return { ok: true, runId: "run-next" };
    },
  });

  const receipts = await scheduler.run([
    item("late", rootA, { permission: "workspace-write", timeoutSec: 0.02 }),
  ]);
  const receipt = receipts[0];
  assert.equal(receipt.status, "timeout");
  assert.equal(receipt.ok, false);
  assert.equal(receipt.runId, "run-late-unconfirmed");
  assert.equal(receipt.usage.totalTokens, 9);
  assert.notEqual(receipt.startedAt, null);
  assert.ok(receipt.wallTimeMs >= 20);
  assert.equal(receipt.cleanupConfirmed, false);
  assert.equal(receipt.quarantined, true);
  assert.equal(receipt.result, null);
  assert.equal(receipt.error.code, "BATCH_CLEANUP_UNCONFIRMED");
  assert.doesNotMatch(JSON.stringify(receipt), /LATE SECRET|late-tool/);

  await assert.rejects(
    scheduler.run([item("same", rootA, { permission: "workspace-write" })]),
    /in-flight scope/,
  );
  const queued = await scheduler.run([item("next", rootB)]);
  assert.equal(queued[0].status, "timeout");
  assert.deepEqual(started, ["late"]);
});

test("a stop followed by executor rejection quarantines unproven cleanup", async () => {
  const rootA = makeRoot("stop-reject-a");
  const rootB = makeRoot("stop-reject-b");
  const started = [];
  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received, { signal }) => {
      started.push(received.id);
      if (received.id === "reject") {
        await waitFor(() => signal.aborted, "the timeout abort");
        await new Promise((resolve) => setTimeout(resolve, 15));
        const error = new Error("REJECTION SECRET");
        error.name = "AbortError";
        throw error;
      }
      return { ok: true, runId: "run-next" };
    },
  });

  const receipts = await scheduler.run([
    item("reject", rootA, { permission: "workspace-write", timeoutSec: 0.02 }),
  ]);
  const receipt = receipts[0];
  assert.equal(receipt.status, "timeout");
  assert.equal(receipt.ok, false);
  assert.equal(receipt.runId, null);
  assert.equal(receipt.usage.totalTokens, 0);
  assert.notEqual(receipt.startedAt, null);
  assert.ok(receipt.wallTimeMs >= 15);
  assert.equal(receipt.cleanupConfirmed, false);
  assert.equal(receipt.quarantined, true);
  assert.equal(receipt.result, null);
  assert.equal(receipt.error.code, "BATCH_CLEANUP_UNCONFIRMED");
  assert.doesNotMatch(JSON.stringify(receipt), /REJECTION SECRET/);

  await assert.rejects(
    scheduler.run([item("same", rootA, { permission: "workspace-write" })]),
    /in-flight scope/,
  );
  const queued = await scheduler.run([item("next", rootB)]);
  assert.equal(queued[0].status, "timeout");
  assert.deepEqual(started, ["reject"]);
});

test("unconfirmed cleanup quarantines the slot and cwd claim across run() calls", async () => {
  const rootA = makeRoot("quarantine-a");
  const rootB = makeRoot("quarantine-b");
  const child = path.join(rootA, "child");
  mkdirSync(child);
  const started = [];
  const signals = [];
  const lateCleanup = deferred();
  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received, { signal }) => {
      started.push(received.id);
      signals.push(signal);
      if (received.id === "stuck") return lateCleanup.promise;
      return { ok: true, runId: `run-${received.id}` };
    },
  });

  const first = await scheduler.run([
    item("stuck", rootA, { permission: "workspace-write", timeoutSec: 0.02 }),
  ]);
  assert.equal(first[0].status, "timeout");
  assert.equal(first[0].cleanupConfirmed, false);
  assert.equal(first[0].quarantined, true);
  assert.equal(signals[0].aborted, true);

  await assert.rejects(
    scheduler.run([item("same", rootA, { permission: "workspace-write" })]),
    /in-flight scope/,
  );
  await assert.rejects(
    scheduler.run([item("child", child, { permission: "workspace-write" })]),
    /in-flight scope/,
  );
  await assert.rejects(
    scheduler.run([item("read-only-alias", rootA, { permission: "read-only" })]),
    /in-flight scope/,
  );

  // The only slot is quarantined, so a disjoint queued item must fail via its
  // queue deadline instead of waiting indefinitely for still-unconfirmed cleanup.
  const queueStarted = Date.now();
  const second = await scheduler.run([item("queued", rootB)]);
  const elapsed = Date.now() - queueStarted;
  assert.deepEqual(started, ["stuck"]);
  assert.equal(second[0].status, "timeout");
  assert.equal(second[0].runId, null);
  assert.equal(second[0].cleanupConfirmed, true);
  assert.ok(elapsed < CLEANUP_GRACE_MS + 500, `queued item took ${elapsed}ms`);

  // A later settlement confirms cleanup and releases the quarantined slot and
  // claim; the already-returned receipt stays explicitly unconfirmed.
  lateCleanup.resolve({ ok: false, runId: "run-stuck-late", usage: { totalTokens: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const after = await scheduler.run([item("after", rootA, { permission: "workspace-write" })]);
  assert.equal(after[0].status, "ok");
  assert.equal(after[0].runId, "run-after");
  assert.deepEqual(started, ["stuck", "after"]);
});

test("simultaneous runs reject same and parent-child writable scopes before execution", async () => {
  const root = makeRoot("concurrent-scope");
  const child = path.join(root, "child");
  mkdirSync(child);
  const starts = [];
  const gate = deferred();
  const scheduler = createBatchScheduler({
    maxParallel: 2,
    execute: async (received) => {
      starts.push(received.id);
      await gate.promise;
      return { ok: true, runId: `run-${received.id}` };
    },
  });

  const first = scheduler.run([item("parent", root, { permission: "workspace-write" })]);
  await assert.rejects(
    scheduler.run([item("same", root, { permission: "workspace-write" })]),
    /in-flight scope/,
  );
  await assert.rejects(
    scheduler.run([item("child", child, { permission: "workspace-write" })]),
    /in-flight scope/,
  );
  await assert.rejects(
    scheduler.run([item("read-only-child", child, { permission: "read-only" })]),
    /in-flight scope/,
  );
  await waitFor(() => starts.length === 1, "the parent item to start");
  gate.resolve();
  const receipts = await first;
  assert.deepEqual(starts, ["parent"]);
  assert.equal(receipts[0].status, "ok");
});

test("read-only scopes may overlap across simultaneous runs", async () => {
  const root = makeRoot("shared-read-only");
  const gates = new Map();
  const starts = [];
  let active = 0;
  let maxActive = 0;
  const scheduler = createBatchScheduler({
    maxParallel: 2,
    execute: async (received) => {
      starts.push(received.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gates.get(received.id).promise;
      active -= 1;
      return { ok: true, runId: `run-${received.id}` };
    },
  });
  for (const id of ["a", "b"]) gates.set(id, deferred());

  const first = scheduler.run([item("a", root)]);
  const second = scheduler.run([item("b", root)]);
  await waitFor(() => starts.length === 2, "both read-only items to start");
  assert.equal(maxActive, 2);
  gates.get("a").resolve();
  gates.get("b").resolve();

  const [firstReceipts, secondReceipts] = await Promise.all([first, second]);
  assert.equal(firstReceipts[0].status, "ok");
  assert.equal(secondReceipts[0].status, "ok");
});

test("external cancellation aborts the running item and never launches queued items", async () => {
  const rootA = makeRoot("cancel-a");
  const rootB = makeRoot("cancel-b");
  const controller = new AbortController();
  const started = [];
  let cancelledSignal = null;

  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received, { signal }) => {
      started.push(received.id);
      cancelledSignal = signal;
      if (received.id === "running") return new Promise(() => {});
      return { ok: true, runId: "should-not-run" };
    },
  });

  const pending = scheduler.run([item("running", rootA), item("queued", rootB)], {
    signal: controller.signal,
  });
  await waitFor(() => started.length === 1, "the first item to start");
  controller.abort();
  const receipts = await pending;

  assert.deepEqual(started, ["running"]);
  assert.equal(cancelledSignal.aborted, true);
  assert.deepEqual(receipts.map((receipt) => receipt.id), ["running", "queued"]);
  assert.equal(receipts[0].status, "cancelled");
  assert.notEqual(receipts[0].startedAt, null);
  assert.equal(receipts[0].cleanupConfirmed, false);
  assert.equal(receipts[0].quarantined, true);
  assert.equal(receipts[1].status, "cancelled");
  assert.equal(receipts[1].runId, null);
  assert.equal(receipts[1].result, null);
  assert.equal(receipts[1].cleanupConfirmed, true);
  assert.equal(receipts[1].quarantined, false);
});

test("an already-expired deadline performs validation but launches nothing", async () => {
  const root = makeRoot("deadline-expired");
  let calls = 0;
  const scheduler = createBatchScheduler({
    execute: async () => {
      calls += 1;
      return { ok: true, runId: "run" };
    },
  });

  const receipts = await scheduler.run([item("a", root), item("b", root)], {
    deadlineAt: Date.now() - 1,
  });
  assert.equal(calls, 0);
  assert.deepEqual(receipts.map((receipt) => receipt.status), ["timeout", "timeout"]);
  assert.ok(receipts.every((receipt) => receipt.timedOut === true));

  await assert.rejects(
    scheduler.run([item("bad", path.join(root, "missing"))], { deadlineAt: Date.now() - 1 }),
    /does not exist/,
  );
});

test("a deadline that expires during a batch stops queued launches", async () => {
  const rootA = makeRoot("deadline-a");
  const rootB = makeRoot("deadline-b");
  const started = [];
  const scheduler = createBatchScheduler({
    maxParallel: 1,
    execute: async (received) => {
      started.push(received.id);
      return new Promise(() => {});
    },
  });

  const receipts = await scheduler.run([item("running", rootA), item("queued", rootB)], {
    deadlineAt: Date.now() + 30,
  });
  assert.deepEqual(started, ["running"]);
  assert.deepEqual(receipts.map((receipt) => receipt.status), ["timeout", "timeout"]);
  assert.equal(receipts[0].cleanupConfirmed, false);
  assert.equal(receipts[0].quarantined, true);
  assert.equal(receipts[1].cleanupConfirmed, true);
  assert.equal(receipts[1].quarantined, false);
});

test("execute receives the normalized item and exactly signal/deadlineAt context", async () => {
  const root = makeRoot("context");
  const seen = [];
  const deadlineAt = Date.now() + 60_000;
  const scheduler = createBatchScheduler({
    execute: async (received, context) => {
      seen.push({ received, context });
      return { ok: true, runId: "run-context", usage: { totalTokens: 9 } };
    },
  });

  const receipts = await scheduler.run(
    [item("context", path.join(root, "."), { permission: "workspace-write", task: " exact task " })],
    { deadlineAt },
  );

  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0].context).sort(), ["deadlineAt", "signal"]);
  assert.equal(seen[0].context.deadlineAt, deadlineAt);
  assert.equal(seen[0].context.signal.aborted, false);
  assert.deepEqual(Object.keys(seen[0].received).sort(), ["cwd", "id", "permission", "task", "timeoutSec"]);
  assert.equal(seen[0].received.id, "context");
  assert.equal(seen[0].received.task, " exact task ");
  assert.equal(seen[0].received.cwd, realpathSync.native(root));
  assert.equal(seen[0].received.permission, "workspace-write");
  assert.ok(receipts[0].queueTimeMs >= 0);
  assert.equal(receipts[0].runId, "run-context");
});
