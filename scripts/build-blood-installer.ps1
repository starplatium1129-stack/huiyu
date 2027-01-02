<#
.SYNOPSIS
    Build the production zero-Rust Blood desktop distribution & modern WPF installer for 绘遇 · HUIYU.
.DESCRIPTION
    Packages the full production layout matching `C:\Program Files\HUIYU`:
      - `Huiyu.exe` (Blood + Win32/WebView2 GUI shell, PE Subsystem WINDOWS_GUI, zero console flash)
      - `Engine\huiyu-runtime.exe` (Blood zero-Rust HTTP/SQLite/CUDA/ORT/FFmpeg gateway)
      - `Engine\huiyu-live2d-renderer.exe` (native C++/D3D11+BC7 Live2D renderer)
      - `Bin\huiyu-cli.exe`, `Bin\cli-anything-huiyu.exe`, `Bin\huiyu-mcp.exe`
      - `WebView2Loader.dll`, `icon.ico`, `System\Icons\Huiyu.ico`
      - `Resources\dist\` (latest Vue 3 frontend with Blood desktop shell bridge)
      - `Resources\assets\` & `Resources\data\` (strictly sourced from repository assets/data by default)
      - `huiyu-app.json` (`productionMode: true`, `version` synced with package.json)
    Produces:
      1. Staged production folder: `runtime\blood-desktop-stage`
      2. Production Windows installer wrapped in the modern WPF setup & uninstall UI:
         `runtime\desktop-deploy-packages\HUIYU_<version>_x64-setup.exe` (or custom `-OutFile`)
#>
param(
    [switch]$SkipBuild,
    [switch]$SkipNsis,
    [switch]$ClassicNsisOnly,
    [switch]$IncludeNativeUi,
    [switch]$IncludeCharacterReferences,
    [string]$DefaultInstallDir = '$PROGRAMFILES64\HUIYU',
    [string]$OutFile = "",
    [string]$AssetsSource = "",
    [string]$DataSource = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BloodRoot = Join-Path $RepoRoot "blood-runtime"
$BenchDir = Join-Path $BloodRoot "target\bench"
$DistDir = Join-Path $RepoRoot "dist"
$AssetsDir = if (-not [string]::IsNullOrWhiteSpace($AssetsSource)) { $AssetsSource } else { Join-Path $RepoRoot "assets" }
$DataDir = if (-not [string]::IsNullOrWhiteSpace($DataSource)) { $DataSource } else { Join-Path $RepoRoot "data" }
$IconPath = Join-Path $RepoRoot "assets\icons\huiyu.ico"
$StageDir = Join-Path $RepoRoot "runtime\blood-desktop-stage"
$OutDir = Join-Path $RepoRoot "runtime\desktop-deploy-packages"
$PkgJson = Get-Content (Join-Path $RepoRoot "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$PkgJson.version
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    throw "package.json version must be semver x.y.z (got '$Version')"
}
$RawNsisExe = Join-Path $StageDir "HUIYU_${Version}_x64-nsis-payload.exe"
$FinalOutExe = if (-not [string]::IsNullOrWhiteSpace($OutFile)) {
    $OutFile
} else {
    Join-Path $OutDir "HUIYU_${Version}_x64-setup.exe"
}

# 1. Build Vue 3 dist & Blood binaries
if (-not $SkipBuild) {
    Write-Host "[Production Blood] Building Vue 3 dist/..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    try {
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    } finally { Pop-Location }

    New-Item -ItemType Directory -Force -Path $BenchDir | Out-Null
    Write-Host "[Production Blood] Building Blood gateway, desktop shell & CLI..." -ForegroundColor Cyan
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
        "C:\Program Files\HUIYU\WebView2Loader.dll",
        "C:\Program Files\AI-CG-Studio\WebView2Loader.dll"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $LoaderDll = $c; break }
    }
}
if ([string]::IsNullOrWhiteSpace($LoaderDll) -or -not (Test-Path $LoaderDll)) {
    throw "WebView2Loader.dll (x64) not found (set HUIYU_WEBVIEW2_LOADER or place in blood-runtime\target\bench)"
}

# 3. Stage clean production layout strictly from repository build outputs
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
if (-not (Test-Path $DistDir)) { throw "dist/ missing; run npm run build first" }
Copy-Item $DistDir (Join-Path $StageDir "Resources\dist") -Recurse -Force
if (Test-Path $AssetsDir) {
    $StageAssetsDir = Join-Path $StageDir "Resources\assets"
    New-Item -ItemType Directory -Force -Path $StageAssetsDir | Out-Null
    Get-ChildItem -Path $AssetsDir -Force | ForEach-Object {
        if (-not $IncludeCharacterReferences -and $_.PSIsContainer -and $_.Name -ieq "character-references") {
            return
        }
        Copy-Item $_.FullName (Join-Path $StageAssetsDir $_.Name) -Recurse -Force
    }
}
$NodeExe = Join-Path $RepoRoot "node_modules\node-win-x64\bin\node.exe"
if (-not (Test-Path $NodeExe)) { $NodeExe = "node" }

if (Test-Path $DataDir) {
    $StageDataDir = Join-Path $StageDir "Resources\data"
    New-Item -ItemType Directory -Force -Path $StageDataDir | Out-Null
    Get-ChildItem -Path $DataDir -Force | ForEach-Object {
        # Loose data/catalog shards are compiled into seed.sqlite & catalog-initial.sqlite below
        if ($_.PSIsContainer -and $_.Name -ieq "catalog") {
            return
        }
        Copy-Item $_.FullName (Join-Path $StageDataDir $_.Name) -Recurse -Force
    }
}
# Generate validated SQLite catalog seed & initial DB so fresh Windows machines boot with full catalog immediately
$CatalogDbScript = Join-Path $RepoRoot "scripts\maintenance\build-blood-catalog-db.ts"
if (Test-Path $CatalogDbScript) {
    Write-Host "[Production Blood] Building initial SQLite catalog & seed databases..." -ForegroundColor Cyan
    & $NodeExe $CatalogDbScript "--out-dir=$(Join-Path $StageDir 'Resources\data\catalog')"
    if ($LASTEXITCODE -ne 0) { throw "build-blood-catalog-db.ts failed (exit $LASTEXITCODE)" }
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
    version = $Version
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

$StageBytes = (Get-ChildItem -Path $StageDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
$EstimatedKB = [Math]::Max(1024, [int][Math]::Ceiling($StageBytes / 1KB))

$shellKB = [Math]::Round((Get-Item $AppExe).Length / 1KB, 1)
$gwKB = [Math]::Round((Get-Item (Join-Path $StageDir "Engine\huiyu-runtime.exe")).Length / 1KB, 1)
Write-Host "[Production Blood] Staged v${Version}: $StageDir (Huiyu.exe ${shellKB} KiB, Engine\huiyu-runtime.exe ${gwKB} KiB, est ${EstimatedKB} KiB)" -ForegroundColor Green

if ($SkipNsis) { exit 0 }

# 4. Build modern WPF uninstaller helper (`HuiyuUninstaller.exe`) to embed into NSIS
$NodeExe = Join-Path $RepoRoot "node_modules\node-win-x64\bin\node.exe"
if (-not (Test-Path $NodeExe)) { $NodeExe = "node" }
$ModernScript = Join-Path $RepoRoot "scripts\maintenance\build-modern-installer.ts"
$ModernGenDir = Join-Path $RepoRoot "runtime\installer-modern-generated"
$ModernUninstallerExe = Join-Path $ModernGenDir "HuiyuUninstaller.exe"

if (-not $ClassicNsisOnly) {
    Write-Host "[Production Blood] Building modern WPF uninstaller helper..." -ForegroundColor Cyan
    & $NodeExe $ModernScript --uninstall
    if ($LASTEXITCODE -ne 0) { throw "build-modern-installer.ts --uninstall failed (exit $LASTEXITCODE)" }
    if (-not (Test-Path $ModernUninstallerExe)) { throw "HuiyuUninstaller.exe not produced at $ModernUninstallerExe" }
}

# 5. Locate NSIS makensis.exe & compile NSIS production payload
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
$ModernUninstBlock = if (-not $ClassicNsisOnly) {
@"
    IfSilent un_silent_start
    InitPluginsDir
    SetOutPath "`$PLUGINSDIR"
    File "$ModernUninstallerExe"
    ClearErrors
    CopyFiles /SILENT "`$EXEPATH" "`$PLUGINSDIR\UninstallCore.exe"
    IfErrors 0 +3
      SetErrorLevel 1603
      Quit
    HideWindow
    ClearErrors
    ExecWait '"`$PLUGINSDIR\HuiyuUninstaller.exe" "--core=`$PLUGINSDIR\UninstallCore.exe" /D=`$INSTDIR' `$0
    IfErrors 0 +3
      SetErrorLevel 1603
      Quit
    SetErrorLevel `$0
    Quit
  un_silent_start:
