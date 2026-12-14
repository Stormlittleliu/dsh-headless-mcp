#!/usr/bin/env node
/**
 * Owner CLI for the trusted workspace registry.
 *
 *   node bin/dsh-workspace.mjs --config ABS list
 *   node bin/dsh-workspace.mjs --config ABS put ABS_PROJECT_JSON
 *   node bin/dsh-workspace.mjs --config ABS remove ID [ID ...]
 *
 * `--config` is the owner base execution config. Projects live next to it in
 * `<absolute base config>.projects.json`; the base config is never rewritten and
 * the CLI never executes or prints command argv.
 */
import path from "node:path";
import { readExecutionConfig } from "../src/execution-config.mjs";
import {
  loadRegistry,
  putProject,
  readProjectFile,
  removeProjects,
} from "../src/workspace-registry.mjs";

function usageError(message) {
  const error = new Error(message);
  error.code = "WORKSPACE_CLI_USAGE";
  return error;
}

function writeJson(stream, value) {
  stream.write(`${JSON.stringify(value)}\n`);
}

function parseArgs(argv) {
  let config = null;
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--config") {
      if (config !== null) throw usageError("--config may be provided only once.");
      const value = argv[index + 1];
      if (typeof value !== "string" || !path.isAbsolute(value)) {
        throw usageError("--config requires an absolute base config path.");
      }
      config = value;
      index += 1;
    } else if (arg.startsWith("--config=")) {
      if (config !== null) throw usageError("--config may be provided only once.");
      const value = arg.slice("--config=".length);
      if (!path.isAbsolute(value)) {
        throw usageError("--config requires an absolute base config path.");
      }
      config = value;
    } else {
      positionals.push(arg);
    }
  }
  if (!config) {
    throw usageError(
      "usage: node bin/dsh-workspace.mjs --config ABS list | put ABS_PROJECT_JSON | remove ID [ID ...]",
    );
  }
  return { config: path.resolve(config), positionals };
}

/**
 * Run the owner CLI without process-level side effects. Returns the exit code.
 *
 * @param {string[]} argv arguments after the executable (default process argv)
 * @param {{stdout?: {write: Function}, stderr?: {write: Function}}} [io]
 * @returns {number}
 */
export function runWorkspaceCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  try {
    const { config, positionals } = parseArgs(argv);
    const command = positionals[0];
    if (!command) throw usageError("a command is required: list, put, or remove.");
    const base = readExecutionConfig(config);

    if (command === "list") {
      if (positionals.length !== 1) throw usageError("list accepts no arguments.");
      const loaded = loadRegistry(config, base);
      writeJson(stdout, { ok: true, projects: loaded.projects, revision: loaded.revision });
      return 0;
    }

    if (command === "put") {
      if (positionals.length !== 2) {
        throw usageError("put requires one absolute project JSON path.");
      }
      const projectPath = positionals[1];
      if (!path.isAbsolute(projectPath)) {
        throw usageError("put requires one absolute project JSON path.");
      }
      const project = readProjectFile(projectPath);
      const loaded = putProject(config, base, project);
      writeJson(stdout, { ok: true, projects: loaded.projects, revision: loaded.revision });
      return 0;
    }

    if (command === "remove") {
      if (positionals.length < 2) throw usageError("remove requires one or more project ids.");
      const loaded = removeProjects(config, base, positionals.slice(1));
      writeJson(stdout, { ok: true, projects: loaded.projects, revision: loaded.revision });
      return 0;
    }

    throw usageError(`unknown command: ${command}`);
  } catch (error) {
    writeJson(stderr, {
      ok: false,
      error: {
        code: error?.code || "WORKSPACE_CLI_FAILED",
        message: error?.message || "workspace CLI failed",
      },
    });
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = runWorkspaceCli(process.argv.slice(2));
}
