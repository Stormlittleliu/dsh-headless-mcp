# Publishing checklist

## 0.2.2 status (2026-11-30)

Published:

- npm: **`dsh-headless-mcp@0.2.2`**, `latest`
- GitHub Release: https://github.com/Stormlittleliu/dsh-headless-mcp/releases/tag/v0.2.2
  with `dsh-headless-mcp-0.2.2.vsix` and `dsh-headless-mcp-0.2.2.tgz` assets
- Tag: `v0.2.2`; main `9f7a4d3`
- New `staged-parallel-plan` skill copied into all four plugin faces
- 49 tests pass; budget pass; 73-file / 70.9 kB package

Post-publish checks:

```powershell
npm view dsh-headless-mcp@0.2.2 version
npx -y -p dsh-headless-mcp@0.2.2 dsh-headless models
```

Remaining distribution work:

- VS Code Marketplace is deferred until a `stormlittleliu` publisher and PAT
  exist; the 0.2.2 VSIX is attached to the GitHub Release.
- Cursor and VS Code editor surfaces are treated as editor integrations, not
  standalone agent hosts.

## 0.2.1 status (2026-11-29)

Published:

- npm: **`dsh-headless-mcp@0.2.1`**, `latest`;
  https://www.npmjs.com/package/dsh-headless-mcp
- GitHub: https://github.com/Stormlittleliu/dsh-headless-mcp; tag `v0.2.1`
- GitHub Release: https://github.com/Stormlittleliu/dsh-headless-mcp/releases/tag/v0.2.1
  with `dsh-headless-mcp-0.2.1.vsix` and `dsh-headless-mcp-0.2.1.tgz` assets
- 49 tests pass; budget pass; 69-file / 75.1 kB package
- VSIX: `release/dsh-headless-mcp-0.2.1.vsix` (6.44 KB)
- Release notes: `docs/release-0.2.1.md`

Post-publish verification:

```powershell
npm view dsh-headless-mcp@0.2.1 version --prefer-online   # 0.2.1
npx -y -p dsh-headless-mcp@0.2.1 dsh-headless models      # deepseek-official/deepseek-flash
npx -y -p dsh-headless-mcp@0.2.1 dsh-headless auth status # configured
```

Claude Code 2.1.300 against `npx -y dsh-headless-mcp@0.2.1`:

```text
DEFAULT=deepseek-official/deepseek-flash; AUTH=true
NPM-021-CLAUDE-OK
```

Remaining distribution work:

- Publish `integrations/vscode/dsh-headless-mcp-0.2.1.vsix` to the VS Code
  Marketplace after creating the `stormlittleliu` publisher and PAT.
- Cursor/VS Code editor surfaces are deferred; Codex CLI and Claude Code are
  validated against npm 0.2.1.

## 0.2.0 status (2026-11-29)

Published:

- npm: **`dsh-headless-mcp@0.2.0`**, `latest`; https://www.npmjs.com/package/dsh-headless-mcp
- GitHub: https://github.com/Stormlittleliu/dsh-headless-mcp; tag `v0.2.0`
  (`3c4d226`); CI all 7 jobs green.
- Release notes: `docs/release-0.2.0.md` (create the GitHub Release from this file).
- VS Code extension: source and VSIX packaging are ready in
  `integrations/vscode`; it is not published to the VS Code Marketplace yet.
- Verified: 39 tests, contracts/CLI/runtime gates, budget pass, `npm view` reports
  `0.2.0`, and `npx -y -p dsh-headless-mcp dsh-headless runtime status` works
  outside the package directory.

First-publish note: npm briefly creates a `0.0.0-stage` placeholder
("Temporary package placeholder for staged publishing"). It is not the release;
`npm view dsh-headless-mcp@0.2.0 version --prefer-online` and `latest` are
authoritative. The local script now waits and retries for this.

Security notice (2026-11-29): while troubleshooting, a token from the local
`~/.npmrc` was printed once in the agent transcript. Treat it as compromised:
open https://www.npmjs.com/settings/stormlittleliu/tokens, revoke that token,
and rotate any `NPM_TOKEN` you no longer need. The published package is unaffected.

### Future releases: npm 2FA fallback

If OTP is unavailable, create a token at
https://www.npmjs.com/settings/stormlittleliu/tokens:

- Generate New Token -> **Granular Access Token**
- Permissions: **Read and write**
- Packages: **All packages** (or `dsh-headless-mcp`)
- Check **Bypass 2FA**
- Expiration: 7 days is enough for one release

Then run:

```powershell
cd E:\dsh\dsh-headless-mcp
$env:NPM_TOKEN = "npm_..."
pwsh -File .\scripts\publish-with-token.ps1
```

The script uses a temporary npmrc, waits through the first-publish placeholder,
and runs the post-publish smoke outside the package directory so npx resolves the
registry package instead of the current checkout. Delete the token in the npm UI
after publishing.

Manual equivalent:

