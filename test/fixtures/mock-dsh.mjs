import fs from "node:fs";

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

if (mode === "tail-final") {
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
