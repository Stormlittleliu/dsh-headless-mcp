#requires -Version 5.1
<#
.SYNOPSIS
  Publish dsh-headless-mcp 0.2.0 after npm login and GitHub repo creation.

.DESCRIPTION
  Run from the repository after:
    - npm login (npm whoami must succeed)
    - the GitHub repository Stormlittleliu/dsh-headless-mcp exists and is pushable
      (or set -Remote <url>)
  The script verifies tests/budget, pushes, tags, publishes to npm, and optionally
  creates a GitHub release when `gh` is authenticated.
#>
[CmdletBinding()]
param(
  [string]$Version = '0.2.2',
  [string]$Remote = 'origin',
  [switch]$SkipTests,
  [switch]$CreateGitHubRelease
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

function Step([string]$Message) { Write-Host "[release] $Message" -ForegroundColor Cyan }
function Require([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw $Message }
}

Step "repository: $repoRoot"
$pkg = Get-Content package.json -Raw | ConvertFrom-Json
Require ($pkg.version -eq $Version) "package.json version is $($pkg.version), expected $Version"
Require ((git status --porcelain | Out-String).Trim() -eq '') 'working tree is not clean; commit first'

$npmUser = npm whoami 2>$null
Require ($LASTEXITCODE -eq 0 -and $npmUser) 'npm is not authenticated; run `npm login` first'
Step "npm user: $npmUser"

$env:GIT_TERMINAL_PROMPT = '0'
$remoteHead = git ls-remote --exit-code $Remote HEAD 2>$null
if ($LASTEXITCODE -ne 0) {
  throw "remote '$Remote' is not reachable/created. Create Stormlittleliu/dsh-headless-mcp on GitHub, or pass -Remote <url>."
}

if (-not $SkipTests) {
  Step 'pre-release checks'
  npm test
  if ($LASTEXITCODE -ne 0) { throw 'npm test failed' }
  npm run check
  if ($LASTEXITCODE -ne 0) { throw 'npm run check failed' }
  node scripts/check-budget.mjs
  if ($LASTEXITCODE -ne 0) { throw 'budget check failed' }
  claude plugin validate . --strict
  if ($LASTEXITCODE -ne 0) { throw 'claude marketplace validation failed' }
  claude plugin validate integrations/claude --strict
  if ($LASTEXITCODE -ne 0) { throw 'claude plugin validation failed' }
}

Step "push main to $Remote"
git push -u $Remote main

if (-not (git tag -l "v$Version")) {
  git tag -a "v$Version" -m "dsh-headless-mcp $Version"
}
git push $Remote "v$Version"

Step "publish to npm"
npm publish --access public
if ($LASTEXITCODE -ne 0) { throw 'npm publish failed' }

if ($CreateGitHubRelease) {
  if (Get-Command gh -ErrorAction SilentlyContinue) {
    $notes = Join-Path $repoRoot "docs\release-$Version.md"
    gh release create "v$Version" --title "dsh-headless-mcp $Version" --notes-file $notes
  } else {
    Write-Warning 'gh not installed; create the GitHub release manually from docs/release-0.2.0.md'
  }
}

Step "verify"
npm view dsh-headless-mcp version
Push-Location $env:TEMP
try {
  npx -y --package="dsh-headless-mcp@$Version" dsh-headless runtime status
} finally {
  Pop-Location
}
Write-Host "[release] done: $Version" -ForegroundColor Green
