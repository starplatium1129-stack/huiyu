# 检测安装与构建状态，在提权前确定并绑定部署载荷。
# 由 deploy-desktop-quick.ps1 在入口作用域内加载。

function Get-DesktopProductVersion {
  (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
}
function Get-DesktopDeploySourcePolicy {
  $policyArgs = @((Join-Path $root 'scripts\lib\desktop-deploy-policy.ts'), '--check', $root)
  if ($AllowBranchDeploy) { $policyArgs += '--allow-branch' }
  if ($AllowDirtyDeploy) { $policyArgs += '--allow-dirty' }
  if ($UseInstaller -or $StartupRepair -or $InstallerPath) { $policyArgs += '--skip-source-policy' }
  $output = & node @policyArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "桌面部署源策略检查失败：$($output -join ' ')" }
  return ($output | Out-String | ConvertFrom-Json)
}
function Get-DesktopGitSummary {
  param($Policy)
  if ($Policy -and ($Policy.branch -or $Policy.head)) {
    $label = if ($Policy.branch) { $Policy.branch } else { 'detached' }
    $suffix = if (@($Policy.dirtyDeployFiles).Count -gt 0) {
      " · 部署域有 $(@($Policy.dirtyDeployFiles).Count) 项未提交改动"
    } elseif (@($Policy.ignoredNonDeployFiles).Count -gt 0) {
      " · 已排除 $(@($Policy.ignoredNonDeployFiles).Count) 项非部署路径"
    } else { '' }
    $text = if ($Policy.head) { "分支 $label @ $($Policy.head)$suffix" } else { "分支 $label$suffix" }
    $warning = if ($Policy.branch -ne 'main') {
      if ($AllowBranchDeploy) { "已通过 -AllowBranchDeploy 允许部署非 main 分支：$label" }
      elseif ($Policy.code -eq 'SKIPPED') { "当前位于分支 $label（使用固定安装包/修复模式，不编译分支源码）" }
      else { "当前位于非 main 分支：$label（默认不纳入部署范围）" }
    } else { '' }
    return [pscustomobject]@{ Text = $text; Warning = $warning }
  }
  return [pscustomobject]@{ Text = ''; Warning = '' }
}
function Get-DesktopDirectInstallEligibility {
  $version = Get-DesktopProductVersion
  if ($installDir -notmatch '^[a-zA-Z]:\\.+') {
    return [pscustomobject]@{ Eligible = $false; InstalledVersion = ''; Reason = '安装路径不是本机子目录，需通过安装包处理' }
  }
  $hostPath = Resolve-DesktopChildPath -Root $installDir -Relative 'Huiyu.exe'
  $uninstaller = Resolve-DesktopChildPath -Root $installDir -Relative 'uninstall.exe'
  if (-not [IO.File]::Exists($hostPath)) {
    if ([IO.File]::Exists((Resolve-DesktopChildPath -Root $installDir -Relative 'ai-cg-studio-desktop.exe'))) {
      return [pscustomobject]@{ Eligible = $false; InstalledVersion = ''; Reason = '旧版目录需通过安装包迁移，并更新快捷方式和安装登记' }
    }
    return [pscustomobject]@{ Eligible = $false; InstalledVersion = ''; Reason = '未检测到已安装的桌面宿主，需使用完整安装包' }
  }
  $installedVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($hostPath).ProductVersion
  if (-not [IO.File]::Exists($uninstaller)) {
    return [pscustomobject]@{ Eligible = $false; InstalledVersion = $installedVersion; Reason = '缺少卸载程序，需通过安装包修复登记' }
  }
  if ($installedVersion -ne $version) {
    return [pscustomobject]@{ Eligible = $false; InstalledVersion = $installedVersion; Reason = "版本变化（已装 v$installedVersion → 目标 v$version），需通过升级包更新安装登记" }
  }
  $versions = @('HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio') |
    ForEach-Object { Get-ItemProperty -LiteralPath $_ -ErrorAction SilentlyContinue } |
    Where-Object { $_.InstallLocation -and (Resolve-DesktopInstallDirectory $_.InstallLocation) -ieq $installDir } |
    Select-Object -ExpandProperty DisplayVersion -Unique
  if (@($versions).Count -ne 1 -or $versions -ne $version) {
    return [pscustomobject]@{ Eligible = $false; InstalledVersion = $installedVersion; Reason = '系统卸载登记版本与目标版本不一致，需通过安装包同步登记' }
  }
  $webview = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  foreach ($prefix in @('HKLM:\Software','HKLM:\Software\WOW6432Node','HKCU:\Software','HKCU:\Software\WOW6432Node')) {
    $installedWebview = (Get-ItemProperty -LiteralPath "$prefix\Microsoft\EdgeUpdate\Clients\$webview" -ErrorAction SilentlyContinue).pv
    $parsed = $null
    if ([Version]::TryParse($installedWebview, [ref]$parsed) -and $parsed.Major -gt 0) {
      return [pscustomobject]@{ Eligible = $true; InstalledVersion = $installedVersion; Reason = "已登记同版本（v$version）安装，可直接按清单快速直写差异" }
    }
  }
  return [pscustomobject]@{ Eligible = $false; InstalledVersion = $installedVersion; Reason = '未检测到 WebView2 运行时，需通过安装包引导安装' }
}

