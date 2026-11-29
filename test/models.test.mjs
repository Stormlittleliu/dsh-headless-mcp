import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MODEL, fallbackModels, parseModelsFromConfig } from "../src/models.mjs";

test("stock headless config defaults to deepseek-flash", () => {
  const config = "- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n";
  const report = parseModelsFromConfig(config, { profile: "headless" });
  assert.equal(report.profile, "headless");
  assert.equal(report.default.provider, "deepseek-official");
  assert.equal(report.default.model, DEFAULT_MODEL);
  assert.ok(report.models.find((model) => model.id === DEFAULT_MODEL).default);
});

test("configured provider models are included", () => {
  const config = [
    "- id: agent-default-model",
    "  config:",
    "    provider: deepseek-official",
    "    model: deepseek-flash",
    "- id: llm-pi-ai",
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    "  config:",
    "    providers:",
    "      my-gateway:",
    "        apiKeyEnv: GATEWAY_API_KEY",
    "        models:",
    "          - id: my-model",
    "          - id: my-reasoner",
  ].join("\n");
  const report = parseModelsFromConfig(config, { profile: "headless" });
  assert.ok(report.models.some((model) => model.id === "my-model"));
  assert.ok(report.models.some((model) => model.id === "my-reasoner"));
});

test("fallback still reports the flash default", () => {
  const report = fallbackModels({ warning: "dsh unavailable" });
  assert.equal(report.default.model, "deepseek-flash");
  assert.equal(report.models[0].id, "deepseek-flash");
  assert.match(report.warning, /unavailable/);
});
