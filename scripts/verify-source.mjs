#!/usr/bin/env node
/**
 * Repo-only verification runner.
 *
 * Usage:
 *   node scripts/verify-source.mjs check
 *   node scripts/verify-source.mjs test
 *
 * The file lists below are the exact lists that previously lived in the
 * package.json "check" and "test" scripts, kept in the same order. Each entry
 * is spawned with process.execPath (no shell), and the first non-zero exit
 * status is propagated to this process.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CHECK_FILES = [
  "src/auth.mjs",
  "src/models.mjs",
  "src/core.mjs",
  "src/runtime.mjs",
  "src/ledger.mjs",
  "src/transcript.mjs",
  "src/mcp.mjs",
  "src/cli.mjs",
  "src/desktop-client.mjs",
  "src/run-lifecycle.mjs",
  "src/ptc-profile.mjs",
  "src/batch.mjs",
  "src/ptc.mjs",
  "src/allocation.mjs",
  "src/supervisor.mjs",
  "src/workspace-registry.mjs",
  "src/ptc-advice.mjs",
  "src/project-tools.mjs",
  "src/default-supervision.mjs",
  "src/execution-config.mjs",
  "src/execution-program-worker.mjs",
  "src/mcp-execution.mjs",
  "src/resource-locks.mjs",
  "src/scoped-edit.mjs",
  "packages/desktop-host/index.mjs",
  "packages/desktop-host/execution.mjs",
  "packages/desktop-host/turn-result.mjs",
  "bin/mcp.mjs",
  "bin/cli.mjs",
  "bin/mcp-execution.mjs",
  "bin/dsh-workspace.mjs",
  "integrations/vscode/src/extension.js",
  "scripts/build-integrations.mjs",
  "scripts/check-integrations.mjs",
  "scripts/check-runtime.mjs",
  "scripts/check-contracts.mjs",
  "scripts/check-budget.mjs",
  "scripts/smoke-project.mjs",
];

const TEST_FILES = [
  "test/core.test.mjs",
  "test/mcp.test.mjs",
  "test/runtime.test.mjs",
  "test/contracts.test.mjs",
  "test/cli.test.mjs",
  "test/auth.test.mjs",
  "test/models.test.mjs",
  "test/run-lifecycle.test.mjs",
  "test/ptc-profile.test.mjs",
  "test/batch.test.mjs",
  "test/ptc.test.mjs",
  "test/allocation.test.mjs",
  "test/supervisor.test.mjs",
  "test/project-mcp.test.mjs",
  "test/ptc-advice.test.mjs",
  "test/workspace-registry.test.mjs",
  "test/execution-config.test.mjs",
  "test/mcp-execution.test.mjs",
  "test/resource-locks.test.mjs",
  "test/scoped-edit.test.mjs",
  "packages/desktop-host/test/host.test.mjs",
  "packages/desktop-host/test/turn-result.test.mjs",
];

const TEST_CHECKS = [
  "scripts/check-integrations.mjs",
  "scripts/check-runtime.mjs",
  "scripts/check-contracts.mjs",
];

function run(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: "inherit",
    windowsHide: true,
  });

  if (result.error) {
    console.error(
      `verify-source: failed to run ${process.execPath} ${args.join(" ")}: ${result.error.message}`,
    );
    process.exitCode = 1;
    return false;
  }

  if (result.signal) {
    console.error(
      `verify-source: ${process.execPath} ${args.join(" ")} terminated by ${result.signal}`,
    );
    process.exitCode = 1;
    return false;
  }

  if (result.status !== 0) {
    process.exitCode = result.status;
    return false;
  }

  return true;
}

function runCheck() {
  for (const file of CHECK_FILES) {
    if (!run(["--check", file])) return false;
  }
  return true;
}

function runTest() {
  if (!run(["--test", ...TEST_FILES])) return false;
  for (const script of TEST_CHECKS) {
    if (!run([script])) return false;
  }
  return true;
}

const command = process.argv[2];

if (command === "check") {
  runCheck();
} else if (command === "test") {
  runTest();
} else {
  console.error("usage: node scripts/verify-source.mjs <check|test>");
  process.exitCode = 2;
}
