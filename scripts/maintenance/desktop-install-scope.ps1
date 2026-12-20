# Read-only migration preflight. Independent from deploy: never elevate, write
# the registry, start an installer, inspect workspaces or remove an old product.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw 'This preflight reads the current Windows user and machine registrations.'
}
$local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if (-not $local) { throw 'LocalApplicationData is not available.' }
$planned = [IO.Path]::Combine($local, 'HUIYU')
$rows = @()
$blocked = @()
$keyName = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio'
$views = @([Microsoft.Win32.RegistryView]::Registry32)
if ([Environment]::Is64BitOperatingSystem) { $views += [Microsoft.Win32.RegistryView]::Registry64 }
foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
  foreach ($view in $views) {
    $base = $key = $null
    try {
      $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
      $key = $base.OpenSubKey($keyName, $false)
      if ($null -eq $key) { continue }
      $location = ([string]$key.GetValue('InstallLocation', '')).Trim().Trim('"')
      if ($location -notmatch '^[A-Za-z]:[\\/].+' -or $location -match '[\x00-\x1f"]') {
        throw 'Missing or invalid local InstallLocation.'
      }
      $location = [IO.Path]::GetFullPath($location).TrimEnd([char[]]@('\','/'))
      if ($location -notmatch '^[A-Za-z]:[\\/].+') { throw 'Refusing a drive root.' }
      $rows += [pscustomobject]@{ scope = [string]$hive; view = [string]$view; directory = $location; version = [string]$key.GetValue('DisplayVersion', '') }
    } catch {
      $blocked += ("{0}/{1}: {2}" -f $hive,$view,$_.Exception.Message)
    } finally {
      if ($null -ne $key) { $key.Dispose() }
      if ($null -ne $base) { $base.Dispose() }
    }
  }
}
# The same HKCU entry can be visible in both registry views. Different
# versions or mixed HKCU/HKLM are not a single owned installation.
$identities = @($rows | Sort-Object scope,directory,version -Unique)
if ($blocked.Count -gt 0 -or $identities.Count -gt 1) { $plan = 'review-ambiguous' }
elseif ($identities.Count -eq 0) {
  $candidates = @($planned)
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432)) {
    if ($base) { $candidates += [IO.Path]::Combine($base, 'HUIYU'); $candidates += [IO.Path]::Combine($base, 'AI-CG-Studio') }
  }
  $found = @($candidates | Select-Object -Unique | Where-Object { Test-Path -LiteralPath $_ })
  $plan = if ($found.Count -gt 0) { 'review-unregistered-tree' } else { 'fresh-current-user-candidate' }
}
elseif ($identities[0].scope -eq 'CurrentUser' -and $identities[0].directory -ieq $planned -and (Test-Path -LiteralPath $planned -PathType Container)) {
  $plan = 'verify-existing-current-user'
}
elseif ($identities[0].scope -eq 'LocalMachine' -and $identities[0].directory -ine $planned -and -not (Test-Path -LiteralPath $planned)) {
  $plan = 'keep-machine-install-offer-explicit-migration'
}
else { $plan = 'review-custom-or-incomplete-registration' }
[pscustomobject]@{
  kind = 'huiyu-desktop-scope-preview'; readOnly = $true; decision = $plan
  coverage = 'NSIS fixed product key; legacy MSI and unregistered custom directories need manual review'
  candidateUserDirectory = $planned; registrations = @($rows); issues = @($blocked)
} | ConvertTo-Json -Depth 4
