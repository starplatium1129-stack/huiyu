# 绘遇 HUIYU · 原生 PowerShell 5.1 电影感动态部署仪表盘（零外部依赖）
#
# 视觉特性：
#   - 双缓冲单次 Write 整帧重绘（Windows Terminal / Win10+ conhost 均零闪烁 ~15 FPS）
#   - 巨幅 HUIYU 像素块字徽标，叠加宁宁紫 (#8b5cf6) → 樱兰 (#e879f9) → 枣子琥珀 (#f59e0b) 斜向极光流动波
#   - 6 阶段常驻任务看板（待命 ◌ → 运行中脉冲 Spinner + 律动波形 + 实时秒表 → 完成 ✔ + 内联耗时条）
#   - 40 格彗星流光主进度条 + 百分比 + 底部 4 行按新旧渐亮的实时活动视窗
#   - 开场扫光展开动画 & 成功收尾翡翠流光星芒庆祝帧
#   - 日志文件零 ANSI 污染；非交互/管道/NO_COLOR/AICS_WORKFLOW_NONINTERACTIVE 自动降级为干净纯文本

$script:UiLogoLines = @(
  '██╗  ██╗██╗   ██╗██╗██╗   ██╗██╗   ██╗',
  '██║  ██║██║   ██║██║╚██╗ ██╔╝██║   ██║',
  '███████║██║   ██║██║ ╚████╔╝ ██║   ██║',
  '██╔══██║██║   ██║██║  ╚██╔╝  ██║   ██║',
  '██║  ██║╚██████╔╝██║   ██║   ╚██████╔╝',
  '╚═╝  ╚═╝ ╚═════╝ ╚═╝   ╚═╝    ╚═════╝ '
)

$script:UiDefaultSteps = @(
  '本机编译与暂存最新构建',
  '退出旧版宿主与网关',
  '核验安装边界',
  '原子替换绑定差异文件',
  '完整性与内容库校验',
  '启动桌面端并确认窗口'
)

$script:UiState = [ordered]@{
  AnsiEnabled     = $false
  CursorHidden    = $false
  LiveActive      = $false
  LiveRows        = 0
  FrameIndex      = 0
  LastRenderMs    = -1
  BoardMode       = $false
  IntroPlayed     = $false
  StepCurrent     = 0
  StepTotal       = 6
  StepTitle       = '准备中'
  StageLabel      = ''
  DetailLine      = ''
  ModeBadge       = 'AUTO DEPLOY'
  HeaderMeta      = (New-Object System.Collections.Generic.List[object])
  Steps           = (New-Object System.Collections.Generic.List[object])
  Feed            = (New-Object System.Collections.Generic.List[string])
  Timings         = (New-Object System.Collections.Generic.List[object])
  Timer           = [Diagnostics.Stopwatch]::StartNew()
  StepTimer       = [Diagnostics.Stopwatch]::StartNew()
  DisplayPercent  = 0.0
  SpinnerFrames   = @('⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏')
  PulseBars       = @('▁','▂','▃','▄','▅','▆','▇','█','▇','▆','▅','▄','▃','▂')
  Esc             = [char]27
}

function Reset-DesktopUiSteps {
  $script:UiState.Steps.Clear()
  for ($i = 0; $i -lt $script:UiDefaultSteps.Count; $i++) {
    $script:UiState.Steps.Add([pscustomobject]@{
      Number   = $i + 1
      Title    = $script:UiDefaultSteps[$i]
      Status   = 'pending'   # pending | active | done | error
      Sub      = ''
      Duration = ''
      Seconds  = 0.0
    })
  }
}

Reset-DesktopUiSteps

