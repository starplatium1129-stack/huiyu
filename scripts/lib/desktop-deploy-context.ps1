# 部署参数、用户目录、日志与终端输出。
# 由 deploy-desktop-quick.ps1 在入口作用域内加载。

function Write-DeploymentLog([string]$Message) {
  try { Add-Content -LiteralPath $deploymentLogPath -Value $Message -Encoding UTF8 } catch { }
}
function Fail-DesktopDeployment([string]$Message, [int]$ExitCode = 1, [string[]]$Hints = @(), [switch]$AlreadyLogged) {
  if (-not $AlreadyLogged) { Write-DeploymentLog "[desktop:failed] $Message" }
  if ($DeferRestart) {
    Write-Host "[desktop:failed] $Message" -ForegroundColor Red
  } else {
    $details = @($Message) + @($Hints) + @("日志位置：$root\runtime\desktop-deploy-last.log")
    if (Get-Command Write-DesktopSummary -ErrorAction SilentlyContinue) {
      Write-DesktopSummary -Kind 'error' -Title '桌面部署未完成' -Details $details
    } else {
      Write-Host "[desktop:failed] $Message" -ForegroundColor Red
    }
    Publish-DeploymentLog
  }
  exit $ExitCode
}
function Resolve-DesktopProfileDirectory([string]$Path, [string]$Name) {
  if ($Path -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)' -or $Path -match '["\x00-\x1f]') {
    throw "无法确认发起部署的用户目录：$Name"
  }
  $full = [IO.Path]::GetFullPath($Path).TrimEnd([char[]]@('\','/'))
  if ($full -match '^[A-Za-z]:$') { throw "$Name 不能是驱动器根目录。" }
  return $full
}

if ($DeferRestart -and (-not $OriginalAppData -or -not $OriginalLocalAppData)) {
  throw '提权过程未携带发起部署的 APPDATA 和 LOCALAPPDATA。请重新运行 deploy-desktop.bat。'
}
$profileAppData = Resolve-DesktopProfileDirectory $(if ($OriginalAppData) { $OriginalAppData } else { $env:APPDATA }) 'APPDATA'
$profileLocalAppData = Resolve-DesktopProfileDirectory $(if ($OriginalLocalAppData) { $OriginalLocalAppData } else { $env:LOCALAPPDATA }) 'LOCALAPPDATA'
$profileDesktop = if ($OriginalDesktop) { Resolve-DesktopProfileDirectory $OriginalDesktop 'Desktop' }
  elseif (-not $DeferRestart -and ($desktop = [Environment]::GetFolderPath('Desktop'))) { Resolve-DesktopProfileDirectory $desktop 'Desktop' }
$profilePrograms = if ($OriginalPrograms) { Resolve-DesktopProfileDirectory $OriginalPrograms 'Programs' }
  elseif (-not $DeferRestart -and ($programs = [Environment]::GetFolderPath('Programs'))) { Resolve-DesktopProfileDirectory $programs 'Programs' }

function Resolve-DesktopInstallDirectory([string]$Path) {
  $expanded = [Environment]::ExpandEnvironmentVariables($Path.Trim().Trim('"'))
  if (-not $expanded) { throw '安装目录不能为空。' }
  if ($expanded -match '^[A-Za-z]:$') { throw '安装目录不能是驱动器根目录，请指定子目录。' }
  if (-not [IO.Path]::IsPathRooted($expanded)) { $expanded = Join-Path $root $expanded }
  $full = [IO.Path]::GetFullPath($expanded).TrimEnd([char[]]@('\','/'))
  # 去掉尾部分隔符，避免 UAC 子进程参数中的 \ 转义收尾引号。
  if ($full -match '^[A-Za-z]:$') { throw '安装目录不能是驱动器根目录，请指定子目录。' }
  return $full
}
$installRegistered = $false
if (-not $InstallDir) {
  $locations = @('HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio') |
    ForEach-Object { (Get-ItemProperty -LiteralPath $_ -ErrorAction SilentlyContinue).InstallLocation } |
    Where-Object { $_ -and $_.Trim() } |
    ForEach-Object {
      try { Resolve-DesktopInstallDirectory $_ }
      catch { Write-Host "[desktop:auto] 忽略无效的安装登记：$_" -ForegroundColor Yellow }
    } | Sort-Object -Unique
  if (@($locations).Count -gt 1) { throw "发现多个安装目录：$(($locations | ForEach-Object { "`n  $_" }) -join '')`n请用 -InstallDir 指定要修复的安装。" }
  $installRegistered = @($locations).Count -gt 0
  $InstallDir = if ($locations) { @($locations)[0] } else { 'C:\Program Files\HUIYU' }
}
$installDir = Resolve-DesktopInstallDirectory $InstallDir
function Get-DesktopHostPath([string]$Directory) {
  $modern = Join-Path $Directory 'Huiyu.exe'
  $old = Join-Path $Directory 'ai-cg-studio-desktop.exe'
  if (-not [IO.File]::Exists($modern) -and [IO.File]::Exists($old)) { return $old }
  return $modern
}
function Get-DesktopResourcesPath([string]$Directory) {
  if ([IO.Path]::GetFileName((Get-DesktopHostPath $Directory)) -eq 'Huiyu.exe') { return (Join-Path $Directory 'Resources') }
  return (Join-Path $Directory 'gateway')
}
$gatewayDir = Get-DesktopResourcesPath $installDir
$configRoot = Join-Path $profileAppData 'com.aics.studio'
. (Join-Path $root 'scripts\lib\desktop-deploy-guard.ps1')
. (Join-Path $root 'scripts\lib\desktop-deploy-ui.ps1')
$script:DesktopStageNames = @{
  'data preparation' = '准备数据与配置'
  'source identity' = '计算源码指纹'
  'Rust runtime (desktop-local)' = '编译 Rust 网关（快速档）'
  'Rust runtime (release)' = '编译 Rust 网关（发行档）'
  'web build and precompression' = '构建前端与预压缩'
  'desktop UI' = '构建桌面端界面'
  'resource cleanup tool' = '准备资源清理工具'
  'installer assets' = '准备安装器素材'
  'resource staging' = '暂存静态资源'
  'remote scene recipes' = '准备远程场景配方'
  'frontend artifact identity' = '校验前端产物指纹'
  'Tauri native build and bundle' = '编译桌面宿主程序'
  'build binding' = '生成构建绑定回执'
  'cached frontend verification' = '校验前端复用缓存'
  'data precompression' = '刷新数据预压缩'
  'upgrade source verification' = '核对升级包构建来源'
  'upgrade retained file selection' = '筛选可复用已安装文件'
  'installed upgrade prerequisites' = '预检目标目录升级条件'
  'local upgrade NSIS bundle' = '封装本机增量升级包'
  'upgrade NSIS compression' = '压缩升级安装包'
  'upgrade payload binding' = '绑定升级包校验清单'
}

function Format-DesktopStageName {
  param([string]$Name)
  $trimmed = $Name.Trim()
  if ($script:DesktopStageNames.ContainsKey($trimmed)) { return $script:DesktopStageNames[$trimmed] }
  return $trimmed
}

function Write-DesktopRule {
  param([ConsoleColor]$Color = 'DarkGray')
  Write-Host '------------------------------------------------------------' -ForegroundColor $Color
}

function Write-DesktopBanner {
  param(
    [string]$Version,
    [string]$GitInfo,
    [string]$BranchWarning,
    [string]$InstallDir,
    [string]$InstallState,
    [string]$RunningState
  )
  $versionLine = if ($GitInfo) { "v$Version  ($GitInfo)" } else { "v$Version" }
  if ($script:UiState -and $script:UiState.AnsiEnabled) {
    $rows = @(
      @{ Label = '工作区版本'; Value = $versionLine }
    )
    if ($BranchWarning) {
      $rows += @{ Label = '分支提醒'; Value = $BranchWarning; ValueColor = @(251, 191, 36) }
    }
    $rows += @(
      @{ Label = '安装目录'; Value = $InstallDir },
      @{ Label = '当前状态'; Value = "$InstallState  |  $RunningState"; ValueColor = @(148, 163, 184) }
    )
    Set-DesktopUiHeaderMeta -Rows $rows -Badge 'AUTO DEPLOY'
    Play-DesktopUiIntro
    return
  }
  Write-Host ''
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host '  绘遇 HUIYU · 桌面端自动部署' -ForegroundColor Cyan
  Write-Host '============================================================' -ForegroundColor Cyan
  Write-Host '  · 工作区版本  ' -NoNewline -ForegroundColor DarkGray; Write-Host $versionLine -ForegroundColor White
  if ($BranchWarning) {
    Write-Host '  ! 分支提醒    ' -NoNewline -ForegroundColor Yellow; Write-Host $BranchWarning -ForegroundColor Yellow
  }
  Write-Host '  · 安装目录    ' -NoNewline -ForegroundColor DarkGray; Write-Host $InstallDir -ForegroundColor White
  Write-Host '  · 当前状态    ' -NoNewline -ForegroundColor DarkGray; Write-Host "$InstallState  |  $RunningState" -ForegroundColor Gray
  Write-Host '  · 日志位置    ' -NoNewline -ForegroundColor DarkGray; Write-Host 'runtime\desktop-deploy-last.log / desktop-deploy-build.log' -ForegroundColor DarkGray
  Write-DesktopRule
}

function Write-DesktopDecision {
  param([string]$Mode, [string]$Reason)
  if ($script:UiState -and $script:UiState.AnsiEnabled) {
    $rows = @($script:UiState.HeaderMeta | Where-Object { $_.Label -ne '部署方案' })
    $rows += @{ Label = '部署方案'; Value = $Mode; ValueColor = @(232, 121, 249) }
    $badge = if ($Mode -match '直写') { 'DIRECT SYNC' } elseif ($Mode -match '升级|安装') { 'INSTALLER' } elseif ($Mode -match '资源') { 'STATIC SYNC' } else { 'AUTO DEPLOY' }
    Set-DesktopUiHeaderMeta -Rows $rows -Badge $badge
    if ($Reason) { Push-DesktopUiFeed "判定：$Reason" }
    Render-DesktopMissionBoard -Force
    return
  }
  Write-Host '  ▸ 部署方案    ' -NoNewline -ForegroundColor Cyan; Write-Host $Mode -ForegroundColor White
  if ($Reason) {
    Write-Host '  · 判定依据    ' -NoNewline -ForegroundColor DarkGray; Write-Host $Reason -ForegroundColor Gray
  }
  Write-DesktopRule
}

function Write-DesktopRelayLine {
  param([string]$Line)
  if (-not $Line) { return }
  $useAnsi = ($script:UiState -and $script:UiState.AnsiEnabled)
  if ($Line -match '^\[([1-6])/6\]\s*(.+)$') {
    $stepNum = [int]$Matches[1]
    $stepMsg = $Matches[2]
    if ($useAnsi) {
      Set-DesktopLiveStep -Current $stepNum -Total 6 -Title $stepMsg
      Set-DesktopLiveStage ''
      Push-DesktopUiFeed "▸ [$stepNum/6] $stepMsg"
      Render-DesktopMissionBoard -Force
    } else {
      Write-Host "[$($Matches[1])] $($Matches[2])" -ForegroundColor Cyan
    }
    return
  }
  if ($Line -match '^\[desktop:stage\]\s*(.+?)\s*(?:\.\.\.)?$') {
    $label = Format-DesktopStageName $Matches[1]
    if ($useAnsi) {
      Set-DesktopLiveStage $label
      Render-DesktopMissionBoard -Force
    } else {
      Write-Host "    ▸ $label ..." -ForegroundColor DarkCyan
    }
    return
  }
  if ($Line -match '^\[desktop:timing\]\s*(.+?):\s*([0-9.]+s)$') {
    $label = Format-DesktopStageName $Matches[1]
    $dur = $Matches[2]
    if ($useAnsi) {
      Add-DesktopLiveTiming -Label $label -DurationText $dur
      Push-DesktopUiFeed "✓ $label（$dur）"
      Render-DesktopMissionBoard -Force
    } else {
      $color = if ($label -eq '部署总耗时') { 'Green' } else { 'DarkGray' }
      Write-Host "    ✓ $label（$dur）" -ForegroundColor $color
    }
    return
  }
  if ($Line -match '^\[desktop:(direct|catalog|ok)\]\s*(.+)$') {
    if ($useAnsi) {
      Push-DesktopUiFeed "✓ $($Matches[2])"
      Render-DesktopMissionBoard -Force
    } else {
      Write-Host "  ✓ $($Matches[2])" -ForegroundColor Green
    }
    return
  }
  if ($Line -match '^\[desktop:(auto|detect)\]\s*(.+)$') {
    if ($useAnsi) {
      Push-DesktopUiFeed "▸ $($Matches[2])"
      Render-DesktopMissionBoard -Force
    } else {
      Write-Host "  ▸ $($Matches[2])" -ForegroundColor Cyan
    }
    return
  }
  if ($Line -match '^\[desktop:(cleanup|cache|sync)\]\s*(.+)$') {
    if ($useAnsi) {
      Push-DesktopUiFeed "· $($Matches[2])"
      Render-DesktopMissionBoard -Force
    } else {
      Write-Host "    · $($Matches[2])" -ForegroundColor DarkGray
    }
    return
  }
  if ($Line -match '^\[desktop:(recovery|warn)\]\s*(.+)$') {
    if ($useAnsi) {
      Push-DesktopUiFeed "! $($Matches[2])"
      Render-DesktopMissionBoard -Force
    } else {
      Write-Host "  ! $($Matches[2])" -ForegroundColor Yellow
    }
    return
  }
  if ($Line -match '^\[desktop:detail\]\s*(.*)$') {
    if ($useAnsi) {
      Push-DesktopUiFeed "| $($Matches[1])"
      Render-DesktopMissionBoard -Force
    } else {
      Write-Host "    | $($Matches[1])" -ForegroundColor DarkRed
    }
    return
  }
  if ($Line -match '^\[desktop:failed\]\s*(.+)$') {
    if ($useAnsi) {
      Fail-DesktopUiStep $Matches[1]
      Render-DesktopMissionBoard -Force -Failed
    } else {
      Write-Host "  ✗ $($Matches[1])" -ForegroundColor Red
    }
    return
  }
  if ($Line -match '^DESKTOP_') {
    if ($useAnsi) {
      Fail-DesktopUiStep $Line
      Render-DesktopMissionBoard -Force -Failed
    } else {
      Write-Host "  ✗ $Line" -ForegroundColor Red
    }
    return
  }
}

function Write-DesktopSummary {
  param(
    [ValidateSet('success', 'cancelled', 'busy', 'error')][string]$Kind,
    [string]$Title,
    [string[]]$Details = @()
  )
  if ($script:UiState -and $script:UiState.AnsiEnabled) {
    if ($Kind -eq 'success' -and $script:UiState.BoardMode) {
      for ($i = 1; $i -le $script:UiState.Steps.Count; $i++) {
        if ($script:UiState.Steps[$i - 1].Status -ne 'done') {
          Complete-DesktopUiStep -Number $i -DurationText $script:UiState.Steps[$i - 1].Duration
        }
      }
      Invoke-DesktopUiCelebrate
      $script:UiState.BoardMode = $false
      $script:UiState.LiveActive = $false
    } elseif ($script:UiState.BoardMode) {
      if ($Kind -eq 'error') { Render-DesktopMissionBoard -Force -Failed }
      $script:UiState.BoardMode = $false
      $script:UiState.LiveActive = $false
    }
    Stop-DesktopLiveUi
    $rgb = switch ($Kind) {
      'success'   { @(52, 211, 153) }
      'cancelled' { @(251, 191, 36) }
      'busy'      { @(251, 191, 36) }
      default     { @(248, 113, 113) }
    }
    $icon = switch ($Kind) {
      'success'   { '✓' }
      'cancelled' { '!' }
      'busy'      { '!' }
      default     { '✗' }
    }
    $rows = @()
    foreach ($item in $Details) {
      if (-not $item) { continue }
      if ($item -match '^([^：:]+)[：:]\s*(.+)$') {
        $rows += @{ Label = $Matches[1].Trim(); Value = $Matches[2].Trim() }
      } else {
        $rows += @{ Label = '说明'; Value = $item }
      }
    }
    Write-DesktopUiCard -Title "$icon $Title" -R $rgb[0] -G $rgb[1] -B $rgb[2] -Rows $rows
    return
  }
  Stop-DesktopLiveUi
  $color = switch ($Kind) {
    'success' { 'Green' }
    'cancelled' { 'Yellow' }
    'busy' { 'Yellow' }
    default { 'Red' }
  }
  $icon = switch ($Kind) {
    'success' { '✓' }
    'cancelled' { '!' }
    'busy' { '!' }
    default { '✗' }
  }
  Write-Host ''
  Write-DesktopRule -Color $color
  Write-Host "  $icon $Title" -ForegroundColor $color
  foreach ($item in $Details) {
    if ($item) { Write-Host "    $item" -ForegroundColor Gray }
  }
  Write-DesktopRule -Color $color
}

function Invoke-DesktopNpm {
  param(
    [string[]]$Arguments,
    [switch]$PrettyConsole
  )
  # Windows PowerShell turns native stderr into ErrorRecord objects. Stream it
  # as progress text and judge success only by the native process exit code.
  $previousPreference = $ErrorActionPreference
  $npmCommand = Get-Command npm.cmd -CommandType Application -ErrorAction Stop
  $detailPath = Join-Path $root 'runtime\desktop-deploy-build.log'
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $detailPath) | Out-Null
  $detailStream = [IO.File]::Open($detailPath, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
  $detailWriter = New-Object IO.StreamWriter($detailStream, (New-Object Text.UTF8Encoding($false)))
  try {
    $detailWriter.WriteLine(("`n[{0:yyyy-MM-dd HH:mm:ss}] npm {1}" -f (Get-Date), ($Arguments -join ' ')))
    if ($PrettyConsole -and $script:UiState -and $script:UiState.AnsiEnabled) {
      # 异步 ReadLineAsync 轮询：编译静默期也能保持 Spinner、流光进度条与秒表丝滑刷新（100% 主线程安全）
      $psi = New-Object Diagnostics.ProcessStartInfo
      $psi.FileName = $npmCommand.Source
      $psi.Arguments = (($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + $_.Replace('"', '\"') + '"' } else { $_ } }) -join ' ')
      $psi.WorkingDirectory = (Get-Location).Path
      $psi.UseShellExecute = $false
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.StandardOutputEncoding = New-Object Text.UTF8Encoding($false)
      $psi.StandardErrorEncoding = New-Object Text.UTF8Encoding($false)
      $psi.CreateNoWindow = $true
      $proc = [Diagnostics.Process]::Start($psi)
      $handleLine = {
        param([string]$line)
        $detailWriter.WriteLine($line)
        if ($line -match '^\[desktop:(stage|timing|sync)\]') {
          Write-DesktopRelayLine $line
          if (Get-Command Write-DeploymentLog -ErrorAction SilentlyContinue) { Write-DeploymentLog $line }
        } elseif ($line -match '^error(?:\[|:|\s)|^npm (?:ERR!|error)') {
          Write-DesktopStaticLine ('    ' + (Format-DesktopRgbText "| $line" 248 113 113))
          if (Get-Command Write-DeploymentLog -ErrorAction SilentlyContinue) { Write-DeploymentLog "[desktop:detail] $line" }
        } elseif ($line -match '\S') {
          $plain = $line.Trim()
          if ($plain -notmatch '^warning:|^note:|^To eliminate this warning|^\(Use `node --trace-warnings') {
            Set-DesktopLiveDetail $plain
          }
        }
      }
      try {
        $outTask = $proc.StandardOutput.ReadLineAsync()
        $errTask = $proc.StandardError.ReadLineAsync()
        while ((-not $proc.HasExited) -or ($null -ne $outTask) -or ($null -ne $errTask)) {
          $progressed = $false
          if ($null -ne $outTask -and $outTask.IsCompleted) {
            $outLine = $outTask.GetAwaiter().GetResult()
            if ($null -eq $outLine) { $outTask = $null }
            else { . $handleLine $outLine; $outTask = $proc.StandardOutput.ReadLineAsync() }
            $progressed = $true
          }
          if ($null -ne $errTask -and $errTask.IsCompleted) {
            $errLine = $errTask.GetAwaiter().GetResult()
            if ($null -eq $errLine) { $errTask = $null }
            else { . $handleLine $errLine; $errTask = $proc.StandardError.ReadLineAsync() }
            $progressed = $true
          }
          Update-DesktopLiveFrame
          if (-not $progressed) { Start-Sleep -Milliseconds 85 }
        }
        $proc.WaitForExit()
        $buildExitCode = $proc.ExitCode
      } finally {
        $proc.Dispose()
      }
    } else {
      $ErrorActionPreference = 'Continue'
      & $npmCommand.Source @Arguments 2>&1 | ForEach-Object {
        $line = $_.ToString()
        $detailWriter.WriteLine($line)
        if ($line -match '^\[desktop:(stage|timing|sync)\]') {
          if ($PrettyConsole) {
            Write-DesktopRelayLine $line
            if (Get-Command Write-DeploymentLog -ErrorAction SilentlyContinue) { Write-DeploymentLog $line }
          } else {
            Write-Host $line
          }
        } elseif ($line -match '^error(?:\[|:|\s)|^npm (?:ERR!|error)') {
          if ($PrettyConsole) {
            Write-Host "    | $line" -ForegroundColor DarkRed
            if (Get-Command Write-DeploymentLog -ErrorAction SilentlyContinue) { Write-DeploymentLog "[desktop:detail] $line" }
          } else {
            Write-Host $line
          }
        }
      }
      $buildExitCode = $LASTEXITCODE
    }
  } finally { $ErrorActionPreference = $previousPreference; $detailWriter.Dispose() }
  if ($buildExitCode -ne 0) {
    if ($PrettyConsole) {
      Write-Host '  ✗ 构建输出末尾（最近 20 行）：' -ForegroundColor Red
      Get-Content -LiteralPath $detailPath -Tail 20 -Encoding UTF8 | ForEach-Object {
        Write-Host "    | $_" -ForegroundColor DarkRed
        if (Get-Command Write-DeploymentLog -ErrorAction SilentlyContinue) { Write-DeploymentLog "[desktop:detail] $_" }
      }
    } else {
      Write-Host '[desktop:detail] 构建输出末尾：' -ForegroundColor Red
      Get-Content -LiteralPath $detailPath -Tail 20 -Encoding UTF8 | ForEach-Object { Write-Host "[desktop:detail] $_" }
    }
    throw "桌面构建/封装失败（退出码 $buildExitCode）；未关闭应用。完整输出：$detailPath"
  }
}
$deploymentLogPath = Resolve-DesktopChildPath -Root $root -Relative $logRelative
New-Item -ItemType Directory -Path (Split-Path -Parent $deploymentLogPath) -Force | Out-Null
function Publish-DeploymentLog {
  if (Test-Path -LiteralPath $deploymentLogPath -PathType Leaf) {
    $last = Resolve-DesktopChildPath -Root $root -Relative 'runtime\desktop-deploy-last.log'
    $temp = Resolve-DesktopChildPath -Root $root -Relative "runtime\desktop-deploy-logs\$DeploymentLogId.last.tmp"
    try {
      [IO.File]::Copy($deploymentLogPath, $temp, $true)
      if ([IO.File]::Exists($last)) { [IO.File]::Replace($temp, $last, [Management.Automation.Language.NullString]::Value) }
      else { [IO.File]::Move($temp, $last) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
  }
}
function Remove-DirectDeploymentPlan {
  if (-not $DirectPlanId) { return }
  $directory = Resolve-DesktopChildPath -Root $root -Relative "runtime\desktop-deploy-packages\$DirectPlanId"
  if (-not (Test-Path -LiteralPath $directory -PathType Container)) { return }
  $plan = Resolve-DesktopChildPath -Root $directory -Relative 'local-plan.json'
  if (@(Get-ChildItem -LiteralPath $directory -Force).Count -eq 1 -and [IO.File]::Exists($plan)) {
    [IO.File]::Delete($plan)
    [IO.Directory]::Delete($directory, $false)
  }
}
function Remove-DesktopReferenceCopy([string]$Id) {
  if ($Id -cnotmatch '^[a-f0-9]{32}$') { throw '无效的参考素材临时目录编号。' }
  $copy = Resolve-DesktopChildPath -Root $root -Relative "runtime\desktop-reference-sync\$Id"
  if (-not (Test-Path -LiteralPath $copy -PathType Container)) { return }
  $contents = @(Get-ChildItem -LiteralPath $copy -Force)
  if ($contents.Count -eq 0) { [IO.Directory]::Delete($copy, $false); return }
  if ($contents.Count -ne 1 -or $contents[0].Name -cne 'references' -or -not $contents[0].PSIsContainer) { return }
  $shards = Resolve-DesktopChildPath -Root $copy -Relative 'references'
  $files = @(Get-ChildItem -LiteralPath $shards -Force)
  if ($files | Where-Object { $_.PSIsContainer -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $_.LinkType -or $_.Name -cnotmatch '^[a-z0-9][a-z0-9_]*\.json$' }) { return }
  foreach ($file in $files) { [IO.File]::Delete((Resolve-DesktopChildPath -Root $shards -Relative $file.Name)) }
  [IO.Directory]::Delete($shards, $false)
  [IO.Directory]::Delete($copy, $false)
}

function Remove-StaleDeploymentCopies {
  $references = Resolve-DesktopChildPath -Root $root -Relative 'runtime\desktop-reference-sync'
  if (Test-Path -LiteralPath $references -PathType Container) {
    $cutoff = [DateTime]::UtcNow.AddDays(-1)
    foreach ($candidate in @(Get-ChildItem -LiteralPath $references -Directory -Force | Where-Object {
      $_.Name -cmatch '^[a-f0-9]{32}$' -and $_.LastWriteTimeUtc -lt $cutoff -and
        -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
    })) {
      Remove-DesktopReferenceCopy $candidate.Name
    }
  }
  $packages = Resolve-DesktopChildPath -Root $root -Relative 'runtime\desktop-deploy-packages'
  if (Test-Path -LiteralPath $packages -PathType Container) {
    $frozen = @(Get-ChildItem -LiteralPath $packages -Directory -Force | Where-Object {
      $_.Name -cmatch '^[a-f0-9]{32}$' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
    } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -Skip 3)
    foreach ($candidate in $frozen) {
      $directory = Resolve-DesktopChildPath -Root $packages -Relative $candidate.Name
      $files = @(Get-ChildItem -LiteralPath $directory -Force)
      if ($files | Where-Object { $_.PSIsContainer -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
          $_.LinkType -or $_.Name -notmatch '^(local-plan\.json|[^/\\]+\.exe(?:\.deployment\.json)?)$' }) { continue }
      foreach ($file in $files) { [IO.File]::Delete((Resolve-DesktopChildPath -Root $directory -Relative $file.Name)) }
      [IO.Directory]::Delete($directory, $false)
    }
  }
  $logs = Split-Path -Parent $deploymentLogPath
  $oldLogs = @(Get-ChildItem -LiteralPath $logs -File -Filter '*.log' -Force | Where-Object {
    $_.Name -cmatch '^[a-f0-9]{32}\.log$' -and -not $_.LinkType -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
  } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -Skip 3)
  foreach ($file in $oldLogs) { [IO.File]::Delete((Resolve-DesktopChildPath -Root $logs -Relative $file.Name)) }
}
$referenceIdList = @()
if ($ReferenceIds) {
  if ($ReferenceIds -cnotmatch '^[a-z0-9][a-z0-9_]*(,[a-z0-9][a-z0-9_]*)*$') { throw 'ReferenceIds 必须是逗号分隔的小写角色 ID。' }
  if ($StartupRepair) { throw '-ReferenceIds 不能与 -StartupRepair 同时使用。' }
  $referenceIdList = @($ReferenceIds.Split(',') | Select-Object -Unique)
}
function Assert-ReferenceSyncAvailable {
  $workspaceFile = Join-Path $configRoot 'ai-workspace.json'
  $workspaceRoot = if (Test-Path -LiteralPath $workspaceFile -PathType Leaf) {
    (Get-Content -LiteralPath $workspaceFile -Raw -Encoding UTF8 | ConvertFrom-Json).root
  } else { $null }
  if (-not $workspaceRoot) { $workspaceRoot = Join-Path $configRoot 'AI' }
  $referenceRoots = if ($env:AICS_CHARACTER_REF_ROOT) {
    $explicit = $env:AICS_CHARACTER_REF_ROOT
    if (-not [IO.Path]::IsPathRooted($explicit)) { $explicit = Join-Path $gatewayDir $explicit }
    if (-not (Test-Path -LiteralPath $explicit -PathType Container)) { throw 'REFERENCE_ROOT_INVALID: 指定的参考素材目录不存在。' }
    @($explicit)
  } else {
    @((Join-Path $workspaceRoot 'CharacterReferences'), (Join-Path $installDir 'AI\CharacterReferences'), (Join-Path $gatewayDir 'assets\character-references'))
  }
  $activeReferenceRoot = $referenceRoots | Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Select-Object -First 1
  if ($activeReferenceRoot -and (Test-Path -LiteralPath (Join-Path $activeReferenceRoot 'reference-release.json') -PathType Leaf)) {
    throw 'REFERENCE_RELEASE_MANAGED: 当前参考素材使用受保护的发布版本，请通过参考库发布流程同步，未改写个人分片。'
  }
}
if ($referenceIdList.Count) { Assert-ReferenceSyncAvailable }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
function Start-DesktopClientAndWait {
  param([string]$Prefix = '[6/6]')
  $appPath = Get-DesktopHostPath $installDir
  if (-not (Test-Path -LiteralPath $appPath -PathType Leaf)) { throw "未找到已安装的桌面端：$appPath" }
  Write-Host "$Prefix 启动桌面端并确认就绪 ..." -ForegroundColor Cyan
  Write-DeploymentLog "$Prefix 启动桌面端并确认就绪 ..."
  if ($isElevated) {
    # An elevated terminal cannot safely host the client; ask the interactive shell.
    Start-Process explorer.exe -ArgumentList "`"$appPath`"" -WindowStyle Normal
  } else {
    Start-Process -FilePath $appPath -WorkingDirectory $installDir -WindowStyle Normal | Out-Null
  }
  $startup = Wait-DesktopDeploymentReady -InstallDir $installDir -ConfigRoot $configRoot -TimeoutSeconds 120
  $visible = Show-DesktopDeploymentWindow -InstallDir $installDir -ConfigRoot $configRoot -HostPid $startup.hostPid
  Write-Host "  ✓ 宿主与 Rust 网关已就绪，$visible（PID $($startup.hostPid)）" -ForegroundColor Green
  Write-DeploymentLog "[desktop:ok] 宿主与 Rust 网关已就绪，$visible（PID $($startup.hostPid)）"
  return [pscustomobject]@{ hostPid = $startup.hostPid; visible = $visible }
}
