import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { errorMessage as runtimeErrorMessage } from '../lib/runtime-errors.ts';
import { hashInstallerFile } from '../lib/desktop-installer-binding.ts';

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const ROOT = path.resolve(import.meta.dirname, '../..');
const BASE = path.join(ROOT, 'scripts/installer');
const SOURCE = path.join(BASE, 'modern');
const GENERATED = path.join(ROOT, 'runtime/installer-modern-generated');

function run(command: string, args: readonly string[], options: any = {}) {
  const result = spawnSync(command, args, { cwd: GENERATED, encoding: 'utf8', windowsHide: true, timeout: 180_000, ...options });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error || result.status !== 0) throw new Error(`Modern installer command failed: ${result.error?.message || result.status}`);
}

async function ensureCompactVisuals() {
  fs.mkdirSync(GENERATED, { recursive: true });
  const keyartSrc = path.join(ROOT, 'assets/characters/nene-home-cg.jpg');
  const compactKeyart = path.join(GENERATED, 'Keyart.jpg');
  if (fs.existsSync(keyartSrc)) {
    const srcMtime = fs.statSync(keyartSrc).mtimeMs;
    if (!fs.existsSync(compactKeyart) || fs.statSync(compactKeyart).mtimeMs < srcMtime) {
      await sharp(keyartSrc)
        .resize({ width: 960, withoutEnlargement: true })
        .jpeg({ quality: 78, mozjpeg: true })
        .toFile(compactKeyart);
    }
  }
  const railSrc = fs.existsSync(path.join(ROOT, 'assets/icons/icon-256.png'))
    ? path.join(ROOT, 'assets/icons/icon-256.png')
    : path.join(ROOT, 'assets/app-icon.png');
  const compactRailIcon = path.join(GENERATED, 'RailIcon.png');
  if (fs.existsSync(railSrc)) {
    const srcMtime = fs.statSync(railSrc).mtimeMs;
    if (!fs.existsSync(compactRailIcon) || fs.statSync(compactRailIcon).mtimeMs < srcMtime) {
      await sharp(railSrc)
        .resize(128, 128)
        .png({ compressionLevel: 9, palette: true })
        .toFile(compactRailIcon);
    }
  }
  return {
    keyartPath: fs.existsSync(compactKeyart) ? compactKeyart : keyartSrc,
    railIconPath: fs.existsSync(compactRailIcon) ? compactRailIcon : railSrc,
  };
}

