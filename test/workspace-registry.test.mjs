import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  readExecutionConfig,
  validateConfigDocument,
} from "../src/execution-config.mjs";
import {
  WORKSPACE_REGISTRY_SCHEMA,
  loadRegistry,
  putProject,
  registryPathFor,
  removeProject,
  writeRegistryDocument,
} from "../src/workspace-registry.mjs";
import { runWorkspaceCli } from "../bin/dsh-workspace.mjs";

const WINDOWS = process.platform === "win32";
const TEMP_DIRS = [];

function makeTempDir() {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dsh-workspace-test-")));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeCli(base) {
  const file = path.join(base, WINDOWS ? "fake-dsh.cmd" : "fake-dsh");
  if (WINDOWS) {
    writeFileSync(file, "@echo off\r\nexit /b 0\r\n", "utf8");
  } else {
    writeFileSync(file, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(file, 0o755);
  }
  return file;
}

function makeIo() {
  const stdout = [];
  const stderr = [];
  return {
    io: {
      stdout: { write: (chunk) => stdout.push(String(chunk)) },
      stderr: { write: (chunk) => stderr.push(String(chunk)) },
    },
    out: () => stdout.join(""),
    err: () => stderr.join(""),
  };
}

function fixture(overrides = {}) {
  const base = makeTempDir();
  const stateDir = path.join(base, "state");
  const rootA = path.join(base, "root-a");
  const projectRoot = path.join(base, "project-a");
  mkdirSync(stateDir);
  mkdirSync(rootA);
  mkdirSync(projectRoot);

  const cli = writeCli(base);
  const verifier = path.join(base, "verify.mjs");
  writeFileSync(verifier, "process.exit(0);\n", "utf8");

  const document = {
    stateDir,
    cli,
    roots: { main: rootA },
    commands: { check: { file: process.execPath, args: [verifier] } },
    ptc: false,
    judge: false,
    ...overrides.document,
  };
  const configPath = overrides.configPath ?? path.join(base, "execution.json");
  writeFileSync(configPath, JSON.stringify(document), "utf8");
  const baseConfig = readExecutionConfig(configPath);

  const project = {
    id: "demo",
    root: projectRoot,
    commands: { check: { file: verifier, args: ["--check"] } },
    defaultVerifyId: "check",
    ...overrides.project,
  };

  return { base, stateDir, rootA, projectRoot, cli, verifier, document, configPath, baseConfig, project };
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup only.
    }
  }
});

test("readExecutionConfig is pure and validateConfigDocument is exported", () => {
  const config = fixture();
  const previousEnv = process.env.DSH_EXECUTION_CONFIG;
  assert.equal(readdirSync(config.stateDir).length, 0);

  const loaded = readExecutionConfig(config.configPath);
  assert.equal(loaded.stateDir, config.stateDir);
  assert.deepEqual(loaded.roots, { main: config.rootA });
  assert.equal(readdirSync(config.stateDir).length, 0);
  assert.equal(process.env.DSH_EXECUTION_CONFIG, previousEnv);

  assert.throws(() => validateConfigDocument({ ...loaded, extra: true }), /unknown fields/);
  assert.throws(() => validateConfigDocument(Object.create({ stateDir: config.stateDir })), /JSON object/);
});

