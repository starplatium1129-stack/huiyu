import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as binding from './desktop-build-binding.ts';
import { compareInstalledFilesParallel } from './desktop-installer-binding.ts';
import * as safe from './delivery-paths.ts';
import * as lock from './workspace-lock.ts';
import { timeDesktopBuild, desktopBuildProfile, desktopHostExecutable, desktopBuildEnvironment } from './desktop-build-environment.ts';

type Asset = { path: string; bytes: number; sha256: string };
// Character pictures and particle grids change with content updates and ship in the upgrade.
const RETAIN = /^Resources\/assets\/(?:live2d|chibi|dual-poses)\//;
// UpgradeCheck requires a subdirectory under Tools. Ship top-level tools in the payload.
const LOCAL_RETAIN = /^(?:Resources\/(?:assets|data|dist|docs|scripts)\/|Tools\/[^/]+\/|Engine\/(?:(?:native-licenses|native|Node)\/|huiyu-runtime\.exe$))/;
function once(source: string, from: string, to: string) {
  if (source.split(from).length !== 2) throw Error(`Upgrade template anchor drift: ${from.slice(0, 70)}`);
  return source.replace(from, to);
}
function nsisPath(value: string) {
  // File/OutFile take compiler paths, not runtime variable strings. Doubling $
  // here changes the actual filename; reject preprocessor expressions instead.
  if (/["\r\n\0]/.test(value) || value.includes('${')) throw Error('Unsupported NSIS compiler path');
  return value;
}

function upgradeScript(source: string, assets: Asset[], verifier: string, host: string, output: string) {
  if (!assets.length) throw Error('Upgrade requires a nonempty retained asset inventory');
  let text = source.replace(/\r\n/g, '\n');
  const required = new Set(assets.map(file => file.path));
  const omitted = new Set<string>();
  text = text.split('\n').filter(line => {
    const match = /^\s*File \/a "\/oname=([^"]+)" "([^"]+)"\s*$/.exec(line);
    const relative = match?.[1].replace(/\\+/g, '/').replaceAll('$$', '$');
    if (!relative || !required.has(relative)) return true;
    if (omitted.has(relative)) throw Error('Duplicate retained File instruction');
    omitted.add(relative); return false;
  }).join('\n');
  if (omitted.size !== required.size) throw Error('Retained assets do not match rendered installer File instructions');
  for (const name of omitted) {
    const deletes = [...text.matchAll(/^\s*Delete "\$INSTDIR([^"\n]+)"/gm)].map(match => match[1].replace(/\\+/g, '/').replace(/^\//, '').replaceAll('$$', '$'));
    if (!deletes.includes(name)) throw Error('Upgrade must retain the complete uninstaller resource inventory');
  }
  const webview = text.match(/^!define INSTALLWEBVIEW2MODE "([^"]+)"$/m);
  if (!webview) throw Error('Missing WebView2 installer mode');
  text = once(text, webview[0], '!define INSTALLWEBVIEW2MODE "skip"');
  const binary = text.match(/^!define MAINBINARYSRCPATH "[^"]+"$/m);
  const destination = text.match(/^OutFile "[^"]+"$/m);
  if (!binary || !destination) throw Error('Missing installer host/output declarations');
  text = once(text, binary[0], `!define MAINBINARYSRCPATH "${nsisPath(host)}"`);
  text = once(text, destination[0], `OutFile "${nsisPath(output)}"`);
  return upgradeChecks(text, verifier);
}

function upgradeChecks(text: string, verifier: string) {
  const check = `Var GameUpgradeMode
Function GameCheckUpgradeResources
  InitPluginsDir
  File "/oname=$PLUGINSDIR\\HuiyuUpgradeCheck.exe" "${nsisPath(verifier)}"
  nsExec::ExecToStack /TIMEOUT=180000 '"$PLUGINSDIR\\HuiyuUpgradeCheck.exe" "$INSTDIR" $GameUpgradeMode'
  Pop $0
  Pop $1
  \${If} $0 != 0
    DetailPrint "Upgrade requirements failed: $1"
    \${IfNot} \${Silent}
      MessageBox MB_OK|MB_ICONEXCLAMATION "此升级包需要完整的旧版绘遇和相同版本的基础素材。请下载本版本的完整安装包进行安装或修复。"
    \${EndIf}
    SetErrorLevel 1603
    Quit
  \${EndIf}
  StrCpy $UpdateMode 1
FunctionEnd

`;
  // /UPDATE already bypasses the old uninstaller in pinned Tauri. Guard before
  // the reinstall page can run it, and again after directory selection.
  text = once(text, 'Function PageLeaveReinstall\n', 'Function PageLeaveReinstall\n  Call GameCheckUpgradeResources\n  StrCpy $WixMode 0\n  Goto reinst_done\n');
  const stopped = 'Section EarlyChecks\n  Call GameCheckStopped\n';
  text = once(text, stopped, `${check}${stopped}  StrCpy $GameUpgradeMode "--migrate"\n  Call GameCheckUpgradeResources\n`);
  return text;
}

// Tauri 2.12 restores the bound host to UNK after packaging. A derived NSIS must
// embed its single NSS stamp with every other byte preserved. Use an official
// packaged-host receipt when upstream exposes one; marker drift must fail closed.
function nsisHost(bytes: Buffer) {
  const marker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
  const offset = bytes.indexOf(marker);
  if (offset < 0 || bytes.indexOf(marker, offset + marker.length) >= 0) throw Error('Expected one bound Tauri NSIS host marker');
  const result = Buffer.from(bytes);
  result.write('__TAURI_BUNDLE_TYPE_VAR_NSS', offset, 'ascii');
  return result;
}

function command(executable: string, args: string[], cwd: string, env = process.env) {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 300_000 });
  if (result.error || result.status !== 0) throw Error(`Upgrade package build failed: ${result.error?.message || result.stderr || result.stdout || result.status}`);
}

