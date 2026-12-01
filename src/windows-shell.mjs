import path from "node:path";

/**
 * Resolve the Windows command interpreter used by the bridge's `.cmd` shims.
 *
 * MCP stdio transports may strip ComSpec from the server environment. Honor an
 * inherited non-empty ComSpec when present; otherwise fall back to the OS shell
 * under SystemRoot, and finally to a PATH-resolved cmd.exe.
 */
export function resolveWindowsShell(env = process.env) {
  const comspec = env.ComSpec;
  if (typeof comspec === "string" && comspec.trim()) return comspec;
  const systemRoot = env.SystemRoot;
  if (typeof systemRoot === "string" && systemRoot.trim()) {
    return path.win32.join(systemRoot, "System32", "cmd.exe");
  }
  return "cmd.exe";
}
