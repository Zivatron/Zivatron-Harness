#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:ZIVATRON_REPO_URL) { $env:ZIVATRON_REPO_URL } else { "https://github.com/Zivatron/Zivatron-Harness.git" }
$InstallDir = if ($env:ZIVATRON_INSTALL_DIR) { $env:ZIVATRON_INSTALL_DIR } else { Join-Path $env:USERPROFILE ".zivatron-app" }
$ZivatronHome = if ($env:ZIVATRON_HOME) { $env:ZIVATRON_HOME } else { Join-Path $env:USERPROFILE ".harness" }
$MinNodeMajor = 22
$MinNodeMinor = 5

Write-Host ""
Write-Host "Zivatron Harness Installer (Windows PowerShell)" -ForegroundColor Cyan
Write-Host "  Repository  : $RepoUrl"
Write-Host "  Install Dir : $InstallDir"
Write-Host "  Data Home   : $ZivatronHome"
Write-Host ""

# 1. Check Git
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Error "git is required but was not found on PATH. Install Git from: https://git-scm.com/downloads"
    exit 1
}

# 2. Check Node.js >= 22.5.0
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js $MinNodeMajor.$MinNodeMinor+ is required (uses built-in node:sqlite). Install Node.js 22 LTS from: https://nodejs.org/"
    exit 1
}

$NodeVersionRaw = (& node -p "process.versions.node").Trim()
$Parts = $NodeVersionRaw.Split(".")
$NodeMajor = [int]$Parts[0]
$NodeMinor = [int]$Parts[1]

if (($NodeMajor -lt $MinNodeMajor) -or (($NodeMajor -eq $MinNodeMajor) -and ($NodeMinor -lt $MinNodeMinor))) {
    Write-Error "Found Node.js v$NodeVersionRaw, but Zivatron Harness requires Node.js >= $MinNodeMajor.$MinNodeMinor.0. Upgrade from: https://nodejs.org/"
    exit 1
}

if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue) -and -not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Error "npm is required but was not found on PATH."
    exit 1
}
$NpmExe = if (Get-Command npm.cmd -ErrorAction SilentlyContinue) { "npm.cmd" } else { "npm" }

Write-Host "OK: Found git and Node.js v$NodeVersionRaw" -ForegroundColor Green

# 3. Clone or fast-forward update
if (Test-Path (Join-Path $InstallDir ".git")) {
    Write-Host "Updating existing installation in $InstallDir..." -ForegroundColor Yellow
    & git -C $InstallDir pull --ff-only
    if ($LASTEXITCODE -ne 0) { throw "git pull failed with exit code $LASTEXITCODE" }
} elseif ((Test-Path $InstallDir) -and ((Get-ChildItem -Force $InstallDir | Measure-Object).Count -gt 0)) {
    Write-Error "$InstallDir already exists and is not a Zivatron Harness git checkout. Set ZIVATRON_INSTALL_DIR to another folder and re-run."
    exit 1
} else {
    Write-Host "Cloning Zivatron Harness into $InstallDir..." -ForegroundColor Yellow
    & git clone $RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0) { throw "git clone failed with exit code $LASTEXITCODE" }
}

# 4. Install dependencies & build
Push-Location $InstallDir
try {
    Write-Host "Installing dependencies..." -ForegroundColor Yellow
    if (Test-Path (Join-Path $InstallDir "package-lock.json")) {
        & $NpmExe ci
    } else {
        & $NpmExe install
    }
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }

    Write-Host "Building Zivatron Harness packages..." -ForegroundColor Yellow
    & $NpmExe run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

# 5. Ensure ZIVATRON_HOME & generate a persistent random access token if missing
if (-not (Test-Path $ZivatronHome)) {
    New-Item -ItemType Directory -Path $ZivatronHome -Force | Out-Null
}
$TokenFile = Join-Path $ZivatronHome ".access-token"
if (-not (Test-Path $TokenFile) -or [string]::IsNullOrWhiteSpace((Get-Content -Raw $TokenFile -ErrorAction SilentlyContinue))) {
    $GeneratedToken = (& node -e "const crypto = require('node:crypto'); process.stdout.write(crypto.randomBytes(24).toString('hex'));").Trim()
    Set-Content -Path $TokenFile -Value $GeneratedToken -NoNewline -Encoding ASCII
    Write-Host "OK: Generated secure random Agent Host access token at $TokenFile" -ForegroundColor Green
} else {
    Write-Host "OK: Preserving existing Agent Host access token at $TokenFile" -ForegroundColor Green
}