// Tauri still renders the complete uninstaller inventory. Only the install File
// loop is reduced, so a later uninstall also removes the retained old resources.
function localUpgradeTemplate(root: string, receipt: ReturnType<typeof binding.verifyBuild>, assets: Asset[], verifier: string) {
  const base = 'desktop-tauri/src-tauri';
  const config = JSON.parse(fs.readFileSync(path.join(root, base, 'tauri.conf.json'), 'utf8'));
  const retained = new Set(assets.map(asset => asset.path));
  const omitted = new Set<string>();
  const files: string[] = [];
  for (const [source, destination] of Object.entries(config.bundle.resources as Record<string, string>)) {
    const relative = safe.relative(`${base}/${source}`);
    const sourcePath = safe.resolveSafe(root, relative);
    const directory = fs.statSync(sourcePath).isDirectory();
    const inputs: string[] = directory
      ? receipt.build.entries.filter(entry => entry.status === 'file' && entry.path.startsWith(`${relative}/`)).map(entry => entry.path)
      : [relative];
    if (!inputs.length) throw Error(`No bound local upgrade resources: ${source}`);
    for (const input of inputs) {
      const target = safe.relative(directory ? `${destination}/${input.slice(relative.length + 1)}` : destination);
      if (retained.has(target)) { omitted.add(target); continue; }
      const name = target.replaceAll('$', () => '$$').replaceAll('/', '\\');
      files.push(`    File /a "/oname=${name}" "${nsisPath(safe.resolveSafe(root, input))}"`);
    }
  }
  if (omitted.size !== retained.size) throw Error('Retained assets differ from the Tauri resource mapping');
  const template = fs.readFileSync(path.join(root, base, 'installer/generated/installer.nsi'), 'utf8').replace(/\r\n/g, '\n');
  return upgradeChecks(once(template, '  {{#each resources}}\n    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"\n  {{/each}}', files.join('\n')), verifier);
}

