/**
 * Bounded worker for dsh_program.
 *
 * The program is intentionally run off the MCP event loop: a read/search
 * program can never block supervisor status/cancel or stdio shutdown. This
 * worker only imports the declarative PTC composition module. It is never
 * given a command callback or an allowlist, so command operations cannot run
 * even if a caller tries to smuggle one past the server schema.
 */
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { boundedProgramReceipt, runProgram } from "./ptc.mjs";

export const PROGRAM_TIMEOUT_MS = 3000;
export const DEFAULT_PROGRAM_RECEIPT_BYTES = 32 * 1024;
export { boundedProgramReceipt };

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertReadOnlyProgram(root, operations) {
  if (typeof root !== "string" || !root) {
    const error = new Error("A configured program root is required.");
    error.code = "PTC_INVALID_ROOT";
    throw error;
  }
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 16) {
    const error = new Error("A program must contain 1 through 16 operations.");
    error.code = "PTC_INVALID_OPERATION";
    throw error;
  }
  for (const operation of operations) {
    if (!isObject(operation)) {
      const error = new Error("Every program operation must be an object.");
      error.code = "PTC_INVALID_OPERATION";
      throw error;
    }
    if (operation.op !== "read" && operation.op !== "search") {
      const error = new Error("Only read and search program operations are allowed.");
      error.code = "PTC_UNSUPPORTED_OPERATION";
      throw error;
    }
    if (
      operation.script !== undefined ||
      operation.shell !== undefined ||
      operation.code !== undefined ||
      operation.command !== undefined ||
      operation.name !== undefined
    ) {
      const error = new Error("Command and raw-script program operations are not allowed.");
      error.code = "PTC_RAW_SURFACE";
      throw error;
    }
  }
}

async function runWorker() {
  const root = workerData?.root;
  const operations = workerData?.operations;
  try {
    assertReadOnlyProgram(root, operations);
    // Deliberately no runCommand/allowedCommands: this surface cannot run a
    // command even if a malformed operation reached the worker.
    const result = await runProgram({ root, operations });
    const receipt = boundedProgramReceipt(result, DEFAULT_PROGRAM_RECEIPT_BYTES);
    parentPort?.postMessage({ ok: true, receipt });
  } catch (error) {
    parentPort?.postMessage({
      ok: false,
      error: {
        code: typeof error?.code === "string" ? error.code : "PTC_PROGRAM_FAILED",
        name: typeof error?.name === "string" ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

if (!isMainThread && parentPort) {
  void runWorker();
}
