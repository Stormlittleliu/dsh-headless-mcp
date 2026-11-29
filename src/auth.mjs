import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const API_KEY_ENV = "DEEPSEEK_API_KEY";
export const AUTH_SCHEMA = "dsh-headless-mcp/auth/v1";

export function defaultDshHome(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

export function credentialsFile(home = defaultDshHome()) {
  return path.join(home, ".credentials.yaml");
}

export function readKeyFromFile(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  // DSH writes `refs:\n  DEEPSEEK_API_KEY: sk-...`; accept quoted values too.
  const match = text.match(/(?:^|\n)\s*DEEPSEEK_API_KEY:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/);
  const key = (match?.[1] || match?.[2] || match?.[3] || "").trim();
  return key || null;
}

export function resolveDeepSeekKey({ env = process.env, home = defaultDshHome(env) } = {}) {
  const checked = [];
  const envKey = String(env[API_KEY_ENV] || "").trim();
  checked.push({ source: "env", name: API_KEY_ENV, present: Boolean(envKey) });
  if (envKey) {
    return { key: envKey, source: `env:${API_KEY_ENV}`, checked };
  }

  const file = credentialsFile(home);
  const fileExists = existsSync(file);
  checked.push({ source: "file", path: file, present: fileExists });
  if (fileExists) {
    const key = readKeyFromFile(file);
    if (key) return { key, source: `file:${file}`, checked };
  }
  return { key: null, source: null, checked };
}

export function setupInstructions({ home = defaultDshHome() } = {}) {
  const file = credentialsFile(home);
  return {
    env_powershell: '$env:DEEPSEEK_API_KEY = "sk-..."',
    env_posix: 'export DEEPSEEK_API_KEY="sk-..."',
    credentials_file: file,
    credentials_yaml: "refs:\n  DEEPSEEK_API_KEY: sk-...",
    mcp_env: 'Set env: { "DEEPSEEK_API_KEY": "sk-..." } in the MCP server config, or set dshHeadless.env in VS Code.',
    verify: "npx -y -p dsh-headless-mcp dsh-headless auth status",
  };
}

export function authStatus({ env = process.env, home = defaultDshHome(env) } = {}) {
  const resolved = resolveDeepSeekKey({ env, home });
  const configured = Boolean(resolved.key);
  return {
    schema: AUTH_SCHEMA,
    ok: configured,
    configured,
    source: resolved.source,
    checked: resolved.checked,
    needs_api_key: !configured,
    message: configured
      ? "DeepSeek API key is configured."
      : "No DeepSeek API key found. This package does not bundle a key; the user must provide one before any executor call.",
    setup: configured ? undefined : setupInstructions({ home }),
  };
}

export function missingApiKeyError(status = authStatus()) {
  const error = new Error(
    "Missing DeepSeek API key. Provide DEEPSEEK_API_KEY (environment or MCP client env), " +
      "or add refs.DEEPSEEK_API_KEY to ~/.dsh/.credentials.yaml. " +
      "Call dsh_auth / run `dsh-headless auth status` for exact setup steps. " +
      "The key is never bundled and must be supplied by the user.",
  );
  error.code = "MISSING_API_KEY";
  error.auth = status;
  return error;
}
