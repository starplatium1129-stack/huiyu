import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
const hasShell = process.platform === 'win32' || !spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', 'exit']).error

test('offline assistant only resumes the approved transaction and never mounts its staging', { skip: !hasShell }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'huiyu-offline-plan-'))
  try {
    // Parse the real worker, loading just its read-only planner and path guard.
    // Do not start the installer, discover an installation or change a workspace.
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', String.raw`
      $ErrorActionPreference = 'Stop'
      $tokens = $errors = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:HUIYU_WORKER, [ref]$tokens, [ref]$errors)
      if ($errors) { throw $errors }
      foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
                $n.Name -in @('Get-OfflineInstallPlan','Assert-OrdinaryPath') }, $true)) {
        . ([scriptblock]::Create($fn.Extent.Text))
      }
      $root = $env:HUIYU_TEST_ROOT
      $journal = Join-Path $root 'offline-install-pending.json'
      $sha = 'a' * 64
      foreach ($directory in $false,$true) {
        if (!(Get-OfflineInstallPlan $root full $sha $true $false $directory).Mount) { throw 'New full package must mount' }
      }
      if ((Get-OfflineInstallPlan $root delta $sha $true $true $false).Mount) { throw 'Delta must import' }
      if ((Get-OfflineInstallPlan $root full $sha $false $false $false).Mount) { throw 'Legacy import must not mount' }
      foreach ($phase in 'preparing','showcase-prepared','assets-installed','committed') {
        $record = @{ schemaVersion=1; kind='huiyu-offline-import'; releaseId='full'; releaseSha256=$sha;
          target=@{ releaseSha256=$sha }; phase=$phase } | ConvertTo-Json
        [IO.File]::WriteAllText($journal, $record)
        foreach ($directory in $false,$true) {
          $plan = Get-OfflineInstallPlan $root full $sha $true $false $directory
          if ($plan.Mount -or !$plan.Recovery) { throw 'Interrupted full package must resume the import' }
        }
        foreach ($bad in @(@('full', ('b' * 64)), @('other', $sha))) {
          try {
            $null = Get-OfflineInstallPlan $root $bad[0] $bad[1] $true $false $false
            throw 'A different package was accepted'
          } catch { if ($_.Exception.Message -notlike 'PENDING_TRANSACTION:*') { throw } }
        }
        if ([IO.File]::ReadAllText($journal) -cne $record) { throw 'Preview changed the journal' }
      }
      Write-Output 'Verified fresh and interrupted resource plans'
    `], {
      windowsHide: true,
      env: { ...process.env, HUIYU_TEST_ROOT: root, HUIYU_WORKER: path.resolve(import.meta.dirname, '../../tools/install-offline-resources.ps1') },
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('legacy upgrades only copy verified assets to new, contained paths', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'huiyu-migration-'))
  try {
    const compiler = path.join(process.env.WINDIR!, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
    const verifier = path.resolve(import.meta.dirname, '../../desktop-tauri/src-tauri/installer/modern/UpgradeCheck.cs')
    // Compile with the real verifier. Use this executable as the versioned legacy host.
    writeFileSync(path.join(dir, 'Check.cs'), `
using System;
using System.IO;
using Huiyu.Upgrade;
[assembly: System.Reflection.AssemblyVersion("1.2.3.4")]
class Check {
  static void Refuse(Action action) {
    try { action(); } catch (IOException) { return; }
    throw new Exception("Unsafe migration was accepted");
  }
  static void Main() {
    string root = Directory.GetCurrentDirectory();
    Directory.CreateDirectory("gateway/assets/chibi");
    File.WriteAllText("gateway/assets/chibi/a", "abc");
    var item = new Asset { path = "Resources/assets/chibi/a", bytes = 3, sha256 = new string('0', 64) };
    var data = new Requirements { schemaVersion = 1, version = "1.2.3.4", assets = new [] { item } };
    Action migrate = () => UpgradeCheck.Verify(root, root, data.version, true, data, true);
    Refuse(migrate);
    item.sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    item.path = "Resources/assets/chibi/../chibi/a";
    Refuse(migrate);
    item.path = "Resources/assets/chibi/a";
    UpgradeCheck.Verify(root, root, data.version, true, data);
    if (Directory.Exists("Resources")) throw new Exception("Preflight wrote files");
    migrate();
    if (File.ReadAllText(item.path) != "abc") throw new Exception("Missing migrated asset");
    File.WriteAllText(item.path, "xyz");
    Refuse(migrate);
    if (File.ReadAllText(item.path) != "xyz") throw new Exception("Overwrote an edited file");
  }
}`)
    const host = 'ai-cg-studio-desktop.exe'
    const options = { cwd: dir, windowsHide: true }
    execFileSync(compiler, ['/nologo', '/codepage:65001', '/main:Check', '/r:System.Runtime.Serialization.dll', '/out:' + host, 'Check.cs', verifier], options)
    execFileSync(path.join(dir, host), [], options)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
