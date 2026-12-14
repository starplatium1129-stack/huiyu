param(
    [string]$JsonInclude = "",
    [string]$Cuda = $env:CUDA_PATH,
    [string]$Output = "",
    [ValidateSet("80","86","89","90","120")][string]$Arch = "89"
)
$ErrorActionPreference = "Stop"
$packLocalVariant = !$Output
if (!$Output) { $Output = Join-Path $PSScriptRoot "..\..\runtime\tmp\voxcpm-native" }
if (!$JsonInclude) {
    foreach ($candidate in @(
        (Join-Path $PSScriptRoot "..\..\runtime\cache\nlohmann"),
        (Join-Path $PSScriptRoot "..\..\runtime\tmp\ada-opt-1212\sd-src\thirdparty")
    )) {
        if (Test-Path -LiteralPath "$candidate\json.hpp") {
            $JsonInclude = $candidate
            break
        }
    }
    if (!$JsonInclude) {
        throw "Pass -JsonInclude pointing to directory containing json.hpp (nlohmann/json)"
    }
}
if (!$Cuda) {
    $Cuda = "C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.8"
}
$JsonInclude = (Resolve-Path -LiteralPath $JsonInclude).Path
if (!(Test-Path -LiteralPath "$JsonInclude\json.hpp")) { throw "Expected json.hpp (nlohmann/json) in $JsonInclude" }
if (!(Test-Path -LiteralPath "$Cuda\bin\nvcc.exe")) { throw "nvcc.exe not found in $Cuda\bin" }

if (!(Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw "Visual Studio 2022 C++ Build Tools not found" }
    $setup = Join-Path $vs "Common7\Tools\VsDevCmd.bat"
    & cmd.exe /d /c "`"$setup`" -no_logo -arch=x64 -host_arch=x64 && set" | ForEach-Object {
        if ($_ -match "^([^=]+)=(.*)$") { [Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process") }
    }
}

[void][IO.Directory]::CreateDirectory($Output)
Push-Location -LiteralPath $Output
try {
    & cl.exe /nologo /utf-8 /EHsc /O2 /MT /std:c++17 /DNDEBUG "/I$JsonInclude" "/I$PSScriptRoot" /c "$PSScriptRoot\main.cpp"
    if ($LASTEXITCODE) { throw "Host compilation failed" }

    & "$Cuda\bin\nvcc.exe" -std=c++17 "-arch=sm_$Arch" -O3 -diag-suppress=108 `
        -Xcompiler="/utf-8,/EHsc,/MT" --cudart static `
        "-I$JsonInclude" "-I$PSScriptRoot" `
        "$PSScriptRoot\engine.cu" main.obj `
        -lcublas -lbcrypt -lonecore `
        -o huiyu-voxcpm2.exe
    if ($LASTEXITCODE) { throw "CUDA compilation failed" }

    $binary = (Resolve-Path huiyu-voxcpm2.exe).Path
    # The default project build also makes the matching local repair payload.
    # Keep explicit -Output builds standalone; this does not publish anything.
    if ($packLocalVariant) {
        $pack = Join-Path $PSScriptRoot "..\..\scripts\lib\desktop-native-distribution.ts"
        $node = Join-Path $PSScriptRoot "..\..\node_modules\node-win-x64\bin\node.exe"
        if (!(Test-Path -LiteralPath $node)) {
            $n = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
            if ($n) { $node = $n.Source } else { $node = "" }
        }
        if ($node) {
            & $node --experimental-strip-types $pack voxcpm2 $binary "sm$Arch" | Out-Host
            if ($LASTEXITCODE) { throw "VoxCPM2 repair package generation failed" }
        } else {
            Write-Warning "Node.js unavailable: generated only the local VoxCPM2 executable, not a repair package."
        }
    }
    Write-Output $binary
} finally {
    Pop-Location
}
