import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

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
