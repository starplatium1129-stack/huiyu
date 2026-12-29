<#
.SYNOPSIS
    Builds upgraded stable-diffusion.cpp (Windows CUDA SM 8.9 + Vulkan dual backend)
    with SeedVR2 7B INT8 and Anima SnapRef v3 (`sepiablue-ai/stable-diffusion.cpp`, MIT)
    for the Blood runtime (`huiyu-sd-cpp-ffi`).

.NOTES
    Prerequisites on Windows 11:
      - Visual Studio 2022 BuildTools (C++ desktop workload)
      - CUDA Toolkit 12.8 (`CUDA_PATH`)
      - Vulkan SDK (`VULKAN_SDK` with `glslc.exe`) for dual-backend CUDA + Vulkan verification
      - Network access to GitHub (or local mirrors passed via -UpstreamRepo / -SnapRefRepo)
#>
[CmdletBinding()]
param(
    [string]$WorkDir = "E:\code\2\lora\sd-cpp-blood-build",
    [string]$OutputDir = "E:\code\2\lora\AI\inference\models\_runners\sd-cpp-blood-next",
    [string]$UpstreamRepo = "https://github.com/leejet/stable-diffusion.cpp.git",
    [string]$SnapRefRepo = "https://github.com/sepiablue-ai/stable-diffusion.cpp.git",
    [string]$CudaArch = "89",
    [switch]$SkipVulkan
)

$ErrorActionPreference = "Stop"

Write-Host "[sd-cpp-blood] Checking toolchain prerequisites..."
$vswhere = "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path $vswhere)) { throw "vswhere.exe not found; install VS 2022 Build Tools." }
$vsPath = & $vswhere -all -products "*" -property installationPath | Select-Object -First 1
if (-not $vsPath) { throw "Visual Studio 2022 BuildTools not found." }
$vcvars = Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"
if (-not (Test-Path $vcvars)) { throw "vcvars64.bat not found under $vsPath" }

$enableVulkan = -not $SkipVulkan
if ($enableVulkan -and (-not $env:VULKAN_SDK -or -not (Test-Path (Join-Path $env:VULKAN_SDK "Bin\glslc.exe")))) {
    throw "VULKAN_SDK with Bin\glslc.exe is required for dual CUDA + Vulkan verification (or pass -SkipVulkan for CUDA-only)."
}

New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$srcDir = Join-Path $WorkDir "src"
if (-not (Test-Path (Join-Path $srcDir ".git"))) {
    Write-Host "[sd-cpp-blood] Cloning upstream leejet/stable-diffusion.cpp (with SeedVR2)..."
    git clone --recursive $UpstreamRepo $srcDir
    if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
}

Push-Location $srcDir
try {
    git remote remove sepiablue 2>$null
    git remote add sepiablue $SnapRefRepo
    Write-Host "[sd-cpp-blood] Fetching sepiablue-ai/stable-diffusion.cpp (Anima SnapRef v3 MIT)..."
    git fetch sepiablue anima-snapref --depth=25
    if ($LASTEXITCODE -ne 0) { throw "git fetch sepiablue anima-snapref failed" }

    Write-Host "[sd-cpp-blood] Inspecting SnapRef v3 commits (sepiablue/anima-snapref):"
    git log --oneline sepiablue/anima-snapref -n 5

    $buildDir = Join-Path $WorkDir "build-dual"
    $vkFlag = if ($enableVulkan) { "-DSD_VULKAN=ON -DGGML_VULKAN=ON" } else { "-DSD_VULKAN=OFF -DGGML_VULKAN=OFF" }
    $cudaBin = if ($env:CUDA_PATH) { Join-Path $env:CUDA_PATH "bin" } else { "" }
    $pathPrefix = if ($cudaBin -and (Test-Path $cudaBin)) { "set `"PATH=$cudaBin;%PATH%`" && " } else { "" }
    $cmakeCmd = "call `"$vcvars`" && ${pathPrefix}cmake -S `"$srcDir`" -B `"$buildDir`" -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DSD_BUILD_SHARED_LIBS=ON -DSD_BUILD_SHARED_GGML_LIB=ON -DGGML_BACKEND_DL=ON -DGGML_NATIVE=OFF -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_CCACHE=OFF -DSD_OPENSSL=OFF -DSD_CUDA=ON -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=$CudaArch $vkFlag && cmake --build `"$buildDir`" --target stable-diffusion ggml-cuda ggml-cpu sd-cli --parallel"
    Write-Host "[sd-cpp-blood] Building CUDA SM$CudaArch + Vulkan=$enableVulkan..."
    cmd.exe /d /s /c $cmakeCmd
    if ($LASTEXITCODE -ne 0) { throw "CMake/Ninja build failed" }

    Get-ChildItem -Path (Join-Path $buildDir "bin") -Filter "*.dll" -ErrorAction SilentlyContinue | ForEach-Object {
        Copy-Item $_.FullName -Destination $OutputDir -Force
    }
    Get-ChildItem -Path (Join-Path $buildDir "bin") -Filter "sd-*.exe" -ErrorAction SilentlyContinue | ForEach-Object {
        Copy-Item $_.FullName -Destination $OutputDir -Force
    }
    $legacyRunner = Join-Path (Split-Path $OutputDir -Parent) "sd-cpp"
    foreach ($cudaDll in @("cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll")) {
        $dstDll = Join-Path $OutputDir $cudaDll
        $srcDll = Join-Path $legacyRunner $cudaDll
        if (-not (Test-Path $dstDll) -and (Test-Path $srcDll)) {
            Copy-Item $srcDll -Destination $dstDll -Force
        }
    }
    Write-Host "[sd-cpp-blood] Staged upgraded binaries to $OutputDir"
} finally {
    Pop-Location
}