"@
} else {
    "    ; classic NSIS uninstaller mode"
}

# Build Chinese strings via Unicode code points so Windows PowerShell 5.1 never mangles UTF-8
$HuiyuZh = ([char]0x7ED8) + ([char]0x9047)
$LaunchZh = ([char]0x7ACB) + ([char]0x5373) + ([char]0x542F) + ([char]0x52A8)
$AppDisplayName = "$HuiyuZh $([char]0x00B7) HUIYU"
$ShortcutName = "$HuiyuZh HUIYU"
$LegacyBloodShortcut = "$HuiyuZh Blood.lnk"
$FinishRunText = "$LaunchZh $ShortcutName"
$NsisOutTarget = if ($ClassicNsisOnly) { $FinalOutExe } else { $RawNsisExe }

$NsiPath = Join-Path $StageDir "installer.nsi"
$NsiContent = @"
Unicode True
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

!define PRODUCT_NAME "AI-CG-Studio"
!define DISPLAY_NAME "$AppDisplayName"
!define PUBLISHER "$ShortcutName"
!define VERSION "$Version"
!define ESTIMATEDSIZE "$EstimatedKB"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio"
!define WEBVIEW2_CLIENT "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "`${DISPLAY_NAME}"
OutFile "$NsisOutTarget"
InstallDir "$DefaultInstallDir"
InstallDirRegKey HKLM "`${UNINSTKEY}" "InstallLocation"
RequestExecutionLevel admin
SetCompressor /SOLID lzma