test("owner CLI registers and lists projects without leaking argv", () => {
  const config = fixture();
  const projectFile = path.join(config.base, "project.json");
  writeFileSync(projectFile, JSON.stringify(config.project), "utf8");
  const originalConfig = readFileSync(config.configPath, "utf8");

  const putIo = makeIo();
  assert.equal(
    runWorkspaceCli(["--config", config.configPath, "put", projectFile], putIo.io),
    0,
    putIo.err(),
  );
  const put = JSON.parse(putIo.out());
  assert.equal(put.ok, true);
  assert.deepEqual(put.projects.find((project) => project.id === "demo"), {
    id: "demo",
    root: config.projectRoot,
    defaultVerifyId: "check",
    checks: { check: "demo.check" },
  });
  assert.ok(put.projects.some((project) => project.id === "main"));
  assert.doesNotMatch(putIo.out(), /--check|verify\.mjs|"args"|"commands"/);
  assert.equal(readFileSync(config.configPath, "utf8"), originalConfig);

  const loaded = loadRegistry(config.configPath, config.baseConfig);
  assert.equal(loaded.config.roots.demo, config.projectRoot);
  assert.deepEqual(loaded.config.commands["demo.check"].args, ["--check"]);

  const listIo = makeIo();
  assert.equal(
    runWorkspaceCli(["--config", config.configPath, "list"], listIo.io),
    0,
    listIo.err(),
  );
  const listed = JSON.parse(listIo.out());
  assert.deepEqual(listed.projects, put.projects);
  assert.equal(listed.revision, loaded.revision);
  assert.doesNotMatch(listIo.out(), /--check|verify\.mjs|"args"|"commands"/);
});