function Invoke-BoundDirectDeployment([string]$Action, [string]$Id, [string]$Sha256) {
  $arguments = @((Join-Path $root 'scripts\lib\desktop-direct-install.ts'), $Action, $root, $installDir, $Id)
  if ($Sha256) { $arguments += $Sha256 }
  $output = & node @arguments 2>&1
  if ($LASTEXITCODE -ne 0) { throw "本机绑定部署失败：$($output -join ' ')" }
  return ($output | Out-String | ConvertFrom-Json)
}
function Find-CurrentFullInstaller {
  $version = Get-DesktopProductVersion
  $name = "AI-CG-Studio_${version}_x64-full-setup.exe"
  $searchRoots = @((Join-Path $root 'runtime\desktop-updates'), $root)
  if ($env:USERPROFILE) { $searchRoots += (Join-Path $env:USERPROFILE 'Downloads') }
  $desktop = $profileDesktop
  if ($desktop) { $searchRoots += $desktop }
  foreach ($directory in ($searchRoots | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique)) {
    $candidate = Join-Path $directory $name
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return Get-Item -LiteralPath $candidate }
  }
  return $null
}
function Select-CurrentFullInstaller {
  param([string]$State)
  $version = Get-DesktopProductVersion
  $full = Find-CurrentFullInstaller
  if (-not $full) {
    throw "检测到$State，但未找到当前版本 $version 的完整安装包。`n请下载 AI-CG-Studio_${version}_x64-full-setup.exe 及同名 .deployment.json，放到 runtime\desktop-updates 或 Downloads；也可运行 deploy-desktop.bat -UseInstaller -InstallerPath <完整包>。"
  }
  $manifest = "$($full.FullName).deployment.json"
  if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) {
    throw "完整包缺少同名部署清单：$manifest。请从发行附件保留 .deployment.json 后再部署。"
  }
  $verification = & node (Join-Path $root 'scripts\lib\desktop-installer-binding.ts') verify $full.FullName 2>&1
  if ($LASTEXITCODE -ne 0) { throw "完整安装包校验失败：$($verification -join ' ')" }
  Write-Host "[desktop:auto] 使用当前版本完整包：$($full.FullName)" -ForegroundColor Cyan
  Write-DeploymentLog "[desktop:auto] 使用当前版本完整包：$($full.FullName)"
  return $full.FullName
}
function Complete-CurrentDeployment($VerifiedFiles = $null) {
  if ($null -ne $VerifiedFiles) {
    $summary = "[desktop:sync] 安装资源整体验证复用：跳过 $VerifiedFiles / 更新 0 / 删除 0 个文件，检测耗时 $($script:overallTimer.ElapsedMilliseconds) ms。"
    Write-Host $summary
    Write-DeploymentLog $summary
  }
  $allProcesses = @(Get-DesktopInstallationProcesses -InstallDir $installDir)
  $hosts = @($allProcesses | Where-Object { $_.ProcessName -in @('Huiyu','ai-cg-studio-desktop') })
  if ($hosts.Count -gt 1 -or ($hosts.Count -eq 0 -and $allProcesses.Count -gt 0)) {
    Write-Host "[desktop:auto] 检测到异常或重复桌面端实例（PID $($allProcesses.Id -join ', ')），正在自动清理 ..." -ForegroundColor Yellow
    Stop-DesktopForDeployment -InstallDir $installDir -ConfigRoot $configRoot
    $allProcesses = @()
    $hosts = @()
  }
  $elapsed = '{0:F1}s' -f $script:overallTimer.Elapsed.TotalSeconds
  if ($NoRestart) {
    Write-DeploymentLog '[desktop:auto] 已是最新，按 -NoRestart 不启动桌面端。'
    Write-DesktopSummary -Kind 'success' -Title "已是最新版本，无需部署（总耗时 $elapsed）" -Details @('按 -NoRestart 参数保持桌面端关闭。')
    return 0
  }
  if ($hosts.Count -eq 1) {
    $startup = Wait-DesktopDeploymentReady -InstallDir $installDir -ConfigRoot $configRoot -TimeoutSeconds 15
    Write-DeploymentLog "[desktop:ok] 已是最新，宿主和网关正在运行（PID $($startup.hostPid)）。"
    Write-DesktopSummary -Kind 'success' -Title "已是最新版本，无需重新安装（总耗时 $elapsed）" -Details @(
      "宿主与 Rust 网关正在运行（PID $($startup.hostPid)）",
      "安装目录：$installDir"
    )
    return 0
  }
  Write-Host '  ▸ 文件已是最新，无需重复安装，正在启动桌面端 ...' -ForegroundColor Cyan
  Write-DeploymentLog '[desktop:auto] 已是最新，无需重复安装；启动或唤起桌面端并确认窗口显示。'
  $started = Start-DesktopClientAndWait -Prefix '[desktop:auto]'
  $elapsed = '{0:F1}s' -f $script:overallTimer.Elapsed.TotalSeconds
  Write-DesktopSummary -Kind 'success' -Title "已是最新版本，桌面端已启动（总耗时 $elapsed）" -Details @(
    "运行状态：$($started.visible)（PID $($started.hostPid)）",
    "安装目录：$installDir"
  )
  return 0
}