VIProductVersion "${Version}.0"
VIAddVersionKey /LANG=2052 "ProductName" "`${DISPLAY_NAME}"
VIAddVersionKey /LANG=2052 "CompanyName" "`${PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileDescription" "`${DISPLAY_NAME} Setup"
VIAddVersionKey /LANG=2052 "FileVersion" "${Version}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${Version}"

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

Var NoShortcuts
Var LaunchAfter
Var IsUpdate
Var DeleteUserData

Function .onInit
    SetRegView 64
    StrCpy `$NoShortcuts "0"
    StrCpy `$LaunchAfter "0"
    StrCpy `$IsUpdate "0"

    `${GetParameters} `$R0
    ClearErrors
    `${GetOptions} `$R0 "/NS" `$R1
    `${IfNot} `${Errors}
        StrCpy `$NoShortcuts "1"
    `${EndIf}
    ClearErrors
    `${GetOptions} `$R0 "/R" `$R1
    `${IfNot} `${Errors}
        StrCpy `$LaunchAfter "1"
    `${EndIf}
    ClearErrors
    `${GetOptions} `$R0 "/UPDATE" `$R1
    `${IfNot} `${Errors}
        StrCpy `$IsUpdate "1"
    `${EndIf}
    ClearErrors
FunctionEnd

Function CheckAppNotLocked
    `${If} `${FileExists} "`$INSTDIR\Huiyu.exe"
        ClearErrors
        FileOpen `$R2 "`$INSTDIR\Huiyu.exe" a
        `${If} `${Errors}
            SetErrorLevel 1603
            `${If} `${Silent}
                Quit
            `${Else}
                Abort "Huiyu.exe is currently running. Please quit from the system tray and retry."
            `${EndIf}
        `${EndIf}
        FileClose `$R2
    `${EndIf}
    `${If} `${FileExists} "`$INSTDIR\Engine\huiyu-runtime.exe"
        ClearErrors
        FileOpen `$R2 "`$INSTDIR\Engine\huiyu-runtime.exe" a
        `${If} `${Errors}
            SetErrorLevel 1603
            `${If} `${Silent}
                Quit
            `${Else}
                Abort "huiyu-runtime.exe is currently running. Please quit from the system tray and retry."
            `${EndIf}
        `${EndIf}
        FileClose `$R2
    `${EndIf}
FunctionEnd

Function EnsureWebView2
    ; Check 64-bit / 32-bit HKLM and HKCU WebView2 Evergreen Runtime registry keys
    ReadRegStr `$0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\`${WEBVIEW2_CLIENT}" "pv"
    `${If} `$0 != ""
    `${AndIf} `$0 != "0.0.0.0"
        Return
    `${EndIf}
    ReadRegStr `$0 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\`${WEBVIEW2_CLIENT}" "pv"
    `${If} `$0 != ""
    `${AndIf} `$0 != "0.0.0.0"
        Return
    `${EndIf}
    ReadRegStr `$0 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\`${WEBVIEW2_CLIENT}" "pv"
    `${If} `$0 != ""
    `${AndIf} `$0 != "0.0.0.0"
        Return
    `${EndIf}

    InitPluginsDir
    nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing -Uri ''https://go.microsoft.com/fwlink/p/?LinkId=2124703'' -OutFile ''`$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe'' -TimeoutSec 60; exit 0 } catch { exit 1 }"'
    Pop `$1
    Pop `$2
    `${If} `$1 != 0
    `${OrIfNot} `${FileExists} "`$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe"
        `${If} `${Silent}
            SetErrorLevel 17001
            Quit
        `${Else}
            Abort "Failed to download WebView2 Runtime bootstrapper."
        `${EndIf}
    `${EndIf}
    ExecWait '"`$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install' `$1
    `${If} `$1 != 0
        `${If} `${Silent}
            SetErrorLevel 17001
            Quit
        `${Else}
            Abort "WebView2 Runtime installation failed (code `$1)."
        `${EndIf}
    `${EndIf}