test("CLI runs when invoked through a symlinked bin path", (t) => {
  const config = fixture();
  const cli = fileURLToPath(new URL("../bin/dsh-workspace.mjs", import.meta.url));
  const link = path.join(config.base, "dsh-workspace-link.mjs");
  try {
    symlinkSync(cli, link, "file");
  } catch {
    t.skip("the host cannot create file symbolic links");
    return;
  }

  const result = spawnSync(
    process.execPath,
    [link, "--config", config.configPath, "list"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);
});

test("put replaces an existing project and revision covers argv", () => {
  const config = fixture();
  const first = putProject(config.configPath, config.baseConfig, config.project);
  const updated = {
    ...config.project,
    commands: { check: { file: config.verifier, args: ["--changed"] } },
  };
  const second = putProject(config.configPath, config.baseConfig, updated);

  assert.notEqual(second.revision, first.revision);
  assert.deepEqual(second.config.commands["demo.check"].args, ["--changed"]);
  assert.equal(second.projects.filter((project) => project.id === "demo").length, 1);

  const fresh = loadRegistry(config.configPath, config.baseConfig);
  assert.deepEqual(fresh.config.commands["demo.check"].args, ["--changed"]);
  assert.equal(fresh.revision, second.revision);
});

test("remove drops a project and rejects unknown ids", () => {
  const config = fixture();
  putProject(config.configPath, config.baseConfig, config.project);

  const removed = removeProject(config.configPath, config.baseConfig, "demo");
  assert.ok(!removed.projects.some((project) => project.id === "demo"));
  assert.deepEqual(Object.keys(removed.config.roots), ["main"]);
  assert.equal(removed.config.commands["demo.check"], undefined);
  assert.throws(() => removeProject(config.configPath, config.baseConfig, "demo"), /not registered/);
});

test("remove and replace work after the project directory vanishes", () => {
  const config = fixture();
  putProject(config.configPath, config.baseConfig, config.project);

  rmSync(config.projectRoot, { recursive: true, force: true });
  const replacementRoot = path.join(config.base, "project-b");
  mkdirSync(replacementRoot);
  const replaced = putProject(config.configPath, config.baseConfig, {
    ...config.project,
    root: replacementRoot,
  });
  assert.equal(replaced.config.roots.demo, replacementRoot);
  assert.equal(replaced.config.commands["demo.check"].file, config.verifier);

  rmSync(replacementRoot, { recursive: true, force: true });
  const removed = removeProject(config.configPath, config.baseConfig, "demo");
  assert.ok(!removed.projects.some((project) => project.id === "demo"));
  assert.deepEqual(Object.keys(removed.config.roots), ["main"]);
});

test("CLI removes multiple vanished roots together in one transaction", () => {
  const config = fixture();
  const rootB = path.join(config.base, "project-b");
  mkdirSync(rootB);
  putProject(config.configPath, config.baseConfig, config.project);
  putProject(config.configPath, config.baseConfig, {
    ...config.project,
    id: "demo-b",
    root: rootB,
  });
  const sidecar = registryPathFor(config.configPath);
  const before = readFileSync(sidecar, "utf8");
  const previous = loadRegistry(config.configPath, config.baseConfig);

  rmSync(config.projectRoot, { recursive: true, force: true });
  rmSync(rootB, { recursive: true, force: true });

  const io = makeIo();
  assert.equal(
    runWorkspaceCli(["--config", config.configPath, "remove", "demo", "demo-b"], io.io),
    0,
    io.err(),
  );
  const result = JSON.parse(io.out());
  assert.equal(result.ok, true);
  assert.deepEqual(result.projects.map((project) => project.id), ["main"]);
  assert.notEqual(readFileSync(sidecar, "utf8"), before);
  assert.equal(existsSync(`${sidecar}.lock`), false);

  const loaded = loadRegistry(config.configPath, config.baseConfig);
  assert.equal(loaded.revision, result.revision);
  assert.notEqual(loaded.revision, previous.revision);
  assert.deepEqual(Object.keys(loaded.config.roots), ["main"]);
  assert.equal(loaded.config.commands["demo.check"], undefined);
  assert.equal(loaded.config.commands["demo-b.check"], undefined);
});

test("CLI remove rejects unknown or duplicate ids without changing the registry", () => {
  const config = fixture();
  const rootB = path.join(config.base, "project-b");
  mkdirSync(rootB);
  putProject(config.configPath, config.baseConfig, config.project);
  putProject(config.configPath, config.baseConfig, {
    ...config.project,
    id: "demo-b",
    root: rootB,
  });
  const sidecar = registryPathFor(config.configPath);
  const before = readFileSync(sidecar, "utf8");
  const previous = loadRegistry(config.configPath, config.baseConfig).revision;

  const cases = [
    { ids: ["demo", "missing"], code: "WORKSPACE_REGISTRY_UNKNOWN_PROJECT" },
    { ids: ["demo", "demo"], code: "WORKSPACE_REGISTRY_DUPLICATE" },
  ];
  for (const { ids, code } of cases) {
    const io = makeIo();
    assert.equal(
      runWorkspaceCli(["--config", config.configPath, "remove", ...ids], io.io),
      1,
      io.out(),
    );
    const failure = JSON.parse(io.err());
    assert.equal(failure.ok, false);
    assert.equal(failure.error.code, code);
    assert.equal(readFileSync(sidecar, "utf8"), before);
    assert.equal(loadRegistry(config.configPath, config.baseConfig).revision, previous);
  }
});

test("updates fail closed on corrupt or duplicate sidecars without replacing them", () => {
  const config = fixture();
  putProject(config.configPath, config.baseConfig, config.project);
  const sidecar = registryPathFor(config.configPath);

  writeFileSync(sidecar, "{not json", "utf8");
  assert.throws(
    () => putProject(config.configPath, config.baseConfig, config.project),
    /not valid JSON/,
  );
  assert.equal(readFileSync(sidecar, "utf8"), "{not json");

  const duplicate = JSON.stringify({
    schema: WORKSPACE_REGISTRY_SCHEMA,
    projects: [config.project, config.project],
  });
  writeFileSync(sidecar, duplicate, "utf8");
  rmSync(config.projectRoot, { recursive: true, force: true });
  assert.throws(
    () => removeProject(config.configPath, config.baseConfig, "demo"),
    /duplicated/,
  );
  assert.equal(readFileSync(sidecar, "utf8"), duplicate);
});

test("oversized serialized registries are rejected without replacing the sidecar", () => {
  const config = fixture();
  putProject(config.configPath, config.baseConfig, config.project);
  const sidecar = registryPathFor(config.configPath);
  const before = readFileSync(sidecar, "utf8");
  const huge = {
    ...config.project,
    commands: {
      check: { file: config.verifier, args: ["x".repeat(1024 * 1024)] },
    },
  };

  assert.throws(() => writeRegistryDocument(config.configPath, [huge]), /too large/);
  assert.equal(readFileSync(sidecar, "utf8"), before);
  assert.ok(!readdirSync(config.base).some((name) => name.endsWith(".tmp")));
});

test("missing and empty sidecars return the base-only catalog", () => {
  const config = fixture();
  const missing = loadRegistry(config.configPath, config.baseConfig);

  assert.deepEqual(missing.projects.map((project) => project.id), ["main"]);
  assert.equal(missing.projects[0].defaultVerifyId, "check");
  assert.deepEqual(missing.projects[0].checks, { check: "check" });
  assert.deepEqual(missing.config.roots, { main: config.rootA });
  assert.equal(missing.config.ptc, false);
  assert.equal(existsSync(registryPathFor(config.configPath)), false);

  writeFileSync(registryPathFor(config.configPath), "", "utf8");
  assert.equal(loadRegistry(config.configPath, config.baseConfig).revision, missing.revision);

  writeFileSync(
    registryPathFor(config.configPath),
    JSON.stringify({ schema: WORKSPACE_REGISTRY_SCHEMA, projects: [] }),
    "utf8",
  );
  assert.equal(loadRegistry(config.configPath, config.baseConfig).revision, missing.revision);

  writeFileSync(registryPathFor(config.configPath), "{}", "utf8");
  assert.equal(loadRegistry(config.configPath, config.baseConfig).revision, missing.revision);
});

test("loadRegistry rereads fresh and fails closed on corrupt sidecars", () => {
  const config = fixture();
  const first = putProject(config.configPath, config.baseConfig, config.project);

  const changed = {
    ...config.project,
    commands: { check: { file: config.verifier, args: ["--new"] } },
  };
  writeFileSync(registryPathFor(config.configPath), JSON.stringify({ projects: [changed] }), "utf8");
  const second = loadRegistry(config.configPath, config.baseConfig);
  assert.notEqual(first.revision, second.revision);
  assert.deepEqual(second.config.commands["demo.check"].args, ["--new"]);

  writeFileSync(registryPathFor(config.configPath), "{not json", "utf8");
  assert.throws(() => loadRegistry(config.configPath, config.baseConfig), /not valid JSON/);

  writeFileSync(
    registryPathFor(config.configPath),
    JSON.stringify({ projects: [{ id: "x", commands: {} }] }),
    "utf8",
  );
  assert.throws(() => loadRegistry(config.configPath, config.baseConfig), /requires/);

  writeFileSync(
    registryPathFor(config.configPath),
    JSON.stringify({
      projects: [{ ...config.project, root: path.join(config.base, "missing-root") }],
    }),
    "utf8",
  );
  assert.throws(() => loadRegistry(config.configPath, config.baseConfig), /does not exist/);
});

test("rejects overlapping roots, id collisions, and worker-owned dependencies", () => {
  const config = fixture();

  assert.throws(
    () => putProject(config.configPath, config.baseConfig, { ...config.project, id: "main" }),
    /collides with a base root/,
  );
  assert.throws(
    () => putProject(config.configPath, config.baseConfig, { ...config.project, root: config.rootA }),
    /must not overlap/,
  );
  const nested = path.join(config.rootA, "nested");
  mkdirSync(nested);
  assert.throws(
    () => putProject(config.configPath, config.baseConfig, { ...config.project, root: nested }),
    /must not overlap/,
  );
  assert.throws(
    () => putProject(config.configPath, config.baseConfig, { ...config.project, root: config.stateDir }),
    /must not overlap/,
  );

  const insideVerifier = path.join(config.projectRoot, "verify.mjs");
  writeFileSync(insideVerifier, "", "utf8");
  assert.throws(
    () =>
      putProject(config.configPath, config.baseConfig, {
        ...config.project,
        commands: { check: { file: insideVerifier, args: [] } },
      }),
    /must not be inside/,
  );

  const dependency = path.join(config.projectRoot, "dep.txt");
  writeFileSync(dependency, "", "utf8");
  assert.throws(
    () =>
      putProject(config.configPath, config.baseConfig, {
        ...config.project,
        commands: { check: { file: config.verifier, args: [dependency] } },
      }),
    /must not be inside/,
  );

  assert.throws(
    () => putProject(config.configPath, config.baseConfig, { ...config.project, extra: true }),
    /unknown fields/,
  );
  assert.throws(
    () =>
      putProject(config.configPath, config.baseConfig, {
        ...config.project,
        commands: { check: { file: config.verifier, args: [], extra: true } },
      }),
    /unknown fields/,
  );

  const inherited = Object.create({ id: "bad" });
  inherited.root = config.projectRoot;
  inherited.commands = config.project.commands;
  inherited.defaultVerifyId = "check";
  assert.throws(
    () => putProject(config.configPath, config.baseConfig, inherited),
    /plain object/,
  );
});

test("rejects config paths inside a workspace, including loadRegistry", () => {
  const config = fixture();
  const insideConfig = path.join(config.projectRoot, "execution.json");
  const document = {
    stateDir: config.stateDir,
    cli: config.cli,
    roots: { main: config.projectRoot },
    commands: { check: { file: config.verifier, args: [] } },
    ptc: false,
    judge: false,
  };
  writeFileSync(insideConfig, JSON.stringify(document), "utf8");
  assert.throws(() => readExecutionConfig(insideConfig), /must not be inside/);

  const prepared = {
    stateDir: config.stateDir,
    cli: config.cli,
    roots: { main: config.projectRoot },
    commands: { check: { file: config.verifier, args: [] } },
    ptc: false,
    judge: false,
  };
  assert.throws(() => loadRegistry(insideConfig, prepared), /must not be inside/);
});

test("rejects linked sidecars", (t) => {
  const config = fixture();
  const sidecar = registryPathFor(config.configPath);
  const target = path.join(config.base, "registry-target.json");
  writeFileSync(target, JSON.stringify({ projects: [] }), "utf8");
  try {
    symlinkSync(target, sidecar, "file");
  } catch {
    t.skip("the host cannot create file symbolic links");
    return;
  }
  assert.throws(
    () => loadRegistry(config.configPath, config.baseConfig),
    /symbolic link|hard link/,
  );
  unlinkSync(sidecar);
});

test("rejects linked workspace roots", (t) => {
  const config = fixture();
  const linkedRoot = path.join(config.base, "linked-root");
  try {
    symlinkSync(config.projectRoot, linkedRoot, WINDOWS ? "junction" : "dir");
  } catch {
    t.skip("the host cannot create directory links");
    return;
  }
  assert.throws(
    () =>
      putProject(config.configPath, config.baseConfig, {
        ...config.project,
        root: linkedRoot,
      }),
    /symbolic link|junction|alias/,
  );
});

test("rejects concurrent writers while the lock is held", () => {
  const config = fixture();
  const lockPath = `${registryPathFor(config.configPath)}.lock`;
  writeFileSync(lockPath, "{}", "utf8");
  try {
    assert.throws(
      () => putProject(config.configPath, config.baseConfig, config.project),
      /another writer|lock/,
    );
  } finally {
    unlinkSync(lockPath);
  }

  const loaded = putProject(config.configPath, config.baseConfig, config.project);
  assert.ok(loaded.projects.some((project) => project.id === "demo"));
});

test("registry and CLI never execute project commands", () => {
  const config = fixture();
  const marker = path.join(config.base, "executed.marker");
  const script = path.join(config.base, "should-not-run.mjs");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
    "utf8",
  );

  const project = {
    ...config.project,
    commands: { check: { file: process.execPath, args: [script] } },
  };
  const projectFile = path.join(config.base, "no-exec.json");
  writeFileSync(projectFile, JSON.stringify(project), "utf8");

  const io = makeIo();
  assert.equal(
    runWorkspaceCli(["--config", config.configPath, "put", projectFile], io.io),
    0,
    io.err(),
  );
  assert.equal(
    runWorkspaceCli(["--config", config.configPath, "list"], io.io),
    0,
    io.err(),
  );
  assert.equal(
    runWorkspaceCli(["--config", config.configPath, "remove", "demo"], io.io),
    0,
    io.err(),
  );

  assert.equal(existsSync(marker), false);
  assert.doesNotMatch(io.out(), /should-not-run|executed\.marker|"args"|"commands"/);
});
