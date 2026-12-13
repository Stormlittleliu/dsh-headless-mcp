#!/usr/bin/env node
import { prepareExecution } from "../src/execution-config.mjs";

let config;
try {
  // Prepare and validate the private isolation contract before the server
  // module (or any of its transitive runtime imports) is loaded.
  config = prepareExecution();
} catch (error) {
  const code = typeof error?.code === "string" ? error.code : "INVALID_EXECUTION_CONFIG";
  const message = typeof error?.message === "string" ? error.message.slice(0, 240) : "invalid config";
  process.stderr.write(`mcp-execution: ${code}: ${message}\n`);
  process.exit(1);
}

const { serveExecution } = await import("../src/mcp-execution.mjs");
await serveExecution(config);
