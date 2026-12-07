<#
.SYNOPSIS
    Reproducible build and verification script for the HUIYU sdcpp-ada CUDA overlay
    (stable-diffusion.dll + optional sd-server-png.exe + check.cu + SHA-256 pinning).

.DESCRIPTION
    Builds against pinned upstream leejet/stable-diffusion.cpp commit:
      6f3aac65c75655a78a07201433b9410a669f3040 (master-1199-6f3aac6)

    Examples:
      # Verify bundled binaries against their .sha256 pins
      .\build-all.ps1 -VerifyChecksums

      # Fast single-arch SM89 test build + check.cu
      .\build-all.ps1 -SdRoot E:\work\sd-src -Archs "89-real" -RunCheck

      # Full multi-arch release build + PNG server + update repo pins
      .\build-all.ps1 -SdRoot E:\work\sd-src -ApplyPatches -BuildPngServer -RunCheck -UpdateOutputs
#>
param(
    [string]$SdRoot = '',
    [string]$BuildDir = '',
    [string]$CudaRoot = '',
    [string]$Archs = '80-real;86-real;89-real;120',
    [int]$Jobs = 2,
    [switch]$ApplyPatches,
    [bool]$BuildDll = $true,
    [switch]$BuildPngServer,
    [bool]$RunCheck = $true,
    [switch]$UpdateOutputs,
    [switch]$VerifyChecksums
)

$ErrorActionPreference = 'Stop'
$PinnedCommit = '6f3aac65c75655a78a07201433b9410a669f3040'
$AdaDir = $PSScriptRoot

