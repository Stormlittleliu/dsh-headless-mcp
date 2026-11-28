import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DSH_PACKAGE,
  DSH_VERSION,
  nodeSupportsDsh,
  npxBootstrapPlan,
  readRuntimeManifest,
  resolveDshBackend,
  runtimeStatus,
} from "../src/runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const mockCli = path.join(here, "fixtures", process.platform === "win32" ? "mock-dsh.cmd" : "mock-dsh.sh");
if (process.platform !== "win32") chmodSync(mockCli, 0o755);

const savedEnv = { ...process.env };

function setup(extra = {}) {
  process.env = {
    ...savedEnv,
    DSH_CLI: mockCli,
    DSH_HEADLESS_BOOTSTRAP: "1",
    ...extra,
  };
}

function restore() {
  process.env = { ...savedEnv };
}

test("nodeSupportsDsh follows the pinned DSH engine range", () => {
  assert.equal(nodeSupportsDsh("24.8.9"), false);
  assert.equal(nodeSupportsDsh("24.9.0"), true);
  assert.equal(nodeSupportsDsh("25.0.0"), true);
  assert.equal(nodeSupportsDsh("23.9.0"), false);
});

test("npx bootstrap plan pins the DSH package", () => {
  const plan = npxBootstrapPlan();
  assert.equal(plan.command, "npm");
  assert.ok(plan.prefixArgs.includes(`${DSH_PACKAGE}@${DSH_VERSION}`));
  assert.deepEqual(plan.prefixArgs.slice(-2), ["--", "dsh"]);
});

test("runtimeStatus reports the local backend and pinned manifest", () => {
  setup();
  try {
    const status = runtimeStatus();
    assert.equal(status.backend, "local");
    assert.equal(status.localDsh, mockCli);
    assert.equal(status.pinnedDshVersion, DSH_VERSION);
    assert.equal(status.manifest.dshVersion, DSH_VERSION);
    assert.equal(status.prebuilt.length, 0);
  } finally {
    restore();
  }
});

test("resolveDshBackend uses local dsh when present", () => {
  setup();
  try {
    const backend = resolveDshBackend({});
    assert.equal(backend.kind, "local");
    assert.equal(backend.command, mockCli);
  } finally {
    restore();
  }
});

test("resolveDshBackend refuses npx when bootstrap is disabled", () => {
  setup({ DSH_HEADLESS_FORCE_NPX: "1", DSH_HEADLESS_BOOTSTRAP: "0" });
  try {
    assert.throws(() => resolveDshBackend({}), /bootstrap is disabled/);
  } finally {
    restore();
  }
});

test("resolveDshBackend returns the npx plan when forced", { skip: !nodeSupportsDsh() }, () => {
  setup({ DSH_HEADLESS_FORCE_NPX: "1", DSH_HEADLESS_BOOTSTRAP: "1" });
  try {
    const backend = resolveDshBackend({});
    assert.equal(backend.kind, "npx");
    assert.equal(backend.command, "npm");
    assert.ok(backend.prefixArgs.includes(`${DSH_PACKAGE}@${DSH_VERSION}`));
  } finally {
    restore();
  }
});

test("runtime manifest is readable", () => {
  const manifest = readRuntimeManifest();
  assert.equal(manifest.dshVersion, DSH_VERSION);
  assert.equal(manifest.npmPackage, DSH_PACKAGE);
  assert.equal(manifest.schema, "dsh-headless-mcp/runtime-manifest/v1");
});
