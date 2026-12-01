#requires -Version 5.1
<#
.SYNOPSIS
  Publish dsh-headless-mcp using an npm granular access token with "Bypass 2FA".

.DESCRIPTION
  Create the token at https://www.npmjs.com/settings/stormlittleliu/tokens:
    Generate New Token -> Granular Access Token
    Permissions: Read and write
    Packages: All packages (or dsh-headless-mcp)
    Check: Bypass 2FA
    Expiration: 7 days is enough for this release

  Then either:
    $env:NPM_TOKEN = "npm_..."
    pwsh -File .\scripts\publish-with-token.ps1

  or persist it for this machine and let the Lead run it:
    setx NPM_TOKEN "npm_..."
    (do not paste the token into chat)

  The token is written to a temporary npmrc only for this command and deleted in
  a finally block; the real ~/.npmrc is not modified.
#>
[CmdletBinding()]
param(
  [string]$Token,
  [string]$Version = '0.2.3'
)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

function Step([string]$Message) { Write-Host "[publish] $Message" -ForegroundColor Cyan }

$pkg = Get-Content package.json -Raw | ConvertFrom-Json
if ($pkg.version -ne $Version) { throw "package.json version is $($pkg.version), expected $Version" }

if (-not $Token) { $Token = $env:NPM_TOKEN }
if (-not $Token) { $Token = [Environment]::GetEnvironmentVariable('NPM_TOKEN', 'User') }
if (-not $Token) {
  $secure = Read-Host 'Paste npm granular access token (input hidden)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $Token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
if (-not $Token) { throw 'No npm token supplied. Set NPM_TOKEN or paste it at the prompt.' }

$tmpNpmrc = Join-Path $env:TEMP ("dsh-npmrc-" + [guid]::NewGuid().ToString('N') + ".ini")
try {
  "//registry.npmjs.org/:_authToken=$Token" | Set-Content -Path $tmpNpmrc -Encoding ASCII

  Step 'check token identity'
  $user = npm --userconfig $tmpNpmrc whoami 2>&1
  if ($LASTEXITCODE -ne 0 -or -not $user) {
    throw "npm token rejected: $($user | Select-Object -First 2)"
  }
  Step "npm user: $user"

  Step "publish $Version"
  npm --userconfig $tmpNpmrc publish --access public
  if ($LASTEXITCODE -ne 0) { throw 'npm publish failed (check 2FA bypass and token permissions)' }

  Step 'verify registry (first publish shows a 0.0.0-stage placeholder for 1-2 min)'
  $verified = $false
  for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Seconds 5
    $seen = npm view "dsh-headless-mcp@$Version" version --prefer-online 2>$null
    if ($LASTEXITCODE -eq 0 -and "$seen" -match [regex]::Escape($Version)) {
      $verified = $true
      break
    }
  }
  if (-not $verified) { throw "npm view never reported dsh-headless-mcp@$Version" }

  Step 'post-publish smoke (run outside the package directory)'
  Push-Location $env:TEMP
  try {
    npx -y --package="dsh-headless-mcp@$Version" dsh-headless runtime status
  } finally {
    Pop-Location
  }
  Write-Host "[publish] done: dsh-headless-mcp@$Version" -ForegroundColor Green
} finally {
  if (Test-Path $tmpNpmrc) { Remove-Item $tmpNpmrc -Force -ErrorAction SilentlyContinue }
  $Token = $null
}
