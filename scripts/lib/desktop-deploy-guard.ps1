# Controlled host maintenance plus read-only verification. The host owns flush,
# drain and child teardown when available; during deployment, Stop-DesktopForDeployment
# falls back to closing and stopping processes inside the verified InstallDir only.
function Get-DesktopInstallationProcesses {
  param([string]$InstallDir)
  $installRoot = [IO.Path]::GetFullPath($InstallDir)
  $executables = @(
    (Join-Path $installRoot 'Huiyu.exe'),
    (Join-Path $installRoot 'Engine\huiyu-runtime.exe'),
    (Join-Path $installRoot 'Engine\Node\node.exe'),
    (Join-Path $installRoot 'Bin\huiyu-cli.exe'),
    (Join-Path $installRoot 'Bin\huiyu-mcp.exe'),
    (Join-Path $installRoot 'Bin\cli-anything-huiyu.exe'),
    (Join-Path $installRoot 'gateway\tools\cli-anything-huiyu\cli-anything-huiyu.exe'),
    (Join-Path $installRoot 'ai-cg-studio-desktop.exe'),
    (Join-Path $installRoot 'gateway\huiyu-runtime.exe'),
    (Join-Path $installRoot 'gateway\qq-sdk\node.exe')
  )
  @(Get-Process -Name 'Huiyu','huiyu-cli','huiyu-mcp','cli-anything-huiyu','ai-cg-studio-desktop','huiyu-runtime','node' -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $executables -contains $_.Path })
}

function Get-DesktopMaintenanceIdentity {
  param([string]$InstallDir, [string]$ConfigRoot)
  $hosts = @(Get-DesktopInstallationProcesses -InstallDir $InstallDir | Where-Object { $_.ProcessName -in @('Huiyu','ai-cg-studio-desktop') })
  if ($hosts.Count -gt 1) {
    throw "DESKTOP_DUPLICATE_HOSTS: 同一安装有多个宿主（PID $($hosts.Id -join ', ')）；请从托盘退出全部实例后重试。未向任何宿主发送请求。"
  }
  $capability = Join-Path $ConfigRoot 'desktop-maintenance.json'
  if (-not (Test-Path -LiteralPath $capability)) {
    throw 'DESKTOP_MAINTENANCE_UNSUPPORTED: 此运行版本未提供受控维护退出；请从托盘正常退出后重试。未调用未知CLI或停止任何进程。'
  }
  $file = Get-Item -LiteralPath $capability
  if ($file.Length -gt 4096 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'DESKTOP_MAINTENANCE_IDENTITY: 能力描述无效。' }
  $identity = Get-Content -LiteralPath $capability -Raw -Encoding UTF8 | ConvertFrom-Json
  $expected = Get-DesktopHostPath ([IO.Path]::GetFullPath($InstallDir))
  if ($identity.protocolVersion -ne 1 -or $identity.instanceId -notmatch '^[a-f0-9]{64}$' -or
      ($identity.hostPid -isnot [int] -and $identity.hostPid -isnot [long]) -or
      $identity.hostPid -le 0 -or $identity.hostPid -gt [int]::MaxValue -or $identity.executable -ine $expected -or
      $identity.startedAtFiletime -notmatch '^\d{16,20}$' -or
      $identity.instanceNamespace -notmatch '^com\.aics\.studio(?:\.maintenance\.[a-f0-9]{64})?$') { throw 'DESKTOP_MAINTENANCE_IDENTITY: 能力描述与本次安装不匹配。' }
  $hostProcess = Get-Process -Id $identity.hostPid -ErrorAction SilentlyContinue
  if (-not $hostProcess -or $hostProcess.Path -ine $expected -or
      $hostProcess.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -ne $identity.startedAtFiletime) {
    throw 'DESKTOP_MAINTENANCE_IDENTITY: 运行实例已变化；未向未知进程发送请求。'
  }
  $identity
}

