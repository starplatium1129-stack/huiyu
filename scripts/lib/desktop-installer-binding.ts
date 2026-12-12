import fs from 'node:fs';
import type { PathOrFileDescriptor } from 'node:fs';
import crypto from 'node:crypto';
import { createHash, randomUUID } from 'node:crypto';
import type { WithImplicitCoercion } from 'node:buffer';
import path from 'node:path';
import * as identity from './delivery-core.ts';
import type { FileIdentity as SnapshotFile } from './delivery-core.ts';
import * as safe from './delivery-paths.ts';
import { CATALOG_PACK, LEGACY_CATALOG_MANIFEST } from './catalog-snapshot.ts';
import { desktopBuildProfile, desktopHostExecutable } from './desktop-build-environment.ts';

// Installer payloads are hundreds of MiB. Keep hash buffers bounded while still
// reading every byte; retain caller ownership when passed an open descriptor.
export function hashInstallerFile(file: PathOrFileDescriptor, algorithm: 'sha256' | 'blake2b512'): Buffer {
  const descriptor = typeof file === 'number' ? file : fs.openSync(file, 'r');
  try {
    const hash = crypto.createHash(algorithm), buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes;
    while ((bytes = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
    return hash.digest();
  } finally { if (typeof file !== 'number') fs.closeSync(descriptor); }
}

export function verifyUpdaterSignature(executable: PathOrFileDescriptor, signature: WithImplicitCoercion<string>, publicKey: WithImplicitCoercion<string>) {
  const key = Buffer.from(Buffer.from(publicKey, 'base64').toString('utf8').trim().split(/\r?\n/)[1] || '', 'base64');
  const lines = Buffer.from(signature, 'base64').toString('utf8').trim().split(/\r?\n/);
  const packet = Buffer.from(lines[1] || '', 'base64');
  if (key.length !== 42 || packet.length !== 74 || !key.subarray(2, 10).equals(packet.subarray(2, 10))) throw new Error('Updater signing key mismatch');
  const algorithm = packet.subarray(0, 2).toString();
  if (!['ED', 'Ed'].includes(algorithm)) throw new Error('Unsupported updater signature algorithm');
  const verifier = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]), format: 'der', type: 'spki' });
  const message = algorithm === 'ED' ? hashInstallerFile(executable, 'blake2b512') : fs.readFileSync(executable);
  if (!crypto.verify(null, message, verifier, packet.subarray(10))) throw new Error('Distributed installer signature verification failed');
  if (!lines[2]?.startsWith('trusted comment: ') || !crypto.verify(null, Buffer.concat([packet.subarray(10), Buffer.from(lines[2].slice(17))]), verifier, Buffer.from(lines[3] || '', 'base64'))) throw new Error('Updater trusted comment verification failed');
  return true;
}

type FileIdentity = Pick<SnapshotFile, 'path' | 'bytes' | 'sha256'>;
type DeploymentManifest = { schemaVersion: 1; kind: 'desktop-installer-deployment'; sourceSha256: string; installer: FileIdentity; files: FileIdentity[] };
const RESOURCE_PREFIX = 'desktop-tauri/src-tauri/resources/';
const LEGACY_REQUIRED = ['ai-cg-studio-desktop.exe', 'gateway/huiyu-runtime.exe', 'gateway/native/libvips-42.dll'];
export const REQUIRED = ['Huiyu.exe', 'Engine/huiyu-runtime.exe', 'Engine/native/libvips-42.dll',
  'System/Installer/ResourceCleanup.exe', 'System/Manifests/bundled-resource-inventory.json',
  'Bin/huiyu-cli.exe', 'Bin/huiyu-mcp.exe', 'Bin/cli-anything-huiyu.exe', 'Engine/Node/node.exe',
  'Tools/CLI/cli.mjs', 'Tools/CLI/mcp.mjs', 'Tools/CLI/mcp-tools.json'];
