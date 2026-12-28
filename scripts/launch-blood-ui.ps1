param(
    [ValidateSet("studio","monitor","quickgen","resources","catalog","gallery","chat","video","settings","all")]
    [string]$Window = "studio",
    [int]$Port = 3124
)
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $repoRoot "runtime\blood-desktop-stage\Engine\huiyu-ui-app.exe"
if (-not (Test-Path $exe)) {
    throw "Native UI binary not found at $exe. Run scripts/build-blood-ui.ps1 first."
}
Start-Process -FilePath $exe -ArgumentList "--port","$Port","--window",$Window
