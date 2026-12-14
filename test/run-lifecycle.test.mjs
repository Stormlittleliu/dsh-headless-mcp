import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { runHeadless, runPlan, runShell } from "../src/core.mjs";
import { createLifecycleState, createProcessLifecycle, killProcessTree } from "../src/run-lifecycle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
if (process.platform !== "win32") chmodSync(mockCli, 0o755);
const slow = process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30";
const plan = { goal: "g", steps: [{ title: "t", action: "a" }], acceptance: ["a"] };

const savedEnv = { ...process.env };

function fakeClock(start = 1000) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
      return value;
    },
  };
}

function setup(t, extra = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "dsh-lifecycle-test-"));
  process.env = {
    ...savedEnv,
    DSH_CLI: mockCli,
    DEEPSEEK_API_KEY: "test-key",
    DSH_HEADLESS_HOME: path.join(root, "home"),
    DSH_HEADLESS_RUNS: path.join(root, "runs"),
    DSH_HEADLESS_LEDGER: path.join(root, "ledger.jsonl"),
    DSH_HEADLESS_TEST: "1",
    MOCK_DSH_MODE: "ok",
    ...extra,
  };
  t.after(() => {
    process.env = { ...savedEnv };
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

const PROBE_CLI_SOURCE = `
import fs from "node:fs";

const args = process.argv.slice(2);
const patches = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--patch" && index + 1 < args.length) {
    patches.push(args[index + 1]);
    index += 1;
  }
}
if (process.env.PROBE_MARKER) fs.writeFileSync(process.env.PROBE_MARKER, "launched\\n");
if (process.env.PROBE_ARG_LOG) {
  fs.appendFileSync(process.env.PROBE_ARG_LOG, JSON.stringify({ args, patches }) + "\\n");
}
try {
  fs.readFileSync(0, "utf8");
} catch {}
const sessionId = process.env.PROBE_SESSION;
if (sessionId) {
  process.stdout.write(JSON.stringify({ type: "session", sessionId }) + "\\n");
  process.stdout.write(
    JSON.stringify({ type: "final", sessionId, reason: { kind: "completed" }, text: "PROBE-OK" }) + "\\n",
  );
}
`;

function createProbeCli(root) {
  const script = path.join(root, "probe-dsh.mjs");
  writeFileSync(script, PROBE_CLI_SOURCE, "utf8");
  if (process.platform === "win32") {
    const wrapper = path.join(root, "probe-dsh.cmd");
    writeFileSync(wrapper, `@echo off\r\nnode "${script}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(root, "probe-dsh.sh");
  writeFileSync(wrapper, `#!/bin/sh\nexec node "${script}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.exitCode = null;
    this.signalCode = null;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new PassThrough();
  }
}

function fakeKiller({ exitCode = 0, emitsClose = true } = {}) {
  const killer = new EventEmitter();
  killer.kill = () => {};
  if (emitsClose) setImmediate(() => killer.emit("close", exitCode, null));
  return killer;
}

test("killProcessTree: a stop that raced an observed exit is not confirmed", async () => {
  const child = new FakeChild();
  child.exitCode = 0;
  const result = await killProcessTree(child, {
    spawnKiller: () => {
      throw new Error("must not launch taskkill for an already-exited child");
    },
  });
  assert.equal(result.attempted, false);
  assert.equal(result.alreadyExited, true);
  assert.equal(result.terminated, true);
  assert.equal(result.confirmed, false);
});

test("killProcessTree (win32): taskkill must exit 0 without timeout/error", async () => {
  const base = {
    platform: "win32",
    killGraceMs: 200,
    waitForExit: Promise.resolve(),
  };

  const ok = await killProcessTree(new FakeChild(), { ...base, spawnKiller: () => fakeKiller({ exitCode: 0 }) });
  assert.equal(ok.terminated, true);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.confirmed, true);

  const nonZero = await killProcessTree(new FakeChild(), { ...base, spawnKiller: () => fakeKiller({ exitCode: 1 }) });
  assert.equal(nonZero.terminated, true);
  assert.equal(nonZero.exitCode, 1);
  assert.equal(nonZero.confirmed, false, "non-zero taskkill exit must not confirm cleanup");

  const hung = await killProcessTree(new FakeChild(), {
    ...base,
    killGraceMs: 20,
    spawnKiller: () => fakeKiller({ emitsClose: false }),
  });
  assert.equal(hung.timedOut, true);
  assert.equal(hung.terminated, true);
  assert.equal(hung.confirmed, false, "timed-out taskkill must not confirm cleanup");

  const spawnFailed = await killProcessTree(new FakeChild(), {
    ...base,
    spawnKiller: () => {
      throw new Error("spawn failed");
    },
  });
  assert.equal(spawnFailed.attempted, false);
  assert.equal(spawnFailed.confirmed, false);
});

test("killProcessTree (posix): group signal success is required for confirmation", async () => {
  const base = {
    platform: "linux",
    killGraceMs: 200,
    waitForExit: Promise.resolve(),
  };

  let childKills = 0;
  const groupOk = await killProcessTree(new FakeChild(), {
    ...base,
    killGroup: () => true,
    killChild: () => {
      childKills += 1;
      return true;
    },
  });
  assert.equal(groupOk.terminated, true);
  assert.equal(groupOk.groupSignaled, true);
  assert.equal(groupOk.confirmed, true);
  assert.equal(childKills, 0);

  const fallbackOnly = await killProcessTree(new FakeChild(), {
    ...base,
    killGroup: () => {
      throw new Error("ESRCH: no group");
    },
    killChild: () => true,
  });
  assert.equal(fallbackOnly.terminated, true);
  assert.equal(fallbackOnly.groupSignaled, false);
  assert.equal(fallbackOnly.fallbackAttempted, true);
  assert.equal(fallbackOnly.fallbackSucceeded, true);
  assert.equal(fallbackOnly.confirmed, false, "a per-child fallback never confirms group cleanup");

  const fallbackFailed = await killProcessTree(new FakeChild(), {
    ...base,
    killGroup: () => {
      throw new Error("ESRCH: no group");
    },
    killChild: () => {
      throw new Error("ESRCH: no child");
    },
  });
  assert.equal(fallbackFailed.terminated, true);
  assert.equal(fallbackFailed.fallbackAttempted, true);
  assert.equal(fallbackFailed.fallbackSucceeded, false);
  assert.equal(fallbackFailed.sent, false);
  assert.equal(fallbackFailed.confirmed, false);
});

test("pure lifecycle: deadline wins and a late final cannot change the winner", () => {
  const clock = fakeClock();
  const state = createLifecycleState({ now: clock.now, startedAt: clock.now() });
  state.observeEvent("session", clock.now());
  clock.advance(20);
  state.observeEvent("status", clock.now());
  clock.advance(5);
  assert.equal(state.observeDeadline(clock.now()), true);
  clock.advance(10);
  state.observeFinal({ type: "final", sessionId: "late", reason: { kind: "completed" }, text: "late text" }, clock.now());
  const snapshot = state.snapshot();

  assert.equal(snapshot.winner, "deadline");
  assert.equal(snapshot.timedOut, true);
  assert.equal(snapshot.aborted, false);
  assert.equal(snapshot.deadlinePhase, "before-final");
  assert.equal(snapshot.finalReason, "completed");
  assert.equal(snapshot.reportReceived, true);
  assert.equal(snapshot.timings.spawn, 0);
  assert.equal(snapshot.timings.firstEvent, 0);
  assert.equal(snapshot.timings.deadline, 25);
  assert.equal(snapshot.timings.final, 35);
  assert.equal(snapshot.timings.exit, null);
});

test("pure lifecycle: first of exit, error, deadline, and abort is frozen", () => {
  const clock = fakeClock();
  const exitFirst = createLifecycleState({ now: clock.now, startedAt: clock.now() });
  exitFirst.observeExit(0, null, clock.now());
  clock.advance(10);
  exitFirst.observeDeadline(clock.now());
  exitFirst.observeAbort(new Error("late abort"), clock.now());
  assert.equal(exitFirst.snapshot().winner, "exit");
  assert.equal(exitFirst.snapshot().timedOut, false);
  assert.equal(exitFirst.snapshot().aborted, false);

  const errorFirst = createLifecycleState({ now: clock.now, startedAt: clock.now() });
  errorFirst.observeError(new Error("spawn failed"), clock.now());
  clock.advance(10);
  errorFirst.observeAbort("late", clock.now());
  assert.equal(errorFirst.snapshot().winner, "error");
  assert.equal(errorFirst.snapshot().error.message, "spawn failed");

  const abortFirst = createLifecycleState({ now: clock.now, startedAt: clock.now() });
  abortFirst.observeAbort(new Error("cancel"), clock.now());
  clock.advance(10);
  abortFirst.observeDeadline(clock.now());
  assert.equal(abortFirst.snapshot().winner, "abort");
  assert.equal(abortFirst.snapshot().aborted, true);
  assert.equal(abortFirst.snapshot().timedOut, false);
});

test("pure lifecycle: final before deadline records after-final phase", () => {
  const clock = fakeClock();
  const state = createLifecycleState({ now: clock.now, startedAt: clock.now() });
  state.observeEvent("status", clock.now());
  clock.advance(5);
  state.observeFinal({ type: "final", reason: { kind: "completed" } }, clock.now());
  clock.advance(5);
  assert.equal(state.observeDeadline(clock.now()), true);
  const snapshot = state.snapshot();
  assert.equal(snapshot.deadlinePhase, "after-final");
  assert.equal(snapshot.finalReason, "completed");
  assert.equal(snapshot.timings.final, 5);
  assert.equal(snapshot.timings.deadline, 10);
});

test("lifecycle drain: exit without close expires independent grace and destroys pipes", async () => {
  const child = new FakeChild();
  const lifecycle = createProcessLifecycle(child, { timeoutMs: 0, drainGraceMs: 30 });
  const started = performance.now();
  child.exitCode = 0;
  child.emit("exit", 0, null);
  const summary = await lifecycle.done;
  assert.equal(summary.winner, "exit");
  assert.equal(summary.drainTimedOut, true);
  assert.equal(summary.cleanupConfirmed, false, "a drain timeout must revoke cleanup assurance");
  assert.notEqual(summary.timings.exit, null);
  assert.equal(summary.timings.close, null);
  assert.ok(performance.now() - started < 2000, "drain grace must stay bounded");
});

test("lifecycle drain: close before grace records a normal close", async () => {
  const child = new FakeChild();
  const lifecycle = createProcessLifecycle(child, { timeoutMs: 0, drainGraceMs: 1000 });
  child.exitCode = 0;
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  const summary = await lifecycle.done;
  assert.equal(summary.winner, "exit");
  assert.equal(summary.drainTimedOut, false);
  assert.equal(summary.cleanupConfirmed, true);
  assert.notEqual(summary.timings.close, null);
});

test("lifecycle timeout kills once and waits for the own child to terminate", async () => {
  const child = new FakeChild();
  let kills = 0;
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: 25,
    drainGraceMs: 50,
    killGraceMs: 1000,
    kill: async (target) => {
      kills += 1;
      setImmediate(() => {
        target.signalCode = "SIGKILL";
        target.emit("exit", null, "SIGKILL");
        target.emit("close", null, "SIGKILL");
      });
      return { attempted: true, confirmed: true, terminated: true, pid: target.pid, tool: "fake" };
    },
  });
  const summary = await lifecycle.done;
  assert.equal(kills, 1);
  assert.equal(summary.winner, "deadline");
  assert.equal(summary.timedOut, true);
  assert.equal(summary.deadlinePhase, "before-first-event");
  assert.notEqual(summary.timings.deadline, null);
  assert.equal(summary.cleanupConfirmed, true);
  assert.equal(summary.drainTimedOut, false);
});

