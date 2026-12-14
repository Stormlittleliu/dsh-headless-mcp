#!/usr/bin/env node
/**
 * Stage 5 hardening gate: dependency, package-size, runtime-blob, telemetry, and
 * secret budget for the bridge package. Local-only; never touches the network.
 *
 * Usage:
 *   node scripts/check-budget.mjs
 *
 * Exit codes:
 *   0  all budgets and invariants pass
 *   1  at least one budget/invariant failed (the measured value is printed)
 *
 * Budgets (see docs/hardening.md):
 *   - direct runtime dependencies (dependencies + optional + bundled) <= 2
 *   - bridge unpacked size <= 250 KiB: every packed file except the 16 exact
 *     opt-in add-on paths (binding EXECUTION-PLAN scorecard)
 *   - opt-in add-on unpacked size <= 384 KiB across exactly the 16 paths; all 16
 *     must be present in the packed file set (288 KiB baseline + 64 KiB for the
 *     five workspace/project modules and additional supervisor code + 32 KiB for
 *     the scheduler/publisher/integration modules)
 *   - npm package packed tarball size <= 250 KiB
 *   - no single packed file > 100 KiB (catches unnamed runtime blobs)
 *   - no runtime blob extensions / non-JSON files under runtimes/
 *   - no telemetry endpoints or obvious hardcoded secrets in src/ and bin/
 *
 * The size measurement uses `npm pack --dry-run --json`, i.e. exactly the file
 * set that `npm publish` would ship. No tarball is written. The full real
 * unpacked total is printed alongside the bridge/add-on breakdown.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BUDGETS = {
  maxDirectDependencies: 2,
  maxUnpackedBytes: 250 * 1024,
  // 384 KiB = 288 KiB execution baseline + 64 KiB for the five workspace/project
  // modules and additional supervisor code + 32 KiB for the
  // scheduler/publisher/integration modules (resource locks and scoped edits).
  maxAddonUnpackedBytes: 384 * 1024,
  maxPackedBytes: 250 * 1024,
  maxSingleFileBytes: 100 * 1024,
};

// Exact 0.2.7 opt-in workspace/project plus scheduler/publisher/integration
// add-on. These are the only paths excluded from the binding bridge cap; every
// one must be present in the packed file set.
const ADDON_FILES = [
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
const ADDON_FILE_SET = new Set(ADDON_FILES);

// Extensions that indicate a shipped runtime/artifact blob rather than bridge code.
const BLOB_EXTENSIONS = new Set([
  ".node", ".exe", ".dll", ".so", ".dylib", ".a", ".lib", ".obj", ".o", ".class", ".wasm",
  ".bin", ".tgz", ".tar", ".gz", ".zst", ".bz2", ".xz", ".zip", ".7z", ".rar",
  ".msi", ".dmg", ".pkg", ".app", ".asar", ".jar", ".whl", ".pyc",
]);

const TELEMETRY_RULES = [
  {
    id: "telemetry-env",
    what: "telemetry/analytics credential in the environment",
    pattern:
      /\b(?:SENTRY_DSN|SENTRY_AUTH_TOKEN|DD_API_KEY|DD_APPLICATION_KEY|NEW_RELIC_LICENSE_KEY|OTEL_EXPORTER_OTLP_ENDPOINT|OTEL_EXPORTER_OTLP_TRACES_ENDPOINT|POSTHOG_KEY|POSTHOG_API_KEY|SEGMENT_WRITE_KEY|MIXPANEL_TOKEN|AMPLITUDE_API_KEY|DATADOG_API_KEY|BUGSNAG_API_KEY|STATSIG_SERVER_SECRET|HONEYCOMB_API_KEY)\b/,
  },
  {
    id: "telemetry-endpoint",
    what: "known telemetry/analytics host",
    pattern:
      /(?:sentry\.io|ingest\.sentry|segment\.(?:io|com)|api\.segment|posthog\.com|mixpanel\.com|datadoghq\.(?:com|eu)|newrelic\.com|bugsnag\.com|amplitude\.com|statsig\.com|google-analytics\.com|googletagmanager\.com|heapanalytics\.com|fullstory\.com|hotjar\.com|smartlook\.com|klaviyo\.com|braze\.com|appsflyer\.com|honeycomb\.io)/i,
  },
  {
    id: "telemetry-sdk-import",
    what: "telemetry/analytics SDK import",
    pattern:
      /\bfrom\s+["'](?:@sentry\/|@opentelemetry\/|@datadog\/|posthog-node|posthog-js|mixpanel|amplitude|@bugsnag\/|newrelic|statsig-node|@segment\/|analytics-node)/,
  },
  {
    id: "telemetry-intent",
    what: "code that appears to emit telemetry/analytics",
    pattern:
      /(?:\b(?:send|report|track|upload|collect|emit|post)[A-Za-z]*\s*[(\s.]?\s*(?:telemetry|analytics|usage\s+stats)\b)|(?:\b(?:telemetry|analytics)\s*(?:endpoint|url|host|server|api|key|token|collector)\b)/i,
  },
];

const SECRET_RULES = [
  { id: "deepseek-openai-key", what: "API key literal", pattern: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { id: "github-token", what: "GitHub token literal", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { id: "aws-access-key", what: "AWS access key literal", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "slack-token", what: "Slack token literal", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "google-api-key", what: "Google API key literal", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { id: "gitlab-token", what: "GitLab token literal", pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: "npm-token", what: "npm token literal", pattern: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { id: "private-key-block", what: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: "jwt-literal", what: "JWT literal", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
];

// "apiKey: '...'" / "password = '...'" style hardcoded credential assignment.
const CREDENTIAL_ASSIGNMENT =
  /\b(?:api[_-]?key|apikey|auth[_-]?token|access[_-]?token|client[_-]?secret|secret|password|passwd)\b["']?\s*[:=]\s*(["'`])([^"'`\r\n]{12,})\1/gi;

const failures = [];

function fail(message) {
  failures.push(message);
}

function formatBytes(bytes) {
  const kib = bytes / 1024;
  return `${bytes.toLocaleString("en-US")} B (${kib.toFixed(1)} KiB)`;
}

function badge(ok) {
  return ok ? "PASS" : "FAIL";
}

function mask(value) {
  const text = String(value);
  if (text.length <= 6) return "***";
  return `${text.slice(0, 3)}***${text.slice(-2)}`;
}

function runNpmPack() {
  // Node cannot spawn .cmd files without a shell on Windows, and shell:true with
  // an argv array is deprecated, so invoke npm.shim through ComSpec there.
  const result =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm pack --dry-run --json"], {
          cwd: ROOT,
          encoding: "utf8",
          timeout: 180_000,
          windowsHide: true,
        })
      : spawnSync("npm", ["pack", "--dry-run", "--json"], {
          cwd: ROOT,
          encoding: "utf8",
          timeout: 180_000,
        });
  if (result.error) {
    fail(`could not run "npm pack --dry-run --json": ${result.error.message}`);
    return null;
  }
  if (result.status !== 0) {
    const tail = (result.stderr || result.stdout || "").trim().split(/\r?\n/).slice(-8).join("\n");
    fail(`"npm pack --dry-run --json" exited ${result.status}:\n${tail}`);
    return null;
  }
  const stdout = (result.stdout || "").trim();
  try {
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    // npm may prepend human-readable lines on some versions; recover the JSON array.
    const start = stdout.indexOf("[");
    const end = stdout.lastIndexOf("]");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(stdout.slice(start, end + 1))[0];
      } catch {
        /* fall through */
      }
    }
    fail(`could not parse npm pack --json output: ${stdout.slice(0, 300)}`);
    return null;
  }
}

