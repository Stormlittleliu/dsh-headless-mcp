#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const repoUrl = pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
const meta = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  author: typeof pkg.author === "string" ? { name: pkg.author } : pkg.author,
  homepage: pkg.homepage,
  repository: repoUrl,
  license: pkg.license,
  keywords: pkg.keywords,
  privacyPolicyURL: `${pkg.homepage}/blob/main/PRIVACY.md`,
};

const MCP_SERVER = {
  command: "npx",
  args: ["-y", pkg.name],
};

function writeJson(relative, value) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeText(relative, value) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value.endsWith("\n") ? value : `${value}\n`, "utf8");
}

function copySkills(integration) {
  const sourceRoot = path.join(root, "skills");
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const source = path.join(sourceRoot, entry.name, "SKILL.md");
    if (!existsSync(source)) continue;
    const target = path.join(root, "integrations", integration, "skills", entry.name, "SKILL.md");
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(source, target);
  }
}

function copyLogo(integration) {
  const source = path.join(root, "assets", "logo.svg");
  if (!existsSync(source)) return;
  const target = path.join(root, "integrations", integration, "assets", "logo.svg");
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(source, target);
}

// --- portable Agent Plugins -------------------------------------------------
writeJson("integrations/agent-plugins/plugin.json", {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name: meta.name,
  version: meta.version,
  description: meta.description,
  author: meta.author,
  homepage: meta.homepage,
  repository: meta.repository,
  license: meta.license,
  keywords: meta.keywords,
});
writeJson("integrations/agent-plugins/mcp.json", {
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers: { "dsh-headless": { type: "stdio", ...MCP_SERVER } },
});
copySkills("agent-plugins");
copyLogo("agent-plugins");

// --- Cursor -----------------------------------------------------------------
writeJson("integrations/cursor/.cursor-plugin/plugin.json", {
  name: meta.name,
  version: meta.version,
  description: meta.description,
  author: meta.author,
  homepage: meta.homepage,
  repository: meta.repository,
  license: meta.license,
  keywords: meta.keywords,
  skills: "./skills/",
  mcpServers: "./mcp.json",
});
writeJson("integrations/cursor/mcp.json", { mcpServers: { "dsh-headless": MCP_SERVER } });
copySkills("cursor");
copyLogo("cursor");

// --- Claude Code ------------------------------------------------------------
writeJson("integrations/claude/.claude-plugin/plugin.json", {
  name: meta.name,
  version: meta.version,
  description: meta.description,
  author: meta.author,
  homepage: meta.homepage,
  repository: meta.repository,
  license: meta.license,
  keywords: meta.keywords,
});
writeJson("integrations/claude/.mcp.json", { mcpServers: { "dsh-headless": MCP_SERVER } });
copySkills("claude");
copyLogo("claude");

// --- Codex ------------------------------------------------------------------
writeJson("integrations/codex/.codex-plugin/plugin.json", {
  name: meta.name,
  version: meta.version,
  description: meta.description,
  author: meta.author,
  homepage: meta.homepage,
  repository: meta.repository,
  license: meta.license,
  keywords: meta.keywords,
  skills: "./skills/",
  mcpServers: "./.mcp.json",
  interface: {
    displayName: "DSH Headless Executor",
    shortDescription: "Give any agent a DeepSeek executor over MCP.",
    longDescription:
      "Delegate coding tasks from Codex to DeepSeek Harness headless sessions. Includes planner/executor skills, structured plans, transcripts, and a local usage ledger. No DSH desktop or web host required.",
    developerName: meta.author?.name || "dsh-headless-mcp contributors",
    category: "Development",
    capabilities: ["Read", "Write"],
    websiteURL: meta.homepage,
    privacyPolicyURL: meta.privacyPolicyURL,
    defaultPrompt: [
      "Delegate this implementation to DeepSeek via dsh-headless-mcp.",
      "Use the DSH headless executor for this task.",
      "Run this plan with the DeepSeek executor.",
    ],
    brandColor: "#4B8BBE",
  },
});
writeJson("integrations/codex/.mcp.json", { "dsh-headless": MCP_SERVER });
copySkills("codex");
copyLogo("codex");

// --- marketplaces -----------------------------------------------------------
writeJson(".agents/plugins/marketplace.json", {
  name: "dsh-headless",
  plugins: [
    {
      name: meta.name,
      source: { source: "local", path: "./integrations/codex" },
      description: meta.description,
      version: meta.version,
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
    },
  ],
});
writeJson(".claude-plugin/marketplace.json", {
  name: "dsh-headless",
  description: "Plugins for delegating work to DeepSeek Harness.",
  owner: { name: meta.author?.name || "dsh-headless-mcp contributors" },
  plugins: [{ name: meta.name, source: "./integrations/claude", description: meta.description, version: meta.version }],
});
writeJson(".cursor-plugin/marketplace.json", {
  name: "dsh-headless",
  owner: { name: meta.author?.name || "dsh-headless-mcp contributors" },
  metadata: { description: "Plugins for delegating work to DeepSeek Harness." },
  plugins: [
    {
      name: meta.name,
      source: "./integrations/cursor",
      description: meta.description,
      version: meta.version,
      license: meta.license,
      keywords: meta.keywords,
    },
  ],
});

console.log(`integrations built for ${meta.name}@${meta.version}`);