test("lifecycle exit clears the execution timer before the deadline", async () => {
  const child = new FakeChild();
  let kills = 0;
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: 25,
    drainGraceMs: 20,
    killGraceMs: 1000,
    kill: async () => {
      kills += 1;
      return { attempted: true, confirmed: true, terminated: true };
    },
  });
  child.exitCode = 0;
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  const summary = await lifecycle.done;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(kills, 0);
  assert.equal(summary.timedOut, false);
  assert.equal(summary.winner, "exit");
});

test("lifecycle abort freezes the abort winner and clears the deadline", async () => {
  const child = new FakeChild();
  const controller = new AbortController();
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: 25,
    signal: controller.signal,
    drainGraceMs: 20,
    killGraceMs: 1000,
    kill: async (target) => {
      setImmediate(() => {
        target.signalCode = "SIGKILL";
        target.emit("exit", null, "SIGKILL");
        target.emit("close", null, "SIGKILL");
      });
      return { attempted: true, confirmed: true, terminated: true, pid: target.pid, tool: "fake" };
    },
  });
  controller.abort(new Error("cancel"));
  const summary = await lifecycle.done;
  assert.equal(summary.winner, "abort");
  assert.equal(summary.aborted, true);
  assert.equal(summary.timedOut, false);
  assert.equal(summary.timings.deadline, null);
  assert.equal(summary.cleanupConfirmed, true);
});