FunctionEnd

Section "Main" SecMain
    SetRegView 64
    Call CheckAppNotLocked
    Call EnsureWebView2

    SetOutPath "`$INSTDIR"
    File "$StageDir\Huiyu.exe"
    File "$StageDir\WebView2Loader.dll"
    File "$StageDir\icon.ico"
    ; Always refresh huiyu-app.json version metadata while preserving user overrides if needed
    File "$StageDir\huiyu-app.json"

    SetOutPath "`$INSTDIR\Bin"
    File /nonfatal "$StageDir\Bin\*.*"

    SetOutPath "`$INSTDIR\Engine"
    File "$StageDir\Engine\huiyu-runtime.exe"
$Live2dNsiLine
$NativeUiNsiLine

    SetOutPath "`$INSTDIR\System\Icons"
    File "$StageDir\System\Icons\Huiyu.ico"

    ; Clean stale hashed frontend assets before writing current dist/
    RMDir /r "`$INSTDIR\Resources\dist\_app"
    SetOutPath "`$INSTDIR\Resources\dist"
    File /r "$StageDir\Resources\dist\*.*"

    SetOutPath "`$INSTDIR\Resources\assets"
    File /r "$StageDir\Resources\assets\*.*"

    SetOutPath "`$INSTDIR\Resources\data"
    File /r "$StageDir\Resources\data\*.*"

    WriteUninstaller "`$INSTDIR\uninstall.exe"

    ; Write standard Windows Add/Remove Programs uninstall registration
    WriteRegStr HKLM "`${UNINSTKEY}" "DisplayName" "`${DISPLAY_NAME}"
    WriteRegStr HKLM "`${UNINSTKEY}" "DisplayVersion" "`${VERSION}"
    WriteRegStr HKLM "`${UNINSTKEY}" "Publisher" "`${PUBLISHER}"
    WriteRegStr HKLM "`${UNINSTKEY}" "InstallLocation" "`$INSTDIR"
    WriteRegStr HKLM "`${UNINSTKEY}" "DisplayIcon" "`$INSTDIR\System\Icons\Huiyu.ico"
    WriteRegStr HKLM "`${UNINSTKEY}" "UninstallString" '"`$INSTDIR\uninstall.exe"'
    WriteRegStr HKLM "`${UNINSTKEY}" "QuietUninstallString" '"`$INSTDIR\uninstall.exe" /S'
    WriteRegDWORD HKLM "`${UNINSTKEY}" "EstimatedSize" `${ESTIMATEDSIZE}
    WriteRegDWORD HKLM "`${UNINSTKEY}" "NoModify" 1
    WriteRegDWORD HKLM "`${UNINSTKEY}" "NoRepair" 1

    `${If} `$NoShortcuts != "1"
        SetShellVarContext all
        CreateShortCut "`$DESKTOP\$ShortcutName.lnk" "`$INSTDIR\Huiyu.exe" "" "`$INSTDIR\System\Icons\Huiyu.ico" 0
        CreateDirectory "`$SMPROGRAMS\$ShortcutName"
        CreateShortCut "`$SMPROGRAMS\$ShortcutName\$ShortcutName.lnk" "`$INSTDIR\Huiyu.exe" "" "`$INSTDIR\System\Icons\Huiyu.ico" 0
        CreateShortCut "`$SMPROGRAMS\$ShortcutName\Uninstall.lnk" "`$INSTDIR\uninstall.exe" "" "`$INSTDIR\System\Icons\Huiyu.ico" 0
        ; Remove legacy isolated Blood desktop shortcut if present on current user's desktop
        SetShellVarContext current
        Delete "`$DESKTOP\$LegacyBloodShortcut"
    `${EndIf}

    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'

    `${If} `$LaunchAfter == "1"
        Exec '"`$INSTDIR\Huiyu.exe"'
    `${EndIf}
SectionEnd

Function un.onInit
    SetRegView 64
    StrCpy `$DeleteUserData "0"
    `${GetParameters} `$R0
    ClearErrors
    `${GetOptions} `$R0 "/HUIYU_DELETE_DATA" `$R1
    `${IfNot} `${Errors}
        StrCpy `$DeleteUserData "1"
    `${EndIf}
    ClearErrors
$ModernUninstBlock
FunctionEnd

Section "Uninstall"
    SetRegView 64

    ; Refuse uninstall while Huiyu.exe or huiyu-runtime.exe is running
    `${If} `${FileExists} "`$INSTDIR\Huiyu.exe"
        ClearErrors
        FileOpen `$R2 "`$INSTDIR\Huiyu.exe" a
        `${If} `${Errors}
            SetErrorLevel 1603
            Quit
        `${EndIf}
        FileClose `$R2
    `${EndIf}
    `${If} `${FileExists} "`$INSTDIR\Engine\huiyu-runtime.exe"
        ClearErrors
        FileOpen `$R2 "`$INSTDIR\Engine\huiyu-runtime.exe" a
        `${If} `${Errors}
            SetErrorLevel 1603
            Quit
        `${EndIf}
        FileClose `$R2
    `${EndIf}

    SetShellVarContext all
    Delete "`$DESKTOP\$ShortcutName.lnk"
    Delete "`$DESKTOP\AI-CG-Studio.lnk"
    RMDir /r "`$SMPROGRAMS\$ShortcutName"
    Delete "`$SMPROGRAMS\AI-CG-Studio.lnk"
    SetShellVarContext current
    Delete "`$DESKTOP\$ShortcutName.lnk"
    Delete "`$DESKTOP\$LegacyBloodShortcut"

    Delete "`$INSTDIR\Huiyu.exe"
    Delete "`$INSTDIR\WebView2Loader.dll"
    Delete "`$INSTDIR\icon.ico"
    Delete "`$INSTDIR\huiyu-app.json"
    Delete "`$INSTDIR\uninstall.exe"
    Delete "`$INSTDIR\Uninstall-Blood.exe"
    RMDir /r "`$INSTDIR\Bin"
    RMDir /r "`$INSTDIR\Engine"
    RMDir /r "`$INSTDIR\Resources"
    RMDir /r "`$INSTDIR\System"
    RMDir "`$INSTDIR"

    DeleteRegKey HKLM "`${UNINSTKEY}"
    DeleteRegKey HKCU "`${UNINSTKEY}"

    `${If} `$DeleteUserData == "1"
        SetShellVarContext current
        RMDir /r "`$APPDATA\com.aics.studio"
        RMDir /r "`$LOCALAPPDATA\com.aics.studio"
    `${EndIf}

    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd
"@
[System.IO.File]::WriteAllText($NsiPath, $NsiContent, (New-Object System.Text.UTF8Encoding($true)))

Write-Host "[Production Blood] Compiling NSIS payload via $Makensis..." -ForegroundColor Cyan
& $Makensis /V2 $NsiPath
if ($LASTEXITCODE -ne 0) { throw "makensis failed with exit code $LASTEXITCODE" }

if ($ClassicNsisOnly) {
    $sizeMB = [Math]::Round((Get-Item $FinalOutExe).Length / 1MB, 2)
    Write-Host "[Production Blood] Built classic NSIS installer: $FinalOutExe ($sizeMB MB)" -ForegroundColor Green
    exit 0
}

# 6. Wrap NSIS payload inside the modern WPF installer shell (`AyakiInstaller`)
Write-Host "[Production Blood] Wrapping payload in modern WPF installer UI..." -ForegroundColor Cyan
& $NodeExe $ModernScript --payload="$RawNsisExe" --nsis="$NsiPath" --output="$FinalOutExe"
if ($LASTEXITCODE -ne 0) { throw "build-modern-installer.ts wrapper failed (exit $LASTEXITCODE)" }

$sizeMB = [Math]::Round((Get-Item $FinalOutExe).Length / 1MB, 2)
Write-Host "[Production Blood] Built modern Blood installer: $FinalOutExe ($sizeMB MB)" -ForegroundColor Green
