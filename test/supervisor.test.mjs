import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSupervisor } from "../src/supervisor.mjs";

const RAW_TRANSCRIPT = "RAW_TRANSCRIPT_MUST_NOT_BE_PERSISTED";

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "dsh-supervisor-"));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 5 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for supervisor state.");
    await delay(intervalMs);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function runResult(cwd, overrides = {}) {
  return {
    ok: true,
    exitCode: 0,
    timedOut: false,
    reason: "completed",
    sessionId: "session-1",
    text: RAW_TRANSCRIPT,
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 15,
    },
    tools: { read: 1 },
    wallSeconds: 0.1,
    workdir: cwd,
    permission: "workspace-write",
    label: "execute",
    backend: "local",
    runId: "run-1",
    runDir: path.join(cwd, "run-1"),
    logs: {
      prompt: path.join(cwd, "run-1", "prompt.txt"),
      stdout: path.join(cwd, "run-1", "stdout.jsonl"),
      stderr: path.join(cwd, "run-1", "stderr.log"),
      result: path.join(cwd, "run-1", "result.json"),
    },
    stderrTail: RAW_TRANSCRIPT,
    cleanupConfirmed: true,
    reportReceived: true,
    timings: { durationMs: 1 },
    ...overrides,
  };
}

function withDirs(t) {
  const cwd = tempDir();
  const jobsDir = tempDir();
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(jobsDir, { recursive: true, force: true });
  });
  return { cwd, jobsDir };
}

function readJobFiles(jobsDir) {
  return readdirSync(jobsDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(path.join(jobsDir, name), "utf8")));
}

function writeStaleOwnerLock(jobsDir, pid = 2_147_483_646) {
  writeFileSync(
    path.join(jobsDir, ".supervisor-owner.lock"),
    `${JSON.stringify({
      schema: "dsh-headless-mcp/supervisor-owner/v1",
      pid,
      hostname: os.hostname(),
      token: "stale-owner-token",
      createdAt: Date.now(),
    })}\n`,
  );
}

function writeAbandonedJob(jobsDir, cwd, state = "running") {
  const at = Date.now();
  const jobId = "abandoned-active-job";
  const job = {
    schema: "dsh-headless-mcp/supervised-run/v1",
    jobId,
    fingerprint: "abandoned-fingerprint",
    state,
    ok: null,
    createdAt: at,
    updatedAt: at,
    request: {
      task: "an abandoned active task",
      cwd,
      permission: "workspace-write",
      timeoutSec: 60,
      maxRepairs: 0,
      verification: null,
    },
    attempts: 1,
    repairs: 0,
    sessionId: "session-abandoned",
    runIds: ["run-abandoned"],
    lastRun: null,
    verification: null,
    checkpoint: {
      sessionId: "session-abandoned",
      runId: "run-abandoned",
      runDir: null,
      lastKnownRunIds: ["run-abandoned"],
      attempts: 1,
      repairs: 0,
      safe: true,
      recoverable: true,
      stopReason: null,
      verification: null,
      capturedAt: at,
    },
    waiting: null,
    error: null,
    cancelRequested: false,
    budget: { totalMs: 60_000, startedAt: at, consumedMs: 0 },
  };
  writeFileSync(path.join(jobsDir, `${jobId}.json`), `${JSON.stringify(job, null, 2)}\n`);
  return jobId;
}

function abortableRun(cwd, { delayMs = 0, result = {} } = {}) {
  return (options) =>
    new Promise((resolve) => {
      options.signal.addEventListener(
        "abort",
        () => {
          const finish = () =>
            resolve(
              runResult(cwd, {
                ok: false,
                exitCode: null,
                reason: "cancelled",
                sessionId: "session-cancelled",
                runId: "run-cancelled",
                cleanupConfirmed: true,
                reportReceived: false,
                ...result,
              }),
            );
          if (delayMs > 0) setTimeout(finish, delayMs);
          else finish();
        },
        { once: true },
      );
    });
}

