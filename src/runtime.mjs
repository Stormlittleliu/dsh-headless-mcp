import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveWindowsShell } from "./windows-shell.mjs";

export const DSH_PACKAGE = "@deepseek-ai/dsh";
export const DSH_VERSION = "0.2.2-rc.5";
export const DSH_MIN_NODE = [24, 9, 0];
export const RUNTIME_SCHEMA = "dsh-headless-mcp/runtime-manifest/v1";

const here = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(here, "..", "runtimes", "manifest.json");

export function headlessHome() {
  return process.env.DSH_HEADLESS_HOME || path.join(os.homedir(), ".dsh-headless");
}

export function runtimeDir() {
  return process.env.DSH_HEADLESS_RUNTIME_DIR || path.join(headlessHome(), "runtime");
}

export function nodeSupportsDsh(version = process.versions.node) {
  const [major, minor, patch] = String(version).split(".").map((part) => Number.parseInt(part, 10));
  const [needMajor, needMinor, needPatch] = DSH_MIN_NODE;
  if (major !== needMajor) return major > needMajor;
  if (minor !== needMinor) return minor > needMinor;
  return patch >= needPatch;
}

export function bootstrapEnabled() {
  return process.env.DSH_HEADLESS_BOOTSTRAP !== "0";
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export function findLocalDsh(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`DSH CLI not found: ${explicit}`);
    return explicit;
  }
  if (process.env.DSH_CLI) {
    if (!existsSync(process.env.DSH_CLI)) {
      throw new Error(`DSH_CLI points to a missing file: ${process.env.DSH_CLI}`);
    }
    return process.env.DSH_CLI;
  }
  const candidates = [
    "E:\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
    "/usr/local/bin/dsh",
    "/opt/deepseek-harness/resources/runtime/cli/bin/dsh",
  ];
  const found = firstExisting(candidates);
  if (found) return found;
  const which = process.platform === "win32" ? "where" : "which";
  const probe = spawnSync(which, ["dsh"], { encoding: "utf8" });
  const line = (probe.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return line || null;
}

export function npxBootstrapPlan() {
  return {
    command: "npm",
    prefixArgs: ["exec", "--yes", "--package", `${DSH_PACKAGE}@${DSH_VERSION}`, "--", "dsh"],
    label: `npx ${DSH_PACKAGE}@${DSH_VERSION}`,
    source: `${DSH_PACKAGE}@${DSH_VERSION}`,
  };
}

export function resolveDshBackend({ explicit, allowNpx = true } = {}) {
  const forceNpx = process.env.DSH_HEADLESS_FORCE_NPX === "1";
  const local = forceNpx ? null : findLocalDsh(explicit);
  if (local) {
    return { kind: "local", command: local, prefixArgs: [], label: `local ${local}`, source: local };
  }
  if (!allowNpx || !bootstrapEnabled()) {
    throw new Error(
      "No local dsh CLI found and automatic bootstrap is disabled (DSH_HEADLESS_BOOTSTRAP=0). " +
        "Install DSH or set DSH_CLI.",
    );
  }
  if (!nodeSupportsDsh()) {
    throw new Error(
      `No local dsh CLI found. Automatic bootstrap needs Node >= ${DSH_MIN_NODE.join(".")} ` +
        `(current ${process.versions.node}); install DSH manually or use Node 24.9+.`,
    );
  }
  return { kind: "npx", ...npxBootstrapPlan() };
}

export function readRuntimeManifest() {
  if (!existsSync(MANIFEST_PATH)) return null;
  try {
    return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  } catch {
    return null;
  }
}

export function runtimeStatus({ explicit } = {}) {
  const forceNpx = process.env.DSH_HEADLESS_FORCE_NPX === "1";
  let local = null;
  let localError = null;
  try {
    local = forceNpx ? null : findLocalDsh(explicit);
  } catch (error) {
    localError = error.message;
  }
  const supports = nodeSupportsDsh();
  const canBootstrap = bootstrapEnabled() && supports;
  return {
    schema: RUNTIME_SCHEMA,
    pinnedDshVersion: DSH_VERSION,
    npmPackage: DSH_PACKAGE,
    node: process.versions.node,
    nodeSupportsDsh: supports,
    bootstrapEnabled: bootstrapEnabled(),
    forceNpx,
    backend: local ? "local" : canBootstrap ? "npx-bootstrap" : "unavailable",
    localDsh: local,
    localError,
    runtimeDir: runtimeDir(),
    manifest: readRuntimeManifest(),
    prebuilt: readRuntimeManifest()?.prebuilt ?? [],
  };
}

function spawnCapture(plan, args, { timeoutSec = 900, env = {} } = {}) {
  const allArgs = [...plan.prefixArgs, ...args];
  const childEnv = { ...process.env, ...env };
  let child;
  if (process.platform === "win32") {
    const quoted = allArgs.map((arg) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg)).join(" ");
    const isPath = /[\\/]/.test(plan.command) || /^[A-Za-z]:/.test(plan.command);
    const commandLine = isPath ? `""${plan.command}" ${quoted}"` : `${plan.command} ${quoted}`;
    child = spawn(resolveWindowsShell(), ["/d", "/s", "/c", commandLine], {
      env: childEnv,
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    child = spawn(plan.command, allArgs, { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  }
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), Math.max(30, timeoutSec) * 1000);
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

export async function bootstrapRuntime({ timeoutSec = 900, env = {} } = {}) {
  if (!bootstrapEnabled()) throw new Error("Automatic bootstrap is disabled (DSH_HEADLESS_BOOTSTRAP=0).");
  if (!nodeSupportsDsh()) {
    throw new Error(`Automatic bootstrap needs Node >= ${DSH_MIN_NODE.join(".")} (current ${process.versions.node}).`);
  }
  const plan = npxBootstrapPlan();
  const result = await spawnCapture(plan, ["--version"], { timeoutSec, env });
  const version = result.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => /^\d+\.\d+\.\d+/.test(line)) || null;
  if (result.exitCode !== 0 || !version) {
    throw new Error(
      `DSH bootstrap failed (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim().slice(-800)}`,
    );
  }
  return { ...result, version, plan };
}
