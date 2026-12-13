# Developer comparison. Capture both pipelines, including startup and MP4
# publication, with the same monotonic timer. Do not flush OS file caches.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Python,
    [Parameter(Mandatory)][string]$Job,
    [Parameter(Mandatory)][string]$Directory,
    [ValidateRange(2048,32768)][int]$MiB = 11000,
    [switch]$NativeFirst
)
$ErrorActionPreference = "Stop"
$Python = (Resolve-Path -LiteralPath $Python).Path
$Job = (Resolve-Path -LiteralPath $Job).Path
$model = (Get-Content -LiteralPath $Job -Raw -Encoding UTF8 | ConvertFrom-Json).modelDir
$parentShell = (Get-Process -Id $PID).Path
$folder = (New-Item -ItemType Directory -Path $Directory -ErrorAction Stop).FullName
$order = if ($NativeFirst) { "native","adapter" } else { "adapter","native" }
foreach ($name in $order) {
    $target = Join-Path $folder "$name.mp4"
    $capture = Join-Path $folder $name
    $log = Join-Path $folder "$name.log"
    if ($name -eq "adapter") {
        $program = $Python
        $options = @("-I","-B","-u","-X","utf8","$PSScriptRoot/ref2va.py",$Job,$target,"--baseline","--capture",$capture)
    } else {
        $program = $parentShell
        $options = @("-NoProfile","-NonInteractive","-File","$PSScriptRoot/render.ps1",
                     "-Model",$model,"-Job",$Job,"-Output",$target,"-MiB",$MiB,"-Capture",$capture)
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    & $program @options *> $log
    $timer.Stop()
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $target)) { throw "Generation failed. See $log" }
    [pscustomobject]@{
        backend = $name
        elapsedSeconds = $timer.Elapsed.TotalSeconds
        sha256 = (Get-FileHash -LiteralPath $target).Hash
    } | ConvertTo-Json -Compress | Tee-Object -FilePath "$folder/times.jsonl" -Append
}
& $Python -I -B "$PSScriptRoot/compare.py" "$folder/adapter" "$folder/native" |
    Tee-Object -FilePath "$folder/metrics.txt"
if ($LASTEXITCODE) { throw "Capture comparison failed" }
