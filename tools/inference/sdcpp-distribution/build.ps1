[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$SdRoot,
    [Parameter(Mandatory = $true)][string]$CudaRoot,
    [ValidateSet('80','86','89','120')][string[]]$Architectures = @('80','86','89','120'),
    [ValidateRange(1,32)][int]$Jobs = 4
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$source = (Resolve-Path -LiteralPath $SdRoot).Path
$cuda = (Resolve-Path -LiteralPath $CudaRoot).Path
$expected = '6f3aac65c75655a78a07201433b9410a669f3040'
$actual = & git -C $source rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $actual -ne $expected) { throw "Expected a prepared sd.cpp checkout at $expected" }
$version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release version' }
$nvcc = Join-Path $cuda 'bin/nvcc.exe'
$cudaVersion = & $nvcc --version
if ($LASTEXITCODE -ne 0 -or -not ($cudaVersion -match 'release 12\.8,')) {
    throw 'This distribution targets CUDA Toolkit 12.8'
}
$helpText = & $nvcc --help
if ($LASTEXITCODE -ne 0 -or -not ($helpText -match '--compress-mode')) {
    throw 'This CUDA toolkit does not support --compress-mode=size'
}
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) { throw 'Start in the MSVC x64 Developer PowerShell' }
$env:CUDA_PATH = $cuda
$env:PATH = "$(Join-Path $cuda 'bin');$env:PATH"
$cmakeSource = Join-Path $repo 'tools/inference/sdcpp-ada'

foreach ($arch in ($Architectures | Select-Object -Unique)) {
    $build = Join-Path $repo "runtime/build/sdcpp-distribution/$version/sm$arch"
    & cmake -S $cmakeSource -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release `
        "-DSD_ROOT=$source" "-DCMAKE_CUDA_ARCHITECTURES=$arch-real" `
        "-DCMAKE_CUDA_COMPILER=$nvcc" "-DCUDAToolkit_ROOT=$cuda" `
        '-DCMAKE_CXX_FLAGS=/bigobj /utf-8 /EHsc' `
        '-DCMAKE_CUDA_FLAGS=--compress-mode=size -Xcompiler=/utf-8 -Xcudafe=--diag_suppress=177 -Xcudafe=--diag_suppress=550'
    if ($LASTEXITCODE -ne 0) { throw "CMake configure failed for sm$arch" }
    & cmake --build $build --target stable-diffusion --parallel $Jobs
    if ($LASTEXITCODE -ne 0) { throw "CUDA build failed for sm$arch" }
    $built = Join-Path $build 'bin/stable-diffusion.dll'
    & node (Join-Path $repo 'scripts/lib/desktop-sdcpp-distribution.ts') $built "sm$arch"
    if ($LASTEXITCODE -ne 0) { throw "Accelerator packaging failed for sm$arch" }
}