test("lifecycle late abort settles done for a never-exiting child when kill fails", async () => {
  const child = new FakeChild();
  const controller = new AbortController();
  let kills = 0;
  const started = performance.now();
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: 0,
    signal: controller.signal,
    drainGraceMs: 25,
    killGraceMs: 50,
    kill: async () => {
      kills += 1;
      return {
        attempted: true,
        confirmed: false,
        terminated: false,
        pid: child.pid,
        tool: "fake",
        error: new Error("kill failed"),
      };
    },
  });

  setTimeout(() => controller.abort(new Error("late abort")), 20);
  const summary = await lifecycle.done;
  const elapsed = performance.now() - started;

  assert.equal(kills, 1);
  assert.equal(summary.winner, "abort");
  assert.equal(summary.aborted, true);
  assert.equal(summary.timedOut, false);
  assert.equal(summary.cleanupConfirmed, false);
  assert.equal(summary.drainTimedOut, true);
  assert.ok(elapsed < 1500, `late abort cleanup must stay bounded (${Math.round(elapsed)} ms)`);
});

test("lifecycle deadline settles done for a never-exiting child when kill hangs", async () => {
  const child = new FakeChild();
  let kills = 0;
  const started = performance.now();
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: 20,
    drainGraceMs: 25,
    killGraceMs: 50,
    kill: () => {
      kills += 1;
      return new Promise(() => {});
    },
  });

  const summary = await lifecycle.done;
  const elapsed = performance.now() - started;

  assert.equal(kills, 1);
  assert.equal(summary.winner, "deadline");
  assert.equal(summary.timedOut, true);
  assert.equal(summary.deadlinePhase, "before-first-event");
  assert.equal(summary.cleanupConfirmed, false);
  assert.equal(summary.drainTimedOut, true);
  assert.doesNotThrow(() => child.emit("error", new Error("late error after done")));
  assert.ok(elapsed < 1500, `deadline cleanup must stay bounded (${Math.round(elapsed)} ms)`);
});