function Test-DesktopAnsiSupported {
  if ($env:AICS_WORKFLOW_NONINTERACTIVE) { return $false }
  if ($env:NO_COLOR) { return $false }
  if ($env:TERM -eq 'dumb') { return $false }
  try {
    if ([Console]::IsOutputRedirected) { return $false }
    if ([Console]::WindowWidth -lt 52) { return $false }
  } catch { return $false }
  if ($env:WT_SESSION -or $env:TERM_PROGRAM -or $env:ConEmuANSI -eq 'ON') { return $true }
  try {
    if (-not ('HuiyuDeployConsoleVT' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HuiyuDeployConsoleVT {
  private const int STD_OUTPUT_HANDLE = -11;
  private const uint ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr GetStdHandle(int nStdHandle);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);
  public static bool Enable() {
    IntPtr handle = GetStdHandle(STD_OUTPUT_HANDLE);
    if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return false;
    uint mode;
    if (!GetConsoleMode(handle, out mode)) return false;
    if ((mode & ENABLE_VIRTUAL_TERMINAL_PROCESSING) != 0) return true;
    return SetConsoleMode(handle, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
  }
}
'@ -Language CSharp -ErrorAction Stop | Out-Null
    }
    return [HuiyuDeployConsoleVT]::Enable()
  } catch {
    return $false
  }
}

function Initialize-DesktopUi {
  $script:UiState.AnsiEnabled = Test-DesktopAnsiSupported
  $script:UiState.Timer = [Diagnostics.Stopwatch]::StartNew()
  $script:UiState.StepTimer = [Diagnostics.Stopwatch]::StartNew()
  $script:UiState.Timings.Clear()
  $script:UiState.HeaderMeta.Clear()
  $script:UiState.Feed.Clear()
  Reset-DesktopUiSteps
  $script:UiState.StepCurrent = 0
  $script:UiState.StepTitle = '检测安装环境'
  $script:UiState.StageLabel = ''
  $script:UiState.DetailLine = ''
  $script:UiState.DisplayPercent = 0.0
  $script:UiState.LiveActive = $false
  $script:UiState.LiveRows = 0
  $script:UiState.BoardMode = $false
  $script:UiState.IntroPlayed = $false
  $script:UiState.FrameIndex = 0
  $script:UiState.LastRenderMs = -1
}

function Get-DesktopConsoleWidth {
  try {
    $w = [Console]::WindowWidth
    if ($w -ge 52) { return [Math]::Min($w - 2, 90) }
  } catch { }
  return 78
}

function Get-DesktopCharWidth([char]$Ch) {
  $code = [int]$Ch
  if (($code -ge 0x1100 -and $code -le 0x115F) -or
      ($code -ge 0x2E80 -and $code -le 0xA4CF) -or
      ($code -ge 0xAC00 -and $code -le 0xD7A3) -or
      ($code -ge 0xF900 -and $code -le 0xFAFF) -or
      ($code -ge 0xFE10 -and $code -le 0xFE6F) -or
      ($code -ge 0xFF00 -and $code -le 0xFF60) -or
      ($code -ge 0xFFE0 -and $code -le 0xFFE6)) {
    return 2
  }
  return 1
}

function Get-DesktopDisplayWidth([string]$Text) {
  if (-not $Text) { return 0 }
  $clean = [regex]::Replace($Text, "$([char]27)\[[0-9;]*[A-Za-z]", '')
  $width = 0
  foreach ($ch in $clean.ToCharArray()) { $width += (Get-DesktopCharWidth $ch) }
  return $width
}

function Limit-DesktopDisplayText([string]$Text, [int]$MaxWidth) {
  if (-not $Text -or $MaxWidth -le 0) { return '' }
  $clean = [regex]::Replace($Text.Replace("`r", ' ').Replace("`n", ' ').Trim(), '\s+', ' ')
  $width = 0
  $sb = New-Object Text.StringBuilder
  foreach ($ch in $clean.ToCharArray()) {
    $cw = Get-DesktopCharWidth $ch
    if (($width + $cw) -gt $MaxWidth) {
      [void]$sb.Append('…')
      break
    }
    [void]$sb.Append($ch)
    $width += $cw
  }
  return $sb.ToString()
}

function Pad-DesktopDisplayText([string]$Text, [int]$TargetWidth) {
  $cur = Get-DesktopDisplayWidth $Text
  if ($cur -ge $TargetWidth) { return $Text }
  return $Text + (' ' * ($TargetWidth - $cur))
}

function Get-DesktopAuroraRgb([double]$T) {
  # 循环极光色盘：宁宁紫 → 樱兰 → 枣子琥珀 → 晴空青 → 宁宁紫
  $stops = @(
    @(139, 92, 246),
    @(232, 121, 249),
    @(245, 158, 11),
    @(56, 189, 248),
    @(139, 92, 246)
  )
  $u = $T - [Math]::Floor($T)
  $scaled = $u * ($stops.Count - 1)
  $idx = [int][Math]::Floor($scaled)
  $frac = $scaled - $idx
  $c0 = $stops[$idx]
  $c1 = $stops[[Math]::Min($stops.Count - 1, $idx + 1)]
  return @(
    [int]($c0[0] + ($c1[0] - $c0[0]) * $frac),
    [int]($c0[1] + ($c1[1] - $c0[1]) * $frac),
    [int]($c0[2] + ($c1[2] - $c0[2]) * $frac)
  )
}

function Format-DesktopRgbText([string]$Text, [int]$R, [int]$G, [int]$B, [switch]$Bold) {
  if (-not $script:UiState.AnsiEnabled) { return $Text }
  $e = $script:UiState.Esc
  $prefix = if ($Bold) { "$e[1;38;2;${R};${G};${B}m" } else { "$e[38;2;${R};${G};${B}m" }
  return "${prefix}${Text}${e}[0m"
}

function Format-DesktopBrandGradient([string]$Text, [switch]$Bold) {
  if (-not $script:UiState.AnsiEnabled -or -not $Text) { return $Text }
  $e = $script:UiState.Esc
  $chars = $Text.ToCharArray()
  $len = [Math]::Max(1, $chars.Length - 1)
  $sb = New-Object Text.StringBuilder
  if ($Bold) { [void]$sb.Append("$e[1m") }
  for ($i = 0; $i -lt $chars.Length; $i++) {
    $rgb = Get-DesktopAuroraRgb (0.72 * ($i / [double]$len))
    [void]$sb.Append("$e[38;2;$($rgb[0]);$($rgb[1]);$($rgb[2])m$($chars[$i])")
  }
  [void]$sb.Append("$e[0m")
  return $sb.ToString()
}

function Format-DesktopAuroraLine([string]$Text, [int]$Row, [int]$Frame, [int]$RevealCols = 999, [switch]$Emerald) {
  if (-not $script:UiState.AnsiEnabled -or -not $Text) { return $Text }
  $e = $script:UiState.Esc
  $chars = $Text.ToCharArray()
  $sb = New-Object Text.StringBuilder
  [void]$sb.Append("$e[1m")
  $phase = $Frame * 0.045
  for ($i = 0; $i -lt $chars.Length; $i++) {
    $ch = $chars[$i]
    if ($i -gt $RevealCols) {
      [void]$sb.Append(' ')
      continue
    }
    if ($ch -eq ' ') {
      [void]$sb.Append(' ')
      continue
    }
    if ($i -eq $RevealCols -and $RevealCols -lt $chars.Length) {
      [void]$sb.Append("$e[38;2;255;255;255m$ch")
      continue
    }
    if ($Emerald) {
      $wave = 0.5 + 0.5 * [Math]::Sin($i * 0.25 + $Row * 0.45 - $Frame * 0.35)
      $r = [int](16 + 110 * $wave)
      $g = [int](185 + 65 * $wave)
      $b = [int](129 + 85 * $wave)
      [void]$sb.Append("$e[38;2;${r};${g};${b}m$ch")
    } else {
      $t = ($i * 0.022) + ($Row * 0.065) - $phase
      $rgb = Get-DesktopAuroraRgb $t
      [void]$sb.Append("$e[38;2;$($rgb[0]);$($rgb[1]);$($rgb[2])m$ch")
    }
  }
  [void]$sb.Append("$e[0m")
  return $sb.ToString()
}

function Format-DesktopWaveEqualizer([int]$Frame, [int]$Cells = 6) {
  $bars = $script:UiState.PulseBars
  $sb = New-Object Text.StringBuilder
  $e = $script:UiState.Esc
  for ($i = 0; $i -lt $Cells; $i++) {
    $idx = ($Frame + $i * 2) % $bars.Length
    $glyph = $bars[$idx]
    if ($script:UiState.AnsiEnabled) {
      $rgb = Get-DesktopAuroraRgb (($Frame * 0.03) + ($i * 0.14))
      [void]$sb.Append("$e[38;2;$($rgb[0]);$($rgb[1]);$($rgb[2])m$glyph")
    } else {
      [void]$sb.Append($glyph)
    }
  }
  if ($script:UiState.AnsiEnabled) { [void]$sb.Append("$e[0m") }
  return $sb.ToString()
}

function Format-DesktopProgressBar([double]$Fraction, [int]$Width, [int]$Frame, [switch]$Active, [switch]$Emerald) {
  if ($Fraction -lt 0) { $Fraction = 0 }
  if ($Fraction -gt 1) { $Fraction = 1 }
  $filled = [int][Math]::Round($Fraction * $Width)
  if (-not $script:UiState.AnsiEnabled) {
    return ('#' * $filled) + ('-' * ($Width - $filled))
  }
  $e = $script:UiState.Esc
  $sb = New-Object Text.StringBuilder
  $comet = if ($Active -and $filled -gt 2) { $Frame % ($filled + 5) } else { -99 }
  for ($i = 0; $i -lt $Width; $i++) {
    if ($i -lt $filled) {
      if ($Emerald) {
        $wave = 0.5 + 0.5 * [Math]::Sin($i * 0.3 - $Frame * 0.25)
        $r = [int](16 + 75 * $wave)
        $g = [int](185 + 65 * $wave)
        $b = [int](129 + 70 * $wave)
      } else {
        $t = ($i / [double][Math]::Max(1, $Width - 1)) * 0.72 - ($Frame * 0.018)
        $rgb = Get-DesktopAuroraRgb $t
        $r = $rgb[0]; $g = $rgb[1]; $b = $rgb[2]
        $dist = $comet - $i
        if ($Active -and $dist -ge 0 -and $dist -le 3) {
          $boost = switch ($dist) { 0 { 0.85 } 1 { 0.50 } 2 { 0.25 } default { 0.12 } }
          $r = [Math]::Min(255, [int]($r + (255 - $r) * $boost))
          $g = [Math]::Min(255, [int]($g + (255 - $g) * $boost))
          $b = [Math]::Min(255, [int]($b + (255 - $b) * $boost))
        }
      }
      [void]$sb.Append("$e[38;2;${r};${g};${b}m━")
    } elseif ($i -eq $filled -and $Active) {
      [void]$sb.Append("$e[38;2;255;255;255m╸")
    } else {
      [void]$sb.Append("$e[38;2;51;65;85m─")
    }
  }
  [void]$sb.Append("$e[0m")
  return $sb.ToString()
}

function Format-DesktopElapsed([double]$Seconds) {
  $ts = [TimeSpan]::FromSeconds([Math]::Max(0, $Seconds))
  if ($ts.TotalMinutes -ge 1) {
    return '{0:00}:{1:00}.{2}' -f [int][Math]::Floor($ts.TotalMinutes), $ts.Seconds, [int][Math]::Floor($ts.Milliseconds / 100)
  }
  return '{0:00}.{1}s' -f [int][Math]::Floor($ts.TotalSeconds), [int][Math]::Floor($ts.Milliseconds / 100)
}

function Push-DesktopUiFeed([string]$Text) {
  if (-not $Text) { return }
  $clean = [regex]::Replace($Text.Replace("`r", ' ').Replace("`n", ' ').Trim(), '\s+', ' ')
  if (-not $clean) { return }
  $script:UiState.DetailLine = $clean
  $feed = $script:UiState.Feed
  if ($feed.Count -gt 0 -and $feed[$feed.Count - 1] -eq $clean) { return }
  $feed.Add($clean)
  while ($feed.Count -gt 4) { $feed.RemoveAt(0) }
}

function Clear-DesktopLiveRegion {
  if (-not $script:UiState.AnsiEnabled -or -not $script:UiState.LiveActive) { return }
  $e = $script:UiState.Esc
  $rows = $script:UiState.LiveRows
  if ($rows -gt 0) {
    $sb = New-Object Text.StringBuilder
    [void]$sb.Append("$e[${rows}A")
    for ($i = 0; $i -lt $rows; $i++) {
      [void]$sb.Append("`r$e[2K`n")
    }
    [void]$sb.Append("$e[${rows}A`r")
    [Console]::Write($sb.ToString())
  }
  $script:UiState.LiveActive = $false
  $script:UiState.LiveRows = 0
}

function Write-DesktopStaticLine([string]$Text) {
  if ($script:UiState.LiveActive -and -not $script:UiState.BoardMode) { Clear-DesktopLiveRegion }
  [Console]::WriteLine($Text)
}

function Hide-DesktopCursor {
  if ($script:UiState.AnsiEnabled -and -not $script:UiState.CursorHidden) {
    [Console]::Write("$($script:UiState.Esc)[?25l")
    $script:UiState.CursorHidden = $true
  }
}

function Stop-DesktopLiveUi {
  if ($script:UiState.LiveActive -and -not $script:UiState.BoardMode) { Clear-DesktopLiveRegion }
  if ($script:UiState.CursorHidden) {
    try { [Console]::Write("$($script:UiState.Esc)[?25h") } catch { }
    $script:UiState.CursorHidden = $false
  }
}

function Set-DesktopLiveStep {
  param(
    [int]$Current,
    [int]$Total = 6,
    [string]$Title
  )
  if ($Current -gt 0) {
    for ($i = 0; $i -lt $script:UiState.Steps.Count; $i++) {
      $st = $script:UiState.Steps[$i]
      if ($st.Number -lt $Current -and $st.Status -ne 'done') {
        $st.Status = 'done'
        if (-not $st.Duration) { $st.Duration = '—' }
      } elseif ($st.Number -eq $Current) {
        if ($st.Status -ne 'active') { $script:UiState.StepTimer.Restart() }
        $st.Status = 'active'
        if ($Title) { $st.Title = $Title }
      }
    }
    $script:UiState.StepCurrent = $Current
  }
  if ($Total -gt 0) { $script:UiState.StepTotal = $Total }
  if ($Title) { $script:UiState.StepTitle = $Title }
}

function Set-DesktopLiveStage([string]$Label) {
  $script:UiState.StageLabel = $Label
  $cur = $script:UiState.StepCurrent
  if ($cur -ge 1 -and $cur -le $script:UiState.Steps.Count) {
    $script:UiState.Steps[$cur - 1].Sub = $Label
  }
  if ($Label) { Push-DesktopUiFeed "▸ $Label" }
}

function Set-DesktopLiveDetail([string]$Text) {
  if ($Text) { Push-DesktopUiFeed $Text }
}

function Add-DesktopLiveTiming([string]$Label, [string]$DurationText) {
  $seconds = 0.0
  if ($DurationText -match '^([0-9.]+)s$') {
    $null = [double]::TryParse($Matches[1], [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$seconds)
  }
  if ($Label -eq '部署总耗时') { return }
  $script:UiState.Timings.Add([pscustomobject]@{
    Label   = $Label
    Seconds = $seconds
    Text    = $DurationText
  })
  $cur = $script:UiState.StepCurrent
  if ($cur -ge 1 -and $cur -le $script:UiState.Steps.Count) {
    $st = $script:UiState.Steps[$cur - 1]
    $st.Seconds += $seconds
    $st.Duration = ('{0:F2}s' -f $st.Seconds)
  }
}

function Complete-DesktopUiStep([int]$Number, [string]$DurationText) {
  if ($Number -lt 1 -or $Number -gt $script:UiState.Steps.Count) { return }
  $st = $script:UiState.Steps[$Number - 1]
  $st.Status = 'done'
  if ($DurationText) {
    $st.Duration = $DurationText
    if ($DurationText -match '^([0-9.]+)s$') {
      $val = 0.0
      $null = [double]::TryParse($Matches[1], [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$val)
      $st.Seconds = $val
    }
  }
}

function Fail-DesktopUiStep([string]$Message) {
  $cur = $script:UiState.StepCurrent
  if ($cur -ge 1 -and $cur -le $script:UiState.Steps.Count) {
    $script:UiState.Steps[$cur - 1].Status = 'error'
  }
  if ($Message) { Push-DesktopUiFeed "✗ $Message" }
}

function Set-DesktopUiHeaderMeta([object[]]$Rows, [string]$Badge) {
  $script:UiState.HeaderMeta.Clear()
  foreach ($r in $Rows) { $script:UiState.HeaderMeta.Add($r) }
  if ($Badge) { $script:UiState.ModeBadge = $Badge }
}

function Format-DesktopBoxLine([string]$Content, [int]$InnerWidth, [int[]]$BorderRgb = @(139, 92, 246), [int]$PadLeft = 2) {
  $e = $script:UiState.Esc
  $bPrefix = "$e[38;2;$($BorderRgb[0]);$($BorderRgb[1]);$($BorderRgb[2])m"
  $left = "${bPrefix}│$e[0m"
  $right = "${bPrefix}│$e[0m"
  $used = $PadLeft + (Get-DesktopDisplayWidth $Content)
  $trail = [Math]::Max(0, $InnerWidth - $used)
  return "$left" + (' ' * $PadLeft) + "$Content" + (' ' * $trail) + "$right"
}

function Render-DesktopMissionBoard {
  param(
    [switch]$Force,
    [int]$LogoRevealCols = 999,
    [switch]$Celebrate,
    [switch]$Failed,
    [double]$OverridePercent = -1
  )
  if (-not $script:UiState.AnsiEnabled) { return }
  $nowMs = $script:UiState.Timer.ElapsedMilliseconds
  if (-not $Force -and $script:UiState.LastRenderMs -ge 0 -and ($nowMs - $script:UiState.LastRenderMs) -lt 65) { return }
  $script:UiState.LastRenderMs = $nowMs
  $script:UiState.FrameIndex++
  $frame = $script:UiState.FrameIndex
  $e = $script:UiState.Esc

  Hide-DesktopCursor
  $width = [Math]::Max(68, (Get-DesktopConsoleWidth))
  $inner = $width - 2
  $borderRgb = if ($Failed) { @(248, 113, 113) } elseif ($Celebrate) { @(52, 211, 153) } else { Get-DesktopAuroraRgb ($frame * 0.014) }
  $bOpen = "$e[38;2;$($borderRgb[0]);$($borderRgb[1]);$($borderRgb[2])m"
  $reset = "$e[0m"

  $doneCount = @($script:UiState.Steps | Where-Object { $_.Status -eq 'done' }).Count
  $hasActive = @($script:UiState.Steps | Where-Object { $_.Status -eq 'active' }).Count -gt 0
  $targetPct = if ($OverridePercent -ge 0) {
    $OverridePercent
  } elseif ($Celebrate) {
    100.0
  } else {
    $partial = if ($hasActive) { 0.42 + 0.30 * (0.5 + 0.5 * [Math]::Sin($frame / 9.0)) } else { 0.0 }
    [Math]::Min(99.0, (($doneCount + $partial) / [double][Math]::Max(1, $script:UiState.StepTotal)) * 100.0)
  }
  $script:UiState.DisplayPercent += ($targetPct - $script:UiState.DisplayPercent) * 0.32
  if ($Celebrate -or $OverridePercent -ge 100) { $script:UiState.DisplayPercent = 100.0 }
  $pctNum = [int][Math]::Round($script:UiState.DisplayPercent)

  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add("${bOpen}╭" + ('─' * $inner) + "╮${reset}")

  # 巨幅极光徽标区（宽终端居中显示，并伴随轻微星芒闪烁）
  $sparkles = @('✦','✧','⋆','·','✧','✦')
  $spL = $sparkles[$frame % $sparkles.Length]
  $spR = $sparkles[($frame + 3) % $sparkles.Length]
  $logoWidth = $script:UiLogoLines[0].Length
  $logoPad = [Math]::Max(2, [int][Math]::Floor(($inner - $logoWidth) / 2))
  $lines.Add((Format-DesktopBoxLine '' $inner $borderRgb 0))
  for ($r = 0; $r -lt $script:UiLogoLines.Count; $r++) {
    $glowLine = Format-DesktopAuroraLine $script:UiLogoLines[$r] $r $frame $LogoRevealCols -Emerald:$Celebrate
    $lines.Add((Format-DesktopBoxLine $glowLine $inner $borderRgb $logoPad))
  }
  $taglineText = "$spL  绘遇 HUIYU · 桌面端自动部署  ·  $($script:UiState.ModeBadge)  $spR"
  $tagPad = [Math]::Max(2, [int][Math]::Floor(($inner - (Get-DesktopDisplayWidth $taglineText)) / 2))
  $tagColor = if ($Celebrate) { Format-DesktopRgbText $taglineText 110 231 183 -Bold } else { Format-DesktopBrandGradient $taglineText -Bold }
  $lines.Add((Format-DesktopBoxLine $tagColor $inner $borderRgb $tagPad))

  # 元信息行
  if ($script:UiState.HeaderMeta.Count -gt 0) {
    $lines.Add("${bOpen}├" + ('─' * $inner) + "┤${reset}")
    foreach ($meta in $script:UiState.HeaderMeta) {
      $lbl = Pad-DesktopDisplayText ([string]$meta.Label) 10
      $val = Limit-DesktopDisplayText ([string]$meta.Value) ([Math]::Max(20, $inner - 16))
      $valColor = if ($meta.ValueColor) { $meta.ValueColor } else { @(226, 232, 240) }
      $rowTxt = (Format-DesktopRgbText $lbl 100 116 139) + '  ' + (Format-DesktopRgbText $val $valColor[0] $valColor[1] $valColor[2])
      $lines.Add((Format-DesktopBoxLine $rowTxt $inner $borderRgb 2))
    }
  }

  # 主彗星流光进度条 + 百分比 + 总秒表
  $lines.Add("${bOpen}├" + ('─' * $inner) + "┤${reset}")
  $elapsed = Format-DesktopElapsed ($nowMs / 1000.0)
  $pctStr = ("$pctNum%").PadLeft(4)
  $barWidth = [Math]::Max(20, $inner - 18)
  $bar = Format-DesktopProgressBar -Fraction ($script:UiState.DisplayPercent / 100.0) -Width $barWidth -Frame $frame -Active:(-not $Celebrate -and -not $Failed) -Emerald:$Celebrate
  $pctColored = if ($Celebrate) { Format-DesktopRgbText $pctStr 52 211 153 -Bold } elseif ($Failed) { Format-DesktopRgbText $pctStr 248 113 113 -Bold } else { Format-DesktopRgbText $pctStr 248 250 252 -Bold }
  $lines.Add((Format-DesktopBoxLine ("$bar  $pctColored  " + (Format-DesktopRgbText $elapsed 148 163 184)) $inner $borderRgb 2))

  # 6 阶段常驻任务看板
  $lines.Add("${bOpen}├" + ('─' * $inner) + "┤${reset}")
  $maxSec = 0.01
  foreach ($st in $script:UiState.Steps) { if ($st.Seconds -gt $maxSec) { $maxSec = $st.Seconds } }
  $spinner = $script:UiState.SpinnerFrames[$frame % $script:UiState.SpinnerFrames.Length]
  $titleMax = [Math]::Max(18, $inner - 31)
  foreach ($st in $script:UiState.Steps) {
    $numTag = "$($st.Number)/6"
    $stTitle = Pad-DesktopDisplayText (Limit-DesktopDisplayText $st.Title $titleMax) $titleMax
    switch ($st.Status) {
      'done' {
        $miniW = 10
        $filled = if ($st.Seconds -gt 0) { [Math]::Max(1, [int][Math]::Round(($st.Seconds / $maxSec) * $miniW)) } else { 1 }
        $miniBar = (Format-DesktopBrandGradient ('█' * $filled)) + (Format-DesktopRgbText ('░' * ($miniW - $filled)) 51 65 85)
        $durText = if ($st.Duration) { $st.Duration } else { 'done' }
        $durStr = $durText.PadLeft(6)
        $row = (Format-DesktopRgbText '✔' 52 211 153 -Bold) + ' ' +
               (Format-DesktopRgbText $numTag 100 116 139) + '  ' +
               (Format-DesktopRgbText $stTitle 203 213 225) + '  ' +
               $miniBar + ' ' +
               (Format-DesktopRgbText $durStr 110 231 183)
      }
      'active' {
        $eq = Format-DesktopWaveEqualizer $frame 10
        $stepDur = (Format-DesktopElapsed $script:UiState.StepTimer.Elapsed.TotalSeconds).PadLeft(6)
        $activeTitle = if ($st.Sub) { "$($st.Title) · $($st.Sub)" } else { $st.Title }
        $activePad = Pad-DesktopDisplayText (Limit-DesktopDisplayText $activeTitle $titleMax) $titleMax
        $row = (Format-DesktopRgbText $spinner 232 121 249 -Bold) + ' ' +
               (Format-DesktopRgbText $numTag 192 132 252 -Bold) + '  ' +
               (Format-DesktopRgbText $activePad 248 250 252 -Bold) + '  ' +
               $eq + ' ' +
               (Format-DesktopRgbText $stepDur 251 191 36)
      }
      'error' {
        $row = (Format-DesktopRgbText '✖' 248 113 113 -Bold) + ' ' +
               (Format-DesktopRgbText $numTag 248 113 113 -Bold) + '  ' +
               (Format-DesktopRgbText $stTitle 254 202 202 -Bold) + '  ' +
               (Format-DesktopRgbText ('░' * 10) 127 29 29) + ' ' +
               (Format-DesktopRgbText '  FAIL' 248 113 113)
      }
      default {
        $row = (Format-DesktopRgbText '◌' 71 85 105) + ' ' +
               (Format-DesktopRgbText $numTag 71 85 105) + '  ' +
               (Format-DesktopRgbText $stTitle 100 116 139) + '  ' +
               (Format-DesktopRgbText ('░' * 10) 30 41 59) + ' ' +
               (Format-DesktopRgbText '    --' 71 85 105)
      }
    }
    $lines.Add((Format-DesktopBoxLine $row $inner $borderRgb 2))
  }

  # 底部 4 行按新旧渐亮的实时输出视窗
  $lines.Add("${bOpen}├" + ('─' * $inner) + "┤${reset}")
  $feed = $script:UiState.Feed
  $shades = @(
    @(71, 85, 105),
    @(100, 116, 139),
    @(148, 163, 184),
    @(226, 232, 240)
  )
  for ($i = 0; $i -lt 4; $i++) {
    $idx = $feed.Count - 4 + $i
    $txt = if ($idx -ge 0) { $feed[$idx] } else { '' }
    $prefix = if ($i -eq 3 -and $txt) { '❯ ' } else { '  ' }
    $clip = Limit-DesktopDisplayText $txt ([Math]::Max(20, $inner - 6))
    $rgb = $shades[$i]
    $lines.Add((Format-DesktopBoxLine (Format-DesktopRgbText "$prefix$clip" $rgb[0] $rgb[1] $rgb[2]) $inner $borderRgb 2))
  }

  $lines.Add("${bOpen}╰" + ('─' * $inner) + "╯${reset}")

  # 双缓冲单次 Write 整帧原子刷新，零撕裂零闪烁
  $sb = New-Object Text.StringBuilder
  if ($script:UiState.LiveActive -and $script:UiState.LiveRows -gt 0) {
    [void]$sb.Append("$e[$($script:UiState.LiveRows)A")
  }
  foreach ($ln in $lines) {
    [void]$sb.Append("`r$e[2K$ln`n")
  }
  [Console]::Write($sb.ToString())
  $script:UiState.LiveActive = $true
  $script:UiState.LiveRows = $lines.Count
  $script:UiState.BoardMode = $true
}

function Play-DesktopUiIntro {
  if (-not $script:UiState.AnsiEnabled -or $script:UiState.IntroPlayed) { return }
  $script:UiState.IntroPlayed = $true
  $maxCols = $script:UiLogoLines[0].Length
  for ($col = 4; $col -le $maxCols + 4; $col += 4) {
    Render-DesktopMissionBoard -Force -LogoRevealCols $col
    Start-Sleep -Milliseconds 30
  }
  Render-DesktopMissionBoard -Force
}

function Update-DesktopLiveFrame([switch]$Force) {
  if (-not $script:UiState.AnsiEnabled) { return }
  if (-not $script:UiState.IntroPlayed) { Play-DesktopUiIntro }
  Render-DesktopMissionBoard -Force:$Force
}

function Write-DesktopUiCard {
  param(
    [string]$Title,
    [object[]]$Rows = @(),
    [int]$R = 139, [int]$G = 92, [int]$B = 246,
    [switch]$GradientTitle
  )
  $width = [Math]::Max(56, (Get-DesktopConsoleWidth))
  $inner = $width - 2
  $topLine = '╭' + ('─' * $inner) + '╮'
  $midLine = '├' + ('─' * $inner) + '┤'
  $botLine = '╰' + ('─' * $inner) + '╯'
  $border = { param([string]$s) Format-DesktopRgbText $s $R $G $B }
  $leftBar = (& $border '│')
  $rightBar = (& $border '│')

  $titleDisplay = if ($GradientTitle) { Format-DesktopBrandGradient $Title -Bold } else { Format-DesktopRgbText $Title $R $G $B -Bold }
  $titlePad = [Math]::Max(0, $inner - 2 - (Get-DesktopDisplayWidth $Title))

  [Console]::WriteLine('')
  [Console]::WriteLine((& $border $topLine))
  [Console]::WriteLine("$leftBar  $titleDisplay" + (' ' * $titlePad) + $rightBar)
  if ($Rows.Count -gt 0) {
    [Console]::WriteLine((& $border $midLine))
    foreach ($row in $Rows) {
      $label = [string]$row.Label
      $value = Limit-DesktopDisplayText ([string]$row.Value) ([Math]::Max(18, $inner - 16))
      $labelPad = Pad-DesktopDisplayText $label 11
      $plainLen = (Get-DesktopDisplayWidth $labelPad) + 2 + (Get-DesktopDisplayWidth $value)
      $trail = [Math]::Max(0, $inner - 2 - $plainLen)
      $lblOut = if ($row.LabelColor) {
        Format-DesktopRgbText $labelPad $row.LabelColor[0] $row.LabelColor[1] $row.LabelColor[2]
      } else {
        Format-DesktopRgbText $labelPad 148 163 184
      }
      $valOut = if ($row.ValueColor) {
        Format-DesktopRgbText $value $row.ValueColor[0] $row.ValueColor[1] $row.ValueColor[2]
      } else {
        Format-DesktopRgbText $value 226 232 240
      }
      [Console]::WriteLine("$leftBar  $lblOut  $valOut" + (' ' * $trail) + $rightBar)
    }
  }
  [Console]::WriteLine((& $border $botLine))
}

function Write-DesktopUiTimingBars {
  $items = @($script:UiState.Timings | Where-Object { $_.Seconds -ge 0 })
  if ($items.Count -eq 0) { return }
  $maxSec = ($items | Measure-Object -Property Seconds -Maximum).Maximum
  if (-not $maxSec -or $maxSec -le 0) { $maxSec = 0.01 }
  $barWidth = 18
  [Console]::WriteLine('')
  [Console]::WriteLine('  ' + (Format-DesktopRgbText '阶段耗时分布' 148 163 184 -Bold))
  foreach ($item in $items) {
    $ratio = [Math]::Min(1.0, $item.Seconds / $maxSec)
    $filled = [Math]::Max(1, [int][Math]::Round($ratio * $barWidth))
    $lbl = Pad-DesktopDisplayText (Limit-DesktopDisplayText $item.Label 22) 22
    $timeText = $item.Text.PadLeft(7)
    if ($script:UiState.AnsiEnabled) {
      $bar = (Format-DesktopBrandGradient ('█' * $filled)) + (Format-DesktopRgbText ('░' * ($barWidth - $filled)) 51 65 85)
      [Console]::WriteLine("    $(Format-DesktopRgbText $lbl 203 213 225)  $bar  $(Format-DesktopRgbText $timeText 148 163 184)")
    } else {
      $bar = ('#' * $filled) + ('.' * ($barWidth - $filled))
      [Console]::WriteLine("    $lbl  $bar  $timeText")
    }
  }
}

function Invoke-DesktopUiCelebrate {
  if (-not $script:UiState.AnsiEnabled -or -not $script:UiState.BoardMode) { return }
  for ($i = 0; $i -lt 8; $i++) {
    Render-DesktopMissionBoard -Force -Celebrate -OverridePercent 100
    Start-Sleep -Milliseconds 70
  }
}

function Invoke-DesktopUiPreview {
  Initialize-DesktopUi
  $script:UiState.Timer = [Diagnostics.Stopwatch]::StartNew()
  try {
    $meta = @(
      @{ Label = '工作区版本'; Value = 'v0.1.0  (main · preview)' },
      @{ Label = '安装目录';   Value = 'C:\Program Files\AI-CG-Studio' },
      @{ Label = '当前状态';   Value = '只读动画预览  |  不触发提权或写入' },
      @{ Label = '部署方案';   Value = '本机清单直写（演示）'; ValueColor = @(232, 121, 249) }
    )
    Set-DesktopUiHeaderMeta -Rows $meta -Badge 'PREVIEW MODE'
    if ($script:UiState.AnsiEnabled) {
      Play-DesktopUiIntro
    } else {
      Write-DesktopUiCard -Title '绘遇 HUIYU · 桌面端自动部署（动画预览）' -Rows $meta
    }
    $demo = @(
      @{ N = 1; Title = '本机编译与暂存最新构建'; Dur = '14.20s'; Subs = @('刷新数据预压缩','校验源码指纹','编译桌面宿主程序'); Feeds = @('Preparing catalog snapshot ...','Compiling huiyu-runtime v0.1.0 ...','Compiling huiyu-core v0.1.0 ...','Linking Huiyu.exe (desktop-local) ...','Staged payload verified.') },
      @{ N = 2; Title = '退出旧版宿主与网关';     Dur = '0.38s';  Subs = @('应用维护退出');                    Feeds = @('检测到桌面端运行中，正在优雅退出…','工作区锁已释放') },
      @{ N = 3; Title = '核验安装边界';           Dur = '0.12s';  Subs = @('写入前校验');                      Feeds = @('核对 SHA-256 绑定清单通过') },
      @{ N = 4; Title = '原子替换绑定差异文件';   Dur = '1.96s';  Subs = @('安装与资源同步');                  Feeds = @('跳过 2623 / 更新 346 / 删除 336','正在清理旧版随包文件…','原子交换完成') },
      @{ N = 5; Title = '完整性与内容库校验';     Dur = '1.55s';  Subs = @('内容快照导入核对');                Feeds = @('catalog check: integrity ok (v160)','已同步内容库更新 3 项') },
      @{ N = 6; Title = '启动桌面端并确认窗口';   Dur = '1.12s';  Subs = @('启动确认');                        Feeds = @('正在启动 Huiyu.exe …','窗口已可见（PID 演示）') }
    )
    foreach ($s in $demo) {
      Set-DesktopLiveStep -Current $s.N -Total 6 -Title $s.Title
      $feedIdx = 0
      $subIdx = 0
      $ticks = if ($s.N -eq 1) { 18 } elseif ($s.N -eq 4) { 12 } else { 7 }
      for ($i = 0; $i -lt $ticks; $i++) {
        if ($subIdx -lt $s.Subs.Count -and ($i % [Math]::Max(1, [int]($ticks / $s.Subs.Count)) -eq 0)) {
          Set-DesktopLiveStage $s.Subs[$subIdx]
          $subIdx++
        }
        if ($feedIdx -lt $s.Feeds.Count -and ($i % [Math]::Max(1, [int]($ticks / $s.Feeds.Count)) -eq 0)) {
          Push-DesktopUiFeed $s.Feeds[$feedIdx]
          $feedIdx++
        }
        if ($script:UiState.AnsiEnabled) {
          Render-DesktopMissionBoard -Force
          Start-Sleep -Milliseconds 70
        }
      }
      Complete-DesktopUiStep -Number $s.N -DurationText $s.Dur
      Add-DesktopLiveTiming -Label $s.Subs[-1] -DurationText $s.Dur
      if (-not $script:UiState.AnsiEnabled) {
        [Console]::WriteLine("  ✓ [$($s.N)/6] $($s.Title)  ($($s.Dur))")
      }
    }
    if ($script:UiState.AnsiEnabled) {
      Invoke-DesktopUiCelebrate
      $script:UiState.BoardMode = $false
      $script:UiState.LiveActive = $false
      Stop-DesktopLiveUi
    } else {
      Write-DesktopUiTimingBars
      Write-DesktopUiCard -Title '✓ 动画预览完成（未对系统做任何修改）' -Rows @(
        @{ Label = '渲染模式'; Value = '当前环境为非交互模式，已自动降级为纯文本' },
        @{ Label = '预览入口'; Value = 'deploy-desktop.bat -PreviewUi' }
      )
    }
  } finally {
    Stop-DesktopLiveUi
  }
}
