import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const compactServer = path.join(here, "..", "bin", "mcp.mjs");
const executionServer = path.join(here, "..", "bin", "mcp-execution.mjs");
const workspaceCli = path.join(here, "..", "bin", "dsh-workspace.mjs");
const fixtureScript = path.join(here, "fixtures", "execution-cli.mjs");
const fixtureCli =
  process.platform === "win32" ? path.join(here, "fixtures", "execution-cli.cmd") : fixtureScript;

if (process.platform !== "win32") chmodSync(fixtureScript, 0o755);

const COMPACT_TOOL_NAMES = ["dsh_job", "dsh_program", "dsh_task", "dsh_workspace"];
const LEGACY_TOOL_NAMES = [
  "dsh_allocate",
  "dsh_batch",
  "dsh_cancel",
  "dsh_resume",
  "dsh_start",
  "dsh_status",
];
const ADVICE_DECISIONS = ["suggest", "explicit", "default", "pinned"];

/**
 * A deliberately narrow environment with a synthetic provider key. Inherited
 * DSH_* state, fixture switches, and real provider credentials are removed so
 * the server can never reach a customer profile or the network.
 */
function fixtureEnv(extra = {}) {
  const names =
    process.platform === "win32"
      ? [
          "SystemRoot",
          "SystemDrive",
          "Path",
          "PATHEXT",
          "ComSpec",
          "TEMP",
          "TMP",
          "USERPROFILE",
          "HOMEDRIVE",
          "HOMEPATH",
          "APPDATA",
          "LOCALAPPDATA",
          "PROGRAMFILES",
          "PROCESSOR_ARCHITECTURE",
          "USERNAME",
        ]
      : ["HOME", "PATH", "TMPDIR", "TEMP", "TMP", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL"];

  const env = {};
  for (const name of names) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  for (const name of Object.keys(env)) {
    if (/^(?:DSH_|EXECUTION_|DEEPSEEK_|ANTHROPIC_|OPENAI_|MOONSHOT_|KIMI_|ZAI_|GLM_|GEMINI_|GOOGLE_)/i.test(name)) {
      delete env[name];
    }
  }
  return {
    ...env,
    DEEPSEEK_API_KEY: "sk-test-fake-compact-only",
    DSH_HEADLESS_BOOTSTRAP: "0",
    DSH_HEADLESS_TEST: "1",
    ...extra,
  };
}

function makeWorkspace(name) {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `dsh-project-${name}-`)));
  const stateDir = path.join(base, "state");
  const a = path.join(base, "a");
  const b = path.join(base, "b");
  const p1 = path.join(base, "projects", "alpha");
  const p2 = path.join(base, "projects", "beta");
  for (const directory of [stateDir, a, b, p1, p2]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  const baseMarker = path.join(base, "base.ok");
  const alphaMarker = path.join(base, "alpha.ok");
  const alphaMarker2 = path.join(base, "alpha-2.ok");
  const betaMarker = path.join(base, "beta.ok");
  const configPath = path.join(base, "execution.json");
  const config = {
    stateDir,
    cli: fixtureCli,
    roots: { a, b },
    commands: {
      check: { file: process.execPath, args: [fixtureScript, "--verify", baseMarker] },
    },
    ptc: false,
    judge: false,
  };
  writeFileSync(configPath, JSON.stringify(config), { encoding: "utf8", mode: 0o600 });

  return {
    base,
    stateDir,
    a,
    b,
    p1,
    p2,
    baseMarker,
    alphaMarker,
    alphaMarker2,
    betaMarker,
    configPath,
    config,
  };
}

function projectDocument(workspace, id, root, marker) {
  return {
    id,
    root,
    commands: {
      check: { file: process.execPath, args: [fixtureScript, "--verify", marker] },
    },
    defaultVerifyId: "check",
  };
}