test("lifecycle deadline stop racing an already-exited child is not cleanup-confirmed", async () => {
  const child = new FakeChild();
  child.exitCode = 0;
  let kills = 0;
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: 20,
    drainGraceMs: 100,
    killGraceMs: 300,
    kill: async () => {
      kills += 1;
      return { attempted: true, confirmed: true, terminated: true, pid: child.pid, tool: "fake" };
    },
  });
  setTimeout(() => child.emit("close", 0, null), 40);

  const summary = await lifecycle.done;
  assert.equal(kills, 0, "an already-exited child must not be signalled");
  assert.equal(summary.winner, "deadline");
  assert.equal(summary.cleanup.attempted, false);
  assert.equal(summary.cleanup.alreadyExited, true);
  assert.equal(summary.cleanup.confirmed, false);
  assert.equal(summary.drainTimedOut, false);
  assert.equal(summary.cleanupConfirmed, false);
});

test("lifecycle drain timeout revokes a confirmed stop", async () => {
  const child = new FakeChild();
  const lifecycle = createProcessLifecycle(child, {
    timeoutMs: 20,
    drainGraceMs: 30,
    killGraceMs: 300,
    kill: async (target) => {
      setImmediate(() => {
        target.signalCode = "SIGKILL";
        target.emit("exit", null, "SIGKILL");
      });
      return { attempted: true, confirmed: true, terminated: true, pid: target.pid, tool: "fake" };
    },
  });

  const summary = await lifecycle.done;
  assert.equal(summary.winner, "deadline");
  assert.equal(summary.cleanup.confirmed, true);
  assert.equal(summary.drainTimedOut, true);
  assert.equal(summary.cleanupConfirmed, false, "drainTimedOut always revokes cleanup assurance");
});