test("start returns a job id immediately and duplicate starts stay quiet", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let calls = 0;
  const runTask = (options) => {
    calls += 1;
    return abortableRun(cwd)(options);
  };
  const verify = async () => ({ ok: true, exitCode: 0, summary: "unused" });
  const supervisor = createSupervisor({ runTask, verify, jobsDir, cleanupWaitMs: 200 });

  const request = {
    task: "write the implementation",
    cwd,
    permission: "workspace-write",
    timeoutSec: 30,
    verification: { command: "npm test" },
    maxRepairs: 1,
  };
  const jobId = await supervisor.start(request);

  assert.equal(typeof jobId, "string");
  const early = supervisor.status(jobId);
  assert.ok(["queued", "running"].includes(early.state));
  assert.equal(early.busy, true);

  const duplicateId = await supervisor.start({ ...request });
  assert.equal(duplicateId, jobId);
  await waitFor(() => calls === 1);
  assert.equal(supervisor.status(jobId).state, "running");

  const busyResume = await supervisor.resume(jobId);
  assert.equal(busyResume.resume.accepted, false);
  assert.equal(busyResume.resume.reason, "busy");

  const cancelled = await supervisor.cancel(jobId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.busy, false);
  await delay(20);
  assert.equal(calls, 1);
  assert.equal(supervisor.status(jobId).state, "cancelled");

  const documents = readJobFiles(jobsDir);
  assert.equal(documents.length, 1);
  assert.equal(JSON.stringify(documents[0]).includes(RAW_TRANSCRIPT), false);
  assert.equal(Object.hasOwn(documents[0].lastRun || {}, "text"), false);
});

test("definite failed verification triggers one same-session repair and then succeeds", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const sessions = [];
  const runTask = async (options) => {
    runCalls += 1;
    sessions.push(options.sessionId);
    return runResult(cwd, {
      sessionId: "session-same",
      runId: runCalls === 1 ? "run-a" : "run-b",
      runDir: path.join(cwd, runCalls === 1 ? "run-a" : "run-b"),
    });
  };
  const verify = async () => {
    verifyCalls += 1;
    if (verifyCalls === 1) {
      return { ok: false, exitCode: 1, summary: "one test failed" };
    }
    return { ok: true, exitCode: 0, summary: "all tests passed" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir });

  const jobId = await supervisor.start({
    task: "do the task",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "succeeded");

  const status = supervisor.status(jobId);
  assert.equal(status.state, "succeeded");
  assert.equal(status.ok, true);
  assert.equal(status.attempts, 2);
  assert.equal(status.repairs, 1);
  assert.equal(status.sessionId, "session-same");
  assert.deepEqual(status.runIds, ["run-a", "run-b"]);
  assert.equal(status.lastRunId, "run-b");
  assert.equal(status.verification.ok, true);
  assert.equal(status.verification.definite, true);
  assert.equal(status.checkpoint.recoverable, false);
  assert.equal(runCalls, 2);
  assert.equal(verifyCalls, 2);
  assert.deepEqual(sessions, [undefined, "session-same"]);

  const text = JSON.stringify(status);
  assert.equal(text.includes("do the task"), false);
  assert.equal(text.includes(RAW_TRANSCRIPT), false);
  const documents = readJobFiles(jobsDir);
  assert.equal(documents.length, 1);
  assert.equal(JSON.stringify(documents[0]).includes(RAW_TRANSCRIPT), false);
  assert.equal(Object.hasOwn(documents[0].lastRun, "text"), false);
});

test("a monotonic global budget stops verification failure before a repair", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let clock = 1_700_000_000_000;
  let runCalls = 0;
  let verifyCalls = 0;
  const runTask = async () => {
    runCalls += 1;
    return runResult(cwd, { sessionId: "session-budget", runId: "run-budget" });
  };
  const verify = async () => {
    verifyCalls += 1;
    clock += 31_000;
    return { ok: false, exitCode: 1, summary: "still failing" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir, now: () => clock });

  const jobId = await supervisor.start({
    task: "consume the budget",
    cwd,
    permission: "workspace-write",
    timeoutSec: 30,
    verification: { command: "npm test" },
    maxRepairs: 2,
  });
  await waitFor(() => supervisor.status(jobId).state === "failed");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "BUDGET_EXHAUSTED");
  assert.equal(status.state, "failed");
  assert.equal(status.ok, false);
  assert.equal(status.attempts, 1);
  assert.equal(status.repairs, 0);
  assert.equal(status.budget.exhausted, true);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 1);
});

test("opt-in repairs are capped by maxRepairs and then fail", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const runTask = async () => {
    runCalls += 1;
    return runResult(cwd, {
      sessionId: "session-repair-cap",
      runId: `run-${runCalls}`,
    });
  };
  const verify = async () => {
    verifyCalls += 1;
    return { ok: false, exitCode: 2, summary: "always failing" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir });

  const jobId = await supervisor.start({
    task: "fail repeatedly",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 2,
  });
  await waitFor(() => supervisor.status(jobId).state === "failed");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "REPAIRS_EXHAUSTED");
  assert.equal(status.attempts, 3);
  assert.equal(status.repairs, 2);
  assert.equal(runCalls, 3);
  assert.equal(verifyCalls, 3);
});