function Test-DirectDeploymentCurrent($Plan) {
  return $Plan.mode -eq 'current' -and
    (Test-Path -LiteralPath (Join-Path $installDir 'System\Manifests\installed-resources.json') -PathType Leaf) -and
    -not ($SyncLocalModels -or $AdoptProjectCatalog -or $referenceIdList.Count)
}


function Find-StaleDeploymentScript {
  # Node 24 executes scripts/**/*.ts natively; only browser tools need emitted JS.
  $receipt = Join-Path $root '.cache\typescript-build\browser.json'
  if (-not (Test-Path -LiteralPath $receipt -PathType Leaf)) { return $receipt }
}

function Update-DesktopDeploymentScripts {
  # The parent has already validated the scripts before selecting a plan.
  if ($DeferRestart) { return }
  $stale = Find-StaleDeploymentScript
  if (-not $stale) { return }
  Write-Host "  · 更新部署辅助脚本（$stale） ..." -ForegroundColor DarkGray
  Push-Location $root
  try { Invoke-DesktopNpm -Arguments @('run','build:runtime') -PrettyConsole:$true }
  finally { Pop-Location }
}

Update-DesktopDeploymentScripts
$productVersion = Get-DesktopProductVersion
$installHost = Get-DesktopHostPath $installDir
if (($ResourcesOnly -or $StartupRepair) -and [IO.Path]::GetFileName($installHost) -ne 'Huiyu.exe') {
  throw '旧版安装需要先通过升级包迁移目录，之后可单独同步资源或修复快捷方式。'
}
$installationState = if (Test-Path -LiteralPath $installHost -PathType Leaf) { 'installed' } elseif ($installRegistered) { 'repair' } else { 'fresh' }
$directEligibility = Get-DesktopDirectInstallEligibility
$stateText = switch ($installationState) {
  'installed' {
    if ($directEligibility.InstalledVersion) { "已安装 v$($directEligibility.InstalledVersion)" } else { '已安装' }
  }
  'repair' { '安装登记存在但宿主缺失' }
  default { '未安装' }
}
$runningNow = @(Get-DesktopInstallationProcesses -InstallDir $installDir)
$runningHosts = @($runningNow | Where-Object { $_.ProcessName -in @('Huiyu','ai-cg-studio-desktop') })
$runningText = if ($runningHosts.Count) { "运行中（PID $($runningHosts.Id -join ', ')）" } elseif ($runningNow.Count) { '仅网关运行（宿主未运行）' } else { '未运行' }