test("runHeadless parses an NDJSON tail without newline and falls back to final.sessionId", async (t) => {
  setup(t, { MOCK_DSH_MODE: "tail-final" });
  const result = await runHeadless({ task: "tail task", cwd: here, permission: "read-only", timeoutSec: 5 });
  assert.equal(result.ok, true);
  assert.equal(result.text, "MOCK-OK: tail task");
  assert.equal(result.sessionId, "session-mock-1234");
  assert.equal(result.sessionObserved, true);
  assert.equal(result.finalReason, "completed");
  assert.equal(result.reportReceived, true);
  assert.equal(result.timedOut, false);
  assert.notEqual(result.timings.final, null);
  assert.equal(result.deadlinePhase, null);
});

test("runHeadless only trusts runtime NDJSON session evidence", async (t) => {
  setup(t, { MOCK_DSH_MODE: "early-exit" });
  const missing = await runHeadless({
    task: "missing session evidence",
    cwd: here,
    sessionId: "requested-session",
    timeoutSec: 3,
  });
  assert.equal(missing.sessionId, "requested-session");
  assert.equal(missing.sessionObserved, false);

  process.env.MOCK_DSH_MODE = "ok";
  process.env.MOCK_DSH_SESSION = "runtime-session";
  const observed = await runHeadless({
    task: "runtime session evidence",
    cwd: here,
    sessionId: "requested-session",
    timeoutSec: 5,
  });
  assert.equal(observed.sessionId, "runtime-session");
  assert.equal(observed.sessionObserved, true);
});

test("runHeadless only appends the fixed PTC patch when ptc is true", async (t) => {
  const root = setup(t, { DSH_MODEL: "deepseek-flash", DSH_PROVIDER: "deepseek-official" });
  const argLog = path.join(root, "args.jsonl");
  const cli = createProbeCli(root);
  const env = { PROBE_ARG_LOG: argLog, PROBE_SESSION: "probe-session-1" };

  const optIn = await runHeadless({
    task: "native ptc",
    cwd: here,
    permission: "read-only",
    timeoutSec: 5,
    dshCli: cli,
    ptc: true,
    env,
  });
  process.env.DSH_MODEL = "";
  const legacy = await runHeadless({
    task: "default execution",
    cwd: here,
    permission: "read-only",
    timeoutSec: 5,
    dshCli: cli,
    env,
  });

  const entries = readFileSync(argLog, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 2);
  const [ptcEntry, legacyEntry] = entries;
  assert.equal(ptcEntry.patches.length, 2);
  assert.equal(path.basename(ptcEntry.patches[0]), "model-patch.yml");
  assert.equal(path.basename(ptcEntry.patches[1]), "ptc-profile.patch.yml");
  assert.equal(path.dirname(ptcEntry.patches[1]), optIn.runDir);
  assert.equal(existsSync(ptcEntry.patches[1]), true);
  assert.match(readFileSync(ptcEntry.patches[1], "utf8"), /- id: tool-executor-ptc\n  disabled: false/);
  assert.equal(legacyEntry.patches.length, 0);
  assert.equal(optIn.sessionObserved, true);
  assert.equal(legacy.sessionObserved, true);
});