function Invoke-DesktopMaintenance {
  param([Parameter(Mandatory=$true)][string]$InstallDir,
        [Parameter(Mandatory=$true)][string]$ConfigRoot,
        [ValidateSet('status','shutdown')][string]$Command,
        [int]$TimeoutSeconds = 75)
  $identity = Get-DesktopMaintenanceIdentity -InstallDir $InstallDir -ConfigRoot $ConfigRoot
  $directory = Join-Path $ConfigRoot 'desktop-maintenance'
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  if ((Get-Item -LiteralPath $directory).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'DESKTOP_MAINTENANCE_PATH: 请求目录不能是重解析路径。' }
  $requestId = [Guid]::NewGuid().ToString('N')
  $requestPath = Join-Path $directory "$requestId.request.json"
  $responsePath = Join-Path $directory "$requestId.response.json"
  $request = @{requestId=$requestId;instanceId=$identity.instanceId;hostPid=$identity.hostPid;command=$Command} | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($requestPath, $request, (New-Object Text.UTF8Encoding($false)))
  $client = $null
  try {
    $client = Start-Process -FilePath $identity.executable -ArgumentList @('--desktop-maintenance',$Command,'--maintenance-request',$requestId,'--maintenance-namespace',$identity.instanceNamespace) -WindowStyle Hidden -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
      if (Test-Path -LiteralPath $responsePath) {
        $responseFile = Get-Item -LiteralPath $responsePath
        if ($responseFile.Length -gt 4096 -or ($responseFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'DESKTOP_MAINTENANCE_RECEIPT: 回执体积或文件类型无效。' }
        $receipt = Get-Content -LiteralPath $responsePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($receipt.requestId -ne $requestId -or $receipt.instanceId -ne $identity.instanceId -or
            $receipt.hostPid -ne $identity.hostPid -or $receipt.startedAtFiletime -ne $identity.startedAtFiletime -or
            $receipt.instanceNamespace -ne $identity.instanceNamespace -or
            $receipt.executable -ine $identity.executable -or $receipt.protocolVersion -ne 1) { throw 'DESKTOP_MAINTENANCE_RECEIPT: 回执身份不匹配。' }
        return $receipt
      }
      if ($client.HasExited -and $client.ExitCode -ne 0) { throw "DESKTOP_MAINTENANCE_CLIENT: 请求进程退出 $($client.ExitCode)，部署已停止。" }
      Start-Sleep -Milliseconds 100
    }
    throw 'DESKTOP_MAINTENANCE_TIMEOUT: 无法确认受控退出；安装未开始，进程与锁均未强制清理。'
  } finally {
    # Old single-instance clients may block in SendMessageW. Reap only the
    # transient CLI we started, never the verified host or its gateway.
    if ($client) {
      try { if (-not $client.WaitForExit(1000)) { $client.Kill() } }
      finally { $client.Dispose() }
    }
    foreach ($ownedRequestFile in @($requestPath, $responsePath)) {
      if (Test-Path -LiteralPath $ownedRequestFile) { Remove-Item -LiteralPath $ownedRequestFile -Force }
    }
  }
}

function Assert-DesktopMaintenanceAvailable {
  param([string]$InstallDir, [string]$ConfigRoot)
  $receipt = Invoke-DesktopMaintenance -InstallDir $InstallDir -ConfigRoot $ConfigRoot -Command status -TimeoutSeconds 15
  if ($receipt.state -notin @('ready', 'starting')) {
    throw "DESKTOP_MAINTENANCE_UNAVAILABLE: $($receipt.state) / $($receipt.reason)。未开始构建或安装，请先完成现有维护或从托盘退出。"
  }
}