test("cancel holds the job active until the runner confirms cleanup", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  let aborted = false;
  const started = deferred();
  const runTask = (options) => {
    runCalls += 1;
    started.resolve();
    return new Promise((resolve) => {
      options.signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          setTimeout(() => resolve(runResult(cwd, {
            ok: false,
            exitCode: null,
            reason: "cancelled",
            sessionId: "session-cancelled",
            runId: "run-cancelled",
            cleanupConfirmed: true,
            reportReceived: false,
          })), 25);
        },
        { once: true },
      );
    });
  };
  const verify = async () => {
    verifyCalls += 1;
    return { ok: true, exitCode: 0, summary: "unused" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir, cleanupWaitMs: 500 });

  const jobId = await supervisor.start({
    task: "cancel me",
    cwd,
    permission: "workspace-write",
    timeoutSec: 30,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await started.promise;
  await waitFor(() => runCalls === 1);
  assert.equal(supervisor.hasActiveOrQuarantined(), true);

  const pendingCancel = supervisor.cancel(jobId);
  await waitFor(() => supervisor.status(jobId).state === "cancelling");
  const windingDown = supervisor.status(jobId);
  assert.equal(windingDown.cancelRequested, true);
  assert.equal(windingDown.state, "cancelling");
  assert.equal(windingDown.busy, true);
  assert.equal(readJobFiles(jobsDir)[0].cancelRequested, true);

  const cancelled = await pendingCancel;
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.cancelRequested, true);
  assert.equal(cancelled.error.code, "CANCELLED");
  assert.equal(cancelled.quarantined, false);
  assert.equal(aborted, true);
  await delay(30);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 0);
  assert.equal(supervisor.status(jobId).state, "cancelled");
  assert.equal(supervisor.hasActiveOrQuarantined(), false);

  const secondCancel = await supervisor.cancel(jobId);
  assert.equal(secondCancel.state, "cancelled");
  assert.equal(runCalls, 1);
});

test("an aborted run waits and continue accepts only the bound session id", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const sessions = [];
  const runTask = async (options) => {
    runCalls += 1;
    sessions.push(options.sessionId);
    if (runCalls === 1) {
      return runResult(cwd, {
        ok: false,
        exitCode: null,
        reason: "aborted",
        sessionId: "session-aborted",
        runId: "run-aborted",
        cleanupConfirmed: true,
        reportReceived: false,
      });
    }
    return runResult(cwd, { sessionId: "session-aborted", runId: "run-fresh" });
  };
  const verify = async () => {
    verifyCalls += 1;
    return { ok: true, exitCode: 0, summary: "ok" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir });

  const jobId = await supervisor.start({
    task: "abort then decide",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "waiting");

  const waiting = supervisor.status(jobId);
  assert.equal(waiting.waiting.reason, "aborted");
  assert.equal(waiting.resumable, true);
  assert.equal(waiting.checkpoint.sessionId, "session-aborted");
  assert.equal(waiting.checkpoint.lastKnownRunIds.includes("run-aborted"), true);
  await delay(30);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 0);

  const overridden = await supervisor.resume(jobId, {
    action: "continue",
    task: "continue it",
    sessionId: "attacker-chosen-session",
  });
  assert.equal(overridden.resume.accepted, false);
  assert.equal(overridden.resume.reason, "session-override");
  assert.equal(runCalls, 1);

  const resumed = await supervisor.resume(jobId, {
    action: "continue",
    task: "continue the known session",
    sessionId: "session-aborted",
  });
  assert.equal(resumed.resume.accepted, true);
  assert.equal(resumed.resume.action, "continue");
  await waitFor(() => supervisor.status(jobId).state === "succeeded");
  const status = supervisor.status(jobId);
  assert.equal(runCalls, 2);
  assert.equal(verifyCalls, 1);
  assert.equal(status.state, "succeeded");
  assert.deepEqual(sessions, [undefined, "session-aborted"]);
  assert.equal(status.sessionId, "session-aborted");
});

