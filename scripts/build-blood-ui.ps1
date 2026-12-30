param(
    [string]$OutExe = "",
    [switch]$SkipTests,
    [switch]$Dev
)
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutExe)) {
    $OutExe = Join-Path $repoRoot "runtime\blood-desktop-stage\Engine\huiyu-ui-app.exe"
} elseif (-not [System.IO.Path]::IsPathRooted($OutExe)) {
    $OutExe = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $OutExe))
}
$uiWorkspace = Join-Path $repoRoot "blood-runtime\ui"
if (-not (Test-Path (Join-Path $uiWorkspace "workspace.blood"))) {
    throw "Blood UI workspace not found at $uiWorkspace\workspace.blood"
}
if (-not (Test-Path (Join-Path $uiWorkspace "package.lock"))) {
    throw "Blood UI lockfile not found at $uiWorkspace\package.lock (run 'blood pkg lock' in blood-runtime/ui)"
}

Push-Location $uiWorkspace
try {
    blood check --frozen
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    blood lint --frozen
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if (-not $SkipTests) {
        blood test --frozen
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    $outDir = Split-Path -Parent $OutExe
    if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    if ($Dev) {
        blood build --frozen --dev huiyu_ui_app.main -o $OutExe
    } else {
        blood build --frozen --release --lto thin huiyu_ui_app.main -o $OutExe
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    # Flip PE Subsystem CUI (3) -> GUI (2) so double-click / IPC launch shows no black console window
    $peBytes = [System.IO.File]::ReadAllBytes($OutExe)
    $peOff = [BitConverter]::ToInt32($peBytes, 0x3C)
    if ([BitConverter]::ToUInt16($peBytes, $peOff + 24) -eq 0x20B) {
        $subOff = $peOff + 24 + 68
        $peBytes[$subOff] = 2
        $peBytes[$subOff + 1] = 0
        [System.IO.File]::WriteAllBytes($OutExe, $peBytes)
    }
    Write-Output ("BUILT_NATIVE_UI=" + $OutExe + " BYTES=" + (Get-Item $OutExe).Length)
} finally {
    Pop-Location
}
