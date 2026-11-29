import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { authStatus, missingApiKeyError, resolveDeepSeekKey } from "../src/auth.mjs";

function tempHome() {
  return mkdtempSync(path.join(os.tmpdir(), "dsh-auth-test-"));
}

test("env DEEPSEEK_API_KEY is the first source", () => {
  const home = tempHome();
  try {
    const status = authStatus({ env: { DEEPSEEK_API_KEY: "sk-env" }, home });
    assert.equal(status.ok, true);
    assert.equal(status.configured, true);
    assert.equal(status.needs_api_key, false);
    assert.equal(status.source, "env:DEEPSEEK_API_KEY");
    assert.equal(status.setup, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("DSH credentials file is read without putting the key in status", () => {
  const home = tempHome();
  try {
    writeFileSync(path.join(home, ".credentials.yaml"), 'refs:\n  DEEPSEEK_API_KEY: "sk-file"\n', "utf8");
    const resolved = resolveDeepSeekKey({ env: {}, home });
    assert.equal(resolved.key, "sk-file");
    assert.equal(resolved.source, `file:${path.join(home, ".credentials.yaml")}`);
    const status = authStatus({ env: {}, home });
    assert.equal(status.ok, true);
    assert.equal(JSON.stringify(status).includes("sk-file"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("third-party provider env is detected", () => {
  const home = tempHome();
  try {
    const status = authStatus({ env: { ANTHROPIC_API_KEY: "sk-ant" }, home });
    assert.equal(status.ok, true);
    assert.equal(status.source, "env:ANTHROPIC_API_KEY");
    assert.equal(status.providers.find((provider) => provider.id === "anthropic").configured, true);
    assert.equal(status.needs_api_key, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("custom profile apiKeyEnv is detected", () => {
  const home = tempHome();
  try {
    const profileDir = path.join(home, "profiles", "headless");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, "cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    providers:\n      gateway:\n        apiKeyEnv: GATEWAY_API_KEY\n",
      "utf8",
    );
    const status = authStatus({ env: { GATEWAY_API_KEY: "sk-gw" }, home });
    assert.equal(status.ok, true);
    assert.equal(status.source, "env:GATEWAY_API_KEY");
    assert.equal(status.profile, "headless");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("missing key returns actionable instructions and a typed error", () => {
  const home = tempHome();
  try {
    const status = authStatus({ env: {}, home });
    assert.equal(status.ok, false);
    assert.equal(status.needs_api_key, true);
    assert.equal(status.source, null);
    assert.match(status.message, /does not bundle/);
    assert.ok(status.setup.env_powershell.includes("DEEPSEEK_API_KEY"));
    assert.ok(status.setup.credentials_file.endsWith(".credentials.yaml"));
    const error = missingApiKeyError(status);
    assert.equal(error.code, "MISSING_API_KEY");
    assert.match(error.message, /dsh_auth/);
    assert.equal(error.auth.needs_api_key, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
