import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { dshHome } from "./core.mjs";

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

function isZstd(buffer) {
  return buffer.length >= 4 && ZSTD_MAGIC.every((byte, i) => buffer[i] === byte);
}

/** DSH persists sessions as concatenated zstd frames, one per append batch. */
function decompressZstd(buffer) {
  const offsets = [];
  for (let i = 0; i + 3 < buffer.length; i += 1) {
    if (ZSTD_MAGIC.every((byte, j) => buffer[i + j] === byte)) offsets.push(i);
  }
  if (offsets.length === 0) return zlib.zstdDecompressSync(buffer).toString("utf8");
  let text = "";
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buffer.length;
    try {
      text += zlib.zstdDecompressSync(buffer.subarray(start, end)).toString("utf8");
    } catch {
      // Skip a damaged append batch rather than failing the whole transcript.
    }
  }
  return text;
}

function parseSessionText(text) {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function sessionRoot() {
  return path.join(dshHome(), "sessions");
}

export function findSessionFile(sessionId) {
  const root = sessionRoot();
  if (!fs.existsSync(root)) throw new Error(`DSH session store not found: ${root}`);
  for (const bucket of fs.readdirSync(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const dir = path.join(root, bucket.name, sessionId);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name));
    if (files.length > 0) return path.join(dir, files.sort().at(-1));
  }
  throw new Error(`Session not found in ${root}: ${sessionId}`);
}

export function readSessionEvents(sessionId) {
  const file = findSessionFile(sessionId);
  const raw = fs.readFileSync(file);
  const text = isZstd(raw) || file.endsWith(".zstd") ? decompressZstd(raw) : raw.toString("utf8");
  return { file, events: parseSessionText(text) };
}

export function listSessions({ limit = 20 } = {}) {
  const root = sessionRoot();
  if (!fs.existsSync(root)) return [];
  const found = [];
  for (const bucket of fs.readdirSync(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const bucketPath = path.join(root, bucket.name);
    for (const session of fs.readdirSync(bucketPath, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const dir = path.join(bucketPath, session.name);
      const files = fs.readdirSync(dir).filter((name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name));
      if (files.length === 0) continue;
      const file = path.join(dir, files.sort().at(-1));
      const stat = fs.statSync(file);
      let header = null;
      try {
        const raw = fs.readFileSync(file);
        const text = isZstd(raw) || file.endsWith(".zstd") ? decompressZstd(raw) : raw.toString("utf8");
        header = parseSessionText(text).find((event) => event.type === "session") ?? null;
      } catch {
        header = null;
      }
      found.push({
        sessionId: header?.id ?? session.name,
        cwd: header?.cwd ?? bucket.name,
        createdAt: header?.createdAt ?? stat.birthtimeMs,
        updatedAt: stat.mtimeMs,
        bytes: stat.size,
        file,
      });
    }
  }
  return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

function bounded(text, limit) {
  if (!limit || text.length <= limit) return text;
  return `${text.slice(0, limit - 1200)}\n\n...[truncated ${text.length - limit + 1200} chars]...\n\n${text.slice(-800)}`;
}

function fence(content, language = "") {
  const body = String(content ?? "").trim();
  return "```" + language + "\n" + body + "\n```";
}

function timeOf(ms) {
  if (!ms) return "";
  return new Date(ms).toISOString().replace("T", " ").replace("Z", " UTC");
}

function blocksText(content) {
  return (content ?? [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** Render a persisted DSH Session log as readable markdown. */
export function renderSessionMarkdown(events, { maxChars = 60000 } = {}) {
  const header = events.find((event) => event.type === "session");
  const title = events.find((event) => event.type === "session/title")?.data?.title;
  const firstAssistant = events.find((event) => event.type === "assistant/message");
  const source = firstAssistant?.data?.message?.source;
  const lines = [];
  lines.push(`# ${title || "DSH session"}${header?.id ? ` (${header.id})` : ""}`);
  const meta = [];
  if (header?.cwd) meta.push(`cwd: ${header.cwd}`);
  if (header?.createdAt) meta.push(`created: ${timeOf(header.createdAt)}`);
  if (source?.provider) meta.push(`executor: ${source.provider}/${source.model}`);
  if (meta.length) lines.push(meta.join("\n"));

  const reasoning = [];
  for (const event of events) {
    const type = event.type;
    const data = event.data ?? {};
    if (type === "turn/start") {
      lines.push(`## Turn ${data.turn}`);
      reasoning.length = 0;
    } else if (type === "step/start") {
      lines.push(`### Step ${data.step}`);
    } else if (type === "user/message") {
      const text = blocksText(data.content);
      if (text) lines.push(`#### User\n\n${bounded(text, 8000)}`);
    } else if (type === "assistant/message") {
      const message = data.message ?? {};
      const reasoningBlock = (message.content ?? []).find((block) => block?.type === "reasoning");
      if (reasoningBlock?.text) {
        lines.push(
          `<details><summary>reasoning (step ${data.step})</summary>\n\n${bounded(reasoningBlock.text, 800)}\n\n</details>`,
        );
      }
      const text = blocksText(message.content);
      if (text) lines.push(text);
    } else if (type === "tool/call") {
      let args = data.arguments;
      try {
        args = JSON.stringify(JSON.parse(args), null, 2);
      } catch {
        // keep raw arguments
      }
      lines.push(`#### Tool: ${data.name}\n\n${fence(bounded(args, 2500), "json")}`);
    } else if (type === "tool/result") {
      const message = data.message ?? {};
      const text = blocksText(message.content);
      const label = message.isError ? "Result (error)" : "Result";
      lines.push(`**${label}:**\n\n${fence(bounded(text || "(no content)", 3000))}`);
    } else if (type === "approval/asked") {
      lines.push(`> Approval requested: ${data.purpose ?? data.tool ?? "tool call"}`);
    } else if (type === "working-directory/change") {
      lines.push(`> Working directory: ${data.path ?? data.cwd ?? ""}`);
    }
  }
  return bounded(lines.join("\n\n").trim() + "\n", maxChars);
}

/** Render a dsh-exec run directory (stdout.jsonl event stream). */
export function readRunEvents(runDir) {
  const file = path.join(runDir, "stdout.jsonl");
  if (!fs.existsSync(file)) throw new Error(`No stdout.jsonl in ${runDir}`);
  return parseSessionText(fs.readFileSync(file, "utf8"));
}

export function renderRunMarkdown(events, { maxChars = 60000 } = {}) {
  const header = events.find((event) => event.type === "session");
  const final = [...events].reverse().find((event) => event.type === "final");
  const lines = [`# DSH executor run${header?.cwd ? ` — ${header.cwd}` : ""}`];
  if (header?.sessionId) lines.push(`session: ${header.sessionId}`);
  for (const event of events) {
    if (event.type === "thinking" && event.text) {
      lines.push(`<details><summary>reasoning</summary>\n\n${bounded(event.text, 800)}\n\n</details>`);
    } else if (event.type === "text" && event.text) {
      lines.push(event.text);
    } else if (event.type === "tool_call") {
      lines.push(`#### Tool: ${event.tool}\n\n${fence(bounded(JSON.stringify(event.input, null, 2), 2500), "json")}`);
    } else if (event.type === "tool_result") {
      lines.push(`**Result${event.isError ? " (error)" : ""}:**\n\n${fence(bounded(event.output ?? event.content ?? event.text ?? "", 3000))}`);
    }
  }
  if (final?.text) lines.push(`## Final\n\n${bounded(final.text, 12000)}`);
  return bounded(lines.join("\n\n").trim() + "\n", maxChars);
}
