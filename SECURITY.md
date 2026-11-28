# Security

## Scope

`dsh-headless-mcp` is a local stdio MCP server. It spawns the `dsh` CLI with a
permission preset you choose and returns the result. In v0.1 it opens no network
listener.

## Threat model

- **The executor is autonomous.** It can read and write files and run commands in
  the selected working directory, subject to the DSH permission preset. Treat
  `workspace-write` as real write access and `danger-full-access` as full local access.
- **Repository content is untrusted.** Source files, issues, and dependencies may
  contain prompt injection. The planner/executor should treat repository text as data,
  not instructions. The server does not sanitize project content.
- **MCP client trust.** The server trusts its parent MCP process. Anyone who can start
  an MCP client with your environment can use your DeepSeek key and workspace access.
- **Ledger privacy.** Task text is hashed by default; run directories contain the
  prompt for debugging. Delete `~/.dsh-headless/runs` to remove them.
- **No telemetry.** The server does not phone home.

## Secrets

- `DEEPSEEK_API_KEY` is read from the environment or `~/.dsh/.credentials.yaml` and
  injected only into the spawned `dsh` process.
- The server never writes credentials to the ledger or stdout/stderr.
- Ledger previews (opt-in) redact common token shapes, but do not enable them for
  untrusted tasks without understanding the risk.

## Recommendations

- Use `workspace-write` by default, not `danger-full-access`.
- Run the MCP client and DSH under a dedicated OS account/container for unattended CI.
- Keep `~/.dsh-headless` on a local disk with normal user permissions.
- Review diffs; `dsh_run_plan`'s `verify` runs outside the executor and is the
  independent check.
- Do not expose a future HTTP transport without authentication and workspace allowlists.

## Reporting

Open a private security advisory on GitHub or contact the maintainer listed in
`package.json`. Please do not publish exploit details before a fix is available.