function Stop-DesktopForDeployment {
  param([string]$InstallDir, [string]$ConfigRoot)
  $installRoot = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\', '/')
  $running = @(Get-DesktopInstallationProcesses -InstallDir $installRoot)
  if (@($running | Where-Object { $_.ProcessName -in @('huiyu-cli','huiyu-mcp','cli-anything-huiyu') }).Count) {
    throw '安装目录中的 CLI 或 MCP 正在使用，请先退出对应工具。'
  }
  if ($running.Count -gt 0) {
    Write-Host "[desktop:auto] 检测到桌面端正在运行（PID $($running.Id -join ', ')），正在自动关闭 ..." -ForegroundColor Cyan
    $hosts = @($running | Where-Object { $_.ProcessName -in @('Huiyu','ai-cg-studio-desktop') })
    if ($hosts.Count -eq 1) {
      try {
        $receipt = Invoke-DesktopMaintenance -InstallDir $installRoot -ConfigRoot $ConfigRoot -Command shutdown -TimeoutSeconds 12
        if ($receipt.state -eq 'drained') {
          $deadline = [DateTime]::UtcNow.AddSeconds(12)
          while (@(Get-DesktopInstallationProcesses -InstallDir $installRoot).Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 100
          }
        } else {
          Write-Host "[desktop:warn] 维护退出未完成（$($receipt.state)），改为自动关闭桌面端进程 ..." -ForegroundColor Yellow
        }
      } catch {
        Write-Host "[desktop:warn] 受控维护退出不可用，改为自动关闭桌面端进程 ..." -ForegroundColor Yellow
      }
    }

    $remainingHosts = @(Get-DesktopInstallationProcesses -InstallDir $installRoot | Where-Object { $_.ProcessName -in @('Huiyu','ai-cg-studio-desktop') })
    if ($remainingHosts.Count -gt 0) {
      foreach ($proc in $remainingHosts) {
        try { $null = $proc.CloseMainWindow() } catch { }
      }
      $deadline = [DateTime]::UtcNow.AddSeconds(3)
      while (@(Get-DesktopInstallationProcesses -InstallDir $installRoot).Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 100
      }
    }

    $remaining = @(Get-DesktopInstallationProcesses -InstallDir $installRoot)
    if (@($remaining | Where-Object { $_.ProcessName -in @('huiyu-cli','huiyu-mcp','cli-anything-huiyu','node') }).Count) {
      throw '命令行或扩展进程仍在使用安装文件，请退出对应工具后重试。'
    }
    if ($remaining.Count -gt 0) {
      Write-Host "[desktop:auto] 正在结束残留桌面端进程（PID $($remaining.Id -join ', ')）..." -ForegroundColor Yellow
      foreach ($proc in $remaining) {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
      }
      $deadline = [DateTime]::UtcNow.AddSeconds(8)
      while (@(Get-DesktopInstallationProcesses -InstallDir $installRoot).Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 100
      }
    }
  }

  # Also stop any lingering workspace owner process belonging strictly to this install dir.
  foreach ($name in @('workspace-active.json', 'workspace-candidate.json')) {
    $pointerPath = Join-Path $ConfigRoot $name
    if (-not (Test-Path -LiteralPath $pointerPath)) { continue }
    try {
      $pointer = Get-Content -LiteralPath $pointerPath -Raw -Encoding UTF8 | ConvertFrom-Json
      $workspaceId = $pointer.workspaceId
      if ($workspaceId -isnot [string] -or $workspaceId -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$') { continue }
      $owner = Join-Path (Join-Path (Join-Path $ConfigRoot 'workspaces') $workspaceId) '.workspace-owner.json'
      if (-not (Test-Path -LiteralPath $owner)) { continue }
      $record = Get-Content -LiteralPath $owner -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($record.pid -isnot [int] -or $record.pid -le 0) { continue }
      $ownerProc = Get-CimInstance Win32_Process -Filter "ProcessId=$($record.pid)" -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($ownerProc -and $ownerProc.ExecutablePath -and $ownerProc.ExecutablePath.StartsWith($installRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
        try { Stop-Process -Id $record.pid -Force -ErrorAction SilentlyContinue } catch { }
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        while ((Get-Process -Id $record.pid -ErrorAction SilentlyContinue) -and [DateTime]::UtcNow -lt $deadline) {
          Start-Sleep -Milliseconds 100
        }
      }
    } catch { }
  }

  Assert-DesktopDeploymentStopped -InstallDir $installRoot -ConfigRoot $ConfigRoot
  if ($running.Count -gt 0) {
    Write-Host '[desktop:ok] 桌面端已自动关闭，继续部署。' -ForegroundColor Green
  }
}

function Wait-DesktopDeploymentReady {
  param([string]$InstallDir, [string]$ConfigRoot, [int]$TimeoutSeconds = 120)
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  $lastFailure = 'DESKTOP_STARTING'
  while ([DateTime]::UtcNow -lt $deadline) {
    try {
      $status = Invoke-DesktopMaintenance -InstallDir $InstallDir -ConfigRoot $ConfigRoot -Command status -TimeoutSeconds 5
      if ($status.state -eq 'ready') { return $status }
      if ($status.state -eq 'blocked') { throw 'DESKTOP_MAINTENANCE_BLOCKED' }
      $lastFailure = [string]$status.state
    } catch { $lastFailure = $_.Exception.Message }
    Start-Sleep -Milliseconds 500
  }
  throw "DESKTOP_STARTUP_UNCONFIRMED: $lastFailure。安装已完成，但启动未获身份验证；未停止应用或删除资料。"
}

function Show-DesktopDeploymentWindow {
  param([string]$InstallDir, [string]$ConfigRoot, [int]$HostPid)
  $identity = Get-DesktopMaintenanceIdentity -InstallDir $InstallDir -ConfigRoot $ConfigRoot
  if ($identity.hostPid -ne $HostPid) { throw 'DESKTOP_MAINTENANCE_IDENTITY: 启动确认后运行实例已变化，未操作未知窗口。' }
  $mode = 'companion'
  $preferences = Join-Path $ConfigRoot 'companion-preferences.json'
  if (Test-Path -LiteralPath $preferences -PathType Leaf) {
    $file = Get-Item -LiteralPath $preferences
    if ($file.Length -le 16384 -and -not ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      $preference = (Get-Content -LiteralPath $preferences -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction SilentlyContinue).startupMode
      if ($preference -in @('atelier', 'both', 'tray')) { $mode = $preference }
    }
  }
  if ($mode -eq 'tray') { return '已按设置启动到托盘' }
  $title = if ($mode -eq 'atelier') { '绘遇 · HUIYU' } else { '绘遇 Companion' }
  if (-not ('HuiyuDesktopDeploymentWindow' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class HuiyuDesktopDeploymentWindow {
  private delegate bool EnumWindowProc(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr data);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
  public static IntPtr Find(uint hostPid, string expectedTitle) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr window, IntPtr data) {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner != hostPid) return true;
      var title = new StringBuilder(256);
      GetWindowText(window, title, title.Capacity);
      if (title.ToString() != expectedTitle) return true;
      found = window;
      return false;
    }, IntPtr.Zero);
    return found;
  }
  public static void Show(IntPtr window) {
    // A hidden launcher can override the app's first ShowWindow call. Repeat
    // after authenticated readiness; restore only minimized windows.
    ShowWindowAsync(window, IsIconic(window) ? 9 : 5);
    SetForegroundWindow(window);
  }
  public static bool IsShown(IntPtr window) {
    return IsWindowVisible(window) && !IsIconic(window);
  }
}
'@
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  $requestedWindow = [IntPtr]::Zero
  while ([DateTime]::UtcNow -lt $deadline) {
    $window = [HuiyuDesktopDeploymentWindow]::Find([uint32]$HostPid, $title)
    if ($window -ne [IntPtr]::Zero) {
      if ($window -ne $requestedWindow) {
        [HuiyuDesktopDeploymentWindow]::Show($window)
        $requestedWindow = $window
      } elseif ([HuiyuDesktopDeploymentWindow]::IsShown($window)) { return "$title 窗口已显示" }
    }
    Start-Sleep -Milliseconds 100
  }
  throw "DESKTOP_WINDOW_UNCONFIRMED: 宿主与网关已就绪，但未确认 $title 窗口可见。"
}

