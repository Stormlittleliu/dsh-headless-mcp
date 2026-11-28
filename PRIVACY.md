# Privacy

`dsh-headless-mcp` runs locally on your machine. It does not operate a hosted
service and does not send telemetry.

## What is stored locally

- **Run logs** under `$DSH_HEADLESS_RUNS`: prompt, NDJSON event stream, stderr, and
  a result file. These exist so a failed executor run can be debugged.
- **Usage ledger** at `$DSH_HEADLESS_LEDGER`: caller name/version, tool, cwd,
  permission, task hash and length, session/run ids, timing, token usage, outcome,
  and optional verify result.
- **DSH's own session store** under `$DSH_HOME/sessions`, written by DSH.

## What is not stored

- Credentials or API keys.
- Task text in the ledger by default (only a SHA-256 hash and length).
- Network telemetry or analytics.

`DSH_HEADLESS_LOG_TASKS=1` opts into a 500-character redacted task preview in the
ledger. Leave it unset for private prompts.

## Deletion

Delete `$DSH_HEADLESS_RUNS` and `$DSH_HEADLESS_LEDGER` to remove local bridge data.
Deleting DSH's session store is controlled by DSH.

## Third-party calls

The server invokes the locally installed `dsh` CLI, which calls the configured
DeepSeek-compatible provider. Provider data handling is governed by that provider
and by DSH's own configuration, not by this project.