function Get-Sha256Lower([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-Checksum([string]$FilePath, [string]$PinPath) {
    if (-not (Test-Path -LiteralPath $FilePath)) { throw "Missing binary: $FilePath" }
    if (-not (Test-Path -LiteralPath $PinPath)) { throw "Missing pin: $PinPath" }
    $expected = (Get-Content -Raw -LiteralPath $PinPath).Trim().ToLowerInvariant()
    $actual = Get-Sha256Lower $FilePath
    if ($actual -ne $expected) {
        throw "SHA-256 mismatch for $(Split-Path -Leaf $FilePath): actual=$actual expected=$expected"
    }
    Write-Host "[OK] $(Split-Path -Leaf $FilePath) SHA-256 verified ($actual)"
}

if ($VerifyChecksums) {
    Assert-Checksum (Join-Path $AdaDir 'stable-diffusion.dll') (Join-Path $AdaDir 'stable-diffusion.sha256')
    Assert-Checksum (Join-Path $AdaDir 'sd-server-png.exe') (Join-Path $AdaDir 'sd-server-png.sha256')
    exit 0
}

if (-not $SdRoot) {
    throw "Pass -SdRoot <path to leejet/stable-diffusion.cpp checkout at $PinnedCommit> (or -VerifyChecksums)."
}
$SdRoot = (Resolve-Path -LiteralPath $SdRoot).Path
if (-not $BuildDir) {
    $BuildDir = Join-Path (Split-Path -Parent $SdRoot) 'build-sdcpp-ada'
}

# Verify upstream commit ancestry
$head = (& git -C $SdRoot rev-parse HEAD 2>&1).Trim()
if ($LASTEXITCODE -ne 0) { throw "Failed to query git HEAD in $SdRoot" }
if ($head -ne $PinnedCommit) {
    Write-Warning "SD_ROOT HEAD ($head) differs from pinned upstream commit ($PinnedCommit)."
}

# Resolve CUDA toolkit
if (-not $CudaRoot) {
    if ($env:CUDA_PATH -and (Test-Path -LiteralPath (Join-Path $env:CUDA_PATH 'bin\nvcc.exe'))) {
        $CudaRoot = $env:CUDA_PATH
    } else {
        $nvccCmd = Get-Command nvcc.exe -ErrorAction SilentlyContinue
        if ($nvccCmd) {
            $CudaRoot = Split-Path -Parent (Split-Path -Parent $nvccCmd.Source)
        }
    }
}
if (-not $CudaRoot -or -not (Test-Path -LiteralPath (Join-Path $CudaRoot 'bin\nvcc.exe'))) {
    throw "CUDA 12.x toolkit not found. Pass -CudaRoot <path containing bin\nvcc.exe> or set CUDA_PATH."
}
$CudaRoot = (Resolve-Path -LiteralPath $CudaRoot).Path
$Nvcc = Join-Path $CudaRoot 'bin\nvcc.exe'
$env:CUDA_PATH = $CudaRoot
$env:CUDAToolkit_ROOT = $CudaRoot
$env:PATH = "$(Join-Path $CudaRoot 'bin');$env:PATH"

# Import MSVC x64 environment if cl.exe is not on PATH
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path -LiteralPath $vswhere)) { throw 'Visual Studio 2022 MSVC x64 toolchain not found.' }
    $vsPath = (& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath).Trim()
    $vcvars = Join-Path $vsPath 'VC\Auxiliary\Build\vcvars64.bat'
    if (-not (Test-Path -LiteralPath $vcvars)) { throw "Missing $vcvars" }
    Write-Host "Loading MSVC x64 environment from $vcvars ..."
    $envLines = cmd /c "`"$vcvars`" >nul && set"
    if ($LASTEXITCODE -ne 0) { throw 'vcvars64.bat failed.' }
    foreach ($line in $envLines) {
        $idx = $line.IndexOf('=')
        if ($idx -gt 0) {
            [Environment]::SetEnvironmentVariable($line.Substring(0, $idx), $line.Substring($idx + 1), 'Process')
        }
    }
}

foreach ($tool in @('cmake', 'ninja', 'cl', 'nvcc')) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "Required build tool not found on PATH: $tool"
    }
}

# Optionally apply patches and copy ada_h256.cuh
if ($ApplyPatches) {
    $fusionPatch = Join-Path $AdaDir 'fusion.patch'
    & git -C $SdRoot apply --reverse --check $fusionPatch 2>$null
    if ($LASTEXITCODE -eq 0) {
        Write-Host '[INFO] fusion.patch already applied in SD_ROOT.'
    } else {
        Write-Host '[INFO] Applying fusion.patch ...'
        & git -C $SdRoot apply $fusionPatch
        if ($LASTEXITCODE -ne 0) { throw 'Failed to apply fusion.patch' }
    }
    Copy-Item -LiteralPath (Join-Path $AdaDir 'ada_h256.cuh') -Destination (Join-Path $SdRoot 'src\core\cuda\ada_h256.cuh') -Force

    if ($BuildPngServer) {
        $pngPatch = Join-Path $AdaDir 'png-result.patch'
        & git -C $SdRoot apply --reverse --check $pngPatch 2>$null
        if ($LASTEXITCODE -eq 0) {
            Write-Host '[INFO] png-result.patch already applied in SD_ROOT.'
        } else {
            Write-Host '[INFO] Applying png-result.patch ...'
            & git -C $SdRoot apply $pngPatch
            if ($LASTEXITCODE -ne 0) { throw 'Failed to apply png-result.patch' }
        }
    }
}

# Clear stale PCH files before building
if (Test-Path -LiteralPath $BuildDir) {
    Get-ChildItem -Path $BuildDir -Recurse -Include 'cmake_pch.cxx.pch', 'cmake_pch.cxx.obj' -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

$dllPath = Join-Path $BuildDir 'bin\stable-diffusion.dll'
$libPath = Join-Path $BuildDir 'sd\stable-diffusion.lib'

if ($BuildDll) {
    Write-Host "[BUILD] Configuring stable-diffusion.dll (CMAKE_CUDA_ARCHITECTURES=$Archs) ..."
    & cmake -S $AdaDir -B $BuildDir -G Ninja `
        -DCMAKE_BUILD_TYPE=Release `
        "-DSD_ROOT=$SdRoot" `
        "-DCMAKE_CUDA_COMPILER=$Nvcc" `
        "-DCUDAToolkit_ROOT=$CudaRoot" `
        "-DCMAKE_CUDA_ARCHITECTURES=$Archs"
    if ($LASTEXITCODE -ne 0) { throw 'CMake configure failed for stable-diffusion.dll' }

    Write-Host "[BUILD] Building stable-diffusion.dll (jobs=$Jobs) ..."
    & cmake --build $BuildDir --target stable-diffusion --parallel $Jobs
    if ($LASTEXITCODE -ne 0) { throw 'CMake build failed for stable-diffusion.dll' }

    $dllSha = Get-Sha256Lower $dllPath
    Write-Host "[OK] Built $dllPath ($((Get-Item $dllPath).Length) bytes, sha256=$dllSha)"
}

