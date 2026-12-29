<#
.SYNOPSIS
    Daily-driver launcher for HUIYU Blood Desktop (Goal A: Zero Rust / Zero Tauri).
.DESCRIPTION
    Starts the ultra-thin Blood + Win32/WebView2 desktop shell (`huiyu_desktop_shell.exe`)
    self-hosting the full Blood SQLite/CUDA/DirectML/WebGPU/Vulkan/NVENC gateway
    (`huiyu_http_slice.exe`) inside a Win32 Kill-On-Close Job Object (0 orphan processes).
    Supports lossless read-only import of an existing Tauri workspace via `-ImportLegacyFrom`.
.PARAMETER Port
    Local loopback HTTP port (default: 18830).
.PARAMETER ModelsDir
    Directory containing local `*-sdcpp` models, `upscale_models/`, and `_runners/` (default: E:\code\2\lora\AI\inference\models).
.PARAMETER WorkspaceDir
    Blood SQLite WAL workspace directory (default: runtime\blood-workspace).
.PARAMETER ImportLegacyFrom
    Optional path to an existing Tauri workspace directory containing `huiyu.sqlite3` and `media/`
    to import losslessly (read-only on source, preserves all unknown fields) on startup.
.PARAMETER ReadWriteCatalog
    Mount `runtime\content\catalog.sqlite` with `--live-rw` for live catalog editing.
.PARAMETER Rebuild
    Rebuild `huiyu_http_slice.exe` and `huiyu_desktop_shell.exe` before launching.
#>
param(
    [int]$Port = 18830,
    [string]$ModelsDir = "",
    [string]$WorkspaceDir = "",
    [string]$ImportLegacyFrom = "",
    [switch]$ReadWriteCatalog,
    [switch]$Rebuild
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BloodRoot = Join-Path $RepoRoot "blood-runtime"
$BinDir = Join-Path $BloodRoot "target\bench"
$GatewayExe = Join-Path $BinDir "huiyu_http_slice.exe"
$ShellExe = Join-Path $BinDir "huiyu_desktop_shell.exe"
$DistDir = Join-Path $RepoRoot "dist"
$CatalogDb = Join-Path $RepoRoot "runtime\content\catalog.sqlite"

if ([string]::IsNullOrWhiteSpace($ModelsDir)) {
    if (-not [string]::IsNullOrWhiteSpace($env:HUIYU_MODELS_DIR)) {
        $ModelsDir = $env:HUIYU_MODELS_DIR
    } else {
        $aiCfg = Join-Path $env:APPDATA "com.aics.studio\ai-workspace.json"
        if (Test-Path $aiCfg) {
            try {
                $aiRoot = (Get-Content -Raw -Path $aiCfg | ConvertFrom-Json).root
                if (-not [string]::IsNullOrWhiteSpace($aiRoot)) {
                    $ModelsDir = Join-Path $aiRoot "inference\models"
                }
            } catch {}
        }
    }
}
if ([string]::IsNullOrWhiteSpace($WorkspaceDir)) {
    $WorkspaceDir = Join-Path $RepoRoot "runtime\blood-workspace"
}
$UserDataDir = Join-Path $WorkspaceDir "webview2-profile"
$StateDir = Join-Path $WorkspaceDir "shell-state"

New-Item -ItemType Directory -Force -Path $WorkspaceDir, $UserDataDir, $StateDir | Out-Null

# Ensure frontend dist exists
if (-not (Test-Path (Join-Path $DistDir "index.html"))) {
    Write-Host "[HUIYU Blood] dist/ not found, running npm run build..." -ForegroundColor Yellow
    Push-Location $RepoRoot
    try {
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    } finally {
        Pop-Location
    }
}

# Build Blood binaries if requested or missing
if ($Rebuild -or -not (Test-Path $GatewayExe) -or -not (Test-Path $ShellExe)) {
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
    Write-Host "[HUIYU Blood] Building Blood gateway & desktop shell..." -ForegroundColor Cyan
    Push-Location $BloodRoot
    try {
        blood build --release crates/huiyu-http-slice -o target/bench/huiyu_http_slice.exe
        if ($LASTEXITCODE -ne 0) { throw "blood build huiyu_http_slice failed" }
        blood build --release crates/huiyu-desktop-shell -o target/bench/huiyu_desktop_shell.exe
        if ($LASTEXITCODE -ne 0) { throw "blood build huiyu_desktop_shell failed" }
    } finally {
        Pop-Location
    }
}

# Ensure huiyu_desktop_shell.exe uses IMAGE_SUBSYSTEM_WINDOWS_GUI (2) so Windows never pops a black console window
if (Test-Path $ShellExe) {
    $peBytes = [System.IO.File]::ReadAllBytes($ShellExe)
    $peOff = [BitConverter]::ToInt32($peBytes, 0x3C)
    if ([BitConverter]::ToUInt16($peBytes, $peOff + 24) -eq 0x20B) {
        $subOff = $peOff + 24 + 68
        if ($peBytes[$subOff] -ne 2 -or $peBytes[$subOff + 1] -ne 0) {
            $peBytes[$subOff] = 2
            $peBytes[$subOff + 1] = 0
            [System.IO.File]::WriteAllBytes($ShellExe, $peBytes)
        }
    }
}

# Locate WebView2Loader.dll (x64)
$LoaderDll = $env:HUIYU_WEBVIEW2_LOADER
if ([string]::IsNullOrWhiteSpace($LoaderDll) -or -not (Test-Path $LoaderDll)) {
    $candidates = @(
        (Join-Path $BinDir "WebView2Loader.dll"),
        "C:\Program Files\AI-CG-Studio\WebView2Loader.dll"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $LoaderDll = $c; break }
    }
}
if ([string]::IsNullOrWhiteSpace($LoaderDll) -or -not (Test-Path $LoaderDll)) {
    throw "WebView2Loader.dll (x64) not found. Set HUIYU_WEBVIEW2_LOADER or place WebView2Loader.dll in blood-runtime\target\bench\"
}