$deployPolicy = if (-not $DeferRestart) { Get-DesktopDeploySourcePolicy } else { $null }
if (-not $DeferRestart) {
  $gitSummary = Get-DesktopGitSummary -Policy $deployPolicy
  Write-DesktopBanner -Version $productVersion -GitInfo $gitSummary.Text -BranchWarning $gitSummary.Warning -InstallDir $installDir -InstallState $stateText -RunningState $runningText
  Write-DeploymentLog "[desktop:detect] 版本 v$productVersion；安装目录：$installDir（$stateText；桌面端$runningText）"
  if ($deployPolicy) {
    Write-DeploymentLog "[desktop:policy] $($deployPolicy.code): $($deployPolicy.reason)"
    if (-not $deployPolicy.allowed) {
      Write-DeploymentLog "[desktop:failed] $($deployPolicy.reason)"
      $policyDetails = @($deployPolicy.reason) + @($deployPolicy.hints) + @("日志位置：$root\runtime\desktop-deploy-last.log")
      Write-DesktopSummary -Kind 'error' -Title '桌面部署已拦截（来源策略不满足）' -Details $policyDetails
      Publish-DeploymentLog
      $moduleExitCode = 2
      return
    }
  }
}

# Direct deployment is restricted to a registered machine install at the same
# version. Installers still own registration, version upgrades and repair.
if (-not ($UseInstaller -or $ResourcesOnly -or $StartupRepair -or $InstallerPath)) {
  $eligible = $directEligibility.Eligible
  if ($DirectInstall -and -not $eligible) { throw "本机直写条件已变化（$($directEligibility.Reason)），请从原入口重新选择部署。" }
  $DirectInstall = $eligible
}
if ($DirectInstall -and ($UseInstaller -or $ResourcesOnly -or $StartupRepair -or $InstallerPath)) { throw '本机直写不能与安装包、资源同步或修复组合' }
if ($DirectPlanId -or $DirectPlanSha256) {
  if (-not $DirectInstall -or $DirectPlanId -cnotmatch '^[a-f0-9]{32}$' -or $DirectPlanSha256 -cnotmatch '^[a-f0-9]{64}$') {
    throw '无效的直写部署清单绑定'
  }
}
if ($DirectInstall -and -not ($DirectPlanId -or $DeploymentPlanApplied)) {
  $needsRebuild = $ForceBuild.IsPresent
  $rebuildReason = if ($ForceBuild) { '已指定 -ForceBuild，强制执行本机重建' } else { '' }
  if (-not $needsRebuild) {
    $plan = Invoke-BoundDirectDeployment -Action prepare -Id ([Guid]::NewGuid().ToString('N'))
    if ($plan.mode -eq 'build') {
      if ($SkipBuild) { throw "-SkipBuild 无可复用构建：$($plan.reason)" }
      $needsRebuild = $true
      $rebuildReason = "本机构建需要更新（$($plan.reason)）"
    } else {
      $DirectPlanId = $plan.id
      $DirectPlanSha256 = $plan.sha256
      if (Test-DirectDeploymentCurrent $plan) {
        Write-DesktopDecision -Mode '已是最新（免提权、免构建）' -Reason "已安装的全部 $($plan.files) 项文件与当前源码和构建完全一致"
        try { $null = Complete-CurrentDeployment $plan.files; $moduleExitCode = 0; return } finally { Remove-DirectDeploymentPlan; Publish-DeploymentLog }
      }
      Write-DesktopDecision -Mode "本机清单直写（复用现有构建，更新 $($plan.changed) / $($plan.files) 项）" -Reason $directEligibility.Reason
      Write-DeploymentLog "[desktop:auto] 复用构建，按绑定清单直写 $($plan.changed) 项"
    }
  }
  if ($needsRebuild) {
    Write-DesktopDecision -Mode '本机快速构建 + 清单直写' -Reason $rebuildReason
    Write-DeploymentLog "[desktop:auto] 本机候选需要重建：$rebuildReason"
    # Run the build before UAC so compilation stays in normal user context and
    # build failures or zero-diff results never trigger an unnecessary UAC prompt.
    if (-not $isElevated) {
      if (@(Get-DesktopInstallationProcesses -InstallDir $installDir).Count -gt 0) {
        Write-Host '  · 检测到桌面端正在运行，构建完成进入写入阶段时将自动关闭。' -ForegroundColor DarkGray
      }
      Write-Host '[1/6] 正在本机编译与暂存最新构建（无需管理员权限）...' -ForegroundColor Cyan
      Write-DeploymentLog '[1/6] 正在本机编译与暂存最新构建 ...'
      Push-Location $root
      $previousForce = $env:AICS_DESKTOP_FORCE_BUILD
      try {
        if ($ForceBuild) { $env:AICS_DESKTOP_FORCE_BUILD = '1' }
        Invoke-DesktopNpm -Arguments @('run','build:tauri','--','--local','--direct') -PrettyConsole
      } finally { $env:AICS_DESKTOP_FORCE_BUILD = $previousForce; Pop-Location }
      $plan = Invoke-BoundDirectDeployment -Action prepare -Id ([Guid]::NewGuid().ToString('N'))
      if ($plan.mode -eq 'build') { throw "本机候选核验失败：$($plan.reason)" }
      $DirectPlanId = $plan.id
      $DirectPlanSha256 = $plan.sha256
      if (Test-DirectDeploymentCurrent $plan) {
        Write-Host '  ✓ 构建完成后与已安装文件完全一致，无需提权写入。' -ForegroundColor Green
        try { $null = Complete-CurrentDeployment $plan.files; $moduleExitCode = 0; return } finally { Remove-DirectDeploymentPlan; Publish-DeploymentLog }
      }
      Write-Host "  ✓ 构建完成，检测到 $($plan.changed) / $($plan.files) 项文件变化，准备写入安装目录。" -ForegroundColor Green
      Write-DeploymentLog "[desktop:auto] 构建完成，按绑定清单直写 $($plan.changed) / $($plan.files) 项"
    }
  }
  $DeploymentPlanApplied = $true
}

