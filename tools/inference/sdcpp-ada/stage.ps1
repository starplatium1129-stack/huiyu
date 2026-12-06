param(
    [Parameter(Mandatory)][string]$ModelsRoot,
    [Parameter(Mandatory)][string]$RuntimeRoot,
    [Parameter(Mandatory)][string]$Library
)
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot '../managed-sdcpp-runtime.windows-x64.json') | ConvertFrom-Json
$cuda = $manifest.variants | Where-Object runtimeId -eq 'sdcpp-master-1199-6f3aac6-cuda12'
if (!$cuda -or $cuda.variant -ne 'cuda12') { throw 'Unexpected sd.cpp release' }
$pin = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'stable-diffusion.sha256')).Trim()
$source = Join-Path (Resolve-Path -LiteralPath $ModelsRoot).Path $manifest.directory
$root = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$cache = Join-Path $root 'cache'
$target = Join-Path $cache 'sd-cpp-sm89-v1'
if (Test-Path -LiteralPath $target) { throw "Destination already exists. Nothing changed. $target" }
foreach ($path in @($root, $cache, $source)) {
    $item = Get-Item -LiteralPath $path
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected directory or link. $path"
    }
}

# Check the package before writing. The runtime independently pins the same files.
$files = foreach ($entry in $cuda.serverFiles.PSObject.Properties) {
    $name = $entry.Name
    if ($name -ne [IO.Path]::GetFileName($name)) { throw "Invalid file name. $name" }
    $path = Join-Path $source $name
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $entry.Value) {
        throw "Stock runtime checksum mismatch. $name"
    }
    if ($name -eq 'stable-diffusion.dll') { $path = (Resolve-Path -LiteralPath $Library).Path }
    $expected = if ($name -eq 'stable-diffusion.dll') { $pin } else { $entry.Value }
    [pscustomobject]@{ Name = $name; Source = $path; Sha256 = $expected }
}
if ((Get-FileHash -LiteralPath $Library -Algorithm SHA256).Hash -ne $pin) {
    throw 'The candidate library does not match the tested build.'
}
New-Item -ItemType Directory -Path $target | Out-Null
foreach ($file in ($files | Sort-Object { $_.Name -eq 'sd-server.exe' })) {
    $dest = Join-Path $target $file.Name
    [IO.File]::Copy($file.Source, $dest, $false)
    if ((Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash -ne $file.Sha256) {
        throw "Staged file checksum mismatch. $dest"
    }
}
Write-Output "Verified $($files.Count) files in $target"