test("continue fails closed when the runner omits the bound session", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const runTask = async () => {
    runCalls += 1;
    if (runCalls === 1) {
      return runResult(cwd, {
        ok: false,
        exitCode: null,
        reason: "aborted",
        sessionId: "session-bound-continue",
        runId: "run-bound-continue",
        cleanupConfirmed: true,
        reportReceived: false,
      });
    }
    return runResult(cwd, {
      sessionId: undefined,
      runId: "run-missing-continue",
    });
  };
  const supervisor = createSupervisor({
    runTask,
    verify: async () => {
      verifyCalls += 1;
      return { ok: true, exitCode: 0, summary: "unused" };
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "continue but lose the session",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "waiting");

  const resumed = await supervisor.resume(jobId, {
    action: "continue",
    task: "continue the bound session",
    sessionId: "session-bound-continue",
  });
  assert.equal(resumed.resume.accepted, true);
  assert.equal(resumed.resume.action, "continue");
  await waitFor(() => supervisor.status(jobId).state === "failed");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "SESSION_MISMATCH");
  assert.equal(status.sessionId, "session-bound-continue");
  assert.equal(runCalls, 2);
  assert.equal(verifyCalls, 0);
  await supervisor.close();
});

test("load quarantines abandoned active jobs and recovers a dead owner lock", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const jobId = writeAbandonedJob(jobsDir, cwd, "running");
  writeStaleOwnerLock(jobsDir);

  let runCalls = 0;
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, { sessionId: "session-after-restart", runId: "run-after-restart" });
    },
    verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
    jobsDir,
  });

  const quarantined = supervisor.status(jobId);
  assert.equal(quarantined.state, "quarantined");
  assert.equal(quarantined.quarantined, true);
  assert.equal(quarantined.waiting, null);
  assert.equal(quarantined.resumable, false);
  assert.equal(quarantined.cancelRequested, true);
  assert.equal(quarantined.checkpoint.safe, false);
  assert.equal(quarantined.checkpoint.recoverable, false);
  assert.equal(quarantined.error.code, "QUARANTINED");
  assert.equal(quarantined.quarantine.reason, "abandoned-active");
  await delay(30);
  assert.equal(runCalls, 0);

  const resumed = await supervisor.resume(jobId, { action: "restart" });
  assert.equal(resumed.resume.accepted, false);
  assert.equal(resumed.resume.reason, "quarantined");

  await assert.rejects(
    supervisor.start({
      task: "must not overlap the quarantined workspace",
      cwd,
      permission: "workspace-write",
      timeoutSec: 30,
    }),
    (error) => error.code === "WORKSPACE_BUSY" && error.jobId === jobId,
  );

  const document = readJobFiles(jobsDir).find((item) => item.jobId === jobId);
  assert.equal(document.state, "quarantined");
  assert.equal(document.checkpoint.safe, false);
  assert.equal(document.checkpoint.recoverable, false);
  await supervisor.close();
});

test("a jobsDir has one live owner and close releases it explicitly", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const first = createSupervisor({
    runTask: async () => runResult(cwd),
    verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
    jobsDir,
  });

  assert.throws(
    () =>
      createSupervisor({
        runTask: async () => runResult(cwd),
        verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
        jobsDir,
      }),
    (error) => error.code === "ELOCKED",
  );

  await first.close();
  await assert.rejects(first.start({ task: "closed", cwd, timeoutSec: 30 }), /closed/);

  const second = createSupervisor({
    runTask: async () => runResult(cwd, { sessionId: "session-owner-2", runId: "run-owner-2" }),
    verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
    jobsDir,
  });
  const jobId = await second.start({
    task: "new owner",
    cwd,
    permission: "workspace-write",
    timeoutSec: 30,
  });
  await waitFor(() => second.status(jobId).state === "succeeded");
  await second.close();
});

test("cancel with an uncooperative runner quarantines and blocks overlap", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const started = deferred();
  let runCalls = 0;
  const supervisor = createSupervisor({
    runTask: () => {
      runCalls += 1;
      started.resolve();
      return new Promise(() => {});
    },
    verify: async () => ({ ok: true, exitCode: 0, summary: "unused" }),
    jobsDir,
    cleanupWaitMs: 40,
  });

  const jobId = await supervisor.start({
    task: "ignore the abort",
    cwd,
    permission: "workspace-write",
    timeoutSec: 30,
  });
  await started.promise;
  await waitFor(() => runCalls === 1);

  const startedAt = Date.now();
  const cancelled = await supervisor.cancel(jobId);
  assert.ok(Date.now() - startedAt < 2000, "cancel caller wait must be bounded");
  assert.equal(cancelled.state, "quarantined");
  assert.equal(cancelled.cancelRequested, true);
  assert.equal(cancelled.resumable, false);
  assert.equal(cancelled.checkpoint.safe, false);
  assert.equal(cancelled.quarantine.reason, "cancel-cleanup-unconfirmed");

  await assert.rejects(
    supervisor.start({
      task: "a different task in the same workspace",
      cwd,
      permission: "workspace-write",
      timeoutSec: 30,
    }),
    (error) => error.code === "WORKSPACE_BUSY",
  );
  const resumed = await supervisor.resume(jobId);
  assert.equal(resumed.resume.accepted, false);
  assert.equal(resumed.resume.reason, "quarantined");

  await delay(30);
  assert.equal(supervisor.status(jobId).state, "quarantined");
  assert.equal(runCalls, 1);
  await supervisor.close();
});

