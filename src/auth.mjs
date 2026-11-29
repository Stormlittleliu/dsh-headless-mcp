import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const API_KEY_ENV = "DEEPSEEK_API_KEY";
export const AUTH_SCHEMA = "dsh-headless-mcp/auth/v1";

/**
 * Common provider credentials DSH knows about. A custom provider can instead
 * declare `apiKeyEnv: SOME_VAR` in the active profile patch; that variable is
 * detected from the profile (see detectProfileProviderConfig).
 */
export const PROVIDER_ENV_VARS = [
  { provider: "deepseek", envs: ["DEEPSEEK_API_KEY"] },
  { provider: "anthropic", envs: ["ANTHROPIC_API_KEY"] },
  { provider: "openai", envs: ["OPENAI_API_KEY"] },
  { provider: "moonshotai", envs: ["MOONSHOT_API_KEY", "KIMI_API_KEY"] },
  { provider: "zai", envs: ["ZAI_API_KEY", "GLM_API_KEY"] },
  { provider: "google", envs: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
];

export function defaultDshHome(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

export function defaultProfile(env = process.env) {
  return env.DSH_HEADLESS_PROFILE || "headless";
}

export function credentialsFile(home = defaultDshHome()) {
  return path.join(home, ".credentials.yaml");
}

export function profilePatchFile(home = defaultDshHome(), profile = defaultProfile()) {
  return path.join(home, "profiles", profile, "cordis.patch.yml");
}

export function readKeyFromFile(file, name = API_KEY_ENV) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const pattern = new RegExp(`(?:^|\\n)\\s*${name}:\\s*(?:"([^"]+)"|'([^']+)'|([^\\s#]+))`);
  const match = text.match(pattern);
  const key = (match?.[1] || match?.[2] || match?.[3] || "").trim();
  return key || null;
}

export function readCredentialRefs(file) {
  if (!existsSync(file)) return {};
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const refs = {};
  let inRefs = false;
  for (const line of lines) {
    if (/^refs:\s*$/.test(line)) {
      inRefs = true;
      continue;
    }
    if (inRefs && /^\S/.test(line)) break;
    if (!inRefs) continue;
    const match = line.match(/^\s+([A-Z][A-Z0-9_]*):\s*(.+?)\s*$/);
    if (match) refs[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
  }
  return refs;
}

/**
 * Read the active headless profile's provider declarations. DSH stores custom
 * providers in cordis.patch.yml; `apiKeyEnv` names the credential variable.
 * A profile with any provider block is treated as externally configured even if
 * this bridge cannot see the credential (for example account/OAuth providers).
 */
export function detectProfileProviderConfig(home = defaultDshHome(), profile = defaultProfile()) {
  const files = [
    profilePatchFile(home, profile),
    path.join(home, "cordis.patch.yml"),
  ].filter((file) => existsSync(file));
  const envs = new Set();
  let hasProvider = false;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/apiKeyEnv:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/g)) {
      envs.add(match[1]);
    }
    if (/(?:^|\n)\s*(?:-\s*)?(?:id:\s*llm-pi-ai|provider:\s*[A-Za-z0-9_-]+)/m.test(text)) {
      hasProvider = true;
    }
  }
  return { files, envs: [...envs], hasProvider };
}

function providerEnvNames(profileConfig) {
  const names = new Set(profileConfig.envs);
  for (const provider of PROVIDER_ENV_VARS) for (const env of provider.envs) names.add(env);
  return [...names];
}

