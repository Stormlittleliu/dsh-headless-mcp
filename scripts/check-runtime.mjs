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
assert.ok(pkg.files.includes("src/"), "package.json files must include src/");

console.log(`runtime manifest ok: ${DSH_PACKAGE}@${DSH_VERSION} (${manifest.prebuilt.length} prebuilt)`);