# Detect before UAC: an already-current install or a missing full installer must
# not require elevation, and the selected mode is passed to the child unchanged.
if (-not ($DirectInstall -or $UseInstaller -or $ResourcesOnly -or $StartupRepair -or $SkipBuild -or $ForceBuild -or $DeploymentPlanApplied -or $InstallerPath)) {
  $QuietInstall = $true
  $Cleanup = $true
  if ($installationState -eq 'fresh' -or $installationState -eq 'repair') {
    $InstallerPath = Select-CurrentFullInstaller -State $stateText
    $UseInstaller = $true
    Write-DesktopDecision -Mode '发行完整包安装 / 修复' -Reason $directEligibility.Reason
    Write-DeploymentLog '[desktop:auto] 选择：发行完整包安装/修复'
  } else {
    Write-Host '  · 正在核对源码、构建和已安装文件 ...' -ForegroundColor DarkGray
    $planJson = & node (Join-Path $root 'scripts\lib\desktop-build-binding.ts') --deployment-plan $root $installDir 1 2>&1
    if ($LASTEXITCODE -ne 0) { throw "部署检测失败：$($planJson -join ' ')" }
    $plan = ($planJson | Out-String) | ConvertFrom-Json
    $modeText = switch ($plan.mode) {
      'current' { '无需部署，仅确认运行状态' }
      'resources' { '仅同步已绑定静态资源' }
      'installer' { '复用已绑定升级包' }
      'package' { '复用原生构建，重新封装升级包' }
      'build' { '重新构建并安装升级包' }
      default { $plan.mode }
    }
    $combinedReason = if ($directEligibility.Reason) { "$($directEligibility.Reason)；$($plan.reason)" } else { [string]$plan.reason }
    Write-DesktopDecision -Mode $modeText -Reason $combinedReason
    Write-DeploymentLog "[desktop:auto] 选择：$modeText；原因：$combinedReason"
    switch ($plan.mode) {
      'current' {
        $missingLedger = (Test-Path -LiteralPath (Join-Path $installDir 'System\Manifests\bundled-resource-inventory.json')) -and
          -not (Test-Path -LiteralPath (Join-Path $installDir '.huiyu-installed-resources.json'))
        if ($missingLedger -or $SyncLocalModels -or $AdoptProjectCatalog -or $referenceIdList.Count) {
          Write-Host '  ▸ 程序已是最新，转为资源同步以执行指定的维护操作。' -ForegroundColor Cyan
          $ResourcesOnly = $true
          $SkipBuild = $true
          $QuietInstall = $false
        } else {
          try { $null = Complete-CurrentDeployment $plan.fileCount; $moduleExitCode = 0; return } finally { Publish-DeploymentLog }
        }
      }
      'resources' {
        $ResourcesOnly = $true
        $SkipBuild = $true
        $QuietInstall = $false
      }
      'installer' {
        if (-not $plan.installer) { throw '部署检测选择了升级包，但没有返回安装包路径。' }
        $UseInstaller = $true
        $InstallerPath = $plan.installer
      }
      'package' { $SkipBuild = $true }
      'build' { }
      default { throw "未知的部署选择：$($plan.mode)" }
    }
  }
  $DeploymentPlanApplied = $true
} elseif (-not $DeferRestart -and -not $DirectInstall) {
  $manualMode = if ($StartupRepair) { '启动修复（快捷方式与 WebView 缓存）' }
    elseif ($ResourcesOnly) { '仅同步静态资源' }
    elseif ($UseInstaller) { '使用指定安装包部署' }
    elseif ($ForceBuild) { '强制重新构建并安装' }
    elseif ($SkipBuild) { '复用已有构建并封装安装' }
    else { '自定义参数部署' }
  Write-DesktopDecision -Mode $manualMode -Reason '按传入命令行参数执行'
}

