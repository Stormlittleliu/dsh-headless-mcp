import fs from "node:fs";
import path from "node:path";

if (process.argv.includes("--dump-config")) {
  process.stdout.write(
    process.env.MOCK_DSH_DUMP_CONFIG ||
      "- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n",
  );
  process.exit(0);
}

const mode = process.env.MOCK_DSH_MODE || "ok";

// Close stdin before reading it. The bridge must survive the resulting EPIPE
// when a short-lived child exits before the prompt is fully written.
if (mode === "early-exit") {
  process.stdin.destroy();
  process.exit(0);
}

const task = fs.readFileSync(0, "utf8");
const sessionId = process.env.MOCK_DSH_SESSION || "session-mock-1234";
const tokenPresence =
  process.env.MOCK_DSH_REPORT_DESKTOP_TOKEN_PRESENCE === "1"
    ? `\nDSH_DESKTOP_TOKEN_PRESENT=${process.env.DSH_DESKTOP_TOKEN !== undefined}`
    : "";
const write = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

// Coordination used by the concurrency tests. All state lives in a caller-owned
// temporary directory so the fixture never writes into the tested workspace.
const barrierDir = process.env.MOCK_DSH_BARRIER_DIR || "";
const barrierIds = String(process.env.MOCK_DSH_BARRIER_IDS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const releaseName = process.env.MOCK_DSH_RELEASE_FILE || "";
const barrierTimeoutMs = Number(process.env.MOCK_DSH_BARRIER_TIMEOUT_MS || 8000);
const releaseTimeoutMs = Number(process.env.MOCK_DSH_RELEASE_TIMEOUT_MS || 15000);
const permissionMode = process.env.DSH_PERMISSION_MODE || "";

function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]+/g, "_");
}

function markerFile(name) {
  return path.join(barrierDir, safeName(name));
}

function mark(name, value = "") {
  if (!barrierDir) return;
  fs.mkdirSync(barrierDir, { recursive: true });
  fs.writeFileSync(markerFile(name), value, "utf8");
}

function appendEvent(line) {
  if (!barrierDir) return;
  fs.mkdirSync(barrierDir, { recursive: true });
  fs.appendFileSync(path.join(barrierDir, "events.log"), `${line}\n`, "utf8");
}

function hasMarker(name) {
  return Boolean(barrierDir) && fs.existsSync(markerFile(name));
}

async function waitForMarkers(names, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (names.every(hasMarker)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return names.every(hasMarker);
}

function threadLabel() {
  const match = task.match(/label:([A-Za-z0-9_.-]+)/);
  return match ? match[1] : "";
}

function scopedTarget() {
  if (process.env.MOCK_DSH_EDIT_PATH) return process.env.MOCK_DSH_EDIT_PATH;
  // The rendered prompt ends with a literal a.txt example, so match the file
  // named by an explicit "scoped edit" task instead of the last .txt anywhere.
  const match = task.match(/\bscoped edit\s+([A-Za-z0-9_./\\-]+\.txt)\b/i);
  return match ? match[1] : "mock.txt";
}

async function announceStart(id) {
  // The marker content is the permission mode the child actually received.
  mark(`${id}.start`, permissionMode);
  appendEvent(`start:${id}`);
  if (barrierIds.length === 0) return true;
  const barrierOk = await waitForMarkers(
    barrierIds.map((value) => `${value}.start`),
    barrierTimeoutMs,
  );
  if (!barrierOk) {
    mark("timeout", id);
    appendEvent(`timeout:${id}`);
  }
  return barrierOk;
}

async function waitForRelease(id) {
  if (!releaseName) return true;
  const released = await waitForMarkers([releaseName], releaseTimeoutMs);
  if (!released) {
    mark("release-timeout", id);
    appendEvent(`release-timeout:${id}`);
  }
  return released;
}

function writeSession() {
  write({ type: "session", sessionId, cwd: process.cwd() });
}

function finishBarrier(id, barrierOk) {
  appendEvent(`end:${id}`);
  mark(`${id}.end`, permissionMode);
  writeSession();
  write({
    type: "final",
    sessionId,
    reason: { kind: "completed" },
    text: barrierOk ? `MOCK-OK: barrier-ok ${id}` : `MOCK-BARRIER-TIMEOUT: ${id}`,
  });
}

if (mode === "barrier") {
  const match = task.match(/barrier:([A-Za-z0-9_.-]+)/);
  const id = safeName(match ? match[1] : threadLabel() || "barrier");
  const barrierOk = await announceStart(id);
  await waitForRelease(id);
  finishBarrier(id, barrierOk);
} else if (mode === "scoped") {
  const target = scopedTarget();
  const id = safeName(threadLabel() || target);
  const barrierOk = await announceStart(id);
  await waitForRelease(id);
  appendEvent(`end:${id}`);
  mark(`${id}.end`, permissionMode);
  writeSession();
  write({
    type: "final",
    sessionId,
    reason: { kind: "completed" },
    text: JSON.stringify({
      edits: [{ path: target, content: `scoped content: ${target}\n` }],
      report: barrierOk ? "done" : "barrier-timeout",
    }),
  });
} else if (mode === "tail-final") {
  process.stdout.write(
    `${JSON.stringify({ type: "status", phase: "step_end", usage: { inputTokens: 2, outputTokens: 1 } })}\n`,
  );
  // Deliberately no trailing newline: the bridge must parse the NDJSON tail.
  process.stdout.write(
    JSON.stringify({
      type: "final",
      sessionId,
      reason: { kind: "completed" },
      text: `MOCK-OK: ${task.trim().split(/\r?\n/)[0]}`,
    }),
  );
} else {
  write({ type: "session", sessionId, cwd: process.cwd() });
  write({
    type: "status",
    phase: "step_end",
    usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 0, totalTokens: 21 },
  });

  if (mode === "tool") {
    write({ type: "tool_call", callId: "call_mock", tool: "write", input: { file_path: "mock.txt" } });
    write({ type: "tool_result", callId: "call_mock", output: "ok" });
  }

  if (mode === "error") {
    write({ type: "final", sessionId, reason: { kind: "error" }, text: "" });
    process.exitCode = 1;
  } else if (mode === "no-final") {
    // Exit cleanly without a final report.
  } else if (mode === "final-then-hang") {
    write({
      type: "final",
      sessionId,
      reason: { kind: "completed" },
      text: `MOCK-OK: ${task.trim().split(/\r?\n/)[0]}`,
    });
    setInterval(() => {}, 1000);
  } else if (mode === "hold-before-final") {
    const delay = Number(process.env.MOCK_DSH_FINAL_DELAY_MS || 600);
    setTimeout(() => {
      write({
        type: "final",
        sessionId,
        reason: { kind: "completed" },
        text: `MOCK-OK: ${task.trim().split(/\r?\n/)[0]}`,
      });
    }, delay);
  } else if (mode === "timeout") {
    setInterval(() => {}, 1000);
  } else {
    write({
      type: "final",
      sessionId,
      reason: { kind: "completed" },
      text: `MOCK-OK: ${task.trim().split(/\r?\n/)[0]}${tokenPresence}`,
    });
  }
}