```powershell
cd E:\dsh\dsh-headless-mcp
npm publish --access public
npm view dsh-headless-mcp@0.2.0 version --prefer-online
cd $env:TEMP
npx -y -p dsh-headless-mcp dsh-headless runtime status
```

The full `scripts/release.ps1` is safe to rerun; `main` and `v0.2.0` are
already pushed, so those steps are no-ops.

## 1. Create the GitHub repository

Repository: `Stormlittleliu/dsh-headless-mcp` (public, MIT).

Description (paste verbatim into GitHub):

> Headless DeepSeek Harness (DSH) executor MCP server. Delegate coding tasks from
> Codex, Claude Code, Cursor or any MCP agent to DeepSeek via DSH headless sessions.
> Planner-executor handoff, usage ledger, transcripts, no desktop required.

Topics:

```
deepseek deepseek-harness dsh mcp mcp-server headless executor codex claude-code
cursor agent-delegation planner-executor subagent usage-ledger
```

Then:

```powershell
cd E:\dsh\dsh-headless-mcp
git init
git add .
git commit -m "feat: initial dsh-headless-mcp"
git branch -M main
git remote add origin https://github.com/Stormlittleliu/dsh-headless-mcp.git
git push -u origin main
```

Create a GitHub release `v0.2.0` after the first push.

## 2. Validate the plugin faces

The repository ships generated faces for Codex, Claude Code, Cursor, and the
portable Agent Plugins format. Regenerate and validate before publishing:

```powershell
npm run integrations:build
npm run integrations:check
claude plugin validate . --strict
claude plugin validate .\integrations\claude --strict
```

`integrations:check` is also part of `npm test`. A stale skill copy or version
mismatch fails the check. The VS Code extension is validated for version,
commands, provider id, and MCP config; package it with:

```powershell
cd integrations\vscode
npx --yes @vscode/vsce package --no-dependencies
```

Release notes for the GitHub/npm release: [`docs/release-0.2.0.md`](docs/release-0.2.0.md).
The automated path is [`scripts/release.ps1`](scripts/release.ps1).

## 3. Publish to npm

```powershell
npm login
npm whoami
npm test
npm run check
npm run pack:check
npm publish --access public
npm view dsh-headless-mcp version
```

Verify the MCP entry point:

```powershell
npx -y --package=dsh-headless-mcp dsh-headless-mcp
```

(It starts a stdio server and waits; Ctrl+C to exit. The CLI entry is
`npx -y --package=dsh-headless-mcp dsh-headless usage summary`.)

## 4. Discovery listings

- MCP registry: follow the current publisher flow at
  <https://registry.modelcontextprotocol.io/>. Add a `server.json` for the npm
  package and the `dsh-headless-mcp` command.
- [Glama](https://glama.ai/mcp/servers), [Smithery](https://smithery.ai/), [mcp.so](https://mcp.so/)
  accept community MCP server submissions.
- [awesome-deepseek-harness-plugins](https://github.com/vvlife/awesome-deepseek-harness-plugins):
  submit a PR under tools/ecosystem. This is not a `dsh plugin add` bundle, so do not
  label it as an installable DSH plugin.
- DSH community/ecosystem lists: add a short entry with the one-liner and the
  "when to use / when not to use" distinction from README.
- Codex plugin marketplace: the repository already contains
  `.agents/plugins/marketplace.json`; after push users can run
  `codex plugin marketplace add Stormlittleliu/dsh-headless-mcp` and
  `codex plugin add dsh-headless-mcp@dsh-headless`.
- Claude Code plugin marketplace: `.claude-plugin/marketplace.json` is ready; after
  push users can run `claude plugin marketplace add Stormlittleliu/dsh-headless-mcp`
  and `claude plugin install dsh-headless-mcp@dsh-headless`.
- Cursor: submit the repository at <https://cursor.com/marketplace/publish>;
  `.cursor-plugin/marketplace.json` lists the plugin.
- VS Code Marketplace: create publisher `stormlittleliu` at
  <https://marketplace.visualstudio.com/manage>, then run
  `cd integrations/vscode; npx --yes @vscode/vsce publish --no-dependencies`.
  Extension id: `stormlittleliu.dsh-headless-mcp`.
- Portable Agent Plugins: `integrations/agent-plugins` is directly loadable by
  compatible clients.

## 5. Post-publish checks

```powershell
npm view dsh-headless-mcp description keywords repository
npm pack dsh-headless-mcp --dry-run
```

Test from a clean directory with a real MCP client:

1. Add the server to Codex / Claude Code.
2. Restart the client.
3. Call `dsh_doctor`.
4. Call `dsh_execute` with a trivial read-only task.
5. Call `dsh_usage summary` and confirm the ledger recorded the caller.

## 6. Maintenance

- Keep `dsh-headless-mcp` compatible with the public `dsh` CLI; update the
  compatibility note when DSH changes.
- Bump `CHANGELOG.md` and `package.json` together.
- Keep the npm `latest` tag on a stable version.
- Do not add a network listener without authentication and workspace allowlists.