function Assert-DesktopDeploymentStopped {
  param([Parameter(Mandatory=$true)][string]$InstallDir,
        [Parameter(Mandatory=$true)][string]$ConfigRoot)

  $installRoot = [IO.Path]::GetFullPath($InstallDir)
  $running = @(Get-DesktopInstallationProcesses -InstallDir $installRoot)
  if ($running.Count -gt 0) {
    throw 'DESKTOP_RUNNING: 请从托盘选择“退出 Companion”，等待网关退出后重新部署；隐藏窗口不等于退出。此次未停止任何进程。'
  }

  foreach ($name in @('workspace-active.json', 'workspace-candidate.json')) {
    $pointerPath = Join-Path $ConfigRoot $name
    if (-not (Test-Path -LiteralPath $pointerPath)) { continue }
    $pointer = Get-Content -LiteralPath $pointerPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $workspaceId = $pointer.workspaceId
    if ($workspaceId -isnot [string] -or $workspaceId -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$') {
      throw "WORKSPACE_POINTER_INVALID: $name 的工作区身份无效，部署已停止。"
    }
    $owner = Join-Path (Join-Path (Join-Path $ConfigRoot 'workspaces') $workspaceId) '.workspace-owner.json'
    if (Test-Path -LiteralPath $owner) {
      $owner = Resolve-DesktopChildPath -Root $ConfigRoot -Relative "workspaces\$workspaceId\.workspace-owner.json"
      $ownerFile = Get-Item -LiteralPath $owner
      if ($ownerFile.Length -gt 4096) { throw 'WORKSPACE_OWNER_INVALID: 占用记录过大，保留记录并停止部署。' }
      $record = Get-Content -LiteralPath $owner -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($record.workspaceId -ne $workspaceId -or $record.pid -isnot [int] -or $record.pid -le 0 -or
          $record.nonce -isnot [string] -or -not $record.nonce -or $record.startedAt -isnot [long]) {
        throw 'WORKSPACE_OWNER_INVALID: 占用记录身份无效，保留记录并停止部署。'
      }
      $ownerProcesses = @(Get-CimInstance Win32_Process -Filter "ProcessId=$($record.pid)" -ErrorAction Stop)
      if ($ownerProcesses.Count -gt 0) {
        throw "WORKSPACE_LOCK_REMAINS: 工作区 $workspaceId 的占用进程 $($record.pid) 仍在运行，请先正常退出。"
      }
      # Keep the record intact. The repaired host independently proves process
      # exit and retires this exact file handle on its following normal startup.
      Write-Host "[desktop:recovery] 旧工作区进程 $($record.pid) 已退出；保留占用记录，交由安装后的宿主恢复。" -ForegroundColor Yellow
    }
  }
}