export function resolveModelCredential({ env = process.env, home = defaultDshHome(env), profile = defaultProfile(env) } = {}) {
  const refs = readCredentialRefs(credentialsFile(home));
  const profileConfig = detectProfileProviderConfig(home, profile);
  const checked = [];
  const sources = [];
  const providers = [];

  for (const provider of PROVIDER_ENV_VARS) {
    let configured = false;
    for (const name of provider.envs) {
      const envPresent = Boolean(String(env[name] || "").trim());
      const filePresent = Boolean(refs[name]);
      if (envPresent) {
        configured = true;
        sources.push(`env:${name}`);
        checked.push({ source: "env", name, present: true });
      } else if (filePresent) {
        configured = true;
        sources.push(`file:${credentialsFile(home)}#${name}`);
      }
    }
    providers.push({ id: provider.provider, configured, envs: provider.envs });
  }

  const refNames = Object.keys(refs);
  checked.push({
    source: "file",
    path: credentialsFile(home),
    present: refNames.length > 0,
    names: refNames,
  });

  for (const name of profileConfig.envs) {
    const envPresent = Boolean(String(env[name] || "").trim());
    const filePresent = Boolean(refs[name]);
    if (envPresent) {
      sources.push(`env:${name}`);
      checked.push({ source: "profile", name, present: true });
    } else if (filePresent) {
      sources.push(`file:${credentialsFile(home)}#${name}`);
      checked.push({ source: "profile", name, present: true });
    }
  }

  if (profileConfig.hasProvider && sources.length === 0) {
    sources.push(`profile:${profile}`);
  }

  return {
    sources: [...new Set(sources)],
    source: sources[0] || null,
    checked,
    providers,
    profile,
    profileConfig,
    refs: Object.keys(refs),
    deepseekKey: refs[API_KEY_ENV] || String(env[API_KEY_ENV] || "").trim() || null,
  };
}

export function setupInstructions({ home = defaultDshHome(), profile = defaultProfile() } = {}) {
  const file = credentialsFile(home);
  const patch = profilePatchFile(home, profile);
  return {
    // DeepSeek defaults, kept for backwards-compatible CLI output.
    env_powershell: '$env:DEEPSEEK_API_KEY = "sk-..."',
    env_posix: 'export DEEPSEEK_API_KEY="sk-..."',
    credentials_file: file,
    credentials_yaml: "refs:\n  DEEPSEEK_API_KEY: sk-...",
    mcp_env: 'Set env: { "DEEPSEEK_API_KEY": "sk-..." } in the MCP server config, or set dshHeadless.env in VS Code.',
    // Provider-aware guidance.
    deepseek: "Set DEEPSEEK_API_KEY, or add refs.DEEPSEEK_API_KEY to the credentials file.",
    anthropic: "Set ANTHROPIC_API_KEY and configure the anthropic provider in the DSH profile.",
    openai: "Set OPENAI_API_KEY and configure the openai provider in the DSH profile.",
    custom:
      `Add a provider with apiKeyEnv: YOUR_KEY_ENV in ${patch}, then set that environment variable. ` +
      "DSH decides the provider/model from the active profile; this bridge does not choose a model.",
    profile,
    profile_patch: patch,
    verify: "npx -y -p dsh-headless-mcp dsh-headless auth status",
  };
}

export function authStatus({ env = process.env, home = defaultDshHome(env), profile = defaultProfile(env) } = {}) {
  const resolved = resolveModelCredential({ env, home, profile });
  const configured = resolved.sources.length > 0;
  return {
    schema: AUTH_SCHEMA,
    ok: configured,
    configured,
    source: resolved.source,
    sources: resolved.sources,
    providers: resolved.providers,
    profile,
    checked: resolved.checked,
    needs_api_key: !configured,
    message: configured
      ? "A model provider credential or DSH profile provider is configured. DSH selects the actual provider/model."
      : "No model provider credential found. This package does not bundle a model provider key. DSH supports DeepSeek and third-party providers; the user must provide a key or configure one in the DSH profile.",
    setup: configured ? undefined : setupInstructions({ home, profile }),
  };
}

export function missingModelCredentialError(status = authStatus()) {
  const error = new Error(
    "Missing model provider credential. Provide DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY " +
      "in the environment or MCP client env, add refs.DEEPSEEK_API_KEY to ~/.dsh/.credentials.yaml, " +
      "or configure a provider with apiKeyEnv in the DSH profile. " +
      "Call dsh_auth / run `dsh-headless auth status` for exact setup steps.",
  );
  error.code = "MISSING_API_KEY";
  error.auth = status;
  return error;
}

// Backwards-compatible name used by core and earlier tests.
export const missingApiKeyError = missingModelCredentialError;

/** DeepSeek-only compatibility helper; does not throw when absent. */
export function resolveDeepSeekKey(options = {}) {
  const resolved = resolveModelCredential(options);
  const source =
    resolved.sources.find((entry) => entry.startsWith("env:DEEPSEEK_API_KEY")) ||
    resolved.sources.find((entry) => entry.includes("DEEPSEEK_API_KEY")) ||
    null;
  return {
    key: resolved.deepseekKey,
    source: source ? source.split("#")[0] : null,
    checked: resolved.checked,
  };
}
