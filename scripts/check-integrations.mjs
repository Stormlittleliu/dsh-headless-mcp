#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const version = pkg.version;
const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const portableName = /^[a-z0-9][a-z0-9.-]{0,62}[a-z0-9]$/;

function json(relative) {
  const file = path.join(root, relative);
  assert.ok(existsSync(file), `missing ${relative}`);
  return JSON.parse(readFileSync(file, "utf8"));
}

function checkPath(relative, base) {
  assert.ok(!path.isAbsolute(relative), `${base}: absolute path ${relative}`);
  assert.ok(!relative.split(/[\\/]/).includes(".."), `${base}: parent escape ${relative}`);
  assert.ok(existsSync(path.join(root, relative)), `${base}: missing ${relative}`);
}

function checkMcp(relative, { portable = false, direct = false } = {}) {
  const doc = json(relative);
  if (portable) assert.match(doc.$schema, /agent-plugins\.org\/schemas\/1\.0\.0\/mcp\.schema\.json$/);
  const servers = direct ? { "dsh-headless": doc["dsh-headless"] } : doc.mcpServers;
  assert.ok(servers && typeof servers === "object", `${relative}: mcpServers missing`);
  const entry = servers["dsh-headless"];
  assert.ok(entry, `${relative}: dsh-headless server missing`);
  assert.equal(entry.command, "npx", `${relative}: command should be npx`);
  assert.deepEqual(entry.args, ["-y", "dsh-headless-mcp"], `${relative}: unexpected args`);
  if (portable) assert.equal(entry.type, "stdio", `${relative}: portable transport should be stdio`);
  return doc;
}

// Portable Agent Plugins
const agentManifest = json("integrations/agent-plugins/plugin.json");
assert.equal(agentManifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
assert.match(agentManifest.name, portableName, "agent-plugins: invalid name");
assert.equal(agentManifest.version, version);
checkMcp("integrations/agent-plugins/mcp.json", { portable: true });
checkPath("integrations/agent-plugins/skills/plan-exec/SKILL.md", "agent-plugins");

// Cursor
const cursor = json("integrations/cursor/.cursor-plugin/plugin.json");
assert.match(cursor.name, portableName, "cursor: invalid name");
assert.equal(cursor.version, version);
assert.equal(cursor.skills, "./skills/");
assert.equal(cursor.mcpServers, "./mcp.json");
checkPath("integrations/cursor/mcp.json", "cursor");
checkPath("integrations/cursor/skills/plan-exec/SKILL.md", "cursor");
checkMcp("integrations/cursor/mcp.json");

// Claude Code
const claude = json("integrations/claude/.claude-plugin/plugin.json");
assert.match(claude.name, portableName, "claude: invalid name");
assert.equal(claude.version, version);
checkPath("integrations/claude/.mcp.json", "claude");
checkPath("integrations/claude/skills/plan-exec/SKILL.md", "claude");
checkMcp("integrations/claude/.mcp.json");

// Codex
const codex = json("integrations/codex/.codex-plugin/plugin.json");
assert.match(codex.name, kebab, "codex: invalid kebab-case name");
assert.equal(codex.version, version);
assert.equal(codex.skills, "./skills/");
assert.equal(codex.mcpServers, "./.mcp.json");
assert.ok(codex.interface, "codex: interface missing");
assert.ok(codex.interface.defaultPrompt.length <= 3, "codex: at most 3 default prompts");
for (const prompt of codex.interface.defaultPrompt) {
  assert.ok(prompt.length <= 128, "codex: default prompt too long");
}
checkPath("integrations/codex/.mcp.json", "codex");
checkPath("integrations/codex/skills/plan-exec/SKILL.md", "codex");
checkMcp("integrations/codex/.mcp.json", { direct: true });

// VS Code extension
const vscodePkg = json("integrations/vscode/package.json");
assert.equal(vscodePkg.version, version, "vscode: version must match the bridge");
assert.equal(vscodePkg.main, "./src/extension.js", "vscode: unexpected main entry");
assert.equal(vscodePkg.engines?.vscode, "^1.102.0", "vscode: engine range must support the MCP provider API");
assert.ok(vscodePkg.publisher, "vscode: publisher missing");
const vscodeCommands = (vscodePkg.contributes?.commands ?? []).map((entry) => entry.command);
for (const command of ["dshHeadless.executeTask", "dshHeadless.runtimeStatus", "dshHeadless.bootstrapRuntime", "dshHeadless.listModels"]) {
  assert.ok(vscodeCommands.includes(command), `vscode: missing command ${command}`);
}
const vscodeProviders = (vscodePkg.contributes?.mcpServerDefinitionProviders ?? []).map((entry) => entry.id);
assert.ok(vscodeProviders.includes("dsh-headless-provider"), "vscode: MCP provider contribution missing");
checkPath("integrations/vscode/src/extension.js", "vscode");
checkPath("integrations/vscode/mcp.json", "vscode");
const vscodeMcp = json("integrations/vscode/mcp.json");
const vscodeServer = vscodeMcp.servers?.["dsh-headless"];
assert.ok(vscodeServer, "vscode: dsh-headless server missing from mcp.json");
assert.equal(vscodeServer.type, "stdio");
assert.equal(vscodeServer.command, "npx");
assert.deepEqual(vscodeServer.args, ["-y", "dsh-headless-mcp"]);
const vscodeSource = readFileSync(path.join(root, "integrations/vscode/src/extension.js"), "utf8");
assert.match(vscodeSource, /registerMcpServerDefinitionProvider/, "vscode: provider API not used");
assert.match(vscodeSource, /dsh-headless-provider/, "vscode: provider id mismatch");
assert.match(vscodeSource, /McpStdioServerDefinition/, "vscode: stdio MCP definition missing");

// Marketplaces
const codexMarket = json(".agents/plugins/marketplace.json");
assert.ok(codexMarket.name && Array.isArray(codexMarket.plugins));
for (const plugin of codexMarket.plugins) {
  assert.ok(plugin.name && plugin.source, "codex marketplace: incomplete entry");
  if (plugin.source.source === "local") checkPath(plugin.source.path, "codex marketplace");
}
const claudeMarket = json(".claude-plugin/marketplace.json");
assert.ok(claudeMarket.name && claudeMarket.owner && Array.isArray(claudeMarket.plugins));
for (const plugin of claudeMarket.plugins) checkPath(plugin.source, "claude marketplace");
const cursorMarket = json(".cursor-plugin/marketplace.json");
assert.ok(cursorMarket.name && cursorMarket.owner && Array.isArray(cursorMarket.plugins));
for (const plugin of cursorMarket.plugins) checkPath(plugin.source, "cursor marketplace");

// npm package should ship the generated faces
assert.ok(pkg.files.some((entry) => entry === "integrations/"), "package.json files must include integrations/");

// Every face must carry the same skill content as each source skill.
const skillNames = readdirSync(path.join(root, "skills"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => existsSync(path.join(root, "skills", name, "SKILL.md")));
assert.ok(skillNames.length > 0, "no source skills found");
for (const face of ["agent-plugins", "cursor", "claude", "codex"]) {
  for (const skillName of skillNames) {
    const sourceSkill = readFileSync(path.join(root, "skills", skillName, "SKILL.md"), "utf8");
    const copied = readFileSync(path.join(root, "integrations", face, "skills", skillName, "SKILL.md"), "utf8");
    assert.equal(copied, sourceSkill, `${face}/${skillName}: stale skill copy; run npm run integrations:build`);
  }
}

console.log(`integrations ok: 4 plugin faces + 1 VS Code extension + 3 marketplaces @ ${version}`);