test("runHeadless reports a clean exit without a final report", async (t) => {
  setup(t, { MOCK_DSH_MODE: "no-final" });
  const result = await runHeadless({ task: "no final", cwd: here, timeoutSec: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.reason, null);
  assert.equal(result.reportReceived, false);
  assert.equal(result.finalReason, null);
  assert.equal(result.text, "");
  assert.equal(result.cleanupConfirmed, true);
  assert.notEqual(result.timings.exit, null);
  assert.notEqual(result.timings.close, null);
});

test("runHeadless survives early stdin close (EPIPE) without changing the terminal latch", async (t) => {
  setup(t, { MOCK_DSH_MODE: "early-exit" });
  const result = await runHeadless({
    task: "x".repeat(4 * 1024 * 1024),
    cwd: here,
    timeoutSec: 3,
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.reportReceived, false);
  assert.equal(result.cleanupConfirmed, true);
});

test("runHeadless timeout beats a final that arrived before the deadline", async (t) => {
  setup(t, { MOCK_DSH_MODE: "final-then-hang" });
  const started = performance.now();
  const result = await runHeadless({
    task: "final then hang",
    cwd: here,
    timeoutSec: 2,
    drainGraceMs: 50,
    killGraceMs: 2000,
  });
  const elapsed = performance.now() - started;

  assert.equal(result.timedOut, true);
  assert.equal(result.reason, "timeout");
  assert.equal(result.finalReason, "completed");
  assert.equal(result.reportReceived, true);
  assert.equal(result.ok, false);
  assert.equal(result.aborted, false);
  assert.equal(result.deadlinePhase, "after-final");
  assert.equal(result.cleanupConfirmed, true);
  assert.ok(result.timings.final < result.timings.deadline, "final must precede the deadline");
  assert.ok(result.timings.deadline - result.timings.final > 50, "leave a timing margin before the deadline");
  assert.ok(elapsed >= 1900, `timeout fired too early (${Math.round(elapsed)} ms)`);
  assert.ok(elapsed < 8000, `timeout cleanup took too long (${Math.round(elapsed)} ms)`);
});

test("runHeadless timeout wins even though a final was scheduled for later", async (t) => {
  setup(t, { MOCK_DSH_MODE: "hold-before-final", MOCK_DSH_FINAL_DELAY_MS: "5000" });
  const result = await runHeadless({
    task: "late final",
    cwd: here,
    timeoutSec: 2,
    drainGraceMs: 50,
    killGraceMs: 2000,
  });

  assert.equal(result.timedOut, true);
  assert.equal(result.reason, "timeout");
  assert.equal(result.reportReceived, false);
  assert.equal(result.finalReason, null);
  assert.equal(result.text, "");
  assert.equal(result.ok, false);
  assert.equal(result.deadlinePhase, "before-final");
  assert.equal(result.cleanupConfirmed, true);
});

test("runHeadless cancellation uses the abort winner and clears the deadline", async (t) => {
  setup(t, { MOCK_DSH_MODE: "timeout" });
  const controller = new AbortController();
  const running = runHeadless({
    task: "cancel me",
    cwd: here,
    timeoutSec: 10,
    signal: controller.signal,
    drainGraceMs: 50,
    killGraceMs: 2000,
  });
  setTimeout(() => controller.abort(new Error("test cancellation")), 120);
  const result = await running;

  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.reason, "aborted");
  assert.equal(result.ok, false);
  assert.equal(result.timings.deadline, null);
  assert.equal(result.cleanupConfirmed, true);
});

test("runHeadless does not launch the CLI for an already-aborted signal", async (t) => {
  const root = setup(t);
  const marker = path.join(root, "launched.txt");
  const argLog = path.join(root, "args.jsonl");
  const cli = createProbeCli(root);
  const controller = new AbortController();
  controller.abort(new Error("already cancelled"));
  let runStarts = 0;

  const result = await runHeadless({
    task: "must not start",
    cwd: here,
    sessionId: "requested-session",
    timeoutSec: 5,
    signal: controller.signal,
    dshCli: cli,
    onRunStart() {
      runStarts += 1;
    },
    env: { PROBE_MARKER: marker, PROBE_ARG_LOG: argLog, PROBE_SESSION: "runtime-session" },
  });

  assert.equal(result.aborted, true);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "aborted");
  assert.equal(result.exitCode, null);
  assert.equal(result.sessionId, "requested-session");
  assert.equal(result.sessionObserved, false);
  assert.equal(runStarts, 0, "a pre-spawn abort must not fabricate a launched run");
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(argLog), false);
  assert.equal(existsSync(result.logs.stdout), true);
});

