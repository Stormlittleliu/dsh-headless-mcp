#!/usr/bin/env node

// The compact owner-configured surface is the default whenever a private
// execution config is supplied. Without one, this entry point keeps serving the
// general-purpose bridge for existing installations.
const configPath = process.env.DSH_EXECUTION_CONFIG;

if (!configPath) {
  await import("../src/mcp.mjs");
} else {
  const legacy = process.env.DSH_LEGACY_TOOLS === "1";
  let config;
  try {
    const { prepareExecution } = await import("../src/execution-config.mjs");
    // Prepare and validate the isolated contract before loading the server
    // module (or any transitive runtime import).
    config = prepareExecution();
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "INVALID_EXECUTION_CONFIG";
    const message =
      typeof error?.message === "string" ? error.message.slice(0, 240) : "invalid config";
    process.stderr.write(`mcp: ${code}: ${message}\n`);
    process.exit(1);
  }

  const { serveExecution } = await import("../src/mcp-execution.mjs");
  await serveExecution(config, { configPath, compact: !legacy });
}
