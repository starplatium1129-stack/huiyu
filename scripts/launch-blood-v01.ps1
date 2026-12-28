<#
.SYNOPSIS
    One-click launcher for HUIYU Blood v0.1 Desktop Preview (Zero Rust / Zero Tauri).
.DESCRIPTION
    Starts the ultra-thin Blood + Win32/WebView2 desktop shell (`huiyu_desktop_shell.exe`)
    which self-hosts the Blood HTTP/GPU/ORT/SQLite gateway (`huiyu_http_slice.exe`) inside
    a Win32 Kill-On-Close Job Object (0 orphan processes on exit).
    Uses an isolated workspace under `runtime/blood-v01-workspace` so legacy Tauri data is untouched.
.PARAMETER Port
    Local loopback HTTP port (default: 18830).
.PARAMETER ModelsDir
    Directory containing local `*-sdcpp` models and `upscale_models/` (default: E:\code\2\lora\AI\inference\models).
.PARAMETER WorkspaceDir
    Isolated v0.1 workspace directory for settings, drafts, DPAPI chat config, and gallery artworks.
.PARAMETER ReadWriteCatalog
    Mount `runtime/content/catalog.sqlite` with `--live-rw` instead of safe read-only `--live`.
.PARAMETER Rebuild
    Rebuild `huiyu_http_slice.exe` and `huiyu_desktop_shell.exe` before launching.
#>
param(
    [int]$Port = 18830,
    [string]$ModelsDir = "E:\code\2\lora\AI\inference\models",
    [string]$WorkspaceDir = "",
    [switch]$ReadWriteCatalog,
    [switch]$Rebuild
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BloodRoot = Join-Path $RepoRoot "blood-runtime"
$BenchDir = Join-Path $BloodRoot "target\bench"
$GatewayExe = Join-Path $BenchDir "huiyu_http_slice.exe"
$ShellExe = Join-Path $BenchDir "huiyu_desktop_shell.exe"
$DistDir = Join-Path $RepoRoot "dist"
$CatalogDb = Join-Path $RepoRoot "runtime\content\catalog.sqlite"

if ([string]::IsNullOrWhiteSpace($WorkspaceDir)) {
    $WorkspaceDir = Join-Path $RepoRoot "runtime\blood-v01-workspace"
}
$UserDataDir = Join-Path $WorkspaceDir "webview2-profile"
$StateDir = Join-Path $WorkspaceDir "shell-state"

New-Item -ItemType Directory -Force -Path $WorkspaceDir, $UserDataDir, $StateDir | Out-Null

# Ensure frontend dist exists
if (-not (Test-Path (Join-Path $DistDir "index.html"))) {
    Write-Host "[HUIYU v0.1] dist/ not found, running npm run build..." -ForegroundColor Yellow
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
    New-Item -ItemType Directory -Force -Path $BenchDir | Out-Null
    Write-Host "[HUIYU v0.1] Building Blood gateway & desktop shell..." -ForegroundColor Cyan
    Push-Location $BloodRoot
    try {
        blood build huiyu_http_slice.main -o target/bench/huiyu_http_slice.exe
        if ($LASTEXITCODE -ne 0) { throw "blood build huiyu_http_slice failed" }
        blood build huiyu_desktop_shell.main -o target/bench/huiyu_desktop_shell.exe
        if ($LASTEXITCODE -ne 0) { throw "blood build huiyu_desktop_shell failed" }
    } finally {
        Pop-Location
    }
}

# Locate WebView2Loader.dll (x64)
$LoaderDll = $env:HUIYU_WEBVIEW2_LOADER
if ([string]::IsNullOrWhiteSpace($LoaderDll) -or -not (Test-Path $LoaderDll)) {
    $candidates = @(
        (Join-Path $BenchDir "WebView2Loader.dll"),
        (Join-Path $RepoRoot "desktop-tauri\src-tauri\target\release\WebView2Loader.dll"),
        "C:\Users\Administrator\.cargo\registry\src\rsproxy.cn-e3de039b2554c837\webview2-com-sys-0.39.1\x64\WebView2Loader.dll"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $LoaderDll = $c; break }
    }
    if ([string]::IsNullOrWhiteSpace($LoaderDll)) {
        $found = Get-ChildItem -Path "$env:USERPROFILE\.cargo\registry\src" -Filter "WebView2Loader.dll" -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match "\\x64\\" } | Select-Object -First 1
        if ($found) { $LoaderDll = $found.FullName }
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
$RuntimeEpoch = "blood-v01-" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

$CatalogFlag = if ($ReadWriteCatalog) { "--live-rw" } else { "--live" }
$GatewayCmd = "`"$GatewayExe`" $Port $CatalogFlag `"$CatalogDb`" --dist `"$DistDir`" --workspace-dir `"$WorkspaceDir`" --models-dir `"$ModelsDir`" --workspace-token $WorkspaceToken --workspace-id blood-v01 --runtime-epoch $RuntimeEpoch"

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  绘遇 · HUIYU Blood v0.1 Desktop Preview (Zero Rust/Tauri)" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  URL       : http://127.0.0.1:$Port/"
Write-Host "  Catalog   : $CatalogDb ($CatalogFlag)"
Write-Host "  Workspace : $WorkspaceDir"
Write-Host "  Models    : $ModelsDir"
Write-Host "  Shell     : $ShellExe ($([Math]::Round((Get-Item $ShellExe).Length / 1KB, 1)) KiB)"
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

& $ShellExe `
    --url "http://127.0.0.1:$Port/" `
    --loader "$LoaderDll" `
    --userdata "$UserDataDir" `
    --state-dir "$StateDir" `
    --workspace-id "blood-v01" `
    --runtime-epoch "$RuntimeEpoch" `
    --workspace-token "$WorkspaceToken" `
    --tray `
    --gateway-cmd "$GatewayCmd"
