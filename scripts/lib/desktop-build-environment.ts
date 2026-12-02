import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import * as identity from './delivery-core.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SDK_PARTS = ['Core/include/Live2DCubismCore.h', 'Core/lib/windows/x86_64/143/Live2DCubismCore_MD.lib', 'Framework/src/CubismFramework.cpp'];

type EnvironmentOptions = {
  root?: string;
  env?: NodeJS.ProcessEnv;
};

type BuildCheck = { name: string; ready: boolean; detail: string; help?: string };

function resolveSdkRoot(root = ROOT, env: NodeJS.ProcessEnv = process.env): string {
  // An explicitly configured path is authoritative: do not silently build against a different SDK.
  if (env.LIVE2D_CUBISM_SDK_DIR) return path.resolve(env.LIVE2D_CUBISM_SDK_DIR);
  return [
    path.join(root, 'runtime/desktop-build-sdk/CubismSdkForNative-5-r.5'),
    'E:/code/CubismSdkForNative-5-r.5/CubismSdkForNative-5-r.5',
  ].find(candidate => SDK_PARTS.every(part => fs.existsSync(path.join(candidate, part)))) || '';
}

function sdkInputSnapshot(sdkRoot: string) {
  const inputs = identity.snapshot(sdkRoot, [{ kind:'tree', path:'Core/include' }, { kind:'tree', path:'Framework/src' },
    { kind:'file', path:'Core/lib/windows/x86_64/143/Live2DCubismCore_MD.lib' }]);
  if (inputs.status !== 'complete') throw Error('Cubism SDK inputs are missing or unsafe');
  return inputs;
}

function desktopBuildEnvironment(root = ROOT, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source };
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const home = source.USERPROFILE || os.homedir();
  const candidates = [path.join(source.CARGO_HOME || path.join(home, '.cargo'), 'bin'), path.join(home, '.rustup/toolchains/stable-x86_64-pc-windows-msvc/bin')];
  const rustBin = candidates.find(candidate => fs.existsSync(path.join(candidate, 'cargo.exe')));
  if (rustBin) env[pathKey] = [rustBin, env[pathKey] || ''].join(path.delimiter);
  const sdk = resolveSdkRoot(root, source);
  delete env.LIVE2D_CUBISM_SDK_SHA256;
  if (sdk) {
    env.LIVE2D_CUBISM_SDK_DIR = sdk;
    // Package replacement can preserve old mtimes. A content fingerprint makes
    // the normal desktop entry invalidate Cargo even for that replacement.
    if (SDK_PARTS.every(part => fs.existsSync(path.join(sdk,part)))) env.LIVE2D_CUBISM_SDK_SHA256 = sdkInputSnapshot(sdk).sha256;
  }
  return env;
}

function inspectVersionSync(root: string): BuildCheck {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string;
    const tauriConf = JSON.parse(fs.readFileSync(path.join(root, 'desktop-tauri/src-tauri/tauri.conf.json'), 'utf8')).version as string;
    const cargoText = fs.readFileSync(path.join(root, 'desktop-tauri/src-tauri/Cargo.toml'), 'utf8');
    const cargoMatch = cargoText.match(/^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m);
    const cargoVersion = cargoMatch?.[1] || '';
    const synced = Boolean(pkg) && pkg === tauriConf && pkg === cargoVersion;
    return {
      name: 'Version Sync',
      ready: synced,
      detail: `package=${pkg} tauri.conf=${tauriConf} Cargo=${cargoVersion}`,
      help: '保持 package.json、tauri.conf.json 与 desktop-tauri/src-tauri/Cargo.toml 版本号一致',
    };
  } catch (error) {
    return {
      name: 'Version Sync',
      ready: false,
      detail: error instanceof Error ? error.message : String(error),
      help: '检查版本配置文件完整性',
    };
  }
}

function inspectRuntimeHygiene(root: string): BuildCheck {
  const runtimeDir = path.join(root, 'runtime');
  if (!fs.existsSync(runtimeDir)) {
    return { name: 'Runtime Hygiene', ready: true, detail: 'runtime/ 未创建' };
  }
  const count = fs.readdirSync(runtimeDir).length;
  const detail = count > 100
    ? `runtime/ 顶层有 ${count} 项（可运行 npm run wf -- runtime:clean 预览清理）`
    : `runtime/ 顶层 ${count} 项`;
  return { name: 'Runtime Hygiene', ready: true, detail };
}

