param(
    [string]$OutExe = "",
    [string]$UpstreamDir = "",
    [switch]$SkipTests
)
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutExe)) {
    $OutExe = Join-Path $repoRoot "runtime\blood-desktop-stage\Engine\huiyu-ui-app.exe"
}
if ([string]::IsNullOrWhiteSpace($UpstreamDir)) {
    if (-not [string]::IsNullOrWhiteSpace($env:BLOOD_UI_UPSTREAM)) {
        $UpstreamDir = $env:BLOOD_UI_UPSTREAM
    } else {
        $UpstreamDir = Join-Path $repoRoot "runtime\tmp\b0-lab\upstream"
    }
}
if (-not (Test-Path (Join-Path $UpstreamDir "workspace.blood"))) {
    throw "Blood 0.0.25 pkg/ui checkout not found at $UpstreamDir (override via -UpstreamDir or env:BLOOD_UI_UPSTREAM)"
}
Copy-Item -Recurse -Force (Join-Path $repoRoot "blood-runtime\ui\crates\huiyu-ui-media-ffi") (Join-Path $UpstreamDir "pkg\")
Copy-Item -Recurse -Force (Join-Path $repoRoot "blood-runtime\ui\crates\huiyu-ui-kit") (Join-Path $UpstreamDir "pkg\")
Copy-Item -Recurse -Force (Join-Path $repoRoot "blood-runtime\ui\crates\huiyu-ui-app") (Join-Path $UpstreamDir "pkg\")
Push-Location $UpstreamDir
try {
    blood check pkg/huiyu-ui-media-ffi pkg/huiyu-ui-kit pkg/huiyu-ui-app
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    blood lint pkg/huiyu-ui-media-ffi pkg/huiyu-ui-kit pkg/huiyu-ui-app
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if (-not $SkipTests) {
        blood test -k huiyu_ui
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    $outDir = Split-Path -Parent $OutExe
    if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    blood build huiyu_ui_app.main -o $OutExe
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