# A resource refresh cannot replace executable/runtime dependencies. Both sides
# must be plain files in their explicit roots; missing Rust layouts need install.
function Resolve-DesktopChildPath {
  param([string]$Root, [string]$Relative)
  $base = [IO.Path]::GetFullPath($Root).TrimEnd('\','/')
  $target = [IO.Path]::GetFullPath((Join-Path $base $Relative))
  if (-not $target.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'DESKTOP_PATH_ESCAPE' }
  $current = $base
  foreach ($part in @('') + $Relative.Split([char[]]'\/')) {
    if ($part) { $current = Join-Path $current $part }
    if (Test-Path -LiteralPath $current) {
      if ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'DESKTOP_LINK_UNSUPPORTED' }
    }
  }
  return $target
}
# Windows PowerShell may inherit a pwsh-only PSModulePath. Hash through .NET so
# dependency verification never relies on module discovery or weaker fallbacks.
function Get-DesktopFileSha256 {
  param([string]$Path)
  $stream = [IO.File]::OpenRead($Path)
  try {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '') }
    finally { $algorithm.Dispose() }
  } finally { $stream.Dispose() }
}

# Tauri 2.12 stamps the NSIS copy with NSS, then restores the build EXE to UNK.
# Derive that single documented transformation from the bound source bytes;
# the installed image still has to match its full SHA-256, with no other edits.
# Retire this derivation when the build receipt binds the packaged host directly.
# https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.0/crates/tauri-bundler/src/bundle.rs
function Get-DesktopNsisHostSha256 {
  param([string]$Path)
  $bytes = [IO.File]::ReadAllBytes($Path)
  $marker = '__TAURI_BUNDLE_TYPE_VAR_UNK'
  $text = [Text.Encoding]::ASCII.GetString($bytes)
  $offset = $text.IndexOf($marker, [StringComparison]::Ordinal)
  if ($offset -lt 0 -or $text.IndexOf($marker, $offset + $marker.Length, [StringComparison]::Ordinal) -ge 0) {
    throw 'DESKTOP_BUNDLE_MARKER_INVALID: Expected one unpatched Tauri bundle marker; rebuild with the verified NSIS toolchain.'
  }
  $replacement = [Text.Encoding]::ASCII.GetBytes('__TAURI_BUNDLE_TYPE_VAR_NSS')
  [Buffer]::BlockCopy($replacement, 0, $bytes, $offset, $replacement.Length)
  $algorithm = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($algorithm.ComputeHash($bytes)).Replace('-', '') }
  finally { $algorithm.Dispose() }
}