function inspectDesktopBuildEnvironment(options: EnvironmentOptions = {}) {
  const root = options.root || ROOT;
  const env = desktopBuildEnvironment(root, options.env || process.env);
  const checks: BuildCheck[] = [];
  const add = (name: string, ready: boolean | string | undefined, detail: string, help?: string) => checks.push({ name, ready: Boolean(ready), detail, ...(help ? { help } : {}) });
  add('Windows', process.platform === 'win32' && process.arch === 'x64', `${process.platform} ${process.arch}`, '安装包需要 Windows x64 构建主机');
  const node = process.versions.node.split('.').map(Number);
  add('Node.js', node[0] > 22 || (node[0] === 22 && node[1] >= 18), process.versions.node, '需要 Node.js >=22.18');
  const cargo = spawnSync('cargo', ['--version'], { env, encoding: 'utf8', windowsHide: true });
  const rustc = spawnSync('rustc', ['-vV'], { env, encoding: 'utf8', windowsHide: true });
  add('Rust MSVC', cargo.status === 0 && /host: x86_64-pc-windows-msvc/.test(rustc.stdout || ''), String(cargo.stdout || cargo.error?.message || '').trim(), '从 https://rust-lang.org/tools/install/ 安装 x64 MSVC stable 工具链');
  const programFiles = env['ProgramFiles(x86)'] || 'C:/Program Files (x86)';
  const vswhere = path.join(programFiles, 'Microsoft Visual Studio/Installer/vswhere.exe');
  const studio = fs.existsSync(vswhere) ? spawnSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8', windowsHide: true }) : null;
  add('Visual C++', studio?.status === 0 && studio.stdout.trim(), studio?.stdout.trim() || '', '在 Visual Studio Installer 安装“使用 C++ 的桌面开发”');
  const sdkLib = path.join(programFiles, 'Windows Kits/10/Lib');
  const windowsSdk = fs.existsSync(sdkLib) ? fs.readdirSync(sdkLib).find(version => fs.existsSync(path.join(sdkLib, version, 'um/x64/kernel32.lib'))) : '';
  add('Windows SDK', windowsSdk, windowsSdk || '', '通过 Visual Studio Installer 安装 Windows 10/11 SDK');
  const sdkRoot = env.LIVE2D_CUBISM_SDK_DIR || '';
  add('Cubism Native R5', sdkRoot && SDK_PARTS.every(part => fs.existsSync(path.join(sdkRoot, part))), sdkRoot,
    '将官方 CubismSdkForNative-5-r.5 放在 runtime/desktop-build-sdk/，或设置 LIVE2D_CUBISM_SDK_DIR');
  checks.push(inspectVersionSync(root));
  checks.push(inspectRuntimeHygiene(root));
  return { ready: checks.every(check => check.ready), checks, sdkRoot };
}

function assertDesktopBuildEnvironment(root = ROOT) {
  const report = inspectDesktopBuildEnvironment({ root });
  if (!report.ready) throw new Error('桌面构建环境未就绪：\n' + report.checks.filter(check => !check.ready).map(check => `${check.name}: ${check.help}`).join('\n'));
  return report;
}

export type DesktopBuildProfile = 'release' | 'desktop-local';

export function desktopBuildProfile(value: unknown = 'release'): DesktopBuildProfile {
  if (value !== 'release' && value !== 'desktop-local') throw Error(`Unsupported desktop build profile: ${String(value)}`);
  return value;
}

export function desktopHostExecutable(profile: DesktopBuildProfile) {
  return `desktop-tauri/src-tauri/target/${profile}/ai-cg-studio-desktop.exe`;
}

export function desktopRuntimeExecutable(profile: DesktopBuildProfile) {
  return `runtime-rs/target/${profile}/huiyu-runtime${process.platform === 'win32' ? '.exe' : ''}`;
}

export function desktopRuntimeReceipt(profile: DesktopBuildProfile) {
  return `runtime/rust-evidence/${profile === 'release' ? 'build' : 'build-desktop-local'}.json`;
}

/** Keep timings in the existing build log, including phases that fail. */
export async function timeDesktopBuild<T>(phase: string, run: () => T | Promise<T>): Promise<T> {
  const started = performance.now();
  console.log(`[desktop:stage] ${phase} ...`);
  try { return await run(); }
  finally { console.log(`[desktop:timing] ${phase}: ${((performance.now() - started) / 1000).toFixed(2)}s`); }
}

export { resolveSdkRoot, sdkInputSnapshot, desktopBuildEnvironment, inspectDesktopBuildEnvironment, assertDesktopBuildEnvironment };
