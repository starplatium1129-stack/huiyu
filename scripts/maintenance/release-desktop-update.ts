#!/usr/bin/env node
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { errorMessage as runtimeErrorMessage, errorOutput as runtimeErrorOutput } from '../lib/runtime-errors.ts';
import { timeDesktopBuild } from '../lib/desktop-build-environment.ts';
import { hashInstallerFile, verifyUpdaterSignature } from '../lib/desktop-installer-binding.ts';
import * as safe from '../lib/delivery-paths.ts';

/**
 * 桌面端更新发布（2026-08-29 产品运营审计 P1：Tauri updater 落地）。
 *
 * 流程：完整构建一次 → 从已绑定 NSIS 输入生成完整包和轻量升级包 →
 * 分别封装/签名并输出 SHA-256。latest.json 指向升级包；样张素材独立发布。
 *
 * 前置：签名密钥 runtime/keys/aics-updater.key（`npx tauri signer generate` 生成，
 * 私钥不入库；丢失则无法再给已装客户端推送更新）。
 *
 * 用法：node scripts/maintenance/release-desktop-update.js [--skip-build] [--bump patch|minor|major] [--publish]
 *   --bump  发布前先递增版本号（package.json 与 tauri.conf.json 同步），例如
 *           --bump patch 1.5.0 → 1.5.1。客户端 updater 只在远端版本 > 当前安装
 *           版本时提示，日常发版必须 bump，否则永远检不到更新。
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { resolveNpmInvocation } from './desktop-stage-resources.ts';
import { packPythonExtension } from '../lib/desktop-python-extension.ts';
import { packQqExtension } from '../lib/desktop-qq-extension.ts';
import { packLive2dExtension } from '../lib/desktop-live2d-extension.ts';
import { acceleratorManifest, releaseAccelerators } from '../lib/desktop-sdcpp-distribution.ts';
import { h3RuntimeManifest, releaseH3Engines } from '../lib/desktop-h3-distribution.ts';
import { nativeRunnersManifest, releaseNativeRunners } from '../lib/desktop-native-distribution.ts';

// 盘符大写归一（2026-08-31 破案）：bash 会话下 __dirname 可能带小写盘符 e:\，
// 作为 execFileSync 的 cwd 会让 npm/vite 模块 ID 盘符分裂，build 秒失败且零输出。
// 与工作区记忆配方一致：大写 cwd 一切正常。
const ROOT = path.resolve(import.meta.dirname, '..', '..').replace(/^([a-z]):/i, (_: any, letter: any) => letter.toUpperCase() + ':');
const KEY_FILE = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || path.join(ROOT, 'runtime', 'keys', 'aics-updater.key');
const OUT_DIR = path.join(ROOT, 'runtime', 'desktop-updates');
const BUNDLE_DIR = path.join(ROOT, 'desktop-tauri', 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const SKIP_BUILD = process.argv.includes('--skip-build');
const BUNDLE_ONLY = process.argv.includes('--bundle-only');
const BUMP_INDEX = process.argv.indexOf('--bump');
const BUMP_KIND = BUMP_INDEX >= 0 ? String(process.argv[BUMP_INDEX + 1] || 'patch') : '';
const PUBLISH = process.argv.includes('--publish');
const MANUAL = process.argv.includes('--manual');
const COMPLETE_MANUAL = process.argv.includes('--complete-manual');
const UPGRADE_ONLY = process.argv.includes('--upgrade-only');
const FULL_ONLY = process.argv.includes('--full-only');
const FULL_RESOURCES = process.argv.includes('--full-resources');
const RESOURCE_PROFILE_ARG = process.argv.find(arg => arg.startsWith('--resource-profile='))?.slice('--resource-profile='.length);
const RESOURCE_PROFILE = FULL_RESOURCES ? 'full' : (RESOURCE_PROFILE_ARG || process.env.AICS_DESKTOP_RESOURCE_PROFILE || 'slim');
const INSTALL_DIR_INDEX = process.argv.indexOf('--install-dir');
const INSTALL_DIR = INSTALL_DIR_INDEX < 0 ? undefined : process.argv[INSTALL_DIR_INDEX + 1];
const RELEASE_REPOSITORY = 'starplatium1129-stack/huiyu';
import * as binding from '../lib/desktop-build-binding.ts';
import { assertNativeReleaseIntegrity } from './desktop-rust-inputs.ts';
const MANUAL_MARKER = '<!-- huiyu-release-mode: manual -->';

function ghCommand() {
  const portable = path.join(ROOT, 'runtime/github-cli/bin/gh.exe');
  return process.env.GH_EXECUTABLE || (fs.existsSync(portable) ? portable : 'gh');
}

function fail(message: any) {
  console.error(`[release-desktop-update] ${message}`);
  process.exit(1);
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const PACKAGE_PATH = path.join(ROOT, 'package.json');

function readPackage() {
  return JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8'));
}

function replaceCargoVersion(file: string, pattern: RegExp, next: string): string {
  const source = fs.readFileSync(file, 'utf8');
  if (Array.from(source.matchAll(pattern)).length !== 1) {
    throw new Error(`无法唯一定位 ${path.basename(file)} 中的桌面包版本，请修正后再递增版本。`);
  }
  return source.replace(pattern, (_match, prefix: string, suffix: string) => `${prefix}${next}${suffix}`);
}

/** 在写入任何文件前核对 Tauri、npm 和 Cargo 的版本声明。 */
function bumpVersion(kind: string) {
  if (!['patch', 'minor', 'major'].includes(kind)) fail(`未知 bump 档位: ${kind}（patch|minor|major）`);
  const tauriPath = path.join(ROOT, 'desktop-tauri', 'src-tauri', 'tauri.conf.json');
  const pkg = readPackage();
  const conf = JSON.parse(fs.readFileSync(tauriPath, 'utf8'));
  const match: any = SEMVER.exec(String(pkg.version || ''));
  if (!match) fail(`无法解析 package.json version: ${pkg.version}`);
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);
  if (kind === 'major') { major += 1; minor = 0; patch = 0; }
  else if (kind === 'minor') { minor += 1; patch = 0; }
  else { patch += 1; }
  const next = `${major}.${minor}.${patch}`;
  if (String(conf.version || '') !== String(pkg.version || '')) {
    console.warn(`[release-desktop-update] 警告：tauri.conf.json version=${conf.version} 与 package.json ${pkg.version} 不一致，将两者都设为 ${next}`);
  }
  const lockPath = path.join(ROOT, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const cargoPath = path.join(ROOT, 'desktop-tauri/src-tauri/Cargo.toml');
  const cargoLock = path.join(ROOT, 'desktop-tauri/src-tauri/Cargo.lock');
  const cargoSource = replaceCargoVersion(cargoPath, /(^\[package\][ \t]*\r?\n(?:(?![ \t]*\[)[^\r\n]*\r?\n)*?^version[ \t]*=[ \t]*")[^"\r\n]+(")/gm, next);
  const cargoLockSource = replaceCargoVersion(cargoLock, /(^\[\[package\]\]\r?\nname = "ai-cg-studio-desktop"\r?\nversion = ")[^"\r\n]+(")/gm, next);
  pkg.version = next;
  conf.version = next;
  lock.version = next;
  if (lock.packages?.['']) lock.packages[''].version = next;
  fs.writeFileSync(PACKAGE_PATH, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  fs.writeFileSync(tauriPath, JSON.stringify(conf, null, 2) + '\n', 'utf8');
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8');
  fs.writeFileSync(cargoPath, cargoSource, 'utf8');
  fs.writeFileSync(cargoLock, cargoLockSource, 'utf8');
  console.log(`[release-desktop-update] 版本 ${match[0]} → ${next}`);
  return next;
}

function releaseTag(version: any) {
  return `v${version}`;
}
function installerNames(version: string) {
  return { full:`AI-CG-Studio_${version}_x64-full-setup.exe`, upgrade:`AI-CG-Studio_${version}_x64-upgrade-setup.exe` };
}

function createManifest(version: any, signature: any, exeName: any, publishedAt: any = new Date()) {
  const tag = releaseTag(version);
  return {
    version,
    notes: `绘遇 HUIYU ${version}。${FULL_ONLY ? '本版统一使用完整安装包。' : '自动更新使用轻量升级包；资源修复请选择完整包。'}下载： https://github.com/${RELEASE_REPOSITORY}/releases/tag/${tag}`,
    pub_date: publishedAt.toISOString(),
    platforms: {
      'windows-x86_64': {
        signature,
        url: `https://github.com/${RELEASE_REPOSITORY}/releases/download/${tag}/${encodeURIComponent(exeName)}`,
      },
    },
  };
}

function assertPublishReady(version: any) {
  if (BUMP_KIND) fail('--publish 不能与 --bump 同时使用：请先构建、提交并推送版本，再用 --skip-build --publish');
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  let tagHead = '';
  try { tagHead = execFileSync('git', ['rev-parse', `${releaseTag(version)}^{commit}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* New version has no tag yet. */ }
  if (branch !== 'main' && !(COMPLETE_MANUAL && !branch && tagHead === head)) fail(`发布必须在 main 执行；补签可检出原版本 tag，当前为 ${branch || '(detached)'}`);
  if (tagHead && tagHead !== head) fail('版本标签与当前源码不一致，不允许覆盖另一份源码的发行资产');
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (dirty) fail('发布前工作区必须干净，确保安装包对应已提交源码');
  const repository = JSON.parse(execFileSync(ghCommand(), [
    'repo', 'view', RELEASE_REPOSITORY, '--json', 'nameWithOwner,isPrivate,defaultBranchRef',
  ], { cwd: ROOT, encoding: 'utf8', windowsHide: true }));
  if (repository.nameWithOwner !== RELEASE_REPOSITORY || repository.isPrivate) {
    fail(`发布目标必须是公开主项目 ${RELEASE_REPOSITORY}`);
  }
  const remoteHead = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { cwd: ROOT, encoding: 'utf8' }).trim().split(/\s+/)[0];
  if (branch === 'main' && head !== remoteHead) fail(`main 尚未与远端同步：HEAD=${head.slice(0, 8)} remote=${remoteHead.slice(0, 8)}`);
  if (version !== readPackage().version) fail('发布版本读取漂移');
  return head;
}

async function tryReuseSignedDistribution(version: string, pubkey: string, checkpoint: ReturnType<typeof binding.verifyBuild>) {
  const names = installerNames(version);
  const expectedNames = FULL_ONLY ? [names.full] : [names.full, names.upgrade];
  const files: string[] = [];
  let upgradeSig = '';
  let upgradeExe = '';
  for (const exeName of expectedNames) {
    const executable = path.join(OUT_DIR, exeName);
    const shaPath = `${executable}.sha256`;
    const deploymentPath = `${executable}.deployment.json`;
    const sigPath = `${executable}.sig`;
    if (!fs.existsSync(executable) || !fs.existsSync(shaPath) || !fs.existsSync(deploymentPath)) return null;
    if (!MANUAL && !fs.existsSync(sigPath)) return null;
    try {
      await binding.verifyDistributionParallel(ROOT, executable, 'release', checkpoint);
    } catch {
      return null;
    }
    const expectedSha = `${hashInstallerFile(executable, 'sha256').toString('hex').toUpperCase()}  ${exeName}`;
    if (fs.readFileSync(shaPath, 'utf8').trim() !== expectedSha) return null;
    files.push(executable, shaPath, deploymentPath);
    if (!MANUAL) {
      const signature = fs.readFileSync(sigPath, 'utf8').trim();
      try { verifyUpdaterSignature(executable, signature, pubkey); } catch { return null; }
      files.push(sigPath);
      if (exeName === names.upgrade || FULL_ONLY) { upgradeSig = signature; upgradeExe = exeName; }
    }
  }
  if (!MANUAL) {
    const manifestPath = path.join(OUT_DIR, 'latest.json');
    if (!fs.existsSync(manifestPath)) return null;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const platform = manifest?.platforms?.['windows-x86_64'];
      const expectedUrl = `https://github.com/${RELEASE_REPOSITORY}/releases/download/${releaseTag(version)}/${encodeURIComponent(upgradeExe)}`;
      if (manifest?.version !== version || platform?.signature !== upgradeSig || platform?.url !== expectedUrl) return null;
    } catch {
      return null;
    }
    files.push(manifestPath);
  }
  return files;
}

async function publishRelease(version: any, head: any, files: any) {
  const manual = MANUAL;
  const completeManual = COMPLETE_MANUAL;
  if (manual && files.some((file: any) => path.basename(file) === 'latest.json' || file.endsWith('.sig'))) throw new Error('手动安装版不能发布自动更新清单或签名');
  const workspaceRoot = ROOT;
  const installers = files.filter((file: string) => file.endsWith('.exe'));
  const expectedCount = FULL_ONLY ? 1 : 2;
  if (installers.length !== expectedCount || new Set(installers.map((file: string) => path.basename(file))).size !== expectedCount) throw Error('安装包数量与发行模式不匹配');
  let publishCheckpoint: ReturnType<typeof binding.verifyBuild> | undefined;
  for (const installer of installers) {
    publishCheckpoint = await binding.verifyDistributionParallel(workspaceRoot, installer, 'release', publishCheckpoint);
  }
  assertNativeReleaseIntegrity(path.join(workspaceRoot, 'desktop-tauri/src-tauri/resources/Engine'));
  const expectedNames = FULL_ONLY ? [installerNames(version).full] : Object.values(installerNames(version));
  if (installers.some((file: string) => !expectedNames.includes(path.basename(file)))) throw Error('安装包名称或版本不匹配');
  for (const installer of installers) {
    if (!files.includes(`${installer}.sha256`) || (!manual && !files.includes(`${installer}.sig`))) throw Error('每种安装包都必须附带校验文件及对应签名');
  }
  const tag = releaseTag(version);
  const baseNotes = path.join(ROOT, 'docs/releases', `${tag}.md`);
  if (!fs.existsSync(baseNotes)) throw new Error(`缺少版本说明：${baseNotes}`);
  const packageHelp = `> ${FULL_ONLY ? '本版只提供一个 **full 完整安装包**，用于首次安装、升级与修复。' : '新用户或资源修复请选择 **full 安装包**；已有完整安装请选择 **upgrade 轻量升级包**。'}人物高清立绘与样张画册已独立为可按需下载的资源包，首次打开软件即可按需选择全量或精简下载，也可随时在控制室「资源与素材」补下。\n> 如果电脑尚未安装 WebView2，完整包需要联网安装该运行库。使用部署脚本修复时，请保留安装包旁的同名 \`.deployment.json\`；它记录安装包及安装后文件身份。\n> 区域提示词、LLLite 草图等 Python 功能可选下载 \`HUIYU-Python-${version}.zip\`，解压至 AI 工作区的 \`extensions\` 目录并重启，然后在控制室准备对应运行库。\n\n`;
  const notes = (manual ? `${MANUAL_MARKER}\n> 本次为手动安装版：自动更新通道继续保留上一份已签名版本，待原签名主机补签后启用。安装包未签名，SHA-256 用于文件完整性校验。\n\n` : '') + packageHelp + fs.readFileSync(baseNotes, 'utf8');
  const outputDir = OUT_DIR;
  fs.mkdirSync(outputDir, { recursive: true });
  const notesPath = path.join(outputDir, `release-notes-${tag}.md`);
  fs.writeFileSync(notesPath, notes);
  const cli = ghCommand();
  const queryOptions = { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] } satisfies import('node:child_process').ExecFileSyncOptionsWithStringEncoding;
  const writeOptions = { cwd: ROOT, stdio: 'inherit', windowsHide: true } satisfies import('node:child_process').ExecFileSyncOptions;
  let existing = null;
  try { existing = JSON.parse(execFileSync(cli, ['release', 'view', tag, '--repo', RELEASE_REPOSITORY, '--json', 'isDraft,body,targetCommitish'], queryOptions)); }
  catch (error) { if (!/release not found|404|Not Found/i.test(String(runtimeErrorOutput(error, 'stderr') || runtimeErrorMessage(error)))) throw error; }
  if (existing && !existing.isDraft && !(completeManual && !manual && existing.body.includes(MANUAL_MARKER))) throw new Error('该版本已公开发布；只有显式 --complete-manual 才能补签手动版');
  if (existing) {
    // Existing tags are immutable: completion must sign the exact released source.
    const tagCommit = existing.isDraft ? existing.targetCommitish : execFileSync('git', ['rev-parse', `${tag}^{commit}`], queryOptions).trim();
    if (tagCommit !== head) throw new Error('发行源码与草稿或已发布版本标签不一致');
    execFileSync(cli, ['release', 'upload', tag, ...files, '--repo', RELEASE_REPOSITORY, '--clobber'], writeOptions);
  } else {
    execFileSync(cli, ['release', 'create', tag, ...files, '--repo', RELEASE_REPOSITORY, '--target', head, '--title', `绘遇 HUIYU ${version}`, '--notes-file', notesPath, '--draft'], writeOptions);
  }
  const uploaded = JSON.parse(execFileSync(cli, ['release', 'view', tag, '--repo', RELEASE_REPOSITORY, '--json', 'assets'], queryOptions));
  for (const file of files) {
    const asset = uploaded.assets.find((asset: any) => asset.name === path.basename(file));
    if (!asset || asset.size !== fs.statSync(file).size) throw new Error(`发行资产上传不完整：${path.basename(file)}，未晋升发布`);
    if (asset.digest && asset.digest.toLowerCase() !== `sha256:${hashInstallerFile(file, 'sha256').toString('hex')}`) throw new Error(`发行资产校验失败：${path.basename(file)}，未晋升发布`);
  }
  execFileSync(cli, ['release', 'edit', tag, '--repo', RELEASE_REPOSITORY, '--title', `绘遇 HUIYU ${version}${manual ? ' · 手动安装版' : ''}`, '--notes-file', notesPath, '--draft=false', `--latest=${manual ? 'false' : 'true'}`], writeOptions);
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log([
      'Usage: npm run release:desktop -- [--full-only] [--manual] [--skip-build | --bundle-only]',
      '       [--resource-profile=slim|base|full | --full-resources] [--bump patch|minor|major] [--publish]',
      'Local upgrade: --manual --upgrade-only --install-dir <existing installation> [--skip-build]',
      'Sign a previously published manual release: --complete-manual --publish [--skip-build | --bundle-only]',
      '--bump updates version files locally. Commit and push before running --publish.',
      'The default slim profile installs optional portraits/showcase resources on demand.',
    ].join('\n'));
    return;
  }
  if (MANUAL && COMPLETE_MANUAL) fail('--manual 与 --complete-manual 不能同时使用');
  if (FULL_ONLY && UPGRADE_ONLY) fail('--full-only 与 --upgrade-only 不能同时使用');
  if (PUBLISH && BUMP_KIND) fail('--publish 不能与 --bump 同时使用，请先构建、提交并推送版本');
  if (UPGRADE_ONLY && (!MANUAL || BUNDLE_ONLY || BUMP_KIND || PUBLISH || COMPLETE_MANUAL)) {
    fail('--upgrade-only 仅用于 --manual 本机升级构建，不可改版本、补签或发布');
  }
  if ((UPGRADE_ONLY && !INSTALL_DIR) || (INSTALL_DIR_INDEX >= 0 && (!INSTALL_DIR || INSTALL_DIR.startsWith('--')))) fail('本机升级必须用 --install-dir 明确已有安装位置');
  if (INSTALL_DIR_INDEX >= 0 && !UPGRADE_ONLY) fail('--install-dir 仅用于 --upgrade-only 本机升级封装');
  if (UPGRADE_ONLY) return safe.withLocalFileHashes(async () => {
    if (!SKIP_BUILD) {
      const { runTauri } = await import('./run-tauri.ts');
      const status = await runTauri(['build', '--local', '--no-bundle', '--ci', '--no-sign']);
      if (status !== 0) throw Error('Local desktop build failed');
    }
    const upgrade = await (require('../lib/desktop-upgrade-installer.ts') as typeof import('../lib/desktop-upgrade-installer.ts'))
      .buildUpgradeInstaller(ROOT, { installDir: INSTALL_DIR, local: true, prepareInstallerAssets: SKIP_BUILD });
    const version = readPackage().version;
    const executable = path.join(OUT_DIR, `AI-CG-Studio_${version}_x64-local-upgrade-setup.exe`);
    const modern = require('./build-modern-installer.ts') as typeof import('./build-modern-installer.ts');
    const wrapper = await timeDesktopBuild('local upgrade wrapper', () => modern.buildModernInstaller({ localUpgrade: true, payload: upgrade.payload, output: executable,
      upgradeVerifier: upgrade.verifier, nsisFile: upgrade.nsisFile, checkpoint: upgrade.checkpoint }));
    fs.writeFileSync(`${executable}.sha256`, `${hashInstallerFile(executable, 'sha256').toString('hex').toUpperCase()}  ${path.basename(executable)}\n`);
    binding.verifyDistribution(ROOT, executable, undefined, wrapper.checkpoint);
    console.log(`[release-desktop-update] 本机升级包：${executable}；复用 ${(upgrade.retainedBytes / 1024 / 1024).toFixed(1)} MiB 基础素材，未构建完整包、修改 latest.json 或发布`);
  });
  if (!MANUAL && !fs.existsSync(KEY_FILE)) {
    fail(`缺少原更新签名私钥 ${KEY_FILE}。请在持有原私钥的主机签名；手动安装版必须显式使用 --manual，不能生成替代私钥。`);
  }
  if (BUMP_KIND) bumpVersion(BUMP_KIND);
  const version = readPackage().version;
  const previousBuild = SKIP_BUILD || BUNDLE_ONLY ? await binding.verifyBuildParallel(ROOT, undefined, 'release') : null;

  if (!SKIP_BUILD) {
    if (BUNDLE_ONLY) {
      const binary = path.join(ROOT, 'desktop-tauri/src-tauri/target/release/ai-cg-studio-desktop.exe');
      if (!fs.existsSync(binary)) fail('缺少已构建桌面程序，请先完整构建');
      const binaryVersion = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Item -LiteralPath '${binary.replace(/'/g, "''")}').VersionInfo.ProductVersion`],
      { encoding: 'utf8', windowsHide: true }).trim();
      if (binaryVersion !== version) fail(`已构建程序版本 ${binaryVersion} 与发行版本 ${version} 不一致，请完整构建`);
      execFileSync(process.execPath, [path.join(ROOT, 'scripts/maintenance/build-game-installer.ts')], { cwd: ROOT, stdio: 'inherit' });
    }
    const buildEnv = (require('../lib/desktop-build-environment.ts') as typeof import('../lib/desktop-build-environment.ts')).desktopBuildEnvironment();
    if (!['full', 'base', 'slim'].includes(RESOURCE_PROFILE)) fail(`未知资源档位: ${RESOURCE_PROFILE}（slim|full|base）`);
    buildEnv.AICS_DESKTOP_RESOURCE_PROFILE = RESOURCE_PROFILE;
    if (MANUAL) {
      delete buildEnv.TAURI_SIGNING_PRIVATE_KEY; delete buildEnv.TAURI_SIGNING_PRIVATE_KEY_PATH; delete buildEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
    } else {
      buildEnv.TAURI_SIGNING_PRIVATE_KEY = fs.readFileSync(KEY_FILE, 'utf8').trim();
      buildEnv.TAURI_SIGNING_PRIVATE_KEY_PATH = KEY_FILE;
      buildEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= '';
    }
    if (MANUAL && BUNDLE_ONLY) fail('手动版请使用完整构建，或对已构建的同版本安装包使用 --skip-build');
    console.log(`[release-desktop-update] ${MANUAL ? '构建手动安装版（不生成自动更新清单）' : '构建签名自动更新版'}（资源档位：${RESOURCE_PROFILE}）`);
    const npm = resolveNpmInvocation();
    execFileSync(BUNDLE_ONLY ? process.execPath : npm.command, BUNDLE_ONLY
      ? [require.resolve('@tauri-apps/cli/tauri.js'), 'bundle', '--bundles', 'nsis', '--ci']
      : [...npm.args, 'run', 'package:tauri'], {
      cwd: BUNDLE_ONLY ? path.join(ROOT, 'desktop-tauri') : ROOT,
      stdio: 'inherit',
      windowsHide: true,
      env: buildEnv,
    });
  }

  // 找出本次产出的安装包与签名（NSIS：*-setup.exe + .sig）
  if (BUNDLE_ONLY && !SKIP_BUILD && previousBuild) binding.extendBuild(ROOT, previousBuild);
  const artifacts = fs.readdirSync(BUNDLE_DIR)
    .filter((f: any) => f.endsWith(`_${version}_x64-setup.exe`))
    .map((exe: any) => ({ exe, sig: `${exe}.sig` }))
    .filter((a: any) => MANUAL || fs.existsSync(path.join(BUNDLE_DIR, a.sig)));
  if (!artifacts.length) fail(`${BUNDLE_DIR} 下没有 updater 安装包（*-setup.exe + .sig）`);
  const artifact = artifacts[artifacts.length - 1];
  const verifiedBuild = await binding.verifyBuildParallel(ROOT, path.join(BUNDLE_DIR, artifact.exe), 'release');
  const installerScript = fs.readFileSync(path.join(ROOT, 'desktop-tauri/src-tauri/target/release/nsis/x64/installer.nsi'), 'utf8');
  if (!/SetCompressor \/SOLID "(?:zlib|lzma)"/.test(installerScript) || !/!define INSTALLWEBVIEW2MODE "(?:embedBootstrapper|downloadBootstrapper)"/.test(installerScript) || installerScript.includes('Function GameCheckUpgradeResources')) {
    fail('发行需要带 WebView2 联网安装引导的压缩完整包（zlib 或 lzma）；本机升级包或旧安装包不可复用，请重新运行 release:desktop');
  }
  if (PUBLISH) assertNativeReleaseIntegrity(path.join(ROOT, 'desktop-tauri/src-tauri/resources/Engine'));

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const updater = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop-tauri/src-tauri/tauri.conf.json'), 'utf8')).plugins.updater;
  const extensionFiles = [
    ...(await packPythonExtension(ROOT, OUT_DIR,
      path.join(ROOT, 'desktop-tauri/src-tauri/resources/Extensions/python-extension.json'))),
    ...(await packQqExtension(ROOT, OUT_DIR,
      path.join(ROOT, 'desktop-tauri/src-tauri/resources/Extensions/qq-extension.json'))),
    ...(await packLive2dExtension(ROOT, OUT_DIR,
      path.join(ROOT, 'desktop-tauri/src-tauri/resources/Extensions/live2d-extension.json'))),
  ];
  const acceleratorFiles = [...new Set([
    ...releaseAccelerators(ROOT, path.join(ROOT, 'desktop-tauri/src-tauri/resources/Extensions', acceleratorManifest)),
    ...releaseH3Engines(ROOT, path.join(ROOT, 'desktop-tauri/src-tauri/resources/Extensions', h3RuntimeManifest)),
    ...releaseNativeRunners(ROOT, path.join(ROOT, 'desktop-tauri/src-tauri/resources/Extensions', nativeRunnersManifest)),
  ])];
  if (SKIP_BUILD && !BUNDLE_ONLY) {
    const reusedFiles = await tryReuseSignedDistribution(version, updater.pubkey, verifiedBuild);
    if (reusedFiles) {
      console.log(`[release-desktop-update] 复用已校验签名的 ${version} 发行安装包（跳过重复压缩、封装与签名）`);
      if (PUBLISH) {
        const head = assertPublishReady(version);
        await publishRelease(version, head, [...reusedFiles, ...extensionFiles, ...acceleratorFiles]);
        console.log(`[release-desktop-update] ${releaseTag(version)} 已发布到 ${RELEASE_REPOSITORY}`);
      } else {
        console.log('[release-desktop-update] 提交并推送 main 后，用 --skip-build --publish 发布 GitHub Release');
      }
      return;
    }
  }
  const upgrade = FULL_ONLY ? null : await (require('../lib/desktop-upgrade-installer.ts') as typeof import('../lib/desktop-upgrade-installer.ts')).buildUpgradeInstaller(ROOT);
  const variants = [
    { kind:'full', payload:path.join(BUNDLE_DIR, artifact.exe), verifier:undefined },
    ...(upgrade ? [{ kind:'upgrade', payload:upgrade.payload, verifier:upgrade.verifier }] : []),
  ];
  const files: string[] = [...extensionFiles, ...acceleratorFiles];
  let upgradeSignature = '', upgradeName = '';
  const signerEnv: NodeJS.ProcessEnv = { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PATH: KEY_FILE };
  signerEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= '';
  delete signerEnv.TAURI_SIGNING_PRIVATE_KEY;
  const modern = require('./build-modern-installer.ts') as typeof import('./build-modern-installer.ts');
  const names = installerNames(version);
  let distCheckpoint = upgrade?.checkpoint ?? await binding.verifyBuildParallel(ROOT, undefined, 'release');
  for (const variant of variants) {
    const exeName = variant.kind === 'full' ? names.full : names.upgrade;
    const executable = path.join(OUT_DIR, exeName);
    const wrapped = await timeDesktopBuild(`${variant.kind} installer wrapper`, () => modern.buildModernInstaller({
      payload: variant.payload, output: executable, upgradeVerifier: variant.verifier, checkpoint: distCheckpoint,
    }));
    if (wrapped.checkpoint) distCheckpoint = wrapped.checkpoint;
    const shaPath = `${executable}.sha256`;
    const deploymentPath = `${executable}.deployment.json`;
    fs.writeFileSync(shaPath, `${hashInstallerFile(executable, 'sha256').toString('hex').toUpperCase()}  ${exeName}\n`);
    await timeDesktopBuild(`${variant.kind} distribution verification`, () => binding.verifyDistributionParallel(ROOT, executable, 'release', distCheckpoint));
    if (!fs.existsSync(deploymentPath)) fail(`安装包缺少部署清单：${path.basename(deploymentPath)}`);
    // Keep the manifest beside the downloaded EXE so fresh machines can use
    // -UseInstaller without the original build receipt.
    files.push(executable, shaPath, deploymentPath);
    if (!MANUAL) {
      execFileSync(process.execPath, [require.resolve('@tauri-apps/cli/tauri.js'), 'signer', 'sign', executable], {
        cwd:ROOT, stdio:'inherit', windowsHide:true, env:signerEnv,
      });
      const signature = fs.readFileSync(`${executable}.sig`, 'utf8').trim();
      verifyUpdaterSignature(executable, signature, updater.pubkey);
      files.push(`${executable}.sig`);
      if (variant.kind === 'upgrade' || FULL_ONLY) { upgradeSignature = signature; upgradeName = exeName; }
    }
  }
  console.log(upgrade ? `[release-desktop-update] 升级包复用 ${upgrade.retainedFiles} 个基础素材文件（${(upgrade.retainedBytes / 1024 / 1024).toFixed(1)} MiB），完整包保留素材与 WebView2 联网安装引导` : '[release-desktop-update] 仅生成完整安装包，保留素材、WebView2 联网安装引导与签名更新能力');
  if (MANUAL) {
    if (PUBLISH) await publishRelease(version, assertPublishReady(version), files);
    console.log(`[release-desktop-update] ${version} 手动安装包已生成，自动更新清单未修改`);
    return;
  }

  const manifestPath = path.join(OUT_DIR, 'latest.json');
  const manifest = createManifest(version, upgradeSignature, upgradeName);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  files.push(manifestPath);

  console.log(`[release-desktop-update] ${version} 已生成到 runtime/desktop-updates/`);
  if (PUBLISH) {
    const head = assertPublishReady(version);
    await publishRelease(version, head, files);
    console.log(`[release-desktop-update] ${releaseTag(version)} 已发布到 ${RELEASE_REPOSITORY}`);
  } else {
    console.log('[release-desktop-update] 提交并推送 main 后，用 --skip-build --publish 发布 GitHub Release');
  }
}

if (import.meta.main) main().catch(error => { console.error(runtimeErrorMessage(error)); process.exitCode = 1; });