test("a timeout without cleanup confirmation quarantines the job", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const started = deferred();
  const supervisor = createSupervisor({
    runTask: () => {
      started.resolve();
      return new Promise(() => {});
    },
    verify: async () => ({ ok: true, exitCode: 0, summary: "unused" }),
    jobsDir,
    cleanupWaitMs: 30,
  });

  const jobId = await supervisor.start({
    task: "run past the budget",
    cwd,
    permission: "workspace-write",
    timeoutSec: 0.05,
  });
  await started.promise;
  await waitFor(() => supervisor.status(jobId).state === "quarantined");

  const status = supervisor.status(jobId);
  assert.equal(status.quarantined, true);
  assert.equal(status.quarantine.reason, "timeout-cleanup-unconfirmed");
  assert.equal(status.error.code, "QUARANTINED");
  assert.equal(status.checkpoint.safe, false);
  assert.equal(status.resumable, false);
  await supervisor.close();
});

test("start cannot overlap an active or nested canonical workspace scope", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  const supervisor = createSupervisor({
    runTask: (options) => {
      runCalls += 1;
      if (runCalls === 1) return abortableRun(cwd)(options);
      return Promise.resolve(
        runResult(cwd, { sessionId: "session-second", runId: "run-second" }),
      );
    },
    verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
    jobsDir,
    cleanupWaitMs: 200,
  });

  const request = {
    task: "first job in the workspace",
    cwd,
    permission: "workspace-write",
    timeoutSec: 30,
  };
  const jobId = await supervisor.start(request);
  assert.equal(await supervisor.start({ ...request }), jobId);

  await assert.rejects(
    supervisor.start({ ...request, task: "a second different job" }),
    (error) => error.code === "WORKSPACE_BUSY" && error.jobId === jobId,
  );
  await assert.rejects(
    supervisor.start({
      ...request,
      task: "a nested workspace job",
      cwd: path.join(cwd, "nested"),
    }),
    (error) => error.code === "WORKSPACE_BUSY",
  );

  const cancelled = await supervisor.cancel(jobId);
  assert.equal(cancelled.state, "cancelled");
  const secondId = await supervisor.start({ ...request, task: "after cleanup" });
  await waitFor(() => supervisor.status(secondId).state === "succeeded");
  assert.equal(supervisor.status(secondId).state, "succeeded");
  await supervisor.close();
});

test("an absent nested workspace under a real parent alias conflicts with its target", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const realParent = path.join(cwd, "real-parent");
  const aliasParent = path.join(cwd, "alias-parent");
  mkdirSync(realParent, { recursive: true });
  symlinkSync(realParent, aliasParent, process.platform === "win32" ? "junction" : "dir");

  let runCalls = 0;
  const supervisor = createSupervisor({
    runTask: (options) => {
      runCalls += 1;
      if (runCalls === 1) return abortableRun(realParent)(options);
      return Promise.resolve(
        runResult(realParent, { sessionId: "session-alias", runId: "run-alias" }),
      );
    },
    verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
    jobsDir,
    cleanupWaitMs: 200,
  });

  const holder = await supervisor.start({
    task: "hold the real parent scope",
    cwd: realParent,
    permission: "workspace-write",
    timeoutSec: 30,
  });
  await assert.rejects(
    supervisor.start({
      task: "absent nested path reached through the alias",
      cwd: path.join(aliasParent, "absent", "nested"),
      permission: "workspace-write",
      timeoutSec: 30,
    }),
    (error) => error.code === "WORKSPACE_BUSY" && error.jobId === holder,
  );

  const cancelled = await supervisor.cancel(holder);
  assert.equal(cancelled.state, "cancelled");
  await supervisor.close();
});

