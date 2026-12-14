param(
    [string]$Output = ""
)
$ErrorActionPreference = "Stop"
$packLocalVariant = !$Output
if (!$Output) { $Output = Join-Path $PSScriptRoot "..\..\runtime\tmp\gsv-native" }

$cargo = Join-Path $env:USERPROFILE ".cargo\bin\cargo.exe"
if (!(Test-Path -LiteralPath $cargo)) {
    $cmd = Get-Command cargo.exe -ErrorAction SilentlyContinue
    if ($cmd) { $cargo = $cmd.Source } else { throw "cargo.exe not found" }
}

Push-Location -LiteralPath $PSScriptRoot
try {
    & $cargo build --release
    if ($LASTEXITCODE) { throw "huiyu-gsv cargo build failed" }
    [void][IO.Directory]::CreateDirectory($Output)
    $src = Join-Path $PSScriptRoot "target\release\huiyu-gsv.exe"
    $dst = Join-Path $Output "huiyu-gsv.exe"
    Copy-Item -LiteralPath $src -Destination $dst -Force
    $binary = (Resolve-Path -LiteralPath $dst).Path
    if ($packLocalVariant) {
        $pack = Join-Path $PSScriptRoot "..\..\scripts\lib\desktop-native-distribution.ts"
        $node = Join-Path $PSScriptRoot "..\..\node_modules\node-win-x64\bin\node.exe"
        if (!(Test-Path -LiteralPath $node)) {
            $n = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
            if ($n) { $node = $n.Source } else { $node = "" }
        }
        if ($node) {
            & $node --experimental-strip-types $pack gsv-native $binary x64 | Out-Host
            if ($LASTEXITCODE) { throw "gsv-native repair package generation failed" }
        } else {
            Write-Warning "Node.js unavailable: generated only the local huiyu-gsv.exe, not a distribution archive."
        }
    }
    Write-Output $binary
} finally {
    Pop-Location
}