test("runHeadless emits bounded launch identity after an actual launch", async (t) => {
  setup(t, { MOCK_DSH_MODE: "ok" });
  const starts = [];
  let events = 0;
  const result = await runHeadless({
    task: "launch identity",
    cwd: here,
    permission: "read-only",
    timeoutSec: 5,
    onRunStart(start) {
      starts.push(start);
    },
    onEvent() {
      events += 1;
    },
  });

  assert.equal(starts.length, 1);
  assert.deepEqual(Object.keys(starts[0]).sort(), ["runDir", "runId"]);
  assert.equal(starts[0].runId, result.runId);
  assert.equal(starts[0].runDir, result.runDir);
  assert.equal(path.basename(starts[0].runDir), starts[0].runId);
  assert.equal(JSON.stringify(starts[0]).includes("launch identity"), false);
  assert.ok(events > 0, "onEvent remains independent of onRunStart");

  process.env.MOCK_DSH_MODE = "ok";
  const thrown = await runHeadless({
    task: "launch callback failure",
    cwd: here,
    permission: "read-only",
    timeoutSec: 5,
    onRunStart() {
      throw new Error("callback must not break the run");
    },
  });
  assert.equal(thrown.ok, true);
});

test("safe onEvent receives sanitized progress only and callback errors are ignored", async (t) => {
  setup(t, { MOCK_DSH_MODE: "tool" });
  const events = [];
  const result = await runHeadless({
    task: "progress",
    cwd: here,
    permission: "read-only",
    timeoutSec: 5,
    onEvent(event) {
      events.push(event);
      throw new Error("callback must not break the run");
    },
  });

  assert.equal(result.ok, true);
  assert.ok(events.some((event) => event.type === "tool_call"));
  assert.ok(events.some((event) => event.type === "final"));
  let previousCounts = null;
  for (const event of events) {
    const allowed = ["counts", "elapsedMs", "sessionId", "type"];
    assert.ok(
      Object.keys(event).every((key) => allowed.includes(key)),
      `unexpected onEvent field: ${Object.keys(event).join(", ")}`,
    );
    assert.equal(typeof event.type, "string");
    assert.ok(Number.isInteger(event.elapsedMs) && event.elapsedMs >= 0);
    assert.equal(event.text, undefined);
    assert.equal(event.input, undefined);
    assert.equal(event.output, undefined);
    assert.equal(event.event, undefined);
    assert.equal(typeof event.counts.events, "number");
    assert.equal(typeof event.counts.tools, "number");
    assert.equal(typeof event.counts.types, "object");
    if (previousCounts) {
      assert.ok(event.counts.events >= previousCounts.events, "event counts must be cumulative");
      assert.ok(event.counts.tools >= previousCounts.tools, "tool counts must be cumulative");
      assert.ok(event.counts.toolCalls >= previousCounts.toolCalls, "toolCall counts must be cumulative");
    }
    previousCounts = {
      events: event.counts.events,
      tools: event.counts.tools,
      toolCalls: event.counts.toolCalls,
    };
    assert.equal(event.sessionId, "session-mock-1234");
  }
  assert.ok(previousCounts && previousCounts.tools >= 1, "final progress must include the tool call");
  assert.deepEqual(Object.keys(events.at(-1).counts).sort(), ["events", "toolCalls", "tools", "types"]);
});