test("an uncertain verification waits and resume re-runs only trusted verification", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const runTask = async () => {
    runCalls += 1;
    return runResult(cwd, { sessionId: "session-uncertain", runId: "run-uncertain" });
  };
  const verify = async () => {
    verifyCalls += 1;
    if (verifyCalls === 1) throw Object.assign(new Error("verifier unavailable"), { code: "EVERIFY" });
    return { ok: true, exitCode: 0, summary: "ok now" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir });

  const jobId = await supervisor.start({
    task: "verify twice",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 0,
  });
  await waitFor(() => supervisor.status(jobId).state === "waiting");

  const waiting = supervisor.status(jobId);
  assert.equal(waiting.waiting.reason, "verification-uncertain");
  assert.equal(waiting.resumable, true);
  assert.equal(waiting.checkpoint.sessionId, "session-uncertain");
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 1);

  const resumed = await supervisor.resume(jobId);
  assert.equal(resumed.resume.accepted, true);
  assert.equal(resumed.resume.action, "verify");
  await waitFor(() => supervisor.status(jobId).state === "succeeded");
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 2);
});

test("a request without verification succeeds without calling verify", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, { sessionId: "session-no-verify", runId: "run-no-verify" });
    },
    verify: async () => {
      verifyCalls += 1;
      return { ok: true, exitCode: 0, summary: "unused" };
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "no verification needed",
    cwd,
    permission: "workspace-write",
    timeoutSec: 30,
  });
  await waitFor(() => supervisor.status(jobId).state === "succeeded");
  const status = supervisor.status(jobId);
  assert.equal(status.ok, true);
  assert.equal(status.checkpoint.stopReason, "completed");
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 0);
});

test("a repair that switches sessions fails closed instead of verifying it", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const runTask = async () => {
    runCalls += 1;
    return runResult(cwd, {
      sessionId: runCalls === 1 ? "session-original" : "session-switched",
      runId: `run-mismatch-${runCalls}`,
    });
  };
  const verify = async () => {
    verifyCalls += 1;
    return { ok: false, exitCode: 1, summary: "failed" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir });

  const jobId = await supervisor.start({
    task: "must stay in one session",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "failed");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "SESSION_MISMATCH");
  assert.equal(status.sessionId, "session-original");
  assert.equal(status.attempts, 2);
  assert.equal(status.repairs, 1);
  assert.equal(runCalls, 2);
  assert.equal(verifyCalls, 1);
});

test("a repair that omits the resumed session fails closed", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const runTask = async () => {
    runCalls += 1;
    return runResult(cwd, {
      sessionId: runCalls === 1 ? "session-original" : undefined,
      runId: `run-missing-session-${runCalls}`,
    });
  };
  const verify = async () => {
    verifyCalls += 1;
    return { ok: false, exitCode: 1, summary: "failed" };
  };
  const supervisor = createSupervisor({ runTask, verify, jobsDir });

  const jobId = await supervisor.start({
    task: "repair must return the resumed session",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "failed");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "SESSION_MISMATCH");
  assert.equal(status.attempts, 2);
  assert.equal(status.repairs, 1);
  assert.equal(runCalls, 2);
  assert.equal(verifyCalls, 1);
});

test("ok:true with a null exit code is never a definite verification success", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, { sessionId: "session-null-exit", runId: "run-null-exit" });
    },
    verify: async () => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        return { ok: true, exitCode: null, summary: "ambiguous success" };
      }
      return { ok: true, exitCode: 0, summary: "definite success" };
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "do not trust a null exit code",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "waiting");

  const waiting = supervisor.status(jobId);
  assert.equal(waiting.waiting.reason, "verification-uncertain");
  assert.equal(waiting.verification.ok, true);
  assert.equal(waiting.verification.exitCode, null);
  assert.equal(waiting.verification.definite, false);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 1);
  assert.equal(waiting.repairs, 0);

  const resumed = await supervisor.resume(jobId);
  assert.equal(resumed.resume.accepted, true);
  assert.equal(resumed.resume.action, "verify");
  await waitFor(() => supervisor.status(jobId).state === "succeeded");
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 2);
  await supervisor.close();
});

test("a run with cleanupConfirmed:false quarantines before verification or repair", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, {
        ok: true,
        cleanupConfirmed: false,
        sessionId: "session-unclean-run",
        runId: "run-unclean-run",
      });
    },
    verify: async () => {
      verifyCalls += 1;
      return { ok: false, exitCode: 1, summary: "must not be called" };
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "unconfirmed run cleanup",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 2,
  });
  await waitFor(() => supervisor.status(jobId).state === "quarantined");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "QUARANTINED");
  assert.equal(status.quarantine.reason, "cleanup-unconfirmed");
  assert.equal(status.checkpoint.safe, false);
  assert.equal(status.resumable, false);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 0);
  assert.equal(status.repairs, 0);
  assert.equal(supervisor.hasActiveOrQuarantined(), true);
  await assert.rejects(
    supervisor.start({
      task: "blocked after unclean run",
      cwd,
      permission: "workspace-write",
      timeoutSec: 30,
    }),
    (error) => error.code === "WORKSPACE_BUSY",
  );

  await supervisor.close();
  const reopened = createSupervisor({
    runTask: async () => runResult(cwd),
    verify: async () => ({ ok: true, exitCode: 0, summary: "unused" }),
    jobsDir,
  });
  assert.equal(reopened.hasActiveOrQuarantined(), true);
  await reopened.close();
});

