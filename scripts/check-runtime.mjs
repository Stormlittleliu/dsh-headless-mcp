#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DSH_PACKAGE, DSH_VERSION, RUNTIME_SCHEMA, nodeSupportsDsh, npxBootstrapPlan } from "../src/runtime.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(root, "runtimes", "manifest.json");
assert.ok(existsSync(manifestPath), "missing runtimes/manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

assert.equal(manifest.schema, RUNTIME_SCHEMA);
assert.equal(manifest.dshVersion, DSH_VERSION, "manifest dshVersion must match src/runtime.mjs");
assert.equal(manifest.npmPackage, DSH_PACKAGE, "manifest npmPackage must match src/runtime.mjs");
assert.equal(manifest.engines.node, ">=24.9.0");
assert.ok(Array.isArray(manifest.prebuilt), "prebuilt must be an array");

for (const artifact of manifest.prebuilt) {
  assert.equal(typeof artifact.version, "string", "prebuilt artifact needs version");
  assert.equal(artifact.version, DSH_VERSION, "prebuilt version must match pinned DSH");
  assert.equal(typeof artifact.platform, "string", "prebuilt artifact needs platform");
  assert.equal(typeof artifact.url, "string", "prebuilt artifact needs url");
  assert.match(artifact.sha256, /^[a-f0-9]{64}$/i, "prebuilt artifact needs sha256");
}

assert.equal(typeof nodeSupportsDsh, "function");
assert.equal(nodeSupportsDsh("24.8.0"), false);
assert.equal(nodeSupportsDsh("24.9.0"), true);
assert.equal(nodeSupportsDsh("25.0.0"), true);
const plan = npxBootstrapPlan();
assert.equal(plan.command, "npm");
assert.ok(plan.prefixArgs.includes(`${DSH_PACKAGE}@${DSH_VERSION}`));

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
assert.ok(pkg.files.includes("runtimes/"), "package.json files must include runtimes/");

// Legacy shipping surface: the two legacy bin entries plus every legacy src
// file, including prompts, schemas, run lifecycle, and PTC profile support.
const legacyBinFiles = ["bin/cli.mjs", "bin/mcp.mjs"];
const legacySrcFiles = [
  "src/auth.mjs",
  "src/cli.mjs",
  "src/core.mjs",
  "src/desktop-client.mjs",
  "src/ledger.mjs",
  "src/mcp.mjs",
  "src/models.mjs",
  "src/prompts/executor-adaptive.md",
  "src/prompts/executor-strict.md",
  "src/prompts/scout.md",
  "src/runtime.mjs",
  "src/schemas/plan.schema.json",
  "src/transcript.mjs",
  "src/windows-shell.mjs",
  "src/run-lifecycle.mjs",
  "src/ptc-profile.mjs",
];
const legacyFiles = [...legacyBinFiles, ...legacySrcFiles];

for (const file of legacyFiles) {
  assert.ok(pkg.files.includes(file), `package.json files must explicitly include ${file}`);
  assert.ok(existsSync(path.join(root, file)), `${file} must exist on disk`);
}

// Opt-in 0.2.7 workspace/project add-on plus the scheduler/publisher/integration
// modules: the new bin, its modules, and the preview document. All sixteen must
// be explicitly allowlisted and present on disk.
const executionFiles = [
  "bin/mcp-execution.mjs",
  "src/allocation.mjs",
  "src/batch.mjs",
  "src/execution-config.mjs",
  "src/execution-program-worker.mjs",
  "src/mcp-execution.mjs",
  "src/ptc.mjs",
  "src/supervisor.mjs",
  "docs/execution-preview.md",
  "bin/dsh-workspace.mjs",
  "src/workspace-registry.mjs",
  "src/ptc-advice.mjs",
  "src/project-tools.mjs",
  "src/default-supervision.mjs",
  "src/resource-locks.mjs",
  "src/scoped-edit.mjs",
];

assert.equal(
  pkg.bin?.["dsh-headless-execution"],
  "bin/mcp-execution.mjs",
  'package.json bin must map dsh-headless-execution to bin/mcp-execution.mjs',
);
assert.equal(
  pkg.bin?.["dsh-workspace"],
  "bin/dsh-workspace.mjs",
  'package.json bin must map dsh-workspace to bin/dsh-workspace.mjs',
);

for (const file of [...legacyFiles, ...executionFiles]) {
  assert.ok(pkg.files.includes(file), `package.json files must explicitly include ${file}`);
  assert.ok(existsSync(path.join(root, file)), `${file} must exist on disk`);
}

// Broad directory entries must not replace the explicit allowlist, and only
// the legacy plus opt-in execution source/bin files may ship.
assert.equal(pkg.files.includes("src/"), false, 'package.json files must not include broad "src/"');
assert.equal(pkg.files.includes("bin/"), false, 'package.json files must not include broad "bin/"');

const allowedSourceEntries = new Set([...legacyFiles, ...executionFiles]);
for (const file of pkg.files.filter((entry) => entry.startsWith("src/") || entry.startsWith("bin/"))) {
  assert.ok(allowedSourceEntries.has(file), `package.json files must not ship unexpected source entry ${file}`);
}

console.log(
  `runtime manifest ok: ${DSH_PACKAGE}@${DSH_VERSION} (${manifest.prebuilt.length} prebuilt); opt-in execution/workspace add-on: ${executionFiles.length} files`,
);
