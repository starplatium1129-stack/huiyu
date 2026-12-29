# AI-CG-Studio launcher
# Usage: double-click control.bat

$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot

$logDirectory = Join-Path $PSScriptRoot 'runtime\logs'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
$startupLog = Join-Path $logDirectory ("startup-{0}-{1}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $PID)
Set-Content -LiteralPath $startupLog -Value 'AI-CG-Studio startup' -Encoding UTF8

function Invoke-Preparation([string]$label, [scriptblock]$command) {
    Write-Host "  $label..." -ForegroundColor Yellow
    Add-Content -LiteralPath $startupLog -Value "--- $label ---" -Encoding UTF8
    & $command 2>&1 | ForEach-Object { Add-Content -LiteralPath $startupLog -Value $_.ToString() -Encoding UTF8 }
    if ($LASTEXITCODE -ne 0) {
        Write-Host "  [ERROR] $label failed. Details: $startupLog" -ForegroundColor Red
        Get-Content -LiteralPath $startupLog -Tail 12 | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkRed }
        Read-Host '  Press Enter to exit'
        exit 1
    }
}

Write-Host ""
Write-Host "  AI-CG-Studio" -ForegroundColor Cyan
Write-Host "  ======================================" -ForegroundColor DarkGray
Write-Host ""

# 1. Check Node.js
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "  [ERROR] Node.js not found. Install from https://nodejs.org" -ForegroundColor Red
    Read-Host "  Press Enter to exit"
    exit 1
}
node --version | ForEach-Object { Add-Content -LiteralPath $startupLog -Value "Node.js: $_" -Encoding UTF8 }

# 2. Install deps
if (-not (Test-Path "node_modules")) {
    Invoke-Preparation 'Installing dependencies' { npm ci }
}

# 3. Build SPA if needed
if (-not (Test-Path "dist\index.html")) {
    Invoke-Preparation 'Building Vue SPA' { npm run build }
}

# Compile development commands from the current checkout (cached when unchanged).
Invoke-Preparation 'Development command build' { npm run build:runtime }
# 3c. git bundle 异地快照（尽力而为，失败不阻断启动；2026-08-29 审计 P0-2，详见红线 5/9）
node scripts/maintenance/git-bundle-backup.js 2>&1 | ForEach-Object { Add-Content -LiteralPath $startupLog -Value $_.ToString() -Encoding UTF8 }
if ($LASTEXITCODE -ne 0) { Write-Host "  [WARN] Git backup was not completed; startup continues. Details: $startupLog" -ForegroundColor Yellow }

# Never kill an unknown process or bypass a workspace writer's normal drain.
$port = if ($env:PORT) { $env:PORT } else { 3000 }
$existing = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "  [ERROR] Port $port is occupied. Stop the owning application normally before starting another runtime." -ForegroundColor Red
    Read-Host '  Press Enter to exit'
    exit 1
}
# 5. Start Blood native desktop shell & gateway (Zero Rust / Zero Tauri).
Write-Host '  Starting HUIYU Blood desktop shell & gateway...' -ForegroundColor Cyan
$bloodLauncher = Join-Path $PSScriptRoot 'scripts\launch-blood.ps1'
& powershell -ExecutionPolicy Bypass -File $bloodLauncher -Port $port
$serverExitCode = $LASTEXITCODE

Write-Host ""
if ($serverExitCode -ne 0) {
    Write-Host "  [ERROR] Server exited with code $serverExitCode. Details: $startupLog" -ForegroundColor Red
} else {
    Write-Host "  Server stopped." -ForegroundColor DarkGray
}
Read-Host "  Press Enter to close"
exit $serverExitCode