async function buildModernInstaller({
  payload,
  output,
  upgradeVerifier,
  localUpgrade = false,
  nsisFile = path.join(ROOT, 'runtime/blood-desktop-stage/installer.nsi'),
  upgrade = Boolean(upgradeVerifier),
  uninstall = false,
  preview = false,
  capture = false,
  theme = 'dark',
  state = 'ready',
  dpi = 96,
  checkpoint,
  skipBinding = true,
}: any = {}) {
  if (uninstall && (payload || upgrade || upgradeVerifier)) throw new Error('Uninstaller UI cannot embed an installation payload');
  if (!preview && !uninstall && (!payload || !fs.existsSync(payload))) throw new Error('A verified NSIS payload is required');
  if (!preview && upgrade && !upgradeVerifier) throw Error('An upgrade requires its bound resource verifier');
  const useBinding = !skipBinding && !preview && !uninstall;
  const binding = useBinding ? require('../lib/desktop-build-binding.ts') as typeof import('../lib/desktop-build-binding.ts') : undefined;
  const selected = upgrade ? [payload, upgradeVerifier] : payload;
  binding?.verifyBuildPayloads(ROOT, selected, checkpoint);
  if (!['dark', 'light'].includes(theme) || !(uninstall ? ['ready', 'confirm', 'installing', 'done', 'error'] : ['ready', 'installing', 'done', 'error']).includes(state)) throw new Error('Unknown preview theme or state');
  const { keyartPath, railIconPath } = await ensureCompactVisuals();
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Installer version must be a stable semantic version');
  const payloadHash = preview || uninstall ? '' : hashInstallerFile(payload, 'sha256').toString('hex');
  const payloadLength = preview || uninstall ? 0 : fs.statSync(payload).size;
  const verifierHash = !preview && upgrade ? hashInstallerFile(upgradeVerifier, 'sha256').toString('hex') : '';
  const estimated = nsisFile && fs.existsSync(nsisFile) ? /!define ESTIMATEDSIZE "?(\d+)"?/.exec(fs.readFileSync(nsisFile, 'utf8')) : null;
  const required = Number(estimated?.[1] || 360000) * 1024;
  const metadata = `using System.Reflection;
[assembly: AssemblyTitle("绘遇${uninstall ? '卸载器' : '安装器'}")]
[assembly: AssemblyProduct("绘遇 · HUIYU")]
[assembly: AssemblyVersion("${version}.0")]
[assembly: AssemblyFileVersion("${version}.0")]
namespace Ayaki.Installer { internal static class PayloadInfo {
  public const string Version = "${version}";
  public const string Sha256 = "${payloadHash}";
  public const long Length = ${payloadLength}L;
  public const long RequiredBytes = ${required}L;
  public static readonly bool UpgradeOnly = ${upgrade ? 'true' : 'false'};
  public static readonly bool LocalUpgrade = ${localUpgrade && upgrade ? 'true' : 'false'};
  public const string UpgradeVerifierSha256 = "${verifierHash}";
  public static readonly bool PreviewBuild = ${preview ? 'true' : 'false'};
  public static readonly bool UninstallBuild = ${uninstall ? 'true' : 'false'};
} }
`;
  const modeTag = uninstall ? 'uninstall' : preview ? 'preview' : upgrade ? 'upgrade' : 'install';
  const metaFile = path.join(GENERATED, `PayloadInfo-${modeTag}.cs`);
  fs.writeFileSync(metaFile, metadata, 'utf8');
  const icons = fs.readFileSync(path.join(SOURCE, 'controls.svg'), 'utf8');
  const xaml = fs.readFileSync(path.join(SOURCE, 'Installer.xaml'), 'utf8').replace(/@ICON_([A-Z]+)@/g, (_: any, key: any) => {
    const match = new RegExp(`<path id="${key.toLowerCase()}" d="([^"]+)"`).exec(icons);
    if (!match) throw new Error(`Missing hand-drawn icon: ${key}`);
    return match[1];
  });
  const xamlFile = path.join(GENERATED, `Installer-${modeTag}.xaml`);
  fs.writeFileSync(xamlFile, xaml);
  const framework = path.join(process.env.WINDIR || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319');
  const compiler = path.join(framework, 'csc.exe');
  if (!fs.existsSync(compiler)) throw new Error('Windows .NET Framework compiler is unavailable');
  const executable = path.join(GENERATED, `${uninstall ? 'HuiyuUninstaller' : 'AyakiInstaller'}${preview ? '-Preview' : ''}.exe`);
  const references = ['System.dll', 'System.Core.dll', 'System.Xaml.dll', 'System.Windows.Forms.dll'].map((file: any) => path.join(framework, file));
  references.push(...['WindowsBase.dll', 'PresentationCore.dll', 'PresentationFramework.dll', 'UIAutomationTypes.dll'].map((file: any) => path.join(framework, 'WPF', file)));
  const iconPath = path.join(ROOT, 'assets/icons/huiyu.ico');
  const args = [
    '/nologo', '/utf8output', '/codepage:65001', '/target:winexe', '/platform:x64', '/optimize+',
    `/out:${executable}`,
    `/win32manifest:${path.join(SOURCE, 'app.manifest')}`,
    `/win32icon:${iconPath}`,
    ...references.map((file: any) => `/reference:${file}`),
    `/resource:${xamlFile},Installer.xaml`,
    `/resource:${keyartPath},Keyart.jpg`,
    `/resource:${railIconPath},RailIcon.png`,
    metaFile,
    ...['Program.cs', 'InstallEngine.cs', 'FolderPicker.cs', 'InstallerWindow.cs', 'UninstallWindow.cs'].map((file: any) => path.join(SOURCE, file)),
  ];
  if (!preview && !uninstall) args.push(`/resource:${path.resolve(payload)},Payload.exe`);
  if (!preview && upgrade) args.push(`/resource:${path.resolve(upgradeVerifier)},UpgradeVerifier.exe`);
  run(compiler, args);
  if (capture) {
    const captureFile = path.join(ROOT, 'runtime', `installer-modern-${uninstall ? 'uninstall' : upgrade ? 'upgrade' : 'full'}-${theme}-${state}-${dpi}.png`);
    run(executable, ['--preview', `--theme=${theme}`, `--state=${state}`, `--dpi=${dpi}`, `--capture=${captureFile}`]);
    console.log(`Native preview: ${captureFile}`);
  }
  if (output) { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.copyFileSync(executable, output); }
  const bound = binding?.bindDistribution(ROOT, checkpoint ? selected : payload, output || executable, checkpoint);
  console.log(`Modern installer: ${output || executable}`);
  return { executable: output || executable, payloadHash, payloadLength, version, checkpoint: checkpoint ? bound : undefined };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (key: string, fallback: string | undefined) => args.find((arg: any) => arg.startsWith(`--${key}=`))?.slice(key.length + 3) || fallback;
  if (args.includes('--help')) {
    console.log('Build modern installer: --preview [--upgrade|--uninstall --capture --theme=dark|light --state=ready|confirm|installing|done|error --dpi=96|120|144] or --payload=<NSIS exe> --output=<wrapper exe> [--nsis=<installer.nsi>] [--upgrade-verifier=<bound verifier>]. --uninstall builds the embedded NSIS presentation helper.');
  } else {
    buildModernInstaller({
      uninstall: args.includes('--uninstall'),
      preview: args.includes('--preview'),
      upgrade: args.includes('--upgrade') || Boolean(value('upgrade-verifier', undefined)),
      upgradeVerifier: value('upgrade-verifier', undefined),
      capture: args.includes('--capture'),
      theme: value('theme', 'dark'),
      state: value('state', 'ready'),
      dpi: Number(value('dpi', '96')),
      payload: value('payload', undefined),
      output: value('output', undefined),
      nsisFile: value('nsis', path.join(ROOT, 'runtime/blood-desktop-stage/installer.nsi')),
      skipBinding: !args.includes('--with-binding'),
    }).catch(error => {
      console.error(runtimeErrorMessage(error));
      process.exitCode = 1;
    });
  }
}
export { buildModernInstaller };