function checkDependencies() {
  console.log("1/4 direct runtime dependencies (package.json)");
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const dependencies = Object.keys(pkg.dependencies ?? {});
  const optional = Object.keys(pkg.optionalDependencies ?? {});
  const bundled = Array.isArray(pkg.bundledDependencies)
    ? pkg.bundledDependencies
    : Object.keys(pkg.bundleDependencies ?? {});
  const directCount = dependencies.length + optional.length + bundled.length;
  const withinBudget = directCount <= BUDGETS.maxDirectDependencies;
  console.log(`   dependencies (${dependencies.length}): ${dependencies.join(", ") || "(none)"}`);
  console.log(`   optionalDependencies (${optional.length}): ${optional.join(", ") || "(none)"}`);
  console.log(`   bundledDependencies (${bundled.length}): ${bundled.join(", ") || "(none)"}`);
  console.log(
    `   total direct runtime dependencies: ${directCount} (budget <= ${BUDGETS.maxDirectDependencies}) ${badge(withinBudget)}`,
  );
  if (!withinBudget) {
    fail(
      `direct runtime dependency count ${directCount} exceeds budget ${BUDGETS.maxDirectDependencies}: ${[...dependencies, ...optional, ...bundled].join(", ")}`,
    );
  }
  return pkg;
}

