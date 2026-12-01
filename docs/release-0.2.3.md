# dsh-headless-mcp 0.2.3

**Windows ComSpec fallback and the opt-in desktop session host.**

## Highlights

- **Windows MCP robustness** — when an MCP stdio environment omits `ComSpec`,
  the bridge resolves the shell from `SystemRoot/System32/cmd.exe` and finally
  `cmd.exe`. This fixes `dsh_models`, execution, acceptance, and runtime
  bootstrap on affected Windows clients.
- All Windows child processes now use `windowsHide: true`.
- Removed the UTF-8 BOM from the integration build script so CI syntax checking
  sees the intended file.
- New independent package **`dsh-desktop-session-host@0.1.0`**:
  - explicit, opt-in local loopback Cordis host;
  - queues messages into an existing authorized DSH desktop session;
  - disabled by default; requires `port`, a 64-hex token, and
    `allowedSessionIds`;
  - delivery only — no GUI, no session selection, no final desktop report.
- New optional **`dsh_desktop_send`** MCP tool when the bridge is explicitly
  configured with `DSH_DESKTOP_URL` and `DSH_DESKTOP_TOKEN`.
- 70 tests pass.

## Install

```json
{
  "mcpServers": {
    "dsh-headless": {
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp@0.2.3"]
    }
  }
}
```

Desktop host:

```bash
npm pack ./packages/desktop-host
```

Install the resulting `dsh-desktop-session-host-0.1.0.tgz` with the DSH CLI for
the desktop profile; see `packages/desktop-host/README.md` for the opt-in
configuration and security constraints.

## Verify

```powershell
npm test
npm run check
node scripts/check-budget.mjs
npm view dsh-headless-mcp@0.2.3 version
npx -y -p dsh-headless-mcp@0.2.3 dsh-headless models
```

## Notes

- The desktop host is not part of the root npm package or its dependency set.
- Do not run `dsh --profile desktop` with the CLI; use the app or the
  `plugin --profile desktop add` install form.
- Existing 0.2.2 users can upgrade without changing MCP configuration.