if ($StartupRepair -and ($UseInstaller -or $AdoptProjectCatalog)) { throw '-StartupRepair 不能与 -UseInstaller 或 -AdoptProjectCatalog 同时使用' }
if ($ResourcesOnly -and $UseInstaller) { throw '-ResourcesOnly 与 -UseInstaller 不能同时使用' }
$buildUpgrade = -not ($DirectInstall -or $UseInstaller -or $ResourcesOnly -or $StartupRepair)
if ($ForceBuild -and ((-not $buildUpgrade -and -not $DirectInstall) -or $SkipBuild)) { throw '-ForceBuild 仅用于默认部署，不能与显式复用/修复模式组合' }
$installWithPackage = $UseInstaller -or $buildUpgrade
if ($QuietInstall -and -not ($installWithPackage -or $DirectInstall)) { throw '-QuietInstall 不适用于资源同步或修复' }
if ($InstallerPath -and -not $UseInstaller) { throw '-InstallerPath 仅可与 -UseInstaller 一起使用' }
$setup = $null
if ($UseInstaller) {
  $setup = if ($InstallerPath) { Get-Item -LiteralPath $InstallerPath -ErrorAction Stop } else {
    $version = Get-DesktopProductVersion
    Get-ChildItem -Path (Join-Path $root 'runtime\desktop-updates') -Filter "*_${version}_x64*-upgrade-setup.exe" -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
  }
  if (-not $setup) { throw '没有当前版本的升级包；去掉 -UseInstaller 先构建升级包。首次安装/修复请用 -InstallerPath 明确选择发行完整包。' }
  if ($setup.PSIsContainer -or $setup.Extension -ine '.exe') { throw 'InstallerPath 必须指向已验收的 EXE 安装包' }
  # Keep the exact candidate across UAC, even if another build finishes meanwhile.
  $InstallerPath = $setup.FullName
}
function Assert-FixedInstaller {
  param([switch]$Installed)
  $bindingArgs = @((Join-Path $root 'scripts\lib\desktop-installer-binding.ts'), 'verify', $InstallerPath, $InstallerManifestSha256)
  if ($Installed) { $bindingArgs += $installDir }
  $verification = & node @bindingArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "DESKTOP_INSTALLER_BINDING: 固定安装包、校验清单或已安装文件不匹配。$($verification -join ' ')" }
}
function Freeze-FixedInstaller {
  param([string]$Candidate)
    # Older packages gain a portable manifest from their original verified build
    # record and host bytes, without reading current application source or SDK.
    $preparedInstaller = & node (Join-Path $root 'scripts\lib\desktop-installer-binding.ts') prepare $Candidate $root
    if ($LASTEXITCODE -ne 0) { throw '指定安装包的固定身份无法确认；未关闭应用。' }
    $manifestHash = ($preparedInstaller | ConvertFrom-Json).manifestSha256
    $deploymentCopy = Resolve-DesktopChildPath -Root $root -Relative ('runtime\desktop-deploy-packages\' + [Guid]::NewGuid().ToString('N'))
    $frozenInstaller = & node (Join-Path $root 'scripts\lib\desktop-installer-binding.ts') freeze $Candidate $deploymentCopy $manifestHash
    if ($LASTEXITCODE -ne 0) { throw '本次安装包副本无法确认；未关闭应用。' }
    return ($frozenInstaller | ConvertFrom-Json)
}
if ($UseInstaller) {
  if (-not $InstallerManifestSha256) {
    $selectedInstaller = Freeze-FixedInstaller -Candidate $InstallerPath
    $InstallerPath = $selectedInstaller.installer
    $InstallerManifestSha256 = $selectedInstaller.manifestSha256
    $setup = Get-Item -LiteralPath $InstallerPath
  }
  Assert-FixedInstaller
}
