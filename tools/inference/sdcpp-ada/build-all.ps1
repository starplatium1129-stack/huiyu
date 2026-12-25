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

      # Build the host and plugin once. Reuse the same source and build trees.
      .\build-all.ps1 -SdRoot E:\work\sd-src -Archs "89-real" -ApplyPatches -CudaExtension
      .\build-all.ps1 -SdRoot E:\work\sd-src -Archs "89-real" -KernelsOnly -RunCheck:$false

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
    [switch]$CudaExtension,
    [bool]$DirectStorage = $true,
    [switch]$KernelsOnly,
    [int]$NvccThreads = 1,
    [switch]$UseSccache,
    [switch]$RunCheck = $true,
    [switch]$UpdateOutputs,
    [switch]$VerifyChecksums
)

$ErrorActionPreference = 'Stop'
if ($KernelsOnly) {
    $CudaExtension = $true
    if ($UpdateOutputs -or $BuildPngServer) { throw 'KernelsOnly is for incremental development builds.' }
}
if ($NvccThreads -lt 0 -or $Jobs -lt 1) { throw 'Expected non-negative NvccThreads and positive Jobs.' }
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
    if ($CudaExtension) {
        $pins = Get-Content -Raw (Join-Path $AdaDir 'cuda-ext/pins.json') | ConvertFrom-Json
        foreach ($entry in $pins.files.PSObject.Properties) {
            $dll = Join-Path $BuildDir "bin/$($entry.Name)"
            if ((Get-Sha256Lower $dll) -ne $entry.Value) { throw "Checksum mismatch: $dll" }
            Write-Host "[OK] $dll"
        }
    } else {
        Assert-Checksum (Join-Path $AdaDir 'stable-diffusion.dll') (Join-Path $AdaDir 'stable-diffusion.sha256')
        Assert-Checksum (Join-Path $AdaDir 'sd-server-png.exe') (Join-Path $AdaDir 'sd-server-png.sha256')
    }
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
    throw "SD_ROOT HEAD ($head) differs from pinned upstream commit ($PinnedCommit)."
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

# Ninja's MSVC dependency scanner needs a consistent /showIncludes prefix.
$env:VSLANG = '1033'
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

function Install-Patch([string]$Name) {
    $patch = Join-Path $AdaDir $Name
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & git -C $SdRoot apply --reverse --check $patch 2>&1 | Out-Null
    $already = ($LASTEXITCODE -eq 0)
    $ErrorActionPreference = $prev
    if ($already) { return }
    & git -C $SdRoot apply $patch
    if ($LASTEXITCODE -ne 0) { throw "Failed to apply $Name to the pinned source." }
}

if ($ApplyPatches) {
    Install-Patch 'fusion.patch'
    Install-Patch 'cuda-ext/kernels.patch'
    if ($CudaExtension) { Install-Patch 'cuda-ext/extension.patch' }
    if ($DirectStorage) {
        Install-Patch 'directstorage.patch'
        $dsHeader = Join-Path $AdaDir 'directstorage_loader.h'
        $dsDest = Join-Path $SdRoot 'src/directstorage_loader.h'
        if (!(Test-Path -LiteralPath $dsDest) -or (Get-Sha256Lower $dsHeader) -ne (Get-Sha256Lower $dsDest)) {
            Copy-Item -LiteralPath $dsHeader -Destination $dsDest -Force
        }
    }
    $header = Join-Path $AdaDir 'ada_h256.cuh'
    $dest = Join-Path $SdRoot 'src/core/cuda/ada_h256.cuh'
    if (!(Test-Path -LiteralPath $dest) -or (Get-Sha256Lower $header) -ne (Get-Sha256Lower $dest)) {
        Copy-Item -LiteralPath $header -Destination $dest -Force
    }
    if ($BuildPngServer) { Install-Patch 'png-result.patch' }
}

# Let Ninja track the PCH and source dependencies across incremental builds.
$pluginPath = Join-Path $BuildDir 'bin/huiyu-cuda-ext.dll'
$dllPath = Join-Path $BuildDir 'bin\stable-diffusion.dll'
$libPath = Join-Path $BuildDir 'sd\stable-diffusion.lib'

