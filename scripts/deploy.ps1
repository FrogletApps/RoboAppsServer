<#
.SYNOPSIS
  Verifies, increments the version, and deploys the RoboApps Server Cloudflare Worker.
.PARAMETER Environment
  The Cloudflare deployment environment ('test' or 'live'). Default: test.
.PARAMETER SkipBuild
  Skips typecheck, tests, and compilation and deploys directly (still increments the version unless -SkipVersionBump is set).
.PARAMETER SkipTests
  Runs typecheck and build, but skips tests before deploying.
.PARAMETER SkipVersionBump
  Skips automatically incrementing the server version before deploying.
.EXAMPLE
  .\scripts\deploy.ps1 test
  .\scripts\deploy.ps1 live
  .\scripts\deploy.ps1 test -SkipBuild
  .\scripts\deploy.ps1 test -SkipVersionBump
#>
param (
    [ValidateSet("test", "live")]
    [string]$Environment = "test",
    [switch]$SkipBuild,
    [switch]$SkipTests,
    [switch]$SkipVersionBump
)

$ErrorActionPreference = "Stop"

$rootDir = Join-Path $PSScriptRoot ".."

# Step 1: Server verification & build
if (-not $SkipBuild) {
    Write-Host ">>> Step 1/2: Building & Verifying RoboApps Server..." -ForegroundColor Cyan
    $buildArgs = @{}
    if ($SkipTests) { $buildArgs.SkipTests = $true }
    if ($SkipVersionBump) { $buildArgs.SkipVersionBump = $true }
    & "$PSScriptRoot\build.ps1" @buildArgs
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Server build failed with exit code $LASTEXITCODE"
        exit $LASTEXITCODE
    }
} else {
    Write-Host ">>> Step 1/2: Skipping server build..." -ForegroundColor Yellow
}

# Step 2: Cloudflare Worker deployment
Write-Host "`n>>> Step 2/2: Deploying RoboApps Server Worker to Cloudflare ($Environment environment)..." -ForegroundColor Cyan
Push-Location $rootDir
try {
    if ($SkipBuild -and -not $SkipVersionBump) {
        node scripts/bump-version.mjs
        if ($LASTEXITCODE -ne 0) { throw "Version bump failed" }
    }
    npx wrangler deploy --env $Environment
} finally {
    Pop-Location
}