function writeProjectFile(workspace, id, root, marker) {
  const file = path.join(workspace.base, `${id}.project.json`);
  writeFileSync(file, JSON.stringify(projectDocument(workspace, id, root, marker), null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  return file;
}

function runWorkspaceCli(workspace, args, envExtra = {}) {
  const result = spawnSync(process.execPath, [workspaceCli, "--config", workspace.configPath, ...args], {
    cwd: workspace.base,
    env: fixtureEnv(envExtra),
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  if (result.error) {
    throw new Error(`workspace CLI failed to spawn: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `workspace CLI ${args.join(" ")} failed (${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return JSON.parse(result.stdout.trim());
}

async function openServer(t, workspace, { server = compactServer, envExtra = {} } = {}) {
  const client = new Client({ name: "project-mcp-integration-test", version: "1.0.0" });
  t.after(async () => {
    try {
      await client.close();
    } catch {
      // A failed connection has nothing to close.
    }
    try {
      rmSync(workspace.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows can briefly retain child log handles after cancellation.
    }
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [server],
      env: fixtureEnv({ DSH_EXECUTION_CONFIG: workspace.configPath, ...envExtra }),
      stderr: "ignore",
    }),
  );
  return client;
}

function parse(result) {
  assert.equal(result.content?.length, 1, "expected exactly one JSON text item");
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

async function call(client, name, args) {
  return client.callTool({ name, arguments: args });
}

async function waitForJob(client, jobId, predicate, timeoutMs = 25000) {
  const started = Date.now();
  let last;
  for (;;) {
    const result = await call(client, "dsh_job", { action: "status", jobId });
    last = parse(result);
    if (result.isError) {
      throw new Error(`status for ${jobId} failed: ${JSON.stringify(last)}`);
    }
    if (predicate(last)) return last;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for job ${jobId}; last state=${last?.state}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function waitForFile(file, timeoutMs = 10000) {
  const started = Date.now();
  while (!existsSync(file)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function readInvocations(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  let a = left;
  let b = right;
  try {
    a = realpathSync.native(left);
  } catch {
    // The caller may compare a configured path before it is created.
  }
  try {
    b = realpathSync.native(right);
  } catch {
    // The caller may compare a configured path before it is created.
  }
  a = path.resolve(a);
  b = path.resolve(b);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function assertAdviceShape(advice) {
  assert.equal(typeof advice?.recommended, "boolean");
  assert.ok(Array.isArray(advice?.reasons) && advice.reasons.length > 0);
  assert.ok(["native", "ptc"].includes(advice?.mode));
  assert.equal(typeof advice?.decision, "string");
  assert.ok(
    ADVICE_DECISIONS.includes(advice.decision),
    `unexpected advice decision ${JSON.stringify(advice.decision)}`,
  );
  if (advice.decision === "suggest") {
    assert.equal(advice.mode, "native", "an advisory decision must not activate PTC");
  }
}

test("configured compact default exposes exactly four tools through both entrypoints", async (t) => {
  for (const server of [compactServer, executionServer]) {
    const workspace = makeWorkspace(`tools-${path.basename(server, ".mjs")}`);
    const client = await openServer(t, workspace, { server });
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();

    assert.deepEqual(names, COMPACT_TOOL_NAMES);
    assert.equal(tools.length, 4);
    for (const legacy of [...LEGACY_TOOL_NAMES, "dsh_execute", "dsh_run_plan", "dsh_scout"]) {
      assert.equal(names.includes(legacy), false, `legacy tool ${legacy} must not be exposed`);
    }

    const workspaceTool = tools.find((tool) => tool.name === "dsh_workspace");
    assert.deepEqual(workspaceTool.inputSchema.properties.action.enum, ["list", "use", "clear"]);
    const jobTool = tools.find((tool) => tool.name === "dsh_job");
    assert.deepEqual(jobTool.inputSchema.required, ["action", "jobId"]);
    const programTool = tools.find((tool) => tool.name === "dsh_program");
    assert.deepEqual(programTool.inputSchema.required, ["root", "operations"]);

    await client.close();
  }
});

test("hot owner put/remove is visible while the server is alive and binds root/check", { timeout: 60000 }, async (t) => {
  const workspace = makeWorkspace("hot");
  const client = await openServer(t, workspace);

  const initial = parse(await call(client, "dsh_workspace", { action: "list" }));
  assert.deepEqual(
    initial.projects.map((project) => project.id),
    ["a", "b"],
    "the initial list must contain exactly the configured base roots",
  );

  const projectFile = writeProjectFile(workspace, "alpha", workspace.p1, workspace.alphaMarker);
  const put = runWorkspaceCli(workspace, ["put", projectFile]);
  const stored = put.projects.find((project) => project.id === "alpha");
  assert.equal(stored?.defaultVerifyId, "check");
  assert.equal(typeof stored?.checks?.check, "string");
  assert.equal(samePath(stored?.root, workspace.p1), true);

  const live = parse(await call(client, "dsh_workspace", { action: "list" }));
  const listed = live.projects.find((project) => project.id === "alpha");
  assert.equal(listed?.root, "alpha");
  assert.deepEqual(listed?.checks, ["check"]);

  const selected = parse(await call(client, "dsh_workspace", { action: "use", root: "alpha" }));
  assert.equal(selected.selected?.root, "alpha");
  assert.equal(selected.selected?.verifyId, "check");

  writeFileSync(workspace.alphaMarker, "verified\n");
  const started = parse(
    await call(client, "dsh_task", {
      task: "pause for the owner check before verification",
      pauseBeforeVerify: true,
    }),
  );
  assert.equal(started.supervised, true);
  assert.equal(typeof started.jobId, "string");
  assertAdviceShape(started.advice);

  const waiting = await waitForJob(
    client,
    started.jobId,
    (snapshot) => snapshot.state === "waiting" && snapshot.waiting?.reason === "review-requested",
  );
  assert.equal(samePath(waiting.request.cwd, workspace.p1), true);
  assert.equal(waiting.request.verification.command, "alpha.check");
  assert.equal(typeof waiting.lastRunId, "string");

  const resumed = await call(client, "dsh_job", { action: "verify", jobId: started.jobId });
  assert.equal(resumed.isError, undefined);
  const resumedSnapshot = parse(resumed);
  assert.equal(resumedSnapshot.resume?.accepted, true);

  const done = await waitForJob(client, started.jobId, (snapshot) => snapshot.state === "succeeded");
  assert.equal(done.verification?.ok, true);
  assert.equal(done.verification?.exitCode, 0);

  const removed = runWorkspaceCli(workspace, ["remove", "alpha"]);
  assert.equal(removed.projects.some((project) => project.id === "alpha"), false);

  const afterRemoval = parse(await call(client, "dsh_workspace", { action: "list" }));
  assert.equal(afterRemoval.projects.some((project) => project.id === "alpha"), false);
  assert.equal(afterRemoval.stale, true);

  const unknown = await call(client, "dsh_workspace", { action: "use", root: "alpha" });
  assert.equal(unknown.isError, true);
  assert.equal(parse(unknown).error.code, "UNKNOWN_ROOT");
});

test("a changed registry command makes a paused job non-resumable while status/cancel still work", { timeout: 60000 }, async (t) => {
  const workspace = makeWorkspace("stale");
  const projectFile = writeProjectFile(workspace, "alpha", workspace.p1, workspace.alphaMarker);
  runWorkspaceCli(workspace, ["put", projectFile]);

  const client = await openServer(t, workspace);
  const selected = parse(await call(client, "dsh_workspace", { action: "use", root: "alpha" }));
  assert.equal(selected.selected?.verifyId, "check");

  const started = parse(
    await call(client, "dsh_task", {
      task: "pause before this trusted check",
      pauseBeforeVerify: true,
    }),
  );
  const waiting = await waitForJob(
    client,
    started.jobId,
    (snapshot) => snapshot.state === "waiting" && snapshot.waiting?.reason === "review-requested",
  );
  const runId = waiting.lastRunId;
  assert.equal(typeof runId, "string");

  const changed = writeProjectFile(workspace, "alpha", workspace.p1, workspace.alphaMarker2);
  runWorkspaceCli(workspace, ["put", changed]);

  const stale = await call(client, "dsh_job", { action: "verify", jobId: started.jobId });
  assert.equal(stale.isError, true);
  const stalePayload = parse(stale);
  assert.equal(stalePayload.ok, false);
  assert.equal(stalePayload.error.code, "RESUME_VERIFICATION_STALE");

  const stillWaiting = parse(
    await call(client, "dsh_job", { action: "status", jobId: started.jobId }),
  );
  assert.equal(stillWaiting.state, "waiting");
  assert.equal(stillWaiting.lastRunId, runId);

  const cancelled = parse(
    await call(client, "dsh_job", { action: "cancel", jobId: started.jobId }),
  );
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.busy, false);
  assert.equal(typeof cancelled.lastRunId, "string");
  assert.equal(JSON.stringify(cancelled).includes("sk-test-fake-compact-only"), false);
});

test("advice never spawns and the PTC patch is only used on explicit opt-in", { timeout: 60000 }, async (t) => {
  const workspace = makeWorkspace("ptc");
  const projectFile = writeProjectFile(workspace, "alpha", workspace.p1, workspace.alphaMarker);
  runWorkspaceCli(workspace, ["put", projectFile]);
  writeFileSync(workspace.alphaMarker, "verified\n");

  const argLog = path.join(workspace.base, "args.jsonl");
  const client = await openServer(t, workspace, { envExtra: { EXECUTION_FIXTURE_ARG_LOG: argLog } });

  const advised = parse(
    await call(client, "dsh_task", {
      action: "advice",
      root: "alpha",
      task: "read independent files across the repository",
      signals: {
        independentReads: 8,
        searches: 4,
        estimatedBytes: 100000,
        repeatedCalls: 0,
        dependentWrites: false,
      },
    }),
  );
  assertAdviceShape(advised);
  assert.equal(advised.recommended, true);
  assert.equal(advised.mode, "native", "advice alone must not enable PTC");
  assert.equal(advised.decision, "suggest", "signal-only advice is advisory");
  assert.equal(existsSync(argLog), false, "advice must not spawn the fixture");

  const explicitAdvice = parse(
    await call(client, "dsh_task", {
      action: "advice",
      root: "alpha",
      task: "read independent files across the repository",
      ptc: true,
      signals: { independentReads: 8, searches: 4 },
    }),
  );
  assert.equal(explicitAdvice.mode, "ptc");
  assert.equal(explicitAdvice.recommended, true);
  assert.equal(
    explicitAdvice.decision,
    "explicit",
    "explicit ptc:true must be recorded as an explicit decision",
  );
  assert.equal(existsSync(argLog), false, "explicit advice must not spawn the fixture");

  const nativeRun = parse(
    await call(client, "dsh_task", { root: "alpha", task: "native execution without opt-in" }),
  );
  assert.equal(nativeRun.supervised, true);
  await waitForJob(client, nativeRun.jobId, (snapshot) => snapshot.state === "succeeded");
  for (const invocation of readInvocations(argLog)) {
    assert.equal(invocation.patchFiles.length, 0, "no ptc:true means no patch argument");
  }

  const ptcRun = parse(
    await call(client, "dsh_task", {
      root: "alpha",
      task: "explicit ptc execution",
      ptc: true,
    }),
  );
  await waitForJob(client, ptcRun.jobId, (snapshot) => snapshot.state === "succeeded");
  const patched = readInvocations(argLog).filter((invocation) => invocation.patchFiles.length > 0);
  assert.equal(patched.length, 1, "the explicit opt-in must add one patch");
  assert.equal(patched[0].args.includes("--patch"), true);
  assert.equal(path.basename(patched[0].patchFiles[0]), "ptc-profile.patch.yml");
});

test("cancellation leaves the active run id available through status", { timeout: 45000 }, async (t) => {
  const workspace = makeWorkspace("cancel");
  const projectFile = writeProjectFile(workspace, "alpha", workspace.p1, workspace.alphaMarker);
  runWorkspaceCli(workspace, ["put", projectFile]);

  const ready = path.join(workspace.base, "started.json");
  const client = await openServer(t, workspace, {
    envExtra: {
      EXECUTION_FIXTURE_MODE: "hang",
      EXECUTION_FIXTURE_READY: ready,
    },
  });

  const started = parse(
    await call(client, "dsh_task", {
      root: "alpha",
      task: "stay alive until cancelled",
      timeoutSec: 30,
    }),
  );
  await waitForFile(ready);
  const running = await waitForJob(
    client,
    started.jobId,
    (snapshot) => snapshot.state === "running" && typeof snapshot.lastRunId === "string",
    15000,
  );

  const cancelled = parse(await call(client, "dsh_job", { action: "cancel", jobId: started.jobId }));
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.busy, false);
  assert.equal(cancelled.lastRunId, running.lastRunId);
  assert.equal(cancelled.runIds.includes(cancelled.lastRunId), true);

  const snapshot = parse(await call(client, "dsh_job", { action: "status", jobId: started.jobId }));
  assert.equal(snapshot.state, "cancelled");
  assert.equal(snapshot.lastRunId, running.lastRunId);
});

test("raw batches are explicit and arbitrary commands or unknown paths are rejected", { timeout: 90000 }, async (t) => {
  const workspace = makeWorkspace("guards");
  const alphaFile = writeProjectFile(workspace, "alpha", workspace.p1, workspace.alphaMarker);
  const betaFile = writeProjectFile(workspace, "beta", workspace.p2, workspace.betaMarker);
  runWorkspaceCli(workspace, ["put", alphaFile]);
  runWorkspaceCli(workspace, ["put", betaFile]);
  writeFileSync(workspace.alphaMarker, "verified\n");
  writeFileSync(workspace.betaMarker, "verified\n");

  const argLog = path.join(workspace.base, "args.jsonl");
  const client = await openServer(t, workspace, {
    envExtra: { EXECUTION_FIXTURE_ARG_LOG: argLog },
  });

  const rejections = [
    ["dsh_task", { root: "alpha", task: "x", command: "calc.exe" }],
    ["dsh_task", { root: "missing", task: "x" }],
    ["dsh_task", { root: "alpha", task: "x", verifyId: "missing-check" }],
    ["dsh_task", { root: workspace.p1, task: "x" }],
    ["dsh_task", { supervise: false, root: "alpha", task: "x", verifyId: "check" }],
    ["dsh_workspace", { action: "use", root: workspace.p1 }],
    ["dsh_program", { root: "alpha", operations: [{ op: "command", name: "node", args: ["-e", "0"] }] }],
  ];
  for (const [name, args] of rejections) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, `${name} must reject ${JSON.stringify(args)}`);
    const payload = parse(result);
    assert.equal(payload.ok, false);
    assert.equal(typeof payload.error.code, "string");
  }

  assert.deepEqual(readInvocations(argLog), [], "rejections must not spawn the fixture");

  const mixedPtc = await call(client, "dsh_task", {
    supervise: false,
    items: [
      { id: "ptc-on", root: "alpha", task: "raw batch with explicit PTC", ptc: true },
      { id: "ptc-default", root: "beta", task: "raw batch with the omitted default" },
    ],
  });
  assert.equal(mixedPtc.isError, true, "mixed raw-batch PTC choices must be rejected");
  const mixedPtcPayload = parse(mixedPtc);
  assert.equal(mixedPtcPayload.ok, false);
  assert.equal(mixedPtcPayload.error.code, "INVALID_INPUT");
  assert.match(mixedPtcPayload.error.message, /PTC/i);
  assert.deepEqual(
    readInvocations(argLog),
    [],
    "mixed raw-batch PTC choices must be rejected before any effect",
  );

  const rawSingle = parse(
    await call(client, "dsh_task", {
      supervise: false,
      root: "alpha",
      task: "raw single task",
      permission: "workspace-write",
    }),
  );
  assert.equal(rawSingle.receipts.length, 1);
  assert.equal(rawSingle.receipts[0].id, "single");
  assert.equal(rawSingle.receipts[0].ok, true);
  assert.equal(rawSingle.receipts[0].result?.text, undefined);

  const rawBatch = parse(
    await call(client, "dsh_task", {
      supervise: false,
      items: [
        { id: "one", root: "alpha", task: "raw batch one", permission: "workspace-write" },
        { id: "two", root: "beta", task: "raw batch two", permission: "workspace-write" },
      ],
    }),
  );
  assert.deepEqual(
    rawBatch.receipts.map((receipt) => receipt.id),
    ["one", "two"],
  );
  for (const receipt of rawBatch.receipts) {
    assert.equal(receipt.ok, true);
    assert.equal(receipt.result?.text, undefined);
  }

  const tooMany = await call(client, "dsh_task", {
    items: [
      { id: "a", root: "alpha", task: "too many one" },
      { id: "b", root: "beta", task: "too many two" },
      { id: "c", root: "alpha", task: "too many three" },
    ],
  });
  assert.equal(tooMany.isError, true);
  assert.equal(parse(tooMany).error.code, "TOO_MANY_ITEMS");

  const group = parse(
    await call(client, "dsh_task", {
      items: [
        { id: "alpha-job", root: "alpha", task: "supervised group alpha" },
        { id: "beta-job", root: "beta", task: "supervised group beta" },
      ],
    }),
  );
  assert.equal(group.jobs.length, 2);
  assert.deepEqual(
    group.jobs.map((job) => job.id),
    ["alpha-job", "beta-job"],
  );
  for (const job of group.jobs) {
    assert.equal(typeof job.jobId, "string");
    assertAdviceShape(job.advice);
  }
  await Promise.all(
    group.jobs.map((job) =>
      waitForJob(client, job.jobId, (snapshot) => snapshot.state === "succeeded"),
    ),
  );
});
