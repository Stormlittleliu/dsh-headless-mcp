"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vscode = require("vscode");

const PROVIDER_ID = "dsh-headless-provider";

function settings() {
  return vscode.workspace.getConfiguration("dshHeadless");
}

function firstWorkspaceCwd() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function shellQuote(value) {
  const text = String(value);
  if (process.platform === "win32") {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function cliSpec() {
  const config = settings();
  return {
    command: config.get("cliCommand", "npx"),
    args: config.get("cliArgs", ["-y", "-p", "dsh-headless-mcp", "dsh-headless"]),
  };
}

function runCli(args, name) {
  const spec = cliSpec();
  const cwd = firstWorkspaceCwd();
  const terminal = vscode.window.createTerminal({
    name,
    cwd,
    env: settings().get("env", {}),
  });
  terminal.show();
  terminal.sendText([spec.command, ...spec.args, ...args].map(shellQuote).join(" "));
}

function registerMcpProvider(context) {
  if (!vscode.lm?.registerMcpServerDefinitionProvider || !vscode.McpStdioServerDefinition) {
    vscode.window.showWarningMessage(
      "DSH Headless: this VS Code build does not expose the MCP server definition API; use the command palette commands or .vscode/mcp.json instead.",
    );
    return;
  }

  const didChange = new vscode.EventEmitter();
  context.subscriptions.push(didChange);

  context.subscriptions.push(
    vscode.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
      onDidChangeMcpServerDefinitions: didChange.event,
      provideMcpServerDefinitions: async () => {
        const config = settings();
        const cwd = firstWorkspaceCwd();
        return [
          new vscode.McpStdioServerDefinition({
            label: "dsh-headless",
            command: config.get("mcpCommand", "npx"),
            args: config.get("mcpArgs", ["-y", "dsh-headless-mcp"]),
            cwd: cwd ? vscode.Uri.file(cwd) : undefined,
            env: config.get("env", {}),
            version: context.extension.packageJSON.version,
          }),
        ];
      },
      resolveMcpServerDefinition: async (server) => server,
    }),
  );
}

async function executeTask() {
  const task = await vscode.window.showInputBox({
    title: "DSH: Execute Task with DeepSeek",
    prompt: "Describe the coding task. It runs in a DSH headless session with the current workspace as cwd.",
    placeHolder: "Fix the failing test in src/parser.ts without changing the public API",
    ignoreFocusOut: true,
  });
  if (!task) return;

  const taskFile = path.join(os.tmpdir(), `dsh-headless-task-${Date.now()}.txt`);
  fs.writeFileSync(taskFile, task, "utf8");
  runCli(
    ["execute", "--task-file", taskFile, "--permission", settings().get("permission", "workspace-write")],
    "DSH Execute",
  );
}

function activate(context) {
  registerMcpProvider(context);

  context.subscriptions.push(
    vscode.commands.registerCommand("dshHeadless.executeTask", executeTask),
    vscode.commands.registerCommand("dshHeadless.runtimeStatus", () =>
      runCli(["runtime", "status"], "DSH Runtime"),
    ),
    vscode.commands.registerCommand("dshHeadless.listModels", () =>
      runCli(["models"], "DSH Models"),
    ),
    vscode.commands.registerCommand("dshHeadless.bootstrapRuntime", () =>
      runCli(["runtime", "bootstrap"], "DSH Bootstrap"),
    ),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