function Assert-DesktopRuntimeMatches {
  param([string]$StageGateway, [string]$InstallDir, [string]$HostExecutable)
  $pairs = @(@{ Source = $HostExecutable; Target = (Resolve-DesktopChildPath $InstallDir 'Huiyu.exe'); NsisHost = $true })
  foreach ($name in @('Engine\huiyu-runtime.exe','Engine\native\libvips-42.dll',
      'System\Installer\ResourceCleanup.exe','Bin\huiyu-cli.exe','Bin\huiyu-mcp.exe','Bin\cli-anything-huiyu.exe')) {
    $pairs += @{ Source = (Resolve-DesktopChildPath $StageGateway $name); Target = (Resolve-DesktopChildPath $InstallDir $name) }
  }
  foreach ($pair in $pairs) {
    if (-not (Test-Path -LiteralPath $pair.Source -PathType Leaf) -or -not (Test-Path -LiteralPath $pair.Target -PathType Leaf)) { throw 'DESKTOP_FULL_INSTALL_REQUIRED: Rust runtime/native dependency missing; use -UseInstaller.' }
    if ((Get-Item -LiteralPath $pair.Source).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'DESKTOP_LINK_UNSUPPORTED' }
    $expected = if ($pair.NsisHost) { Get-DesktopNsisHostSha256 -Path $pair.Source } else { Get-DesktopFileSha256 -Path $pair.Source }
    if ($expected -ne (Get-DesktopFileSha256 -Path $pair.Target)) { throw 'DESKTOP_FULL_INSTALL_REQUIRED: executable or DLL differs; use -UseInstaller.' }
  }
}

function Invoke-DesktopResourceCleanup {
  param([string]$Root, [string]$InstallDir, [string]$StageGateway, [switch]$InstalledFromPackage, [switch]$DirectFromBuild, [string]$InstallerPath)
  $gateway = $InstallDir
  if ($InstalledFromPackage) {
    $bound = Get-Content -LiteralPath "$InstallerPath.deployment.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $inventoryBound = @($bound.files | Where-Object { $_.path -eq 'System/Manifests/bundled-resource-inventory.json' }).Count -eq 1 -and
      @($bound.files | Where-Object { $_.path -eq 'System/Installer/ResourceCleanup.exe' }).Count -eq 1
    if (-not $inventoryBound) {
      Write-Host '[desktop:cleanup] 所选旧安装包没有资源清单，保留无法核验的旧文件。' -ForegroundColor Yellow
      return
    }
  } else {
    $staged = Resolve-DesktopChildPath -Root $StageGateway -Relative 'System\Manifests\bundled-resource-inventory.json'
    $installed = Resolve-DesktopChildPath -Root $gateway -Relative 'System\Manifests\bundled-resource-inventory.json'
    if ((Get-DesktopFileSha256 $staged) -ne (Get-DesktopFileSha256 $installed)) { throw 'DESKTOP_RESOURCE_INVENTORY: 已安装的资源清单与构建不一致，未清理旧文件。' }
  }
  # A verified portable manifest can bootstrap installations predating the ledger.
  $legacy = @()
  $directory = Join-Path $Root 'runtime\desktop-updates'
  $ledger = Resolve-DesktopChildPath -Root $InstallDir -Relative 'System\Manifests\installed-resources.json'
  if ((-not $DirectFromBuild -or -not (Test-Path -LiteralPath $ledger -PathType Leaf)) -and
      (Test-Path -LiteralPath $directory -PathType Container)) {
    foreach ($manifest in @(Get-ChildItem -LiteralPath $directory -Filter '*.deployment.json' -File)) {
      $candidate = $manifest.FullName -replace '\.deployment\.json$', ''
      if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
      $previousPreference = $ErrorActionPreference
      try {
        $ErrorActionPreference = 'Continue'
        $verification = & node (Join-Path $Root 'scripts\lib\desktop-installer-binding.ts') verify $candidate 2>&1
        $verifyExitCode = $LASTEXITCODE
      } finally { $ErrorActionPreference = $previousPreference }
      if ($verifyExitCode -ne 0) { continue }
      $verified = ($verification | Out-String) | ConvertFrom-Json
      $legacy += @($manifest.FullName, [string]$verified.manifestSha256)
    }
  }
  $cleaner = Resolve-DesktopChildPath -Root $gateway -Relative 'System\Installer\ResourceCleanup.exe'
  $previousPreference = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $output = & $cleaner $InstallDir @legacy 2>&1
    $cleanExitCode = $LASTEXITCODE
  } finally { $ErrorActionPreference = $previousPreference }
  $removed = $null
  foreach ($line in $output) {
    Write-Host "[desktop:cleanup] $line"
    if ($line.ToString() -match '^已清理旧版随包文件 (\d+) 个') { $removed = [int]$Matches[1] }
  }
  if ($cleanExitCode -ne 0) { throw "旧资源清理未完成，退出码 $cleanExitCode" }
  return $removed
}
