# Publishing checklist

## 0.2.0 status (2026-11-29)

Published to GitHub:

- `main` at `bde5bab`; tag `v0.2.0` points at the release code commit `3c4d226`;
- repository: https://github.com/Stormlittleliu/dsh-headless-mcp
- CI: all 7 jobs green (Windows/Linux/macOS x Node 22/24 + budget);
- release notes: `docs/release-0.2.0.md` (create the GitHub Release from this file).

Ready and verified:

- version `0.2.0`, 39 tests + contracts/CLI/runtime gates, budget pass;
- plugin faces + marketplace catalogs regenerated and validated;
- local package tarball `release/dsh-headless-mcp-0.2.0.tgz` (not committed);
- `npm publish --dry-run` passes with no `bin` warnings.

Still blocked:

- `npm whoami` works (`stormlittleliu`), but `npm publish` returns `E403`:
  npm requires 2FA or a granular token with **Bypass 2FA** enabled.

### npm 2FA fallback (recommended)

Create a token at
https://www.npmjs.com/settings/stormlittleliu/tokens:

- Generate New Token -> **Granular Access Token**
- Permissions: **Read and write**
- Packages: **All packages** (or `dsh-headless-mcp`)
- Check **Bypass 2FA**
- Expiration: 7 days is enough for this release

Then either publish immediately:

```powershell
cd E:\dsh\dsh-headless-mcp
$env:NPM_TOKEN = "npm_..."
pwsh -File .\scripts\publish-with-token.ps1
```

or persist it for the Lead and do not paste it into chat:

```powershell
setx NPM_TOKEN "npm_..."
```

The Lead can then run `pwsh -File .\scripts\publish-with-token.ps1`; the script
writes the token to a temporary npmrc only, removes it in `finally`, and never
prints it. Delete the token in the npm UI after publishing.

If you prefer to publish manually:

```powershell
cd E:\dsh\dsh-headless-mcp
npm publish --access public
npm view dsh-headless-mcp version
npx -y --package=dsh-headless-mcp dsh-headless runtime status
```

The full `scripts/release-0.2.0.ps1` is also safe to rerun; `main` and `v0.2.0`
are already pushed, so those steps are no-ops.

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
mismatch fails the check.

Release notes for the GitHub/npm release: [`docs/release-0.2.0.md`](docs/release-0.2.0.md).
The automated path is [`scripts/release-0.2.0.ps1`](scripts/release-0.2.0.ps1).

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


