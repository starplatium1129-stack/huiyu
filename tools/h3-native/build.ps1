param(
    [Parameter(Mandatory)][string]$JsonInclude,
    [string]$Cuda = $env:CUDA_PATH,
    [string]$Output = "",
    [ValidateSet("80","86","89","90","120")][string]$Arch = "89"
)
$ErrorActionPreference = "Stop"
if (!$Output) { $Output = Join-Path $PSScriptRoot "..\..\runtime\tmp\h3-native" }
$JsonInclude = (Resolve-Path -LiteralPath $JsonInclude).Path
if (!(Test-Path -LiteralPath "$JsonInclude\json.hpp")) { throw "Expected json.hpp (nlohmann/json)" }
if (!(Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw "Run from x64 Native Tools Command Prompt for VS 2022" }
    $setup = Join-Path $vs "Common7\Tools\VsDevCmd.bat"
    & cmd.exe /d /c "`"$setup`" -no_logo -arch=x64 -host_arch=x64 && set" | ForEach-Object {
        if ($_ -match "^([^=]+)=(.*)$") { [Environment]::SetEnvironmentVariable($matches[1],$matches[2],"Process") }
    }
}
[void][IO.Directory]::CreateDirectory($Output)
Push-Location -LiteralPath $Output
try {
    & cl.exe /nologo /utf-8 /EHsc /O2 /MT /std:c++17 /DNDEBUG "/I$JsonInclude" /c "$PSScriptRoot\main.cpp"
    if ($LASTEXITCODE) { throw "Host compilation failed" }
    & "$Cuda\bin\nvcc.exe" -std=c++17 "-arch=sm_$Arch" -O3 -diag-suppress=108 -Xcompiler="/utf-8,/EHsc" --cudart static "-I$PSScriptRoot\thirdparty" "$PSScriptRoot\engine.cu" main.obj -lcublas -lcublasLt -lonecore -lbcrypt -lpsapi -licu -lnormaliz -lole32 -lwindowscodecs -o huiyu-h3.exe
    if ($LASTEXITCODE) { throw "CUDA compilation failed" }
    Write-Output (Resolve-Path huiyu-h3.exe).Path
} finally {
    Pop-Location
}
