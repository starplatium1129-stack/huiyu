<#
.SYNOPSIS
    Build the production zero-Rust Blood desktop distribution & NSIS installer for 绘遇 · HUIYU.
.DESCRIPTION
    Packages the full production layout matching `C:\Program Files\AI-CG-Studio`:
      - `Huiyu.exe` (Blood + Win32/WebView2 GUI shell, PE Subsystem WINDOWS_GUI, zero console flash)
      - `Engine\huiyu-runtime.exe` (Blood zero-Rust HTTP/SQLite/CUDA/ORT/FFmpeg gateway)
      - `WebView2Loader.dll`, `icon.ico`, `System\Icons\Huiyu.ico`
      - `Resources\dist\` (latest Vue 3 frontend with Blood dual-track bridge)
      - `Resources\assets\` & `Resources\data\` (full static assets & l10n)
      - `huiyu-app.json` (`productionMode: true` -> directly attaches to real `%APPDATA%\com.aics.studio`,
        `%LOCALAPPDATA%\com.aics.studio\EBWebView`, port 3124, real RW `catalog.sqlite`, real v9 `huiyu.sqlite3`,
        real `gateway\config.json`, real `character-art`, and real `chat-cards.sqlite`).
    Produces both:
      1. Staged production folder: `runtime\blood-desktop-stage` (ready for `scripts\switch-to-blood-main.ps1`)
      2. Standard Windows NSIS installer: `runtime\desktop-deploy-packages\HUIYU-Setup-Blood.exe`
#>
param(
    [switch]$SkipBuild,
    [switch]$SkipNsis,
    [switch]$IncludeNativeUi,
    [string]$DefaultInstallDir = "E:\HUIYU-Blood"
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BloodRoot = Join-Path $RepoRoot "blood-runtime"
$BenchDir = Join-Path $BloodRoot "target\bench"
$DistDir = Join-Path $RepoRoot "dist"
$AssetsDir = Join-Path $RepoRoot "assets"
$DataDir = Join-Path $RepoRoot "data"
$IconPath = Join-Path $RepoRoot "assets\icons\huiyu.ico"
$StageDir = Join-Path $RepoRoot "runtime\blood-desktop-stage"
$OutDir = Join-Path $RepoRoot "runtime\desktop-deploy-packages"
$OutExe = Join-Path $OutDir "HUIYU-Setup-Blood.exe"

# 1. Build Vue 3 dist & Blood binaries
if (-not $SkipBuild) {
    Write-Host "[Production Blood] Building Vue 3 dist/..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    try {
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    } finally { Pop-Location }

    New-Item -ItemType Directory -Force -Path $BenchDir | Out-Null
    Write-Host "[Production Blood] Building Blood gateway & desktop shell..." -ForegroundColor Cyan
    Push-Location $BloodRoot
    try {
        blood build --release --opt 3 --lto thin crates/huiyu-http-slice -o target/bench/huiyu_http_slice.exe
        if ($LASTEXITCODE -ne 0) { throw "blood build huiyu_http_slice failed" }
        blood build --release --lto thin crates/huiyu-desktop-shell -o target/bench/huiyu_desktop_shell.exe
        if ($LASTEXITCODE -ne 0) { throw "blood build huiyu_desktop_shell failed" }
        blood build --release --lto thin crates/huiyu-cli-bin -o target/bench/huiyu-cli.exe
        if ($LASTEXITCODE -ne 0) { throw "blood build huiyu_cli_bin failed" }
        $L2dSrcDir = Join-Path $BloodRoot "native-live2d-cpp"
        $L2dBuildDir = Join-Path $BloodRoot "target\native-live2d-build"
        if (Test-Path (Join-Path $L2dSrcDir "CMakeLists.txt")) {
            Write-Host "[Production Blood] Building native Cubism Live2D D3D11+BC7 renderer..." -ForegroundColor Cyan
            if (-not (Test-Path (Join-Path $L2dBuildDir "CMakeCache.txt"))) {
                cmake -S $L2dSrcDir -B $L2dBuildDir -A x64
                if ($LASTEXITCODE -ne 0) { throw "cmake configure native-live2d-cpp failed" }
            }
            cmake --build $L2dBuildDir --config Release
            if ($LASTEXITCODE -ne 0) { throw "cmake build native-live2d-cpp failed" }
            Copy-Item (Join-Path $L2dBuildDir "Release\huiyu-live2d-renderer.exe") (Join-Path $BenchDir "huiyu-live2d-renderer.exe") -Force
        }
    } finally { Pop-Location }
}

$GatewaySrc = Join-Path $BenchDir "huiyu_http_slice.exe"
$ShellSrc = Join-Path $BenchDir "huiyu_desktop_shell.exe"
if (-not (Test-Path $GatewaySrc) -or -not (Test-Path $ShellSrc)) {
    throw "Blood binaries missing in $BenchDir"
}

# 2. Locate WebView2Loader.dll (x64)
$LoaderDll = $env:HUIYU_WEBVIEW2_LOADER
if ([string]::IsNullOrWhiteSpace($LoaderDll) -or -not (Test-Path $LoaderDll)) {
    $candidates = @(
        (Join-Path $BenchDir "WebView2Loader.dll"),
        "C:\Program Files\AI-CG-Studio\WebView2Loader.dll"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $LoaderDll = $c; break }
    }
}
if ([string]::IsNullOrWhiteSpace($LoaderDll) -or -not (Test-Path $LoaderDll)) {
    throw "WebView2Loader.dll (x64) not found"
}

# 3. Stage full production layout (matching C:\Program Files\AI-CG-Studio)
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path `
    $StageDir, `
    (Join-Path $StageDir "Bin"), `
    (Join-Path $StageDir "Engine"), `
    (Join-Path $StageDir "Resources"), `
    (Join-Path $StageDir "System\Icons"), `
    $OutDir | Out-Null

$AppExe = Join-Path $StageDir "Huiyu.exe"
Copy-Item $ShellSrc $AppExe -Force
Copy-Item $GatewaySrc (Join-Path $StageDir "Engine\huiyu-runtime.exe") -Force
$CliSrc = Join-Path $BenchDir "huiyu-cli.exe"
if (Test-Path $CliSrc) {
    Copy-Item $CliSrc (Join-Path $StageDir "Bin\huiyu-cli.exe") -Force
    Copy-Item $CliSrc (Join-Path $StageDir "Bin\cli-anything-huiyu.exe") -Force
    Copy-Item $CliSrc (Join-Path $StageDir "Bin\huiyu-mcp.exe") -Force
}
$Live2dSrc = Join-Path $BenchDir "huiyu-live2d-renderer.exe"
if (Test-Path $Live2dSrc) {
    Copy-Item $Live2dSrc (Join-Path $StageDir "Engine\huiyu-live2d-renderer.exe") -Force
}
# Opt-in Phase D native D3D12 UI companion binary (`Engine\huiyu-ui-app.exe`); paused by default in production installer
$NativeUiOut = Join-Path $StageDir "Engine\huiyu-ui-app.exe"
$NativeUiScript = Join-Path $RepoRoot "scripts\build-blood-ui.ps1"
$NativeUiWorkspace = Join-Path $BloodRoot "ui\workspace.blood"
if ($IncludeNativeUi -and (Test-Path $NativeUiScript) -and (Test-Path $NativeUiWorkspace)) {
    Write-Host "[Production Blood] Building opt-in native D3D12 UI (huiyu-ui-app.exe)..." -ForegroundColor Cyan
    & $NativeUiScript -OutExe $NativeUiOut
    if ($LASTEXITCODE -ne 0) { throw "scripts/build-blood-ui.ps1 failed with exit $LASTEXITCODE" }
}
Copy-Item $LoaderDll (Join-Path $StageDir "WebView2Loader.dll") -Force
Copy-Item $IconPath (Join-Path $StageDir "icon.ico") -Force
Copy-Item $IconPath (Join-Path $StageDir "System\Icons\Huiyu.ico") -Force
Copy-Item $DistDir (Join-Path $StageDir "Resources\dist") -Recurse -Force

# Prefer production Program Files assets if present, else repo assets/data
$AssetsSrc = if (Test-Path "C:\Program Files\AI-CG-Studio\Resources\assets") { "C:\Program Files\AI-CG-Studio\Resources\assets" } else { $AssetsDir }
$DataSrc = if (Test-Path "C:\Program Files\AI-CG-Studio\Resources\data") { "C:\Program Files\AI-CG-Studio\Resources\data" } else { $DataDir }
if (Test-Path $AssetsSrc) {
    Copy-Item $AssetsSrc (Join-Path $StageDir "Resources\assets") -Recurse -Force
}
if (Test-Path $DataSrc) {
    Copy-Item $DataSrc (Join-Path $StageDir "Resources\data") -Recurse -Force
}

# Flip PE OptionalHeader.Subsystem from IMAGE_SUBSYSTEM_WINDOWS_CUI (3) -> IMAGE_SUBSYSTEM_WINDOWS_GUI (2)
# so neither Huiyu.exe nor huiyu-live2d-renderer.exe ever flashes a console window.
function Set-PeSubsystemGui([string]$ExePath) {
    if (-not (Test-Path $ExePath)) { return }
    $peBytes = [System.IO.File]::ReadAllBytes($ExePath)
    $peOff = [BitConverter]::ToInt32($peBytes, 0x3C)
    $optMagic = [BitConverter]::ToUInt16($peBytes, $peOff + 24)
    if ($optMagic -ne 0x20B) { throw "Expected PE32+ (x64) binary for $ExePath" }
    $subOff = $peOff + 24 + 68
    if ($peBytes[$subOff] -ne 2 -or $peBytes[$subOff + 1] -ne 0) {
        $peBytes[$subOff] = 2
        $peBytes[$subOff + 1] = 0
        [System.IO.File]::WriteAllBytes($ExePath, $peBytes)
    }
}
Set-PeSubsystemGui $AppExe
Set-PeSubsystemGui (Join-Path $StageDir "Engine\huiyu-live2d-renderer.exe")

# Write production huiyu-app.json (auto-resolves real %APPDATA%\com.aics.studio & %LOCALAPPDATA%\com.aics.studio\EBWebView)
$appConfig = [ordered]@{
    productionMode = $true
    catalogReadWrite = $true
    tray = $true
    closeToTray = $false
}
[System.IO.File]::WriteAllText(
    (Join-Path $StageDir "huiyu-app.json"),
    ($appConfig | ConvertTo-Json -Depth 4),
    (New-Object System.Text.UTF8Encoding($false))
)

$shellKB = [Math]::Round((Get-Item $AppExe).Length / 1KB, 1)
$gwKB = [Math]::Round((Get-Item (Join-Path $StageDir "Engine\huiyu-runtime.exe")).Length / 1KB, 1)
Write-Host "[Production Blood] Staged: $StageDir (Huiyu.exe ${shellKB} KiB, Engine\huiyu-runtime.exe ${gwKB} KiB)" -ForegroundColor Green

if ($SkipNsis) { exit 0 }

# 4. Locate NSIS makensis.exe & compile installer
$Makensis = (Get-Command makensis -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
if ([string]::IsNullOrWhiteSpace($Makensis)) {
    $nsisCands = @(
        (Join-Path $env:LOCALAPPDATA "tauri\NSIS\makensis.exe"),
        "C:\Program Files (x86)\NSIS\makensis.exe",
        "C:\Program Files\NSIS\makensis.exe"
    )
    foreach ($c in $nsisCands) {
        if (Test-Path $c) { $Makensis = $c; break }
    }
}
if ([string]::IsNullOrWhiteSpace($Makensis)) {
    throw "makensis.exe not found"
}

$NativeUiNsiLine = if (Test-Path (Join-Path $StageDir "Engine\huiyu-ui-app.exe")) {
    "    File `"$StageDir\Engine\huiyu-ui-app.exe`""
} else {
    "    ; native D3D12 UI optional binary not staged"
}
$Live2dNsiLine = if (Test-Path (Join-Path $StageDir "Engine\huiyu-live2d-renderer.exe")) {
    "    File `"$StageDir\Engine\huiyu-live2d-renderer.exe`""
} else {
    "    ; native Live2D D3D11+BC7 renderer binary not staged"
}

# Build Chinese strings via Unicode code points so Windows PowerShell 5.1 never mangles UTF-8 without BOM into GBK mojibake
$HuiyuZh = ([char]0x7ED8) + ([char]0x9047)
$LaunchZh = ([char]0x7ACB) + ([char]0x5373) + ([char]0x542F) + ([char]0x52A8)
$AppNameNsi = "$HuiyuZh Blood"
$ShortcutLnk = "$HuiyuZh Blood.lnk"
$FinishRunText = "$LaunchZh $HuiyuZh Blood"

$NsiPath = Join-Path $StageDir "installer.nsi"
$NsiContent = @"
Unicode True
!include "MUI2.nsh"

Name "$AppNameNsi"
OutFile "$OutExe"
InstallDir "$DefaultInstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ICON "$IconPath"
!define MUI_UNICON "$IconPath"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "`$INSTDIR\Huiyu.exe"
!define MUI_FINISHPAGE_RUN_TEXT "$FinishRunText"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "Main" SecMain
    SetOutPath "`$INSTDIR"
    File "$StageDir\Huiyu.exe"
    File "$StageDir\WebView2Loader.dll"
    File "$StageDir\icon.ico"
    IfFileExists "`$INSTDIR\huiyu-app.json" skip_cfg 0
    File "$StageDir\huiyu-app.json"
skip_cfg:
    SetOutPath "`$INSTDIR\Bin"
    File /nonfatal "$StageDir\Bin\*.*"
    SetOutPath "`$INSTDIR\Engine"
    File "$StageDir\Engine\huiyu-runtime.exe"
$Live2dNsiLine
$NativeUiNsiLine
    SetOutPath "`$INSTDIR\System\Icons"
    File "$StageDir\System\Icons\Huiyu.ico"
    SetOutPath "`$INSTDIR\Resources\dist"
    File /r "$StageDir\Resources\dist\*.*"
    SetOutPath "`$INSTDIR\Resources\assets"
    File /r "$StageDir\Resources\assets\*.*"
    SetOutPath "`$INSTDIR\Resources\data"
    File /r "$StageDir\Resources\data\*.*"

    ; Isolated Blood shortcut on current user's Desktop; never touches Rust's Program Files install or public shortcut
    SetShellVarContext current
    CreateShortCut "`$DESKTOP\$ShortcutLnk" "`$INSTDIR\Huiyu.exe" "" "`$INSTDIR\icon.ico" 0
    WriteUninstaller "`$INSTDIR\Uninstall-Blood.exe"
SectionEnd

Section "Uninstall"
    SetShellVarContext current
    Delete "`$DESKTOP\$ShortcutLnk"
    Delete "`$INSTDIR\Huiyu.exe"
    Delete "`$INSTDIR\Engine\huiyu-runtime.exe"
    Delete "`$INSTDIR\Engine\huiyu-live2d-renderer.exe"
    Delete "`$INSTDIR\Engine\huiyu-ui-app.exe"
    Delete "`$INSTDIR\huiyu-app.json"
    Delete "`$INSTDIR\Uninstall-Blood.exe"
SectionEnd
"@
[System.IO.File]::WriteAllText($NsiPath, $NsiContent, (New-Object System.Text.UTF8Encoding($true)))

Write-Host "[Production Blood] Compiling NSIS installer via $Makensis..." -ForegroundColor Cyan
& $Makensis /V2 $NsiPath
if ($LASTEXITCODE -ne 0) { throw "makensis failed with exit code $LASTEXITCODE" }

$sizeMB = [Math]::Round((Get-Item $OutExe).Length / 1MB, 2)
Write-Host "[Production Blood] Built installer: $OutExe ($sizeMB MB)" -ForegroundColor Green