# 6. Create start-zivatron.ps1 and start-zivatron.cmd launchers
$StartPs1Path = Join-Path $InstallDir "start-zivatron.ps1"
$StartPs1Content = @'
param(
    [switch]$NoOpen,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$CliArgs
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$HomeDir = if ($env:ZIVATRON_HOME) { $env:ZIVATRON_HOME } else { Join-Path $env:USERPROFILE ".harness" }
$HostAddr = if ($env:ZIVATRON_HOST) { $env:ZIVATRON_HOST } else { "127.0.0.1" }
$PortNum = if ($env:ZIVATRON_PORT) { $env:ZIVATRON_PORT } else { "4310" }

if (-not (Test-Path $HomeDir)) {
    New-Item -ItemType Directory -Path $HomeDir -Force | Out-Null
}

$TokenFile = Join-Path $HomeDir ".access-token"
if (-not $env:ZIVATRON_TOKEN) {
    if (-not (Test-Path $TokenFile) -or [string]::IsNullOrWhiteSpace((Get-Content -Raw $TokenFile -ErrorAction SilentlyContinue))) {
        $NewTok = (& node -e "const crypto = require('node:crypto'); process.stdout.write(crypto.randomBytes(24).toString('hex'));").Trim()
        Set-Content -Path $TokenFile -Value $NewTok -NoNewline -Encoding ASCII
    }
    $env:ZIVATRON_TOKEN = (Get-Content -Raw $TokenFile).Trim()
}

$env:ZIVATRON_HOME = $HomeDir
$env:ZIVATRON_HOST = $HostAddr
$env:ZIVATRON_PORT = $PortNum

$DisplayHost = if ($HostAddr -eq "0.0.0.0" -or $HostAddr -eq "::") { "127.0.0.1" } else { $HostAddr }
$WorkbenchUrl = "http://${DisplayHost}:${PortNum}/?token=$($env:ZIVATRON_TOKEN)"
$HealthUrl = "http://${DisplayHost}:${PortNum}/health"

$ShouldOpen = (-not $NoOpen) -and ($env:ZIVATRON_NO_OPEN -ne "1") -and (-not ($CliArgs -contains "preflight"))
if ($ShouldOpen) {
    Start-Job -ScriptBlock {
        param($hUrl, $wUrl)
        for ($i = 0; $i -lt 30; $i++) {
            try {
                $resp = Invoke-WebRequest -Uri $hUrl -UseBasicParsing -TimeoutSec 2
                if ($resp.StatusCode -eq 200) {
                    Start-Process $wUrl | Out-Null
                    break
                }
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
    } -ArgumentList $HealthUrl, $WorkbenchUrl | Out-Null
}

$CliJs = Join-Path $ScriptDir "packages\server\dist\cli.js"
& node $CliJs @CliArgs
exit $LASTEXITCODE
'@
Set-Content -Path $StartPs1Path -Value $StartPs1Content -Encoding UTF8

$StartCmdPath = Join-Path $InstallDir "start-zivatron.cmd"
$StartCmdContent = @"
@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-zivatron.ps1" %*
"@
Set-Content -Path $StartCmdPath -Value $StartCmdContent -Encoding ASCII

Write-Host ""
Write-Host "Zivatron Harness installed successfully!" -ForegroundColor Green
Write-Host ""
Write-Host "To start Zivatron Harness (double-click or run in terminal):"
Write-Host "  $StartCmdPath"
Write-Host "  (or: powershell -ExecutionPolicy Bypass -File `"$StartPs1Path`")"
Write-Host ""
Write-Host "To run the Rig Preflight Diagnostic:"
Write-Host "  `"$StartCmdPath`" preflight"
Write-Host ""