test("verification with cleanupConfirmed:false quarantines without repair", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, {
        sessionId: "session-unclean-verify",
        runId: "run-unclean-verify",
      });
    },
    verify: async () => {
      verifyCalls += 1;
      return {
        ok: false,
        exitCode: 1,
        cleanupConfirmed: false,
        summary: "verification leaked a process",
      };
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "unconfirmed verification cleanup",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 2,
  });
  await waitFor(() => supervisor.status(jobId).state === "quarantined");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "QUARANTINED");
  assert.equal(status.quarantine.reason, "verify-cleanup-unconfirmed");
  assert.equal(status.resumable, false);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 1);
  assert.equal(status.repairs, 0);
  assert.equal(supervisor.hasActiveOrQuarantined(), true);
  await supervisor.close();
});

test("run success requires a zero exit code; null or missing is uncertain", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const runTask = async () => {
    runCalls += 1;
    return runResult(cwd, {
      exitCode: runCalls === 1 ? null : undefined,
      sessionId: "session-bad-exit",
      runId: `run-bad-exit-${runCalls}`,
    });
  };
  const supervisor = createSupervisor({
    runTask,
    verify: async () => {
      verifyCalls += 1;
      return { ok: true, exitCode: 0, summary: "must not run" };
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "ok without a zero exit",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "waiting");
  let status = supervisor.status(jobId);
  assert.equal(status.error.code, "INCONSISTENT_RUN_RESULT");
  assert.equal(status.lastRun.exitCode, null);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 0);

  const resumed = await supervisor.resume(jobId, { action: "restart" });
  assert.equal(resumed.resume.accepted, true);
  await waitFor(
    () => runCalls === 2 && supervisor.status(jobId).state === "waiting",
  );
  status = supervisor.status(jobId);
  assert.equal(status.error.code, "INCONSISTENT_RUN_RESULT");
  assert.equal(status.lastRun.exitCode, null);
  assert.equal(runCalls, 2);
  assert.equal(verifyCalls, 0);
  await supervisor.close();
});

test("verification failures are definite only with a positive exit code", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const results = [
    { ok: false, exitCode: 0, summary: "zero exit" },
    { ok: false, exitCode: -1, summary: "negative exit" },
    { ok: false, exitCode: 1, timedOut: true, summary: "timed out" },
    { ok: false, exitCode: 1, reason: "aborted", summary: "aborted" },
    { ok: false, exitCode: 1, summary: "definite failure" },
  ];
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, {
        sessionId: "session-verify-exits",
        runId: "run-verify-exits",
      });
    },
    verify: async () => {
      const result = results[verifyCalls];
      verifyCalls += 1;
      return result;
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "strict verification exits",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 0,
  });

  for (let index = 0; index < 4; index += 1) {
    await waitFor(() => supervisor.status(jobId).state === "waiting");
    const waiting = supervisor.status(jobId);
    assert.equal(waiting.waiting.reason, "verification-uncertain");
    assert.equal(waiting.verification.definite, false);
    assert.equal(waiting.repairs, 0);
    assert.equal(runCalls, 1);
    const resumed = await supervisor.resume(jobId);
    assert.equal(resumed.resume.accepted, true);
    assert.equal(resumed.resume.action, "verify");
  }

  await waitFor(() => supervisor.status(jobId).state === "failed");
  const failed = supervisor.status(jobId);
  assert.equal(failed.error.code, "VERIFICATION_FAILED");
  assert.equal(failed.verification.definite, true);
  assert.equal(failed.repairs, 0);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 5);
  await supervisor.close();
});

test("sessionObserved:false is not trusted as a repaired or continued session", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  let runCalls = 0;
  let verifyCalls = 0;
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, {
        sessionId: "session-echoed",
        sessionObserved: runCalls === 1,
        runId: `run-session-observed-${runCalls}`,
      });
    },
    verify: async () => {
      verifyCalls += 1;
      return { ok: false, exitCode: 1, summary: "failed" };
    },
    jobsDir,
  });

  const jobId = await supervisor.start({
    task: "do not trust an echoed session",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
    maxRepairs: 1,
  });
  await waitFor(() => supervisor.status(jobId).state === "failed");

  const status = supervisor.status(jobId);
  assert.equal(status.error.code, "SESSION_MISMATCH");
  assert.equal(status.attempts, 2);
  assert.equal(status.repairs, 1);
  assert.equal(runCalls, 2);
  assert.equal(verifyCalls, 1);
  await supervisor.close();
});

