[CmdletBinding()]
param(
    [ValidateSet('Start', 'Stop', 'Status')][string]$Action = 'Status',
    [ValidateSet('gpt-sovits', 'voxcpm2')][string]$Engine = 'gpt-sovits',
    [Parameter(Mandatory = $true)][string]$AIWorkspaceRoot,
    [Parameter(Mandatory = $true)][string]$RuntimeRoot,
    [Parameter(Mandatory = $true)][string]$TtsHost
)
$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath($AIWorkspaceRoot)
$uri = [Uri]$TtsHost
if ($uri.Scheme -ne 'http' -or $uri.DnsSafeHost -notin @('127.0.0.1', 'localhost', '::1')) { throw '语音地址必须是本机 HTTP 地址。' }
function Write-Result([bool]$ok, [string]$state, [bool]$managed, [string]$message, [int]$processId = 0) {
    [pscustomobject]@{ ok = $ok; state = $state; managed = $managed; message = $message; pid = $processId } | ConvertTo-Json -Compress
}
function Test-VoiceApi {
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri ($TtsHost.TrimEnd('/') + '/docs') -TimeoutSec 2
        try {
            $health = Invoke-RestMethod -Uri ($TtsHost.TrimEnd('/') + '/health') -TimeoutSec 2
            if ($health.engine -eq 'VoxCPM2') { return $false }
        } catch {}
        return $response.StatusCode -eq 200
    } catch { return $false }
}
if ($Engine -eq 'voxcpm2') {
    Write-Result $true 'native-managed' $false 'VoxCPM2 已由原生引擎（huiyu-voxcpm2.exe）直接按需托管，无需 Python 语音服务脚本。'
    exit 0
}
if ($Action -eq 'Status') { Write-Result $true $(if (Test-VoiceApi) { 'ready' } else { 'stopped' }) $false 'GPT-SoVITS'; exit 0 }
# Keep the installed GPT startup and weight layout as the existing backup.
$legacyPath = Join-Path $workspace $(if ($Action -eq 'Start') { 'Voice\Start-Voice.ps1' } else { 'Voice\Stop-Voice.ps1' })
if ($Action -eq 'Start') { & $legacyPath -WaitSeconds 60 } else { & $legacyPath }
if (-not $?) { exit 1 }
Write-Result $true $Action $true '已执行 GPT-SoVITS 服务操作。'
exit 0
