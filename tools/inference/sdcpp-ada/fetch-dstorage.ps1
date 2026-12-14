param(
    [string]$DestDir = (Join-Path $PSScriptRoot '.dstorage-1.2.4')
)

$ErrorActionPreference = 'Stop'
$pinsPath = Join-Path $PSScriptRoot 'directstorage-pins.json'
$pins = Get-Content -Raw -Encoding UTF8 -LiteralPath $pinsPath | ConvertFrom-Json
$version = $pins.version

function Get-Sha256Lower([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Test-VerifiedDir([string]$Dir) {
    foreach ($entry in $pins.files.PSObject.Properties) {
        $p = Join-Path $Dir $entry.Name
        if (-not (Test-Path -LiteralPath $p)) { return $false }
        if ((Get-Sha256Lower $p) -ne $entry.Value.ToLowerInvariant()) { return $false }
    }
    return $true
}

if (Test-VerifiedDir $DestDir) {
    Write-Host "[OK] DirectStorage $version verified in $DestDir"
    exit 0
}

New-Item -ItemType Directory -Force -Path $DestDir | Out-Null

# Reuse locally cached PoC NuGet extract if already present and verified.
$pocBin = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))) "poc/directstorage-loader/.deps/dstorage-$version/native/bin/x64"
if (Test-VerifiedDir $pocBin) {
    foreach ($entry in $pins.files.PSObject.Properties) {
        Copy-Item -LiteralPath (Join-Path $pocBin $entry.Name) -Destination (Join-Path $DestDir $entry.Name) -Force
    }
} else {
    $nupkg = Join-Path $DestDir "microsoft.direct3d.directstorage.$version.nupkg"
    $extractDir = Join-Path $DestDir '_extract'
    $url = "https://api.nuget.org/v3-flatcontainer/microsoft.direct3d.directstorage/$version/microsoft.direct3d.directstorage.$version.nupkg"
    Write-Host "Downloading DirectStorage $version from $url ..."
    Invoke-WebRequest -Uri $url -OutFile $nupkg -UseBasicParsing
    if (Test-Path -LiteralPath $extractDir) { Remove-Item -Recurse -Force -LiteralPath $extractDir }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($nupkg, $extractDir)
    foreach ($entry in $pins.files.PSObject.Properties) {
        Copy-Item -LiteralPath (Join-Path $extractDir "native/bin/x64/$($entry.Name)") -Destination (Join-Path $DestDir $entry.Name) -Force
    }
    Remove-Item -Recurse -Force -LiteralPath $extractDir
    Remove-Item -Force -LiteralPath $nupkg
}

if (-not (Test-VerifiedDir $DestDir)) {
    throw "DirectStorage $version SHA-256 verification failed in $DestDir"
}
Write-Host "[OK] DirectStorage $version ready and SHA-256 verified in $DestDir"
