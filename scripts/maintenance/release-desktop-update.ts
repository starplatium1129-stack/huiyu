#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { errorMessage as runtimeErrorMessage, errorOutput as runtimeErrorOutput } from '../lib/runtime-errors.ts';
import { hashInstallerFile, verifyUpdaterSignature } from '../lib/desktop-installer-binding.ts';
import { readPublicKeyFromShell, signUpdaterArtifact } from '../lib/desktop-minisign.ts';

/**
 * 零 Rust Blood 桌面端正式发布与自动更新流水线。
 *
 * 流程：
 *   1. 可选 `--bump patch|minor|major` 同步递增 package.json、package-lock.json 与
 *      huiyu-desktop-shell（main.blood + webview2_shim.c）版本号；
 *   2. 调用 `scripts/build-blood-installer.ps1` 构建 Blood 桌面端并封装现代 WPF 安装/卸载界面；
 *   3. 输出 SHA-256 校验文件，使用纯 Node.js Minisign（Ed25519 + BLAKE2b-512）签名并用
 *      `SHELL_UPDATE_PUBKEY` 闭环验签，产出 `.sig` 与 `latest.json`；
 *   4. 可选 `--publish` 在强门禁校验后上传至 GitHub Release。
 *
 * 用法：
 *   npm run release:desktop -- [--manual] [--skip-build] [--bump patch|minor|major] [--publish]
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..').replace(/^([a-z]):/i, (_: string, letter: string) => letter.toUpperCase() + ':');
const KEY_FILE = process.env.HUIYU_SIGNING_PRIVATE_KEY_PATH
  || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH
  || path.join(ROOT, 'runtime', 'keys', 'aics-updater.key');
const OUT_DIR = path.join(ROOT, 'runtime', 'desktop-updates');
const SKIP_BUILD = process.argv.includes('--skip-build');
const BUMP_INDEX = process.argv.indexOf('--bump');
const BUMP_KIND = BUMP_INDEX >= 0 ? String(process.argv[BUMP_INDEX + 1] || 'patch') : '';
const PUBLISH = process.argv.includes('--publish');
const MANUAL = process.argv.includes('--manual');
const COMPLETE_MANUAL = process.argv.includes('--complete-manual');
const INCLUDE_NATIVE_UI = process.argv.includes('--include-native-ui');
const RELEASE_REPOSITORY = 'starplatium1129-stack/huiyu';
const MANUAL_MARKER = '<!-- huiyu-release-mode: manual -->';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const PACKAGE_PATH = path.join(ROOT, 'package.json');
const PACKAGE_LOCK_PATH = path.join(ROOT, 'package-lock.json');
const SHELL_MAIN_PATH = path.join(ROOT, 'blood-runtime/crates/huiyu-desktop-shell/src/main.blood');
const SHELL_SHIM_PATH = path.join(ROOT, 'blood-runtime/crates/huiyu-desktop-shell/src/webview2_shim.c');
const NET_SHIM_PATH = path.join(ROOT, 'blood-runtime/crates/huiyu-net-ffi/src/net_shim.c');

function ghCommand() {
  const portable = path.join(ROOT, 'runtime/github-cli/bin/gh.exe');
  return process.env.GH_EXECUTABLE || (fs.existsSync(portable) ? portable : 'gh');
}

function fail(message: string): never {
  console.error(`[release-desktop-update] ${message}`);
  process.exit(1);
}

function readPackage(): { version: string; [key: string]: unknown } {
  return JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8'));
}

function readShellVersion(): string {
  const src = fs.readFileSync(SHELL_MAIN_PATH, 'utf8');
  const match = /const SHELL_APP_VERSION:\s*str\s*=\s*"(\d+\.\d+\.\d+)"/.exec(src);
  if (!match?.[1]) fail('无法在 huiyu-desktop-shell/src/main.blood 中读取 SHELL_APP_VERSION');
  return match[1];
}

function syncBloodShellVersion(next: string) {
  const mainSrc = fs.readFileSync(SHELL_MAIN_PATH, 'utf8');
  const mainPattern = /(const SHELL_APP_VERSION:\s*str\s*=\s*")(\d+\.\d+\.\d+)(")/g;
  if (Array.from(mainSrc.matchAll(mainPattern)).length !== 1) {
    fail('无法唯一定位 main.blood 中的 SHELL_APP_VERSION');
  }
  fs.writeFileSync(SHELL_MAIN_PATH, mainSrc.replace(mainPattern, `$1${next}$3`), 'utf8');

  for (const shimPath of [SHELL_SHIM_PATH, NET_SHIM_PATH]) {
    if (fs.existsSync(shimPath)) {
      const shimSrc = fs.readFileSync(shimPath, 'utf8');
      const shimPattern = /(Huiyu-AI-CG-Studio\/)(\d+\.\d+\.\d+)(\s*\(Blood-WinHTTP\))/g;
      const matches = Array.from(shimSrc.matchAll(shimPattern));
      if (matches.length > 0) {
        fs.writeFileSync(shimPath, shimSrc.replace(shimPattern, `$1${next}$3`), 'utf8');
      }
    }
  }
}

function bumpVersion(kind: string): string {
  if (!['patch', 'minor', 'major'].includes(kind)) fail(`未知 bump 档位: ${kind}（patch|minor|major）`);
  const pkg = readPackage();
  const match = SEMVER.exec(String(pkg.version || ''));
  if (!match) fail(`无法解析 package.json version: ${pkg.version}`);
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);
  if (kind === 'major') { major += 1; minor = 0; patch = 0; }
  else if (kind === 'minor') { minor += 1; patch = 0; }
  else { patch += 1; }
  const next = `${major}.${minor}.${patch}`;

  const lock = JSON.parse(fs.readFileSync(PACKAGE_LOCK_PATH, 'utf8'));
  pkg.version = next;
  lock.version = next;
  if (lock.packages?.['']) lock.packages[''].version = next;

  fs.writeFileSync(PACKAGE_PATH, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  fs.writeFileSync(PACKAGE_LOCK_PATH, JSON.stringify(lock, null, 2) + '\n', 'utf8');
  syncBloodShellVersion(next);
  console.log(`[release-desktop-update] 版本 ${match[0]} → ${next}（已同步 package.json 与 huiyu-desktop-shell）`);
  return next;
}

function releaseTag(version: string) {
  return `v${version}`;
}

function installerFileName(version: string) {
  return `HUIYU_${version}_x64-setup.exe`;
}

function createManifest(version: string, signature: string, exeName: string, publishedAt = new Date()) {
  const tag = releaseTag(version);
  return {
    version,
    notes: `绘遇 HUIYU ${version}（Blood 零 Rust 生产版）。下载： https://github.com/${RELEASE_REPOSITORY}/releases/tag/${tag}`,
    pub_date: publishedAt.toISOString(),
    platforms: {
      'windows-x86_64': {
        signature,
        url: `https://github.com/${RELEASE_REPOSITORY}/releases/download/${tag}/${encodeURIComponent(exeName)}`,
      },
    },
  };
}

function assertVersionAlignment(version: string) {
  const shellVersion = readShellVersion();
  if (shellVersion !== version) {
    fail(`版本漂移：package.json=${version}，但 huiyu-desktop-shell/src/main.blood SHELL_APP_VERSION=${shellVersion}。请先对齐或使用 --bump`);
  }
}

function assertPublishReady(version: string): string {
  if (BUMP_KIND) fail('--publish 不能与 --bump 同时使用：请先构建、提交并推送版本，再用 --skip-build --publish');
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  let tagHead = '';
  try {
    tagHead = execFileSync('git', ['rev-parse', `${releaseTag(version)}^{commit}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { /* new tag */ }
  if (branch !== 'main' && !(COMPLETE_MANUAL && !branch && tagHead === head)) {
    fail(`发布必须在 main 执行；补签可检出原版本 tag，当前为 ${branch || '(detached)'}`);
  }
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
  assertVersionAlignment(version);
  return head;
}