if ($BuildDll) {
    $extension = if ($CudaExtension) { (Join-Path $AdaDir 'cuda-ext').Replace('\', '/') } else { '' }
    $launcher = if ($UseSccache) { (Get-Command sccache -ErrorAction Stop).Source } else { '' }
    $flags = '-Xcompiler=/utf-8 -Xcudafe=--diag_suppress=177 -Xcudafe=--diag_suppress=550'
    if ($NvccThreads -ne 1) { $flags += " --threads $NvccThreads" }
    $target = if ($KernelsOnly) { 'huiyu-cuda-ext' } else { 'stable-diffusion' }
    Write-Host "[BUILD] Configuring $target (CUDA architectures=$Archs) ..."
    & cmake -S $AdaDir -B $BuildDir -G Ninja `
        -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=cl.exe -DCMAKE_CXX_COMPILER=cl.exe `
        "-DCMAKE_CXX_FLAGS=/bigobj /utf-8 /EHsc" "-DCMAKE_CUDA_FLAGS=$flags" `
        "-DSD_ROOT=$($SdRoot.Replace('\','/'))" "-DHUIYU_CUDA_EXT=$extension" `
        "-DCMAKE_CUDA_COMPILER=$Nvcc" "-DCUDAToolkit_ROOT=$CudaRoot" `
        "-DCMAKE_CUDA_COMPILER_LAUNCHER=$launcher" "-DCMAKE_CXX_COMPILER_LAUNCHER=$launcher" `
        "-DCMAKE_CUDA_ARCHITECTURES=$Archs"
    if ($LASTEXITCODE -ne 0) { throw 'CMake configure failed for stable-diffusion.dll' }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    & cmake --build $BuildDir --target $target --parallel $Jobs
    if ($LASTEXITCODE -ne 0) { throw "CMake build failed for $target" }
    Write-Host "[OK] $target build time: $($timer.Elapsed.TotalSeconds) s"
    if ($CudaExtension) {
        if (!(Test-Path -LiteralPath $pluginPath)) { throw 'The CUDA extension was not built. Check -ApplyPatches.' }
        Write-Host "[OK] $pluginPath ($((Get-Item $pluginPath).Length) bytes, sha256=$(Get-Sha256Lower $pluginPath))"
    }
    if (!$KernelsOnly) { Write-Host "[OK] $dllPath ($((Get-Item $dllPath).Length) bytes, sha256=$(Get-Sha256Lower $dllPath))" }
    if ($DirectStorage) {
        $dsDir = Join-Path $AdaDir '.dstorage-1.2.4'
        & (Join-Path $AdaDir 'fetch-dstorage.ps1') -DestDir $dsDir
        $dsPins = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $AdaDir 'directstorage-pins.json') | ConvertFrom-Json
        foreach ($entry in $dsPins.files.PSObject.Properties) {
            Copy-Item -LiteralPath (Join-Path $dsDir $entry.Name) -Destination (Join-Path $BuildDir "bin/$($entry.Name)") -Force
        }
        Write-Host "[OK] Copied verified DirectStorage $($dsPins.version) DLLs to $(Join-Path $BuildDir 'bin')"
    }
}

if ($RunCheck) {
    $checkExe = Join-Path $BuildDir 'check.exe'
    $checkArch = ($Archs -split ';')[0] -replace '-(real|virtual)$', ''
    if (-not $checkArch) { $checkArch = '89' }
    Write-Host "[CHECK] Compiling and running check.cu (sm_$checkArch) ..."
    & $Nvcc -O3 -std=c++17 --use_fast_math -Xcompiler=/utf-8 "-arch=sm_$checkArch" `
        -I (Join-Path $SdRoot 'ggml/include') `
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
    if ($BuildDll -and $CudaExtension) {
        # Keep the developer pair separate from the single-DLL desktop channel.
        $pins = [ordered]@{
            architectures = @($Archs -split ';')
            files = [ordered]@{
                'stable-diffusion.dll' = Get-Sha256Lower $dllPath
                'huiyu-cuda-ext.dll' = Get-Sha256Lower $pluginPath
            }
        } | ConvertTo-Json -Depth 3
        [IO.File]::WriteAllText((Join-Path $AdaDir 'cuda-ext/pins.json'), "$pins`n", [Text.UTF8Encoding]::new($false))
        Write-Host "[UPDATED] Extension pins only. Stage the tested pair with stage.ps1 -CudaExtension."
    } elseif ($BuildDll) {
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