# Generate a fresh 43-char base64url session token matching frontend bootstrap regex /^[\w-]{43}$/
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$tokBytes = New-Object byte[] 32
$rng.GetBytes($tokBytes)
$WorkspaceToken = [Convert]::ToBase64String($tokBytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
$RuntimeEpoch = "blood-daily-" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

$CatalogFlag = if ($ReadWriteCatalog) { "--live-rw" } else { "--live" }
$GatewayCmd = "`"$GatewayExe`" $Port $CatalogFlag `"$CatalogDb`" --dist `"$DistDir`" --workspace-dir `"$WorkspaceDir`" --models-dir `"$ModelsDir`" --workspace-token $WorkspaceToken --workspace-id blood-daily --runtime-epoch $RuntimeEpoch"

Write-Host ""
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  绘遇 · HUIYU Blood Desktop (Daily Driver · Zero Rust/Tauri)" -ForegroundColor Cyan
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host "  URL       : http://127.0.0.1:$Port/"
Write-Host "  Catalog   : $CatalogDb ($CatalogFlag)"
Write-Host "  Workspace : $WorkspaceDir (SQLite WAL)"
Write-Host "  Models    : $ModelsDir"
Write-Host "  Shell     : $ShellExe ($([Math]::Round((Get-Item $ShellExe).Length / 1KB, 1)) KiB)"
if (-not [string]::IsNullOrWhiteSpace($ImportLegacyFrom)) {
    Write-Host "  Import    : $ImportLegacyFrom (lossless read-only)" -ForegroundColor Green
}
Write-Host "==============================================================" -ForegroundColor Cyan
Write-Host ""

# Optional lossless legacy Tauri workspace import in background once gateway becomes ready
if (-not [string]::IsNullOrWhiteSpace($ImportLegacyFrom)) {
    if (-not (Test-Path $ImportLegacyFrom)) {
        throw "ImportLegacyFrom path not found: $ImportLegacyFrom"
    }
    $importUrl = "http://127.0.0.1:$Port/api/workspace/import-legacy"
    $importBody = (@{ sourceDir = (Resolve-Path $ImportLegacyFrom).Path } | ConvertTo-Json -Compress)
    Start-Job -ScriptBlock {
        param($url, $token, $body)
        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 250
            try {
                $r = Invoke-RestMethod -Uri $url -Method Post -Headers @{ "x-aics-workspace-session" = $token; "Content-Type" = "application/json" } -Body $body -TimeoutSec 30
                if ($r.ok) { break }
            } catch {}
        }
    } -ArgumentList $importUrl, $WorkspaceToken, $importBody | Out-Null
}

& $ShellExe `
    --url "http://127.0.0.1:$Port/" `
    --loader "$LoaderDll" `
    --userdata "$UserDataDir" `
    --state-dir "$StateDir" `
    --workspace-id "blood-daily" `
    --runtime-epoch "$RuntimeEpoch" `
    --workspace-token "$WorkspaceToken" `
    --tray `
    --gateway-cmd "$GatewayCmd"