export async function buildUpgradeInstaller(root: string, options: { installDir?: string; local?: boolean; prepareInstallerAssets?: boolean } = {}) {
  return lock.withWorkspaceLock({ workspaceRoot: root }, async () => {
    if (options.local && !options.installDir) throw Error('Local upgrades require an existing installation directory');
    const receipt = await timeDesktopBuild('upgrade source verification', () => options.local
      ? binding.verifyBuildParallel(root) : binding.verifyBuildParallel(root, undefined, 'release'));
    const profile = desktopBuildProfile(receipt.buildProfile);
    const hostExecutable = path.join(root, desktopHostExecutable(profile));
    const renderedPath = 'desktop-tauri/src-tauri/target/release/nsis/x64/installer.nsi';
    if (!options.local && !receipt.build.entries.some((entry: { path: string; status: string }) => entry.path === renderedPath && entry.status === 'file'))
      throw Error('Rendered NSIS inputs are not bound; perform a fresh desktop build');
    if (options.local && options.prepareInstallerAssets) {
      const { buildGameInstaller }: typeof import('../maintenance/build-game-installer.ts') = require('../maintenance/build-game-installer.ts');
      await timeDesktopBuild('installer assets', () => buildGameInstaller());
    }
    const resourcePrefix = 'desktop-tauri/src-tauri/resources/';
    const resources: Asset[] = receipt.build.entries.flatMap(entry => entry.status === 'file' && entry.path.startsWith(resourcePrefix)
      ? [{ path: entry.path.slice(resourcePrefix.length), bytes: entry.bytes, sha256: entry.sha256 }] : []);
    const assets = await timeDesktopBuild('upgrade retained file selection', async () => {
      // The bundled Nene texture is re-encoded with the portraits; older releases
      // can have a different PNG at the same path.
      if (!options.local) return resources.filter(entry => RETAIN.test(entry.path) && entry.path !== 'Resources/assets/live2d/nene/textures/texture_00.png');
      const legacy = !fs.existsSync(path.join(options.installDir!, 'Huiyu.exe'));
      const candidates = resources.filter(entry => legacy ? RETAIN.test(entry.path) : LOCAL_RETAIN.test(entry.path));
      const existing = legacy ? candidates.map(item => ({ ...item, path: item.path.replace(/^Resources\//, 'gateway/') })) : candidates;
      // Missing, changed or unsafe files are never authorized for reuse. The
      // embedded verifier rechecks every retained byte immediately before writes.
      const { mismatchPaths } = await compareInstalledFilesParallel(existing, options.installDir!);
      const mismatches = new Set(mismatchPaths);
      return candidates.filter((_, index) => !mismatches.has(existing[index].path));
    });
    if (!assets.length) throw Error('Upgrade requires a nonempty retained asset inventory');
    const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const directory = safe.resolveSafe(root, `runtime/desktop-updates/payloads/${version}${options.local ? '/local' : ''}`, true);
    fs.mkdirSync(directory, { recursive: true });
    const manifest = path.join(directory, 'UpgradeRequirements.json');
    fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: options.local ? 2 : 1, version, assets }));
    console.log(`[desktop:upgrade] ${options.local ? '本机增量' : '发行'}升级：复用 ${assets.length} 个文件，携带 ${resources.length - assets.length} 个资源文件及桌面宿主；保留完整卸载清单`);
    const verifier = path.join(directory, 'HuiyuUpgradeCheck.exe');
    const framework = path.join(process.env.WINDIR || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319');
    command(path.join(framework, 'csc.exe'), ['/nologo', '/utf8output', '/codepage:65001', '/target:exe', '/platform:x64', '/optimize+',
      `/out:${verifier}`, `/reference:${path.join(framework, 'System.Runtime.Serialization.dll')}`,
      `/win32manifest:${path.join(root, 'desktop-tauri/src-tauri/installer/modern/app.manifest')}`,
      `/resource:${manifest},UpgradeRequirements.json`, path.join(root, 'desktop-tauri/src-tauri/installer/modern/UpgradeCheck.cs')], directory);
    // The installer repeats verification before migrating legacy assets.
    // A local mismatch must stop before NSIS compression or wrapper generation.
    if (options.installDir) {
      await timeDesktopBuild('installed upgrade prerequisites', () => command(verifier, [path.resolve(options.installDir!)], directory));
    }
    const output = path.join(directory, `AI-CG-Studio_${version}_x64-upgrade.exe`);
    const script = path.join(directory, 'upgrade.nsi');
    let nsisFile = path.join(root, renderedPath);
    if (options.local) {
      fs.writeFileSync(script, localUpgradeTemplate(root, receipt, assets, verifier));
      // Bundle a copy in an isolated Cargo target directory. Neither an existing
      // full installer nor the bound host/NSIS inputs are overwritten.
      const target = path.join(directory, 'target');
      fs.mkdirSync(path.join(target, 'release'), { recursive: true });
      fs.copyFileSync(hostExecutable, path.join(target, 'release/ai-cg-studio-desktop.exe'));
      const env: NodeJS.ProcessEnv = { ...desktopBuildEnvironment(root), CARGO_TARGET_DIR: target };
      delete env.TAURI_SIGNING_PRIVATE_KEY; delete env.TAURI_SIGNING_PRIVATE_KEY_PATH; delete env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
      await timeDesktopBuild('local upgrade NSIS bundle', () => command(process.execPath, [require.resolve('@tauri-apps/cli/tauri.js'), 'bundle', '--bundles', 'nsis', '--ci', '--no-sign',
        '--config', path.join(root, 'desktop-tauri/tauri.local.json'), '--config', JSON.stringify({ bundle: { windows: { nsis: { template: script } } } })], path.join(root, 'desktop-tauri'), env));
      const config = JSON.parse(fs.readFileSync(path.join(root, 'desktop-tauri/src-tauri/tauri.conf.json'), 'utf8'));
      fs.renameSync(path.join(target, 'release/bundle/nsis', `${config.productName}_${version}_x64-setup.exe`), output);
      nsisFile = path.join(target, 'release/nsis/x64/installer.nsi');
    } else {
      const host = path.join(directory, 'nsis-host.exe');
      fs.writeFileSync(host, nsisHost(fs.readFileSync(hostExecutable)));
      fs.writeFileSync(script, upgradeScript(fs.readFileSync(nsisFile, 'utf8'), assets, verifier, host, output));
      await timeDesktopBuild('upgrade NSIS compression', () => command(path.join(process.env.LOCALAPPDATA || '', 'tauri/NSIS/makensis.exe'), ['/NOCD', '/INPUTCHARSET', 'UTF8', '/V2', script], path.dirname(nsisFile)));
    }
    const checkpoint = await timeDesktopBuild('upgrade payload binding', async () => {
      if (!options.local || profile !== 'desktop-local') {
        const current = await binding.verifyBuildParallel(root, undefined, profile);
        if (current.source.sha256 !== receipt.source.sha256 || current.build.sha256 !== receipt.build.sha256
          || current.sdk.inputs.sha256 !== receipt.sdk.inputs.sha256) throw Error('封装期间桌面构建发生变化');
        return binding.bindDerivedPayloads(root, [output, verifier], current);
      }
      // The NSIS subprocess consumes the staged tree. Recheck after it exits,
      // then pass the same checkpoint to the WPF wrapper and output verifier.
      const current = await binding.verifyBuildParallel(root, undefined, 'desktop-local');
      if (current.source.sha256 !== receipt.source.sha256 || current.build.sha256 !== receipt.build.sha256
        || current.sdk.inputs.sha256 !== receipt.sdk.inputs.sha256) throw Error('封装期间桌面构建发生变化');
      return binding.bindDerivedPayloads(root, [output, verifier], current);
    });
    return { payload: output, verifier, nsisFile, retainedFiles: assets.length, retainedBytes: assets.reduce((sum, file) => sum + file.bytes, 0),
      requirementsSha256: crypto.createHash('sha256').update(fs.readFileSync(manifest)).digest('hex'), checkpoint };
  });
}