if ($RunCheck) {
    $checkExe = Join-Path $BuildDir 'check.exe'
    $checkArch = ($Archs -split ';')[0] -replace '-real$', ''
    if (-not $checkArch) { $checkArch = '89' }
    Write-Host "[CHECK] Compiling and running check.cu (sm_$checkArch) ..."
    & $Nvcc -O3 -std=c++17 "-arch=sm_$checkArch" `
        -DSD_CUDA_VENDOR_CUDA=1 `
        -I $AdaDir `
        -I (Join-Path $SdRoot 'src') `
        -I (Join-Path $SdRoot 'src\core\cuda') `
        (Join-Path $AdaDir 'check.cu') `
        -o $checkExe
    if ($LASTEXITCODE -ne 0) { throw 'Failed to compile check.cu' }
    & $checkExe
    if ($LASTEXITCODE -ne 0) { throw 'check.cu verification failed' }
}

$pngExePath = ''
if ($BuildPngServer) {
    if (-not (Test-Path -LiteralPath $libPath)) {
        throw "Missing import library $libPath. Build with -BuildDll:`$true first."
    }
    $pngBuildDir = "$BuildDir-png"
    Write-Host '[BUILD] Configuring and building sd-server-png.exe ...'
    & cmake -S (Join-Path $AdaDir 'png-server') -B $pngBuildDir -G Ninja `
        -DCMAKE_BUILD_TYPE=Release `
        "-DSD_ROOT=$SdRoot" `
        "-DSD_IMPORT_LIBRARY=$libPath"
    if ($LASTEXITCODE -ne 0) { throw 'CMake configure failed for png-server' }

    & cmake --build $pngBuildDir --target sd-server rcas-test --parallel $Jobs
    if ($LASTEXITCODE -ne 0) { throw 'CMake build failed for png-server' }

    & ctest --test-dir $pngBuildDir --output-on-failure
    if ($LASTEXITCODE -ne 0) { throw 'rcas-test failed' }

    $pngExePath = Join-Path $pngBuildDir 'server\sd-server.exe'
    if (-not (Test-Path -LiteralPath $pngExePath)) {
        $pngExePath = (Get-ChildItem -Path $pngBuildDir -Recurse -Filter 'sd-server.exe' | Select-Object -First 1).FullName
    }
    Write-Host "[OK] Built $pngExePath (sha256=$(Get-Sha256Lower $pngExePath))"
}

if ($UpdateOutputs) {
    if ($BuildDll) {
        $destDll = Join-Path $AdaDir 'stable-diffusion.dll'
        Copy-Item -LiteralPath $dllPath -Destination $destDll -Force
        $sha = Get-Sha256Lower $destDll
        [IO.File]::WriteAllText((Join-Path $AdaDir 'stable-diffusion.sha256'), "$sha`n", [Text.UTF8Encoding]::new($false))
        Write-Host "[UPDATED] stable-diffusion.dll + stable-diffusion.sha256 ($sha)"
    }
    if ($BuildPngServer -and $pngExePath) {
        $destPng = Join-Path $AdaDir 'sd-server-png.exe'
        Copy-Item -LiteralPath $pngExePath -Destination $destPng -Force
        $sha = Get-Sha256Lower $destPng
        [IO.File]::WriteAllText((Join-Path $AdaDir 'sd-server-png.sha256'), "$sha`n", [Text.UTF8Encoding]::new($false))
        Write-Host "[UPDATED] sd-server-png.exe + sd-server-png.sha256 ($sha)"
    }
}
