import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PTC_LIMITS, boundedProgramReceipt, runProgram } from "../src/ptc.mjs";

const workspace = mkdtempSync(path.join(os.tmpdir(), "dsh-stage2b-ptc-"));
let fixtureSequence = 0;

after(() => {
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {
    // A locked leftover in the OS temp dir must not fail the suite.
  }
});

function makeRoot(name = "root") {
  const dir = path.join(workspace, `${name}-${fixtureSequence++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

function errorCode(code) {
  return (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  };
}

test("reads an explicit root-contained file and reports measured bytes", async () => {
  const root = makeRoot("read");
  const content = "alpha\nbeta\ngamma\n";
  write(path.join(root, "notes.txt"), content);

  const result = await runProgram({ root, operations: [{ op: "read", path: "notes.txt" }] });
  assert.equal(result.ok, true);
  assert.equal(result.root, realpathSync.native(root));
  assert.equal(result.operations.length, 1);
  assert.equal(result.operations[0].op, "read");
  assert.equal(result.operations[0].content, content);
  assert.equal(result.operations[0].bytes, Buffer.byteLength(content));
  assert.equal(result.operations[0].measured.fileBytes, Buffer.byteLength(content));
  assert.equal(result.operations[0].measured.returnedBytes, Buffer.byteLength(content));
  assert.equal(result.operations[0].truncated, false);
  assert.equal(result.outputBytes, Buffer.byteLength(content));
  assert.equal(result.limits.maxReadBytes, PTC_LIMITS.maxReadBytes);
});

test("accepts absolute paths inside the root and normalized .. segments", async () => {
  const root = makeRoot("inside-paths");
  write(path.join(root, "dir", "a.txt"), "inside\n");

  const absolute = await runProgram({ root, operations: [{ op: "read", path: path.join(root, "dir", "a.txt") }] });
  assert.equal(absolute.ok, true);
  assert.equal(absolute.operations[0].content, "inside\n");

  const normalized = await runProgram({ root, operations: [{ op: "read", path: "dir/../dir/a.txt" }] });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.operations[0].content, "inside\n");
});

test("caps read output and reports the untruncated file size", async () => {
  const root = makeRoot("read-cap");
  write(path.join(root, "big.txt"), "x".repeat(1000));

  const result = await runProgram({
    root,
    operations: [{ op: "read", path: "big.txt", maxBytes: 10 }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.operations[0].content, "x".repeat(10));
  assert.equal(result.operations[0].bytes, 10);
  assert.equal(result.operations[0].truncated, true);
  assert.equal(result.operations[0].measured.fileBytes, 1000);
  assert.equal(result.operations[0].measured.readBytes, 10);
  assert.equal(result.outputBytes, 10);
});

test("rejects traversal, absolute escapes, missing files, and invalid roots", async () => {
  const root = makeRoot("containment");
  const outside = path.join(workspace, `outside-${fixtureSequence++}.txt`);
  write(outside, "secret\n");

  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "../outside.txt" }] }),
    errorCode("PTC_PATH_ESCAPE"),
  );
  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: outside }] }),
    errorCode("PTC_PATH_ESCAPE"),
  );
  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "dir/../../outside.txt" }] }),
    errorCode("PTC_PATH_ESCAPE"),
  );
  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "does-not-exist.txt" }] }),
    errorCode("PTC_PATH_MISSING"),
  );
  await assert.rejects(runProgram({ root: "relative", operations: [] }), errorCode("PTC_INVALID_ROOT"));
  await assert.rejects(runProgram({ root: outside, operations: [] }), errorCode("PTC_INVALID_ROOT"));
  await assert.rejects(runProgram({ root: path.join(root, "missing"), operations: [] }), errorCode("PTC_INVALID_ROOT"));
  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "bad\0name" }] }),
    errorCode("PTC_INVALID_PATH"),
  );
});

test("rejects symlinks that point outside the root", async (t) => {
  const root = makeRoot("symlink-escape");
  const outsideDir = makeRoot("outside-dir");
  write(path.join(outsideDir, "secret.txt"), "outside secret\n");
  const dirLink = path.join(root, "outside-link");
  try {
    symlinkSync(outsideDir, dirLink, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`cannot create directory links on this host: ${error.code || error.message}`);
    return;
  }

  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "outside-link/secret.txt" }] }),
    errorCode("PTC_PATH_ESCAPE"),
  );
  await assert.rejects(
    runProgram({ root, operations: [{ op: "search", path: "outside-link", query: "secret" }] }),
    errorCode("PTC_PATH_ESCAPE"),
  );

  const fileLink = path.join(root, "secret-link.txt");
  try {
    symlinkSync(path.join(outsideDir, "secret.txt"), fileLink, "file");
  } catch {
    return; // File symlinks are more privileged on Windows; the junction case above already ran.
  }
  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "secret-link.txt" }] }),
    errorCode("PTC_PATH_ESCAPE"),
  );
});

test("allows an in-root symlink whose real target stays inside", async (t) => {
  const root = makeRoot("symlink-inside");
  write(path.join(root, "real", "real.txt"), "alias content\n");
  const link = path.join(root, "alias");
  try {
    symlinkSync(path.join(root, "real"), link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`cannot create directory links on this host: ${error.code || error.message}`);
    return;
  }

  const result = await runProgram({ root, operations: [{ op: "read", path: "alias/real.txt" }] });
  assert.equal(result.ok, true);
  assert.equal(result.operations[0].content, "alias content\n");
  assert.equal(result.operations[0].resolvedPath, realpathSync.native(path.join(root, "real", "real.txt")));
});

test("accepts absolute paths under a directory root alias and rejects outside aliases", async (t) => {
  const root = makeRoot("root-alias-target");
  const realRoot = realpathSync.native(root);
  write(path.join(root, "dir", "a.txt"), "alias absolute\n");
  const aliasParent = makeRoot("root-alias-parent");
  const alias = path.join(aliasParent, "root-alias");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try {
    symlinkSync(root, alias, linkType);
  } catch (error) {
    t.skip(`cannot create directory aliases on this host: ${error.code || error.message}`);
    return;
  }

  // CI temp roots may be spelled with a short name (Windows) or /var (macOS),
  // so an absolute path under either the supplied alias or the canonical root
  // is a legitimate inside path.
  const originalAbsolute = await runProgram({
    root: alias,
    operations: [{ op: "read", path: path.join(alias, "dir", "a.txt") }],
  });
  assert.equal(originalAbsolute.ok, true);
  assert.equal(originalAbsolute.operations[0].content, "alias absolute\n");
  assert.equal(originalAbsolute.root, realRoot);

  const canonicalAbsolute = await runProgram({
    root: alias,
    operations: [{ op: "read", path: path.join(realRoot, "dir", "a.txt") }],
  });
  assert.equal(canonicalAbsolute.ok, true);
  assert.equal(canonicalAbsolute.operations[0].content, "alias absolute\n");

  // Sibling paths and lexical traversal through the alias parent still escape.
  const outside = path.join(aliasParent, `outside-${fixtureSequence++}.txt`);
  write(outside, "outside secret\n");
  await assert.rejects(
    runProgram({ root: alias, operations: [{ op: "read", path: outside }] }),
    errorCode("PTC_PATH_ESCAPE"),
  );
  await assert.rejects(
    runProgram({
      root: alias,
      operations: [{ op: "read", path: path.join(alias, "..", path.basename(outside)) }],
    }),
    errorCode("PTC_PATH_ESCAPE"),
  );

  // A separate alias whose real target is inside is still outside the lexical
  // roots, so it must not become an accepted spelling.
  const outsideAlias = path.join(aliasParent, "back-inside");
  try {
    symlinkSync(root, outsideAlias, linkType);
  } catch (error) {
    t.skip(`cannot create a second directory alias on this host: ${error.code || error.message}`);
    return;
  }
  await assert.rejects(
    runProgram({
      root: alias,
      operations: [{ op: "read", path: path.join(outsideAlias, "dir", "a.txt") }],
    }),
    errorCode("PTC_PATH_ESCAPE"),
  );
});

test("searches explicit files and directories over real disk contents", async () => {
  const root = makeRoot("search");
  write(path.join(root, "dir", "a.txt"), "alpha\nneedle one\nomega\n");
  write(path.join(root, "dir", "b.txt"), "needle two\nNEEDLE upper\n");
  write(path.join(root, "dir", "sub", "c.txt"), "nested needle\n");

  const result = await runProgram({ root, operations: [{ op: "search", path: "dir", query: "needle" }] });
  assert.equal(result.ok, true);
  assert.equal(result.operations[0].op, "search");
  assert.equal(result.operations[0].matchCount, 3);
  assert.deepEqual(
    result.operations[0].matches.map((match) => `${match.path}:${match.line}`).sort(),
    ["dir/a.txt:2", "dir/b.txt:1", "dir/sub/c.txt:1"],
  );
  assert.equal(result.operations[0].measured.filesScanned, 3);
  assert.ok(result.operations[0].bytes > 0);

  const caseSensitive = await runProgram({ root, operations: [{ op: "search", path: "dir", query: "NEEDLE" }] });
  assert.equal(caseSensitive.operations[0].matchCount, 1);
  const insensitive = await runProgram({
    root,
    operations: [{ op: "search", path: "dir", query: "NEEDLE", caseSensitive: false }],
  });
  assert.equal(insensitive.operations[0].matchCount, 4);

  const explicit = await runProgram({
    root,
    operations: [{ op: "search", paths: ["dir/a.txt", "dir/b.txt"], query: "needle" }],
  });
  assert.equal(explicit.operations[0].matchCount, 2);
});

test("bounds search matches, snippets, and output bytes", async () => {
  const root = makeRoot("search-caps");
  write(path.join(root, "many.txt"), Array.from({ length: 50 }, (_, index) => `needle ${index}`).join("\n"));

  const limited = await runProgram({
    root,
    operations: [{ op: "search", path: "many.txt", query: "needle", maxMatches: 2 }],
  });
  assert.equal(limited.operations[0].matchCount, 2);
  assert.equal(limited.operations[0].truncated, true);

  const bytes = await runProgram({
    root,
    operations: [{ op: "search", path: "many.txt", query: "needle", maxBytes: 5 }],
  });
  assert.equal(bytes.operations[0].matchCount, 1);
  assert.equal(bytes.operations[0].bytes, 5);
  assert.equal(bytes.operations[0].matches[0].text, "needl");
  assert.equal(bytes.operations[0].truncated, true);
  assert.equal(bytes.outputBytes, 5);
});

test("skips symlinks during recursive search instead of following them", async (t) => {
  const root = makeRoot("search-symlink");
  const outside = makeRoot("search-outside");
  write(path.join(root, "inside.txt"), "inside needle\n");
  write(path.join(outside, "outside.txt"), "outside needle\n");
  try {
    symlinkSync(outside, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`cannot create directory links on this host: ${error.code || error.message}`);
    return;
  }

  const result = await runProgram({ root, operations: [{ op: "search", path: ".", query: "needle" }] });
  assert.equal(result.ok, true);
  assert.equal(result.operations[0].matchCount, 1);
  assert.equal(result.operations[0].matches[0].path, "inside.txt");
});

test("validates every operation and path before performing side effects", async () => {
  const root = makeRoot("preflight");
  write(path.join(root, "a.txt"), "a\n");
  let calls = 0;

  await assert.rejects(
    runProgram(
      {
        root,
        operations: [
          { op: "command", name: "ok" },
          { op: "read", path: "../outside.txt" },
        ],
      },
      {
        allowedCommands: { ok: { command: "ok.exe" } },
        runCommand: async () => {
          calls += 1;
          return { exitCode: 0, stdout: "ok" };
        },
      },
    ),
    errorCode("PTC_PATH_ESCAPE"),
  );
  assert.equal(calls, 0);

  const tooMany = Array.from({ length: PTC_LIMITS.maxOperations + 1 }, () => ({
    op: "read",
    path: "a.txt",
  }));
  await assert.rejects(
    runProgram({ root, operations: tooMany }),
    errorCode("PTC_TOO_MANY_OPERATIONS"),
  );

  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "a.txt", script: "rm -rf /" }] }),
    errorCode("PTC_RAW_SURFACE"),
  );
  await assert.rejects(
    runProgram({ root, operations: [{ op: "shell", command: "echo hi" }] }),
    errorCode("PTC_RAW_SURFACE"),
  );
  await assert.rejects(
    runProgram({ root, operations: [{ op: "unknown", path: "a.txt" }] }),
    errorCode("PTC_INVALID_OPERATION"),
  );
});

test("denies command operations without a caller allowlist and callback", async () => {
  const root = makeRoot("command-denied");
  await assert.rejects(
    runProgram({ root, operations: [{ op: "command", name: "echo", args: ["hi"] }] }),
    errorCode("PTC_COMMAND_DENIED"),
  );
  await assert.rejects(
    runProgram(
      { root, operations: [{ op: "command", name: "echo", args: ["hi"] }] },
      { allowedCommands: ["echo"] },
    ),
    errorCode("PTC_COMMAND_DENIED"),
  );
  await assert.rejects(
    runProgram(
      { root, operations: [{ op: "command", name: "echo", args: ["hi"] }] },
      { allowedCommands: ["git"], runCommand: async () => ({ exitCode: 0 }) },
    ),
    errorCode("PTC_COMMAND_DENIED"),
  );
});

test("invokes allowed commands with native argv and a callback, never a shell string", async () => {
  const root = makeRoot("command-ok");
  const controller = new AbortController();
  const calls = [];
  const result = await runProgram(
    {
      root,
      operations: [
        { op: "command", name: "git", args: ["status", "--short"] },
        { type: "run", command: "git", argv: ["rev-parse", "HEAD"] },
      ],
    },
    {
      signal: controller.signal,
      allowedCommands: {
        git: { command: "C:\\tools\\git.exe", argv: ["--no-pager"], allowArgs: true },
      },
      runCommand: async (name, argv, context) => {
        calls.push({ name, argv, context });
        return { exitCode: 0, stdout: `${name}:${argv.join(" ")}\n`, stderr: "" };
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, "git");
  assert.deepEqual(calls[0].argv, ["--no-pager", "status", "--short"]);
  assert.equal(calls[0].context.command, "C:\\tools\\git.exe");
  assert.equal(calls[0].context.cwd, realpathSync.native(root));
  assert.equal(calls[0].context.signal.aborted, false);
  assert.deepEqual(calls[1].argv, ["--no-pager", "rev-parse", "HEAD"]);
  assert.equal(result.operations[0].stdout, "git:--no-pager status --short\n");
  assert.ok(result.operations[0].bytes > 0);

  const requestCalls = [];
  const objectStyle = await runProgram(
    { root, operations: [{ op: "command", name: "node", args: ["--version"] }] },
    {
      allowedCommands: { node: { command: "node" } },
      runCommand: async (request) => {
        requestCalls.push(request);
        return { ok: true, exitCode: 0, stdout: "v24\n", stderr: "" };
      },
    },
  );
  assert.equal(objectStyle.ok, true);
  assert.equal(requestCalls[0].name, "node");
  assert.deepEqual(requestCalls[0].argv, ["--version"]);
  assert.equal(requestCalls[0].cwd, realpathSync.native(root));
});

test("fixed argv commands reject extra operation arguments", async () => {
  const root = makeRoot("command-fixed");
  let calls = 0;
  await assert.rejects(
    runProgram(
      { root, operations: [{ op: "command", name: "status", args: ["extra"] }] },
      {
        allowedCommands: { status: { command: "status.exe", argv: ["--short"], allowArgs: false } },
        runCommand: async () => {
          calls += 1;
          return { exitCode: 0 };
        },
      },
    ),
    errorCode("PTC_COMMAND_DENIED"),
  );
  assert.equal(calls, 0);
});

test("caps command output and reports callback failures without a shell", async () => {
  const root = makeRoot("command-output");
  const capped = await runProgram(
    { root, operations: [{ op: "command", name: "big", maxBytes: 10 }] },
    {
      allowedCommands: ["big"],
      runCommand: async () => ({ exitCode: 0, stdout: "x".repeat(1000), stderr: "y".repeat(1000) }),
    },
  );
  assert.equal(capped.operations[0].stdout, "x".repeat(10));
  assert.equal(capped.operations[0].stderr, "");
  assert.equal(capped.operations[0].truncated, true);
  assert.equal(capped.operations[0].bytes, 10);
  assert.equal(capped.operations[0].measured.stdoutBytes, 1000);
  assert.equal(capped.operations[0].measured.stderrBytes, 1000);
  assert.equal(capped.outputBytes, 10);

  const failed = await runProgram(
    { root, operations: [{ op: "command", name: "boom" }] },
    {
      allowedCommands: ["boom"],
      runCommand: async () => {
        throw new Error("no such tool");
      },
    },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.operations[0].ok, false);
  assert.match(failed.operations[0].error.message, /no such tool/);

  const nonzero = await runProgram(
    { root, operations: [{ op: "command", name: "nonzero" }] },
    {
      allowedCommands: ["nonzero"],
      runCommand: async () => ({ exitCode: 3, stdout: "", stderr: "bad" }),
    },
  );
  assert.equal(nonzero.ok, false);
  assert.equal(nonzero.operations[0].exitCode, 3);
});

test("abort signals stop further operations and are passed to runCommand", async () => {
  const root = makeRoot("abort");
  write(path.join(root, "a.txt"), "a\n");
  const controller = new AbortController();
  let calls = 0;

  await assert.rejects(
    runProgram(
      {
        root,
        operations: [
          { op: "command", name: "first" },
          { op: "command", name: "second" },
        ],
      },
      {
        signal: controller.signal,
        allowedCommands: ["first", "second"],
        runCommand: async (name, argv, context) => {
          calls += 1;
          assert.equal(context.signal, controller.signal);
          controller.abort();
          return { exitCode: 0, stdout: "done" };
        },
      },
    ),
    (error) => {
      assert.equal(error.name, "AbortError");
      assert.equal(error.code, "PTC_ABORTED");
      return true;
    },
  );
  assert.equal(calls, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "a.txt" }] }, { signal: preAborted.signal }),
    (error) => {
      assert.equal(error.name, "AbortError");
      return true;
    },
  );
});

test("hidden or oversized input cannot widen the declared operation surface", async () => {
  const root = makeRoot("surface");
  write(path.join(root, "a.txt"), "a\n");

  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "a.txt" }] }, { allowedCommands: "not-an-allowlist" }),
    errorCode("PTC_INVALID_ALLOWLIST"),
  );
  await assert.rejects(
    runProgram(
      { root, operations: [{ op: "command", name: "node", args: ["-e", "console.log(1)"] }] },
      { allowedCommands: { node: { command: "node", allowArgs: false } }, runCommand: async () => ({ exitCode: 0 }) },
    ),
    errorCode("PTC_COMMAND_DENIED"),
  );
  await assert.rejects(
    runProgram({ root, operations: [{ op: "read", path: "a.txt", maxBytes: -1 }] }),
    errorCode("PTC_INVALID_LIMIT"),
  );
});

test("multibyte reads never exceed the byte budget or emit replacement characters", async () => {
  const root = makeRoot("utf8-read");
  write(path.join(root, "two.txt"), "éé");

  const oneByte = await runProgram({
    root,
    operations: [{ op: "read", path: "two.txt", maxBytes: 1 }],
  });
  assert.equal(oneByte.operations[0].content, "");
  assert.equal(oneByte.operations[0].bytes, 0);
  assert.equal(oneByte.operations[0].truncated, true);
  assert.ok(oneByte.operations[0].bytes <= 1);

  const threeBytes = await runProgram({
    root,
    operations: [{ op: "read", path: "two.txt", maxBytes: 3 }],
  });
  assert.equal(threeBytes.operations[0].content, "é");
  assert.equal(threeBytes.operations[0].bytes, 2);
  assert.equal(threeBytes.operations[0].truncated, true);
  assert.equal(threeBytes.operations[0].content.includes("\uFFFD"), false);

  const full = await runProgram({
    root,
    operations: [{ op: "read", path: "two.txt", maxBytes: 4 }],
  });
  assert.equal(full.operations[0].content, "éé");
  assert.equal(full.operations[0].bytes, 4);
});

test("boundedProgramReceipt exposes one operations array and fits the default wire budget", async () => {
  const root = makeRoot("receipt-default");
  write(path.join(root, "big.txt"), "x".repeat(PTC_LIMITS.maxReadBytes + 4096));

  const result = await runProgram({ root, operations: [{ op: "read", path: "big.txt" }] });
  const receipt = boundedProgramReceipt(result);
  const encoded = JSON.stringify(receipt);

  assert.ok(Buffer.byteLength(encoded, "utf8") <= 32768);
  assert.equal(receipt.wire.bytes, Buffer.byteLength(encoded, "utf8"));
  assert.equal(receipt.wire.maxBytes, 32768);
  assert.equal(receipt.truncated, true);
  assert.equal(receipt.wire.truncated, true);
  assert.equal(receipt.results, undefined);
  assert.equal(receipt.outputs, undefined);
  assert.equal(receipt.operations.length, 1);
  assert.equal(receipt.operations[0].type, undefined);
  assert.equal(receipt.operations[0].op, "read");
  assert.ok(receipt.operations[0].content.length > 0);
  assert.ok(receipt.operations[0].content.length < PTC_LIMITS.maxReadBytes);
  assert.equal(
    receipt.operations[0].bytes,
    Buffer.byteLength(receipt.operations[0].content, "utf8"),
  );
  assert.equal(receipt.wire.omittedOperations, 0);
});

test("boundedProgramReceipt keeps multibyte content valid inside an exact custom limit", async () => {
  const root = makeRoot("receipt-utf8");
  write(path.join(root, "wide.txt"), "é".repeat(20_000));

  const result = await runProgram({ root, operations: [{ op: "read", path: "wide.txt" }] });
  const receipt = boundedProgramReceipt(result, 2048);
  const encoded = JSON.stringify(receipt);
  const operation = receipt.operations[0];

  assert.ok(Buffer.byteLength(encoded, "utf8") <= 2048);
  assert.equal(receipt.wire.bytes, Buffer.byteLength(encoded, "utf8"));
  assert.equal(receipt.wire.maxBytes, 2048);
  assert.equal(receipt.truncated, true);
  assert.equal(receipt.wire.truncated, true);
  assert.equal(operation.content.includes("\uFFFD"), false);
  assert.equal(operation.bytes, Buffer.byteLength(operation.content, "utf8"));
  assert.equal(operation.bytes % 2, 0);
  assert.ok(operation.content.length > 0);
});

test("boundedProgramReceipt is a no-op shape for results already under the limit", async () => {
  const root = makeRoot("receipt-small");
  write(path.join(root, "a.txt"), "alpha\n");

  const result = await runProgram({ root, operations: [{ op: "read", path: "a.txt" }] });
  const receipt = boundedProgramReceipt(result);
  const encoded = JSON.stringify(receipt);

  assert.equal(receipt.truncated, false);
  assert.equal(receipt.wire.truncated, false);
  assert.equal(receipt.wire.bytes, Buffer.byteLength(encoded, "utf8"));
  assert.equal(receipt.operations[0].content, "alpha\n");
  assert.equal(receipt.operations[0].bytes, 6);
  assert.equal(receipt.outputBytes, 6);
  assert.equal(receipt.measured.outputBytes, 6);
});

test("boundedProgramReceipt truncates search matches explicitly", async () => {
  const root = makeRoot("receipt-search");
  write(
    path.join(root, "many.txt"),
    Array.from({ length: 80 }, (_, index) => `needle ${index} ${"z".repeat(40)}`).join("\n"),
  );

  const result = await runProgram({
    root,
    operations: [{ op: "search", path: "many.txt", query: "needle", maxMatches: 80 }],
  });
  const receipt = boundedProgramReceipt(result, 1024);
  const encoded = JSON.stringify(receipt);

  assert.ok(Buffer.byteLength(encoded, "utf8") <= 1024);
  assert.equal(receipt.wire.bytes, Buffer.byteLength(encoded, "utf8"));
  assert.equal(receipt.truncated, true);
  const operation = receipt.operations.find((entry) => entry.op === "search");
  assert.ok(operation);
  assert.equal(operation.matchCount, operation.matches.length);
  assert.ok(
    receipt.wire.omittedMatches > 0 ||
      operation.matches.some((match) => match.truncated) ||
      operation.truncated,
  );
});

test("revalidates preflighted file identity after an earlier command", async () => {
  const root = makeRoot("read-identity");
  const target = path.join(root, "a.txt");
  write(target, "original\n");

  const result = await runProgram(
    {
      root,
      operations: [
        { op: "command", name: "replace" },
        { op: "read", path: "a.txt" },
      ],
    },
    {
      allowedCommands: ["replace"],
      runCommand: async () => {
        const replacement = path.join(root, "replacement.tmp");
        write(replacement, "changed identity\n");
        rmSync(target, { force: true });
        renameSync(replacement, target);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.operations[1].ok, false);
  assert.equal(result.operations[1].error.code, "PTC_PATH_CHANGED");
  assert.equal(result.operations[1].content, undefined);
});

test("rejects a preflighted file replaced by an out-of-root junction", async (t) => {
  const root = makeRoot("read-junction");
  const outside = makeRoot("read-junction-outside");
  write(path.join(outside, "secret.txt"), "outside secret\n");
  const target = path.join(root, "a.txt");
  write(target, "original\n");

  let linkError;
  const result = await runProgram(
    {
      root,
      operations: [
        { op: "command", name: "replace" },
        { op: "read", path: "a.txt" },
      ],
    },
    {
      allowedCommands: ["replace"],
      runCommand: async () => {
        try {
          rmSync(target, { force: true });
          symlinkSync(outside, target, process.platform === "win32" ? "junction" : "dir");
        } catch (error) {
          linkError = error;
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  );

  if (linkError) {
    t.skip(`cannot create directory links on this host: ${linkError.code || linkError.message}`);
    return;
  }
  assert.equal(result.ok, false);
  assert.equal(result.operations[1].ok, false);
  assert.equal(result.operations[1].error.code, "PTC_PATH_ESCAPE");
  assert.equal(result.operations[1].content, undefined);
});

test("bounds search directory entries and total files", async () => {
  const root = makeRoot("search-file-cap");
  const dir = path.join(root, "many");
  const fileCount = PTC_LIMITS.maxSearchFiles + 5;
  for (let index = 0; index < fileCount; index += 1) {
    write(path.join(dir, `f-${String(index).padStart(4, "0")}.txt`), "nothing here\n");
  }

  const result = await runProgram({
    root,
    operations: [{ op: "search", path: "many", query: "needle" }],
  });
  const operation = result.operations[0];

  assert.equal(result.ok, true);
  assert.equal(operation.measured.filesConsidered, PTC_LIMITS.maxSearchFiles);
  assert.equal(operation.measured.filesScanned, PTC_LIMITS.maxSearchFiles);
  assert.ok(operation.measured.entriesScanned <= PTC_LIMITS.maxSearchEntries);
  assert.equal(operation.truncated, true);
});

test("bounds aggregate search physical bytes", async () => {
  const root = makeRoot("search-physical-cap");
  const dir = path.join(root, "large");
  const chunk = "x".repeat(PTC_LIMITS.maxSearchFileBytes);
  const fileCount =
    Math.ceil(PTC_LIMITS.maxSearchTotalFileBytes / PTC_LIMITS.maxSearchFileBytes) + 1;
  for (let index = 0; index < fileCount; index += 1) {
    write(path.join(dir, `large-${index}.txt`), chunk);
  }

  const result = await runProgram({
    root,
    operations: [{ op: "search", path: "large", query: "needle" }],
  });
  const operation = result.operations[0];

  assert.equal(result.ok, true);
  assert.ok(operation.measured.physicalBytes <= PTC_LIMITS.maxSearchTotalFileBytes);
  assert.ok(operation.measured.filesScanned <= fileCount - 1);
  assert.equal(operation.truncated, true);
});
