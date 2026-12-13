# Development CLI. Uses the same H.264 / AAC settings as adapter_media.video.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Model,
    [Parameter(Mandatory,ParameterSetName="Job")][string]$Job,
    [Parameter(Mandatory,ParameterSetName="Prompt")][string[]]$Reference,
    [Parameter(Mandatory,ParameterSetName="Prompt")][string]$Prompt,
    [Parameter(ParameterSetName="Prompt")][ValidateRange(0,2147483647)][int]$Seed = 11037,
    [Parameter(Mandatory)][string]$Output,
    [ValidateRange(2048,32768)][int]$MiB = 11000,
    [string]$Engine = "",
    [string]$Capture,
    [ValidateSet("auto","cuda","nvenc","cpu")][string]$Encoder = "auto",
    [string]$Ffmpeg = (Get-Command ffmpeg.exe -CommandType Application -ErrorAction Stop).Source
)
$ErrorActionPreference = "Stop"
if (!$Engine) { $Engine = Join-Path $PSScriptRoot "..\..\runtime\tmp\h3-native\huiyu-h3.exe" }
$timer = [Diagnostics.Stopwatch]::StartNew()
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
if ([IO.Path]::GetExtension($target) -ne ".mp4" -or (Test-Path -LiteralPath $target)) {
    throw "Select a new .mp4 path"
}
$parent = [IO.Path]::GetDirectoryName($target)
if (![IO.Directory]::Exists($parent)) { throw "Missing output directory" }
$session = Join-Path $parent (".huiyu-ref2va-" + [Guid]::NewGuid().ToString("N"))
$oldPath = $env:Path
if ($Capture -and (Test-Path -LiteralPath $Capture)) { throw "Select a new capture folder" }
$work = Join-Path $session "render"
New-Item -ItemType Directory -Path $session -ErrorAction Stop | Out-Null
try {
    New-Item -ItemType Directory -Path $work -ErrorAction Stop | Out-Null
    if ($PSCmdlet.ParameterSetName -eq "Prompt") {
        $images = @(foreach ($file in $Reference) { (Resolve-Path -LiteralPath $file).Path })
        $request = @{
            id = "ref2va"
            op = "generate"
            modelDir = (Resolve-Path -LiteralPath $Model).Path
            referenceImagePaths = $images
            outputPath = $target
            input = @{
                modelId = "minimax-h3-ref2va"
                prompt = $Prompt
                seed = $Seed
                width = 832
                height = 480
                fps = 24
                frames = 73
                steps = 4
                cfg = 1
                videoAttention = "sdpa"
                h3Decoder = "lightvae"
                h3VideoShift = 12
            }
        }
        $Job = Join-Path $session "job.json"
        [IO.File]::WriteAllText($Job, ($request | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    }
    if ($env:CUDA_PATH) { $env:Path = "$env:CUDA_PATH\bin;$env:Path" }
    $mode = if ($Capture) { "capture" } else { "raw" }
    $options = @("--render-mp4", (Resolve-Path -LiteralPath $Model).Path, (Resolve-Path -LiteralPath $Job).Path, $work, $MiB, (Resolve-Path -LiteralPath $Ffmpeg).Path, $mode, $Encoder)
    & $Engine @options
    if ($LASTEXITCODE) { throw "Native Ref2VA failed ($LASTEXITCODE)" }
    if (!(Test-Path -LiteralPath "$work\video.mp4")) { throw "Missing encoded video.mp4" }
    if ($Capture) {
        New-Item -ItemType Directory -Path $Capture -ErrorAction Stop | Out-Null
        foreach ($name in @("input.safetensors","output.safetensors")) {
            Copy-Item -LiteralPath (Join-Path $work $name) -Destination $Capture -ErrorAction Stop
        }
    }
    [IO.File]::Move("$work\video.mp4",$target)
    Write-Output ("output={0} elapsed_s={1:F4}" -f $target,$timer.Elapsed.TotalSeconds)
} finally {
    $env:Path = $oldPath
    foreach ($name in @("audio.pcm","frames.rgb","video.mp4","input.safetensors","output.safetensors","complete.json")) {
        $file = Join-Path $work $name
        if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
    }
    if ([IO.Directory]::Exists($work)) { [IO.Directory]::Delete($work,$false) }
    if ($PSCmdlet.ParameterSetName -eq "Prompt") { [IO.File]::Delete((Join-Path $session "job.json")) }
    [IO.Directory]::Delete($session,$false)
}