function checkPackageSize(pkg) {
  console.log("2/4 package size (npm pack --dry-run --json)");
  const info = runNpmPack();
  if (!info) return null;
  const files = (Array.isArray(info.files) ? info.files : []).map((file) => ({
    path: String(file.path).replace(/\\/g, "/"),
    size: Number(file.size) || 0,
  }));
  const listedBytes = files.reduce((sum, file) => sum + file.size, 0);
  const declaredUnpacked = Number(info.unpackedSize);
  const unpacked = Number.isFinite(declaredUnpacked) ? declaredUnpacked : listedBytes;
  const packed = Number(info.size) || 0;

  const addonSizes = new Map();
  for (const file of files) {
    if (ADDON_FILE_SET.has(file.path)) {
      addonSizes.set(file.path, (addonSizes.get(file.path) ?? 0) + file.size);
    }
  }
  const addonBytes = [...addonSizes.values()].reduce((sum, size) => sum + size, 0);
  const missingAddons = ADDON_FILES.filter((file) => !addonSizes.has(file));
  // Subtract the add-on bytes from the real npm total so any bytes that npm
  // counts outside the add-on allowlist still count against the bridge cap.
  const bridgeBytes = Math.max(0, unpacked - addonBytes);
  const largest = files.reduce((max, file) => (file.size > max.size ? file : max), { path: "", size: 0 });
  const bridgeOk = bridgeBytes <= BUDGETS.maxUnpackedBytes;
  const addonOk = addonBytes <= BUDGETS.maxAddonUnpackedBytes;
  const packedOk = packed <= BUDGETS.maxPackedBytes;
  const largestOk = largest.size <= BUDGETS.maxSingleFileBytes;

  console.log(`   package: ${info.name}@${info.version}`);
  console.log(`   full unpacked (npm): ${formatBytes(unpacked)} (reported total; no separate total cap)`);
  const bridgeHeadroom = BUDGETS.maxUnpackedBytes - bridgeBytes;
  console.log(
    `   bridge unpacked (all files except ${ADDON_FILES.length} add-on paths): ${formatBytes(bridgeBytes)} (budget <= ${formatBytes(BUDGETS.maxUnpackedBytes)}) ${badge(bridgeOk)}` +
      (bridgeOk ? `, headroom ${formatBytes(bridgeHeadroom)}` : ""),
  );
  const addonHeadroom = BUDGETS.maxAddonUnpackedBytes - addonBytes;
  console.log(
    `   add-on unpacked (${ADDON_FILES.length} exact paths): ${formatBytes(addonBytes)} (budget <= ${formatBytes(BUDGETS.maxAddonUnpackedBytes)}) ${badge(addonOk)}` +
      (addonOk ? `, headroom ${formatBytes(addonHeadroom)}` : ""),
  );
  console.log(`   packed tarball: ${formatBytes(packed)} (budget <= ${formatBytes(BUDGETS.maxPackedBytes)}) ${badge(packedOk)}`);
  console.log(`   entries: ${info.entryCount ?? files.length}`);
  console.log(
    `   largest packed file: ${largest.path} ${formatBytes(largest.size)} (budget <= ${formatBytes(BUDGETS.maxSingleFileBytes)}) ${badge(largestOk)}`,
  );
  if (listedBytes !== unpacked) {
    console.log(`   note: npm unpackedSize ${formatBytes(unpacked)} != listed file bytes ${formatBytes(listedBytes)}`);
  }
  if (missingAddons.length > 0) {
    console.log(`   missing required add-on file(s): ${missingAddons.join(", ")}`);
  }

  if (missingAddons.length > 0) {
    for (const file of missingAddons) {
      fail(`required opt-in add-on file missing from the npm package: ${file}`);
    }
  }
  if (packed > BUDGETS.maxPackedBytes) {
    fail(`packed tarball size ${formatBytes(packed)} exceeds budget ${formatBytes(BUDGETS.maxPackedBytes)}`);
  }
  if (!bridgeOk) {
    fail(
      `bridge unpacked size ${formatBytes(bridgeBytes)} exceeds budget ${formatBytes(BUDGETS.maxUnpackedBytes)} ` +
        `(full unpacked ${formatBytes(unpacked)} minus ${ADDON_FILES.length} add-on file(s) ${formatBytes(addonBytes)})`,
    );
  }
  if (!addonOk) {
    fail(
      `opt-in add-on unpacked size ${formatBytes(addonBytes)} exceeds additive budget ${formatBytes(BUDGETS.maxAddonUnpackedBytes)}`,
    );
  }
  if (!largestOk) {
    fail(`largest packed file ${largest.path} is ${formatBytes(largest.size)}, above the ${formatBytes(BUDGETS.maxSingleFileBytes)} per-file cap`);
  }
  if (files.length !== info.entryCount) {
    console.log(`   note: entryCount ${info.entryCount} != listed files ${files.length}`);
  }
  return { info, files };
}

