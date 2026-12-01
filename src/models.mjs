import { spawn } from "node:child_process";
import { resolveDshBackend } from "./runtime.mjs";
import { resolveWindowsShell } from "./windows-shell.mjs";

export const MODELS_SCHEMA = "dsh-headless-mcp/models/v1";
export const DEFAULT_PROVIDER = "deepseek-official";
export const DEFAULT_MODEL = "deepseek-flash";

function activeProfile(env = process.env) {
  return env.DSH_HEADLESS_PROFILE || "headless";
}

/** Parse the composed profile dump for the default model and configured models. */
export function parseModelsFromConfig(configText, { profile = activeProfile() } = {}) {
  const defaultMatch = configText.match(
    /-\s*id:\s*agent-default-model[\s\S]*?config:\s*\n\s*provider:\s*([^\s]+)\s*\n\s*model:\s*([^\s]+)/m,
  );
  const provider = defaultMatch?.[1] || DEFAULT_PROVIDER;
  const model = defaultMatch?.[2] || DEFAULT_MODEL;

  const models = new Map();
  const blocks = configText.split(/\n(?=- id: )/);
  const llmBlock = blocks.find((block) => /^- id:\s*llm-pi-ai\b/m.test(block));
  if (llmBlock) {
    for (const match of llmBlock.matchAll(/^\s+-\s+id:\s+([A-Za-z0-9._:-]+)\s*$/gm)) {
      models.set(match[1], { id: match[1], provider: "profile", default: false, source: "profile" });
    }
  }
  models.set(model, { id: model, provider, default: true, source: "dsh-default" });

  return {
    schema: MODELS_SCHEMA,
    profile,
    default: { provider, model },
    models: [...models.values()],
    source: "dsh --dump-config",
  };
}

export function fallbackModels({ profile = activeProfile(), warning } = {}) {
  return {
    schema: MODELS_SCHEMA,
    profile,
    default: { provider: DEFAULT_PROVIDER, model: DEFAULT_MODEL },
    models: [{ id: DEFAULT_MODEL, provider: DEFAULT_PROVIDER, default: true, source: "builtin-default" }],
    source: "builtin-default",
    warning,
  };
}

function quoteArg(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function runDumpConfig(backend, args, { timeoutSec = 60 } = {}) {
  const allArgs = [...backend.prefixArgs, ...args];
  let child;
  if (process.platform === "win32") {
    const isPath = /[\\/]/.test(backend.command) || /^[A-Za-z]:/.test(backend.command);
    const commandLine = isPath
      ? `""${backend.command}" ${allArgs.map(quoteArg).join(" ")}"`
      : `${backend.command} ${allArgs.map(quoteArg).join(" ")}`;
    child = spawn(resolveWindowsShell(), ["/d", "/s", "/c", commandLine], {
      env: process.env,
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    child = spawn(backend.command, allArgs, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  }
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), Math.max(10, timeoutSec) * 1000);
  return new Promise((resolve) => {
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
  });
}

export async function listModels({ dshCli, timeoutSec = 60 } = {}) {
  const profile = activeProfile();
  let backend;
  try {
    backend = resolveDshBackend({ explicit: dshCli });
  } catch (error) {
    return fallbackModels({ profile, warning: error.message });
  }
  const result = await runDumpConfig(backend, ["--profile", profile, "--dump-config"], { timeoutSec });
  if (result.exitCode !== 0 || !result.stdout.trim()) {
    return fallbackModels({
      profile,
      warning: (result.stderr || result.stdout || "dsh --dump-config failed").trim().slice(-600),
    });
  }
  return parseModelsFromConfig(result.stdout, { profile });
}
