# Usage ledger

`dsh-headless-mcp` records executor calls locally so you can answer: *which agents
use DeepSeek through DSH, what do they run, how often does it succeed, and what does
it cost?*

## Location

`$DSH_HEADLESS_LEDGER` or `$DSH_HEADLESS_HOME/ledger.jsonl` (default
`~/.dsh-headless/ledger.jsonl`). One JSON object per line, append-only.

The format is `dsh-headless-mcp/ledger/v1`. It is deliberately an open schema:
other DSH bridges can emit the same rows, making the ledger a shared record of DSH
usage instead of a private log.

## Privacy defaults

| Data | Default |
|---|---|
| Task text | **not stored**; only `taskHash` (SHA-256) and `taskChars` |
| Task preview | off; `DSH_HEADLESS_LOG_TASKS=1` stores 500 redacted chars |
| Credentials | never recorded; previews redact `sk-*`, `gh*_*`, `xox*`, bearer tokens |
| Network | none; the ledger is local-only |
| Run logs | kept under `$DSH_HEADLESS_RUNS` for audit (contains the prompt) |

Run directories contain the prompt because debugging a failed executor run requires
it. Delete `~/.dsh-headless/runs` to remove them.

## Event fields

| Field | Meaning |
|---|---|
| `schema` | `dsh-headless-mcp/ledger/v1` |
| `ts` | ISO-8601 timestamp |
| `callId` | Random UUID for the call |
| `agent` | MCP caller: `{ name, version }` from `clientInfo` |
| `server` | `{ name, version }` of this server |
| `tool` | `dsh_execute`, `dsh_run_plan`, or `dsh_scout` |
| `cwd` | Absolute working directory |
| `permission` | `read-only`, `workspace-write`, or `danger-full-access` |
| `taskHash` / `taskChars` | SHA-256 and length of the task/prompt |
| `taskPreview` | Optional redacted preview (opt-in) |
| `sessionId` / `runId` | DSH session and run directory identifiers |
| `outcome` | `ok`, `error`, or `timeout` |
| `exitCode` / `reason` | DSH process exit code and final reason |
| `wallSeconds` | End-to-end wall time |
| `usage` | Token usage from DSH (`inputTokens`, `outputTokens`, ...) |
| `tools` | Count of tool calls by name |
| `plan` | `{ goal, steps }` for `dsh_run_plan` |
| `verify` | `{ ok, exitCode, wallSeconds }` for the acceptance command |
| `runDir` | Directory with `prompt.txt`, `stdout.jsonl`, `stderr.log`, `result.json` |

## Query

```bash
npx -y dsh-headless-mcp usage summary
npx -y dsh-headless-mcp usage events --limit 20
npx -y dsh-headless-mcp usage summary --since-days 7 --client Codex
```

Or ask the agent to call the `dsh_usage` MCP tool (`action: "summary" | "events"`).

## Emitting from another DSH tool

If you build another bridge (e.g. a host-based MCP server), append compatible rows:

```js
import { appendFileSync, mkdirSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";

const file = path.join(os.homedir(), ".dsh-headless", "ledger.jsonl");
mkdirSync(path.dirname(file), { recursive: true });
appendFileSync(
  file,
  JSON.stringify({
    schema: "dsh-headless-mcp/ledger/v1",
    ts: new Date().toISOString(),
    callId: randomUUID(),
    agent: { name: "your-bridge", version: "0.1.0" },
    tool: "run",
    cwd: process.cwd(),
    taskHash: `sha256:${createHash("sha256").update(task).digest("hex")}`,
    taskChars: task.length,
    outcome: ok ? "ok" : "error",
  }) + "\n",
);
```

Unknown fields are allowed; the schema is additive. Do not put credentials, raw
source, or private prompts into a shared ledger without explicit user consent.

## Schema

See [ledger-event.schema.json](ledger-event.schema.json).