function buildBloodInstaller(outExe: string) {
  const psScript = path.join(ROOT, 'scripts/build-blood-installer.ps1');
  const psArgs = ['-ExecutionPolicy', 'Bypass', '-File', psScript, '-OutFile', outExe];
  if (SKIP_BUILD) psArgs.push('-SkipBuild');
  if (INCLUDE_NATIVE_UI) psArgs.push('-IncludeNativeUi');
  execFileSync('powershell.exe', psArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
}

async function publishRelease(version: string, head: string, files: string[]) {
  if (MANUAL && files.some(file => path.basename(file) === 'latest.json' || file.endsWith('.sig'))) {
    throw new Error('手动安装版不能发布自动更新清单或签名');
  }
  const exeName = installerFileName(version);
  const installer = files.find(file => path.basename(file) === exeName);
  if (!installer) throw new Error(`缺少目标安装包：${exeName}`);
  if (!files.includes(`${installer}.sha256`) || (!MANUAL && !files.includes(`${installer}.sig`))) {
    throw new Error('安装包必须附带 SHA-256 校验文件及对应签名');
  }
  const tag = releaseTag(version);
  const baseNotes = path.join(ROOT, 'docs/releases', `${tag}.md`);
  if (!fs.existsSync(baseNotes)) throw new Error(`缺少版本说明：${baseNotes}`);
  const packageHelp = `> 本版为 **Blood 零 Rust 生产完整安装包**（含现代安装与卸载界面，支持从旧版直接覆盖升级）。人物高清立绘与样张画册可按需在控制室「资源与素材」下载。\n> 如果电脑尚未安装 WebView2，安装器会自动联网引导安装该运行库。\n\n`;
  const notes = (MANUAL ? `${MANUAL_MARKER}\n> 本次为手动安装版：自动更新通道继续保留上一份已签名版本。安装包未签名，请使用 SHA-256 核验完整性。\n\n` : '')
    + packageHelp
    + fs.readFileSync(baseNotes, 'utf8');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const notesPath = path.join(OUT_DIR, `release-notes-${tag}.md`);
  fs.writeFileSync(notesPath, notes, 'utf8');

  const cli = ghCommand();
  const queryOptions = { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] } satisfies import('node:child_process').ExecFileSyncOptionsWithStringEncoding;
  const writeOptions = { cwd: ROOT, stdio: 'inherit', windowsHide: true } satisfies import('node:child_process').ExecFileSyncOptions;
  let existing: { isDraft: boolean; body: string; targetCommitish: string } | null = null;
  try {
    existing = JSON.parse(execFileSync(cli, ['release', 'view', tag, '--repo', RELEASE_REPOSITORY, '--json', 'isDraft,body,targetCommitish'], queryOptions));
  } catch (error) {
    if (!/release not found|404|Not Found/i.test(String(runtimeErrorOutput(error, 'stderr') || runtimeErrorMessage(error)))) throw error;
  }
  if (existing && !existing.isDraft && !(COMPLETE_MANUAL && !MANUAL && existing.body.includes(MANUAL_MARKER))) {
    throw new Error('该版本已公开发布；只有显式 --complete-manual 才能补签手动版');
  }
  if (existing) {
    const tagCommit = existing.isDraft ? existing.targetCommitish : execFileSync('git', ['rev-parse', `${tag}^{commit}`], queryOptions).trim();
    if (tagCommit !== head) throw new Error('发行源码与草稿或已发布版本标签不一致');
    execFileSync(cli, ['release', 'upload', tag, ...files, '--repo', RELEASE_REPOSITORY, '--clobber'], writeOptions);
  } else {
    execFileSync(cli, ['release', 'create', tag, ...files, '--repo', RELEASE_REPOSITORY, '--target', head, '--title', `绘遇 HUIYU ${version}`, '--notes-file', notesPath, '--draft'], writeOptions);
  }
  const uploaded = JSON.parse(execFileSync(cli, ['release', 'view', tag, '--repo', RELEASE_REPOSITORY, '--json', 'assets'], queryOptions));
  for (const file of files) {
    const asset = uploaded.assets.find((item: { name: string; size: number; digest?: string }) => item.name === path.basename(file));
    if (!asset || asset.size !== fs.statSync(file).size) throw new Error(`发行资产上传不完整：${path.basename(file)}，未晋升发布`);
    if (asset.digest && asset.digest.toLowerCase() !== `sha256:${hashInstallerFile(file, 'sha256').toString('hex')}`) {
      throw new Error(`发行资产校验失败：${path.basename(file)}，未晋升发布`);
    }
  }
  execFileSync(cli, ['release', 'edit', tag, '--repo', RELEASE_REPOSITORY, '--title', `绘遇 HUIYU ${version}${MANUAL ? ' · 手动安装版' : ''}`, '--notes-file', notesPath, '--draft=false', `--latest=${MANUAL ? 'false' : 'true'}`], writeOptions);
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log([
      'Usage: npm run release:desktop -- [--manual] [--skip-build] [--bump patch|minor|major] [--publish] [--include-native-ui]',
      '  --bump       Sync version in package.json, package-lock.json, and huiyu-desktop-shell.',
      '  --skip-build Reuse existing Blood binaries & dist/ (or existing installer EXE if present).',
      '  --manual     Build unsigned installer without updating latest.json.',
      '  --publish    Upload verified assets to GitHub Release (requires clean synced main).',
    ].join('\n'));
    return;
  }
  if (MANUAL && COMPLETE_MANUAL) fail('--manual 与 --complete-manual 不能同时使用');
  if (PUBLISH && BUMP_KIND) fail('--publish 不能与 --bump 同时使用，请先构建、提交并推送版本');
  if (!MANUAL && !fs.existsSync(KEY_FILE)) {
    fail(`缺少更新签名私钥 ${KEY_FILE}。请在持有原私钥的主机签名；手动安装版必须显式使用 --manual。`);
  }

  if (BUMP_KIND) bumpVersion(BUMP_KIND);
  const version = readPackage().version;
  assertVersionAlignment(version);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const exeName = installerFileName(version);
  const outExe = path.join(OUT_DIR, exeName);
  const shaPath = `${outExe}.sha256`;
  const sigPath = `${outExe}.sig`;
  const manifestPath = path.join(OUT_DIR, 'latest.json');

  const deployedExe = path.join(ROOT, 'runtime', 'desktop-deploy-packages', exeName);
  if (SKIP_BUILD && !fs.existsSync(outExe) && fs.existsSync(deployedExe)) {
    fs.copyFileSync(deployedExe, outExe);
  }
  if (!SKIP_BUILD || !fs.existsSync(outExe)) {
    console.log(`[release-desktop-update] 构建 Blood 零 Rust 现代安装包 v${version}...`);
    buildBloodInstaller(outExe);
  } else {
    console.log(`[release-desktop-update] 复用已构建的 Blood 安装包：${outExe}`);
  }
  if (!fs.existsSync(outExe)) fail(`未生成安装包：${outExe}`);

  const shaHex = hashInstallerFile(outExe, 'sha256').toString('hex').toUpperCase();
  fs.writeFileSync(shaPath, `${shaHex}  ${exeName}\n`, 'utf8');
  const files: string[] = [outExe, shaPath];

  if (MANUAL) {
    if (PUBLISH) await publishRelease(version, assertPublishReady(version), files);
    console.log(`[release-desktop-update] ${version} 手动安装包已生成：${outExe}（SHA-256: ${shaHex.slice(0, 16)}…）`);
    return;
  }

  const expectedPubkeyB64 = readPublicKeyFromShell(ROOT);
  const keyContent = fs.readFileSync(KEY_FILE, 'utf8');
  const keyPassword = process.env.HUIYU_SIGNING_PRIVATE_KEY_PASSWORD
    ?? process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD
    ?? '';
  const signed = signUpdaterArtifact(outExe, keyContent, keyPassword, expectedPubkeyB64);
  verifyUpdaterSignature(outExe, signed.signature, expectedPubkeyB64);
  fs.writeFileSync(sigPath, `${signed.signature}\n`, 'utf8');
  files.push(sigPath);

  const manifest = createManifest(version, signed.signature, exeName);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  files.push(manifestPath);

  console.log(`[release-desktop-update] ${version} 签名发行包与 latest.json 已生成到 runtime/desktop-updates/（Minisign 验签通过）`);
  if (PUBLISH) {
    const head = assertPublishReady(version);
    await publishRelease(version, head, files);
    console.log(`[release-desktop-update] ${releaseTag(version)} 已发布到 ${RELEASE_REPOSITORY}`);
  } else {
    console.log('[release-desktop-update] 提交并推送 main 后，可用 --skip-build --publish 发布 GitHub Release');
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(runtimeErrorMessage(error));
    process.exitCode = 1;
  });
}