test("runPlan runs verification only after headless success", async (t) => {
  const root = setup(t, { MOCK_DSH_MODE: "error" });
  const marker = path.join(root, "verify-ran.txt");
  const plan = {
    goal: "failure must not verify",
    steps: [{ id: 1, title: "fail", action: "fail", files: [] }],
    acceptance: ["unused"],
  };
  const result = await runPlan({
    plan,
    cwd: here,
    permission: "read-only",
    verify: `echo ran> "${marker}"`,
    timeoutSec: 5,
  });
  assert.equal(result.ok, false);
  assert.equal(result.verify, null);
  assert.equal(existsSync(marker), false, "verification must not run after a failed headless run");
});

test("runPlan verification keeps the legacy shape and uses verify.ok", async (t) => {
  setup(t, { MOCK_DSH_MODE: "ok" });
  const plan = {
    goal: "verification shape",
    steps: [{ id: 1, title: "ok", action: "ok", files: [] }],
    acceptance: ["unused"],
  };
  const result = await runPlan({
    plan,
    cwd: here,
    permission: "read-only",
    verify: "exit 1",
    timeoutSec: 5,
  });
  assert.equal(result.ok, false, "verify.ok must participate in the combined result");
  assert.deepEqual(Object.keys(result.verify).sort(), [
    "command",
    "exitCode",
    "ok",
    "output",
    "timedOut",
    "wallSeconds",
  ]);
  assert.equal(result.verify.ok, false);
  assert.equal(result.verify.exitCode, 1);
});

test("runShell uses the shared lifecycle for timeout and cleanup", async (t) => {
  setup(t);
  const started = performance.now();
  const result = await runShell(slow, here, 0.2, { drainGraceMs: 50, killGraceMs: 2000 });
  const elapsed = performance.now() - started;

  assert.equal(result.timedOut, true);
  assert.equal(result.reason, "timeout");
  assert.equal(result.ok, false);
  assert.equal(result.cleanupConfirmed, true);
  assert.notEqual(result.timings.deadline, null);
  assert.equal(result.deadlinePhase, "before-first-event");
  assert.ok(elapsed >= 150, `shell timeout fired too early (${Math.round(elapsed)} ms)`);
  assert.ok(elapsed < 8000, `shell timeout cleanup took too long (${Math.round(elapsed)} ms)`);
});

test("runPlan remaining budget", async (t) => {
  setup(t, { MOCK_DSH_MODE: "hold-before-final", MOCK_DSH_FINAL_DELAY_MS: "1400" });
  delete process.env.DSH_HEADLESS_TEST;
  const result = await runPlan({ plan, cwd: here, verify: slow, timeoutSec: 3 });
  assert.deepEqual([result.verify.timedOut, result.timedOut, result.ok], [true, true, false]);
  const deadlineMinusExit = result.timings.deadline - result.timings.exit;
  assert.ok(deadlineMinusExit >= 0 && deadlineMinusExit < 2400);
});

test("runPlan late abort", async (t) => {
  setup(t);
  const ctrl = new AbortController();
  const running = runPlan({ plan, cwd: here, verify: slow, timeoutSec: 10, signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 3000);
  const result = await running;
  assert.deepEqual([result.aborted, result.ok, result.verify.ok], [true, false, false]);
});