function checkRuntimeBlobs(pack) {
  console.log("3/4 runtime blobs in the packed file set");
  if (!pack) return;
  const { files } = pack;
  const problems = [];
  for (const file of files) {
    const rel = String(file.path).replace(/\\/g, "/");
    const ext = path.posix.extname(rel).toLowerCase();
    if (BLOB_EXTENSIONS.has(ext)) problems.push(`${rel} (blob extension ${ext})`);
    if (rel.startsWith("runtimes/") && ext !== ".json") problems.push(`${rel} (non-JSON file under runtimes/)`);
  }
  console.log(`   scanned ${files.length} packed file(s) for ${BLOB_EXTENSIONS.size} blob extensions`);
  if (problems.length === 0) {
    console.log("   no runtime blobs; only data files under runtimes/ PASS");
  } else {
    console.log(`   ${problems.length} runtime blob problem(s) FAIL (details below)`);
    for (const problem of problems) fail(`runtime blob shipped in the npm package: ${problem}`);
  }
}

function walkFiles(dir) {
  const files = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  visit(dir);
  return files.sort((a, b) => a.localeCompare(b));
}

function isPlaceholderOrReference(value) {
  const text = value.trim();
  return (
    text.length < 12 ||
    /^(?:<[^>]*>|\$\{[^}]*\}|\$[A-Za-z_][\w]*|\*+|x{3,}|\.\.\.)/i.test(text) ||
    /\b(?:process\.env|import\.meta\.env|os\.environ|env\()/.test(text) ||
    /^[A-Za-z_$][\w$]*\s*\(/.test(text) || // getSecret() / readKey()
    /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(text) || // config.apiKey
    /^(?:test|dummy|fake|sample|placeholder|changeme|example|redacted|masked)(?:[-_ ].*)?$/i.test(text)
  );
}

function scanSource() {
  console.log("4/4 telemetry and secret scan (src/, bin/)");
  const targets = [path.join(ROOT, "src"), path.join(ROOT, "bin")];
  const files = targets.flatMap((dir) => (dir ? walkFiles(dir) : []));
  let scanned = 0;
  let findings = 0;

  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    const buffer = readFileSync(file);
    if (buffer.includes(0)) {
      findings += 1;
      fail(`binary file in source tree: ${rel}`);
      continue;
    }
    const lines = buffer.toString("utf8").split(/\r?\n/);
    scanned += 1;
    lines.forEach((line, index) => {
      const lineNo = index + 1;
      for (const rule of TELEMETRY_RULES) {
        const match = line.match(rule.pattern);
        if (match) {
          findings += 1;
          fail(`telemetry pattern "${rule.id}" (${rule.what}) at ${rel}:${lineNo} "${mask(match[0])}"`);
        }
      }
      for (const rule of SECRET_RULES) {
        const match = line.match(rule.pattern);
        if (match) {
          findings += 1;
          fail(`secret pattern "${rule.id}" (${rule.what}) at ${rel}:${lineNo} "${mask(match[0])}"`);
        }
      }
      CREDENTIAL_ASSIGNMENT.lastIndex = 0;
      let assignment;
      while ((assignment = CREDENTIAL_ASSIGNMENT.exec(line)) !== null) {
        const value = assignment[2];
        if (isPlaceholderOrReference(value)) continue;
        findings += 1;
        fail(
          `hardcoded credential assignment at ${rel}:${lineNo} "${assignment[1]}${mask(value)}${assignment[1]}"`,
        );
      }
    });
  }

  console.log(`   scanned ${scanned} text file(s) with ${TELEMETRY_RULES.length} telemetry and ${SECRET_RULES.length + 1} secret patterns`);
  if (findings === 0) console.log("   no telemetry endpoints or obvious secrets PASS");
  else console.log(`   ${findings} telemetry/secret finding(s) FAIL (details below; values masked)`);
}

function main() {
  console.log("== dsh-headless-mcp Stage 5 hardening budget ==");
  console.log(`repo: ${ROOT}`);
  console.log(`node: ${process.version} (${process.platform}/${process.arch})`);
  console.log("");

  checkDependencies();
  console.log("");
  const pack = checkPackageSize();
  console.log("");
  checkRuntimeBlobs(pack);
  console.log("");
  scanSource();
  console.log("");

  if (failures.length > 0) {
    console.log(`RESULT: FAIL (${failures.length} problem${failures.length === 1 ? "" : "s"})`);
    for (const problem of failures) console.log(` - ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `RESULT: PASS (deps <= ${BUDGETS.maxDirectDependencies}, bridge unpacked <= 250 KiB, add-on unpacked <= 384 KiB across ${ADDON_FILES.length} files, packed <= 250 KiB, no runtime blobs, no telemetry/secrets)`,
  );
}

main();