test("empty or unprovable owner and recovery locks fail closed", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const ownerLock = path.join(jobsDir, ".supervisor-owner.lock");
  const recoveryLock = path.join(jobsDir, ".supervisor-recovery.lock");
  const create = () =>
    createSupervisor({
      runTask: async () => runResult(cwd),
      verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
      jobsDir,
    });

  writeFileSync(ownerLock, "");
  assert.throws(create, (error) => error.code === "ELOCKED");
  rmSync(ownerLock, { force: true });

  writeFileSync(ownerLock, "{not valid json\n");
  assert.throws(create, (error) => error.code === "ELOCKED");
  rmSync(ownerLock, { force: true });

  writeFileSync(
    ownerLock,
    `${JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "live" })}\n`,
  );
  assert.throws(create, (error) => error.code === "ELOCKED");
  rmSync(ownerLock, { force: true });

  writeStaleOwnerLock(jobsDir);
  writeFileSync(recoveryLock, "");
  assert.throws(create, (error) => error.code === "ELOCKED");
  rmSync(recoveryLock, { force: true });

  writeFileSync(
    recoveryLock,
    `${JSON.stringify({
      pid: 2_147_483_646,
      hostname: os.hostname(),
      token: "dead-recovery-lock",
    })}\n`,
  );
  assert.throws(create, (error) => error.code === "ELOCKED");
  assert.match(readFileSync(recoveryLock, "utf8"), /dead-recovery-lock/);
  rmSync(recoveryLock, { force: true });

  const recovered = create();
  await recovered.close();
});

test("close uses the current invocation and quarantines a verifier that ignores abort", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const verifyStarted = deferred();
  let runCalls = 0;
  let verifyCalls = 0;
  const supervisor = createSupervisor({
    runTask: async () => {
      runCalls += 1;
      return runResult(cwd, {
        sessionId: "session-close-verify",
        runId: "run-close-verify",
        cleanupConfirmed: true,
      });
    },
    verify: () => {
      verifyCalls += 1;
      verifyStarted.resolve();
      return new Promise(() => {});
    },
    jobsDir,
    cleanupWaitMs: 40,
  });

  const jobId = await supervisor.start({
    task: "verify ignores close",
    cwd,
    permission: "workspace-write",
    timeoutSec: 60,
    verification: { command: "npm test" },
  });
  await verifyStarted.promise;
  await waitFor(() => supervisor.status(jobId).state === "verifying");
  assert.equal(supervisor.status(jobId).lastRun.cleanupConfirmed, true);
  assert.equal(runCalls, 1);
  assert.equal(verifyCalls, 1);

  await supervisor.close();
  const closed = supervisor.status(jobId);
  assert.equal(closed.state, "quarantined");
  assert.equal(closed.quarantine.reason, "owner-closed");
  assert.equal(closed.checkpoint.safe, false);

  const reopened = createSupervisor({
    runTask: async () => runResult(cwd),
    verify: async () => ({ ok: true, exitCode: 0, summary: "unused" }),
    jobsDir,
  });
  assert.equal(reopened.status(jobId).state, "quarantined");
  assert.equal(reopened.hasActiveOrQuarantined(), true);
  await assert.rejects(
    reopened.start({
      task: "must not overlap after unclean close",
      cwd,
      permission: "workspace-write",
      timeoutSec: 30,
    }),
    (error) => error.code === "WORKSPACE_BUSY",
  );
  await reopened.close();
});

test("invalid repair bounds and untrusted verification shapes are rejected", async (t) => {
  const { cwd, jobsDir } = withDirs(t);
  const supervisor = createSupervisor({
    runTask: async () => runResult(cwd),
    verify: async () => ({ ok: true, exitCode: 0, summary: "ok" }),
    jobsDir,
  });

  await assert.rejects(
    supervisor.start({
      task: "too many repairs",
      cwd,
      permission: "workspace-write",
      timeoutSec: 30,
      maxRepairs: 3,
    }),
    /must not exceed 2/,
  );
  await assert.rejects(
    supervisor.start({
      task: "raw command string",
      cwd,
      permission: "workspace-write",
      timeoutSec: 30,
      verification: "npm test",
    }),
    /trusted command descriptor/,
  );
  assert.equal(readdirSync(jobsDir).filter((name) => name.endsWith(".json")).length, 0);
});