const catalogSeeds = [CATALOG_PACK, LEGACY_CATALOG_MANIFEST].map(name => 'Resources/' + name);
export function hasBoundCatalogSeed(paths: ReadonlySet<string>) {
  return catalogSeeds.some(file => paths.has(file));
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const manifestPath = (installer: string) => `${path.resolve(installer)}.deployment.json`;

function checkedFile(root: string, expected: FileIdentity) {
  const actual = safe.fileEntry(root, expected.path);
  if (actual.status !== 'file' || actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) throw Error(`安装文件字节不匹配：${expected.path}`);
}

/** Tauri 2.12 changes only this marker in its NSIS copy. Derive the installed
 * hash from verified build bytes while packaging, never from later source/SDK. */
export function installedHostBytes(root: string, expected: FileIdentity) {
  checkedFile(root, expected);
  const bytes = fs.readFileSync(safe.resolveSafe(root, expected.path));
  if (digest(bytes) !== expected.sha256) throw Error('生成安装清单时宿主已变化');
  const marker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
  const offset = bytes.indexOf(marker);
  if (offset < 0 || bytes.indexOf(marker, offset + marker.length) >= 0) throw Error('Tauri NSIS 宿主标记不明确，请重新打包');
  Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS').copy(bytes, offset);
  return bytes;
}

function completeInstallation(paths: Set<string>) {
  if (paths.has('Huiyu.exe')) return REQUIRED.every(file => paths.has(file)) && hasBoundCatalogSeed(paths);
  return LEGACY_REQUIRED.every(file => paths.has(file))
    && [CATALOG_PACK, LEGACY_CATALOG_MANIFEST].some(seed => paths.has('gateway/' + seed));
}

export function installedBuildFiles(root: string, receipt: unknown) {
  if (!safe.object(receipt) || receipt.schemaVersion !== 1 || receipt.kind !== 'desktop-build-binding') throw Error('安装包构建回执无效');
  const source = identity.validateSnapshot(receipt.source);
  const build = identity.validateSnapshot(receipt.build);
  const hostPath = desktopHostExecutable(desktopBuildProfile(receipt.buildProfile));
  const host = build.entries.find(entry => entry.path === hostPath);
  if (!host || host.status !== 'file') throw Error('原构建回执缺少宿主身份，无法准备旧包的安装校验清单');
  const files: FileIdentity[] = build.entries.filter((entry): entry is SnapshotFile => entry.status === 'file' && entry.path.startsWith(RESOURCE_PREFIX))
    .map(entry => ({ path: entry.path.slice(RESOURCE_PREFIX.length), bytes: entry.bytes, sha256: entry.sha256 }));
  const installedHost = installedHostBytes(root, host);
  const legacy = files.some(file => file.path === 'gateway/huiyu-runtime.exe');
  files.push({ path: legacy ? 'ai-cg-studio-desktop.exe' : 'Huiyu.exe', bytes: installedHost.length, sha256: digest(installedHost) });
  const icon = source.entries.find(entry => entry.path === 'desktop-tauri/src-tauri/icons/icon.ico');
  if (icon?.status === 'file') files.push({ path: legacy ? 'huiyu-icon.ico' : 'System/Icons/Huiyu.ico', bytes: icon.bytes, sha256: icon.sha256 });
  const names = new Set(files.map(entry => entry.path));
  if (!completeInstallation(names)) throw Error('构建缺少宿主、后端、原生库或内容快照');
  validateFiles(files);
  return { source, files: files.sort((a, b) => a.path.localeCompare(b.path, 'en')), receipt };
}

export function writeInstallerManifest(root: string, receipt: unknown, installer: string) {
  const { source, files, receipt: buildReceipt } = installedBuildFiles(root, receipt);
  const distribution = identity.validateSnapshot(buildReceipt.distribution);
  const relative = safe.relative(path.relative(root, installer).replaceAll('\\', '/'));
  const packaged = distribution.entries.find(entry => entry.path === relative);
  if (!packaged || packaged.status !== 'file') throw Error('指定安装包未登记在构建回执中');
  checkedFile(root, packaged);
  const manifest: DeploymentManifest = { schemaVersion: 1, kind: 'desktop-installer-deployment', sourceSha256: source.sha256,
    installer: { path: path.basename(installer), bytes: packaged.bytes, sha256: packaged.sha256 }, files };
  validateManifest(manifest, installer);
  const target = manifestPath(installer), temporary = `${target}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, JSON.stringify(manifest), { flag: 'wx' }); fs.renameSync(temporary, target); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  return target;
}

function validateManifest(manifest: DeploymentManifest, installer: string) {
  if (manifest.schemaVersion !== 1 || manifest.kind !== 'desktop-installer-deployment' || !identity.HASH.test(manifest.sourceSha256)
    || manifest.installer?.path?.toLowerCase() !== path.basename(installer).toLowerCase() || !Array.isArray(manifest.files) || !manifest.files.length) throw Error('安装校验清单格式无效');
  validateFiles([manifest.installer, ...manifest.files]);
  const names = new Set(manifest.files.map(entry => entry.path));
  if (!completeInstallation(names)) throw Error('安装校验清单缺少宿主、后端、原生库或内容快照');
}

function validateFiles(files: FileIdentity[]) {
  const names = new Set<string>();
  for (const file of files) {
    safe.relative(file.path);
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || !identity.HASH.test(file.sha256) || names.has(file.path.toLowerCase())) throw Error('安装校验清单的文件身份无效或重复');
    names.add(file.path.toLowerCase());
  }
}

async function verifyInstaller(installer: string, expectedManifestSha256?: string, installedRoot?: string) {
  installer = path.resolve(installer);
  const directory = safe.rootPath(path.dirname(installer));
  const record = safe.readJson(directory, path.basename(manifestPath(installer)));
  if (expectedManifestSha256 && record.entry.sha256 !== expectedManifestSha256) throw Error('本次安装校验清单已变化，部署停止');
  const manifest = record.value as DeploymentManifest;
  if (manifest?.installer?.path && manifest.installer.path.toLowerCase() !== path.basename(installer).toLowerCase()) {
    throw Error(`安装包文件名与部署清单不一致：清单为 ${manifest.installer.path}；请保持发行附件原名（浏览器重复下载可能追加 (1)）。`);
  }
  validateManifest(manifest, installer);
  checkedFile(directory, manifest.installer);
  if (installedRoot) {
    // Only declared application files are checked. Extra user files, personal
    // SQLite content and AI directories are neither removed nor rewritten.
    const result = await compareInstalledFilesParallel(manifest.files, installedRoot);
    if (result.mismatchCount) throw Error(`安装文件字节不匹配：${result.mismatches.join('、')}`);
  }
  return { installer, manifestSha256: record.entry.sha256, installerSha256: manifest.installer.sha256, fileCount: manifest.files.length };
}

/** Read-only comparison used to choose between a no-op, resource sync and a
 * full installer run. Executable/runtime mismatches require the installer;
 * everything else can be refreshed from the bound staged resources. */
export async function inspectInstalled(installer: string, installedRoot: string) {
  installer = path.resolve(installer);
  const verified = await verifyInstaller(installer);
  const directory = safe.rootPath(path.dirname(installer));
  const manifest = safe.readJson(directory, path.basename(manifestPath(installer))).value as DeploymentManifest;
  const { mismatchPaths: _mismatchPaths, unsafePaths: _unsafePaths, ...comparison } = await compareInstalledFilesParallel(manifest.files, installedRoot);
  return { installer: verified.installer, manifestSha256: verified.manifestSha256, ...comparison };
}

/** Caller verifies the current source/SDK/build before using these expected bytes.
 * Static repair and no-op detection do not depend on keeping an installer EXE. */
export async function inspectInstalledBuild(root: string, receipt: unknown, installedRoot: string) {
  const { mismatchPaths: _mismatchPaths, unsafePaths: _unsafePaths, ...comparison } =
    await compareInstalledFilesParallel(installedBuildFiles(root, receipt).files, installedRoot);
  return comparison;
}

export async function compareInstalledFilesParallel(files: FileIdentity[], installedRoot: string) {
  const root = safe.rootPath(installedRoot);
  const actualFiles = await safe.fileEntriesParallel(root, files.map(file => file.path));
  const mismatches = files.filter((file, index) => {
    const actual = actualFiles[index];
    return actual.status !== 'file' || actual.bytes !== file.bytes || actual.sha256 !== file.sha256;
  }).map(file => file.path);
  const isRuntime = (file: string) => file === 'Huiyu.exe' || /^(Bin|Engine|System\/Installer)\//.test(file)
    || file === 'ai-cg-studio-desktop.exe' || file === 'gateway/huiyu-runtime.exe'
    || file === 'gateway/qq-sdk/node.exe' || file === 'gateway/installer-resource-cleanup.exe' || file.startsWith('gateway/native/');
  const runtimeMismatches = mismatches.filter(isRuntime);
  return {
    fileCount: files.length,
    mismatchCount: mismatches.length,
    runtimeMismatchCount: runtimeMismatches.length,
    mismatches: mismatches.slice(0, 8),
    mismatchPaths: mismatches,
    unsafePaths: actualFiles.filter(file => file.status === 'unsafe-or-unreadable').map(file => file.path),
  };
}

async function freezeInstaller(installer: string, directory: string, manifestSha256: string) {
  await verifyInstaller(installer, manifestSha256);
  fs.mkdirSync(directory, { recursive: true });
  const selected = path.join(directory, path.basename(installer));
  fs.copyFileSync(installer, selected, fs.constants.COPYFILE_EXCL);
  fs.copyFileSync(manifestPath(installer), manifestPath(selected), fs.constants.COPYFILE_EXCL);
  // A concurrent change of the original output can only fail this copy check;
  // subsequent UAC/installation uses this operation's private copy throughout.
  return verifyInstaller(selected, manifestSha256);
}

async function main() {
  const [action, installer, ...args] = process.argv.slice(2);
  if (!installer) throw Error('需要明确指定安装包');
  if (action === 'prepare') {
    const root = args[0];
    if (!root || args.length !== 1) throw Error('旧包准备需要原构建回执所在目录');
    if (!fs.existsSync(manifestPath(installer))) {
      let receipt: unknown;
      try {
        receipt = safe.readJson(root, 'runtime/delivery-evidence/desktop-build-binding.json', true).value;
      } catch (error) {
        throw Error(`安装包缺少同名 .deployment.json，当前工作区也没有可用的构建回执；请从发行附件同时保留该清单，或在本机构建后使用。`, { cause: error });
      }
      try {
        writeInstallerManifest(root, receipt, path.resolve(installer));
      } catch (error) {
        throw Error(`安装包未登记在当前构建回执中，无法生成部署清单；请使用与当前源码匹配的构建产物。`, { cause: error });
      }
    }
    console.log(JSON.stringify(await verifyInstaller(installer)));
  } else if (action === 'freeze' && args.length === 2) console.log(JSON.stringify(await freezeInstaller(installer, args[0], args[1])));
  else if (action === 'verify' && args.length <= 2) console.log(JSON.stringify(await verifyInstaller(installer, args[0] || undefined, args[1] || undefined)));
  else if (action === 'inspect' && args.length === 1) console.log(JSON.stringify(await inspectInstalled(installer, args[0])));
  else throw Error('仅支持固定安装包 prepare / freeze / verify / inspect');
}
if (import.meta.main) void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
