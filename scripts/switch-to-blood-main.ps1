<#
.SYNOPSIS
    Safely switch the main installed `C:\Program Files\AI-CG-Studio` desktop app to Blood (or instantly restore Rust/Tauri).
.DESCRIPTION
    - `-Mode Switch` (default):
        1. Stops running `Huiyu.exe` / `huiyu-runtime.exe` cleanly.
        2. Creates a one-time backup of original Rust/Tauri `Huiyu.exe`, `Engine\huiyu-runtime.exe`, and `Resources\dist`
           under `<InstallDir>\_rust_backup\` (never overwrites an existing backup).
        3. Installs the staged zero-Rust Blood `Huiyu.exe`, `Engine\huiyu-runtime.exe`, `WebView2Loader.dll`, `icon.ico`,
           `huiyu-app.json`, and updated `Resources\dist` directly into `C:\Program Files\AI-CG-Studio`
           (preserving existing `Resources\assets`, `Resources\data`, `Bin`, `Extensions`, `Tools`, `System`, and all
           real user data under `%APPDATA%\com.aics.studio` & `%LOCALAPPDATA%\com.aics.studio\EBWebView`).
        4. Optionally removes the temporary isolated `%LOCALAPPDATA%\HUIYU-Blood` preview install (`-RemoveIsolated`).
        5. Optionally launches `Huiyu.exe` immediately (`-Launch`).
    - `-Mode RestoreRust`:
        Stops Blood `Huiyu.exe` and restores the original Rust/Tauri binaries from `_rust_backup\` in 1 second.
#>
param(
    [ValidateSet("Switch", "RestoreRust")]
    [string]$Mode = "Switch",
    [string]$InstallDir = "C:\Program Files\AI-CG-Studio",
    [switch]$RemoveIsolated,
    [switch]$Launch
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$StageDir = Join-Path $RepoRoot "runtime\blood-desktop-stage"
$BackupDir = Join-Path $InstallDir "_rust_backup"

function Stop-HuiyuProcesses {
    foreach ($name in @("Huiyu", "HUIYU-Blood", "huiyu-runtime", "huiyu_http_slice", "huiyu-live2d-renderer")) {
        $procs = Get-Process -Name $name -ErrorAction SilentlyContinue
        if ($procs) {
            Write-Host "[Switch] Stopping $name ($($procs.Id -join ', '))..." -ForegroundColor Yellow
            $procs | Stop-Process -Force -ErrorAction SilentlyContinue
        }
    }
    Start-Sleep -Milliseconds 600
}

if ($Mode -eq "RestoreRust") {
    if (-not (Test-Path (Join-Path $BackupDir "Huiyu.exe"))) {
        throw "No Rust backup found in $BackupDir"
    }
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin -and $InstallDir -like "$env:ProgramFiles*") {
        throw "Modifying $InstallDir requires an Administrator PowerShell terminal."
    }
    Stop-HuiyuProcesses
    Copy-Item (Join-Path $BackupDir "Huiyu.exe") (Join-Path $InstallDir "Huiyu.exe") -Force
    if (Test-Path (Join-Path $BackupDir "huiyu-runtime.exe")) {
        Copy-Item (Join-Path $BackupDir "huiyu-runtime.exe") (Join-Path $InstallDir "Engine\huiyu-runtime.exe") -Force
    }
    if (Test-Path (Join-Path $BackupDir "dist")) {
        if (Test-Path (Join-Path $InstallDir "Resources\dist")) {
            Remove-Item -Recurse -Force (Join-Path $InstallDir "Resources\dist")
        }
        Copy-Item (Join-Path $BackupDir "dist") (Join-Path $InstallDir "Resources\dist") -Recurse -Force
    }
    if (Test-Path (Join-Path $InstallDir "huiyu-app.json")) {
        Remove-Item -Force (Join-Path $InstallDir "huiyu-app.json")
    }
    Write-Host "[Switch] Restored original Rust/Tauri binaries into $InstallDir!" -ForegroundColor Green
    if ($Launch) { Start-Process -FilePath (Join-Path $InstallDir "Huiyu.exe") }
    exit 0
}

if (-not (Test-Path (Join-Path $StageDir "Huiyu.exe"))) {
    throw "Staged Blood binaries not found in $StageDir. Run scripts\build-blood-installer.ps1 first."
}
if (-not (Test-Path $InstallDir)) {
    throw "Production install directory not found: $InstallDir"
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin -and $InstallDir -like "$env:ProgramFiles*") {
    throw "Modifying $InstallDir requires an Administrator PowerShell terminal. Please re-run this script as Administrator."
}

Stop-HuiyuProcesses

# 1. One-time backup of original Rust/Tauri binaries
if (-not (Test-Path (Join-Path $BackupDir "Huiyu.exe"))) {
    Write-Host "[Switch] Backing up original Rust/Tauri binaries to $BackupDir..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
    if (Test-Path (Join-Path $InstallDir "Huiyu.exe")) {
        Copy-Item (Join-Path $InstallDir "Huiyu.exe") (Join-Path $BackupDir "Huiyu.exe") -Force
    }
    if (Test-Path (Join-Path $InstallDir "Engine\huiyu-runtime.exe")) {
        Copy-Item (Join-Path $InstallDir "Engine\huiyu-runtime.exe") (Join-Path $BackupDir "huiyu-runtime.exe") -Force
    }
    if (Test-Path (Join-Path $InstallDir "Resources\dist")) {
        Copy-Item (Join-Path $InstallDir "Resources\dist") (Join-Path $BackupDir "dist") -Recurse -Force
    }
}

# 2. Deploy zero-Rust Blood production binaries in-place (enforcing PE Subsystem = GUI on Huiyu.exe)
function Ensure-GuiSubsystem([string]$ExePath) {
    if (-not (Test-Path $ExePath)) { return }
    $peBytes = [System.IO.File]::ReadAllBytes($ExePath)
    $peOff = [BitConverter]::ToInt32($peBytes, 0x3C)
    if ([BitConverter]::ToUInt16($peBytes, $peOff + 24) -eq 0x20B) {
        $subOff = $peOff + 24 + 68
        if ($peBytes[$subOff] -ne 2 -or $peBytes[$subOff + 1] -ne 0) {
            $peBytes[$subOff] = 2
            $peBytes[$subOff + 1] = 0
            [System.IO.File]::WriteAllBytes($ExePath, $peBytes)
        }
    }
}
Ensure-GuiSubsystem (Join-Path $StageDir "Huiyu.exe")
Ensure-GuiSubsystem (Join-Path $StageDir "Engine\huiyu-live2d-renderer.exe")
Write-Host "[Switch] Deploying zero-Rust Blood binaries into $InstallDir..." -ForegroundColor Cyan
Copy-Item (Join-Path $StageDir "Huiyu.exe") (Join-Path $InstallDir "Huiyu.exe") -Force
if (Test-Path (Join-Path $StageDir "Bin")) {
    New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir "Bin") | Out-Null
    Copy-Item (Join-Path $StageDir "Bin\*") (Join-Path $InstallDir "Bin") -Force
}
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir "Engine") | Out-Null
Copy-Item (Join-Path $StageDir "Engine\huiyu-runtime.exe") (Join-Path $InstallDir "Engine\huiyu-runtime.exe") -Force
if (Test-Path (Join-Path $StageDir "Engine\huiyu-live2d-renderer.exe")) {
    Copy-Item (Join-Path $StageDir "Engine\huiyu-live2d-renderer.exe") (Join-Path $InstallDir "Engine\huiyu-live2d-renderer.exe") -Force
}
if (Test-Path (Join-Path $StageDir "Engine\huiyu-ui-app.exe")) {
    Copy-Item (Join-Path $StageDir "Engine\huiyu-ui-app.exe") (Join-Path $InstallDir "Engine\huiyu-ui-app.exe") -Force
}
Copy-Item (Join-Path $StageDir "WebView2Loader.dll") (Join-Path $InstallDir "WebView2Loader.dll") -Force
Copy-Item (Join-Path $StageDir "icon.ico") (Join-Path $InstallDir "icon.ico") -Force
Copy-Item (Join-Path $StageDir "huiyu-app.json") (Join-Path $InstallDir "huiyu-app.json") -Force
if (Test-Path (Join-Path $InstallDir "Resources\dist")) {
    Remove-Item -Recurse -Force (Join-Path $InstallDir "Resources\dist")
}
Copy-Item (Join-Path $StageDir "Resources\dist") (Join-Path $InstallDir "Resources\dist") -Recurse -Force

# 3. Optionally clean up previous isolated HUIYU-Blood preview install
if ($RemoveIsolated) {
    $isoUninst = Join-Path $env:LOCALAPPDATA "HUIYU-Blood\Uninstall.exe"
    if (Test-Path $isoUninst) {
        Write-Host "[Switch] Removing temporary isolated HUIYU-Blood preview..." -ForegroundColor Yellow
        Start-Process -FilePath $isoUninst -ArgumentList "/S" -Wait -NoNewWindow
    }
}

Write-Host "[Switch] Done! $InstallDir now runs 100% Blood (Zero Rust / Zero Tauri) directly on your production data." -ForegroundColor Green
Write-Host "[Switch] Rollback anytime with: powershell -ExecutionPolicy Bypass -File scripts\switch-to-blood-main.ps1 -Mode RestoreRust" -ForegroundColor Gray

if ($Launch) {
    Start-Process -FilePath (Join-Path $InstallDir "Huiyu.exe")
}
