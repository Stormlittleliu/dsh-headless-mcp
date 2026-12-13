#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);

function flagValue(flag) {
  const index = argv.lastIndexOf(flag);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null;
}

function flagValues(flag) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === flag && index + 1 < argv.length) values.push(argv[index + 1]);
  }
  return values;
}

function logInvocation(entry) {
  const file = process.env.EXECUTION_FIXTURE_ARG_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch {
    // The fixture must never fail its task because diagnostics are unavailable.
  }
}

function write(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

if (argv[0] === "--verify") {
  const marker = argv[1];
  if (marker && fs.existsSync(marker)) {
    process.stdout.write("fixture verification passed\n");
    process.exit(0);
  }
  process.stderr.write("fixture verification marker is absent\n");
  process.exit(1);
}

let task = "";
try {
  task = fs.readFileSync(0, "utf8");
} catch {
  task = "";
}

const mode = process.env.EXECUTION_FIXTURE_MODE || "ok";
const explicitSession = flagValue("--session-id");
const sessionId = explicitSession || process.env.EXECUTION_FIXTURE_SESSION || "fixture-session-1";
const patches = flagValues("--patch");

logInvocation({
  args: argv,
  cwd: process.cwd(),
  sessionId,
  explicitSession,
  patchFiles: patches,
});

if (mode === "hang") {
  const ready = process.env.EXECUTION_FIXTURE_READY;
  if (ready) {
    fs.writeFileSync(ready, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
  }
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === "barrier") {
  const barrierDir = process.env.EXECUTION_FIXTURE_BARRIER;
  if (!barrierDir) {
    process.stderr.write("barrier directory is not configured\n");
    process.exit(2);
  }
  fs.mkdirSync(barrierDir, { recursive: true });
  const id = path.basename(process.cwd());
  fs.writeFileSync(path.join(barrierDir, `${id}.ready`), String(process.pid));
  const deadline = Date.now() + 15000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    if (
      fs.existsSync(path.join(barrierDir, "a.ready")) &&
      fs.existsSync(path.join(barrierDir, "b.ready"))
    ) {
      break;
    }
    Atomics.wait(sleeper, 0, 0, 25);
  }
  if (
    !fs.existsSync(path.join(barrierDir, "a.ready")) ||
    !fs.existsSync(path.join(barrierDir, "b.ready"))
  ) {
    process.stderr.write("barrier timed out before the sibling task started\n");
    process.exit(2);
  }
  write({ type: "session", sessionId, cwd: process.cwd() });
  write({
    type: "status",
    phase: "step_end",
    usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5 },
  });
  write({ type: "final", sessionId, reason: { kind: "completed" }, text: `BATCH-OK: ${id}` });
} else if (mode === "judge") {
  write({ type: "session", sessionId, cwd: process.cwd() });
  write({
    type: "final",
    sessionId,
    reason: { kind: "completed" },
    text: JSON.stringify({ kind: "command", commandId: "check" }),
  });
} else if (mode === "error") {
  write({ type: "session", sessionId, cwd: process.cwd() });
  write({ type: "final", sessionId, reason: { kind: "error" }, text: "" });
  process.exitCode = 1;
} else {
  if (explicitSession && process.env.EXECUTION_FIXTURE_MARKER) {
    fs.writeFileSync(process.env.EXECUTION_FIXTURE_MARKER, "repaired\n");
  }
  write({ type: "session", sessionId, cwd: process.cwd() });
  write({
    type: "status",
    phase: "step_end",
    usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 0, totalTokens: 20 },
  });
  write({ type: "tool_call", callId: "fixture-call", tool: "read", input: { path: "fixture" } });
  write({
    type: "final",
    sessionId,
    reason: { kind: "completed" },
    text: `FIXTURE-OK: ${task.trim().split(/\r?\n/)[0] || "task"}`,
  });
}
