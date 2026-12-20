import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as binding from './desktop-build-binding.ts';
import * as installer from './desktop-installer-binding.ts';
import * as safe from './delivery-paths.ts';
import { bundledOwnership, hasPendingStaticRetirements } from './desktop-output-ownership.ts';
import { desktopHostExecutable } from './desktop-build-environment.ts';
import type { FileIdentity } from './delivery-core.ts';
import { errorCode, errorMessage } from './runtime-errors.ts';

type InstallFile = Pick<FileIdentity, 'path' | 'bytes' | 'sha256'>;
type Plan = {
  schemaVersion: 1;
  installDir: string;
  host: FileIdentity;
  files: InstallFile[];
  changed: string[];
};

const stage = 'desktop-tauri/src-tauri/resources';
const hostPath = 'Huiyu.exe';
const stagedHost = desktopHostExecutable('desktop-local');
const iconPath = 'System/Icons/Huiyu.ico';
const deploymentId = /^[0-9a-f]{32}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const managedFiles = new Set([...installer.REQUIRED, iconPath, 'Engine/native-dependencies.windows-x64.json', 'Engine/rust-runtime-build.json',
  'Resources/remote-scene-recipes.sqlite', 'Resources/resource-layers.json', 'Extensions/python-extension.json',
  'Extensions/qq-extension.json', 'Extensions/live2d-extension.json', 'Extensions/sdcpp-accelerators.json',
  'Extensions/h3-native-runtime.json', 'Extensions/native-runners.json']);

function exactRoot(raw: string) {
  const resolved = path.resolve(raw);
  const disk = path.parse(resolved).root;
  if (resolved === disk || !/^[a-z]:[\\/]$/i.test(disk)) throw Error('本机直写需要 Windows 本地子目录');
  safe.resolveSafe(disk, path.relative(disk, resolved));
  if (!fs.lstatSync(resolved).isDirectory() || fs.realpathSync.native(resolved).toLowerCase() !== resolved.toLowerCase()) {
    throw Error('本机直写目录必须是不含链接的实际目录');
  }
  return resolved;
}

function isIdentity(item: unknown): item is InstallFile {
  return safe.object(item) && typeof item.path === 'string' && typeof item.bytes === 'number'
    && Number.isSafeInteger(item.bytes) && item.bytes >= 0 && typeof item.sha256 === 'string' && hashPattern.test(item.sha256);
}

export function managed(relative: string) {
  if (safe.relative(relative) !== relative) return false;
  return managedFiles.has(relative) || /^(?:Resources\/(?:assets|data|dist|docs|scripts)|Tools|Engine\/(?:native-licenses|native|Node)|Extensions\/qq-sdk)\//.test(relative);
}

function validateStagedNativeManifest(relative: string, stagedFile: string) {
  if (relative !== 'Extensions/native-runners.json' && relative !== 'Extensions/h3-native-runtime.json') return;
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(stagedFile, 'utf8')); }
  catch { throw Error(`原生推理器分发清单 JSON 无效：${relative}`); }
  if (!safe.object(parsed) || parsed.schemaVersion !== 1 || typeof parsed.version !== 'string'
    || !/^\d+\.\d+\.\d+$/.test(parsed.version)) {
    throw Error(`原生推理器分发清单格式无效：${relative}`);
  }
  if (relative === 'Extensions/native-runners.json') {
    const cuda = parsed.sharedCudaRuntime;
    const engines = parsed.engines;
    if (!safe.object(cuda) || typeof cuda.runtimeId !== 'string' || !Array.isArray(cuda.dlls) || !cuda.dlls.length
      || !safe.object(engines) || !safe.object(engines['sd-cpp']) || !safe.object(engines['huiyu-h3']) || !safe.object(engines.voxcpm2)) {
      throw Error('统一原生推理器清单缺少共享 CUDA 或引擎声明');
    }
  }
}

export function checkPlan(input: unknown, installDir: string): Plan {
  if (!safe.object(input) || input.schemaVersion !== 1 || input.installDir !== installDir || !isIdentity(input.host)
      || (input.host as FileIdentity).status !== 'file' || input.host.path !== stagedHost
      || !Array.isArray(input.files) || !Array.isArray(input.changed)) throw Error('本机部署清单格式无效');
  const names = new Set<string>();
  for (const file of input.files) {
    if (!isIdentity(file) || !managed(file.path) || names.has(file.path.toLowerCase())) throw Error('本机部署清单文件无效或重复');
    names.add(file.path.toLowerCase());
  }
  for (const required of [...installer.REQUIRED, iconPath]) {
    if (!names.has(required.toLowerCase())) throw Error(`本机部署清单缺少 ${required}`);
  }
  const exactNames = new Set(input.files.map((file: InstallFile) => file.path));
  if (!installer.hasBoundCatalogSeed(exactNames)) throw Error('本机部署清单缺少内容快照');
  if (new Set(input.changed).size !== input.changed.length || input.changed.some(name => !exactNames.has(name))) {
    throw Error('本机部署改动清单未绑定到已核验文件');
  }
  return input as Plan;
}

function planRelative(id: string) {
  if (!deploymentId.test(id)) throw Error('无效的本机部署编号');
  return `runtime/desktop-deploy-packages/${id}/local-plan.json`;
}

async function prepare(root: string, installDir: string, id: string) {
  const name = planRelative(id);
  let receipt;
  try { receipt = await binding.verifyBuildParallel(root, undefined, 'desktop-local'); }
  catch (error) { return { mode: 'build', reason: errorMessage(error) }; }
  const { files } = installer.installedBuildFiles(root, receipt);
  const host = (receipt.build.entries as FileIdentity[]).find(entry => entry.path === stagedHost);
  const detail = await installer.compareInstalledFilesParallel(files, installDir);
  if (detail.unsafePaths.length) throw Error(`安装路径含链接、硬链接或不可读文件：${detail.unsafePaths.slice(0, 5).join(', ')}`);
  const plan = checkPlan({ schemaVersion: 1, installDir, host, files, changed: detail.mismatchPaths }, installDir);
  const directory = safe.resolveSafe(root, path.posix.dirname(name), true);
  fs.mkdirSync(safe.resolveSafe(root, 'runtime/desktop-deploy-packages', true), { recursive: true });
  fs.mkdirSync(directory);
  const bytes = JSON.stringify(plan);
  fs.writeFileSync(safe.resolveSafe(root, name, true), bytes, { flag: 'wx' });
  const cleanupPending = !detail.mismatchCount && hasPendingStaticRetirements(installDir, files);
  return { mode: detail.mismatchCount || cleanupPending ? 'direct' : 'current', id, changed: detail.mismatchCount, files: detail.fileCount, sha256: safe.sha256(bytes) };
}

function chooseTarget(root: string, relative: string) {
  const target = safe.resolveSafe(root, relative, true);
  try {
    const stat = fs.lstatSync(target, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw Error(`安装目标不是无硬链接的普通文件：${relative}`);
    return { target, stat };
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return { target, stat: undefined };
  }
}

// Both staging and rollback copies read from a checked descriptor. A later
// replacement of a source path cannot change bytes that were already bound.
function copyFile(root: string, relative: string, target: string, expected?: InstallFile) {
  const scan = safe.pathScan(root);
  const { file, stat } = scan(relative);
  if (!stat.isFile() || stat.nlink !== 1n) throw Error(`不是无硬链接的普通文件：${relative}`);
  const source = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!safe.sameFile(stat, fs.fstatSync(source, { bigint: true }))) throw Error(`文件打开期间发生变化：${relative}`);
    const destination = fs.openSync(target, 'wx');
    try {
      const digest = expected ? createHash('sha256') : undefined;
      const buffer = Buffer.allocUnsafe(256 * 1024);
      let bytes = 0;
      for (let count; (count = fs.readSync(source, buffer, 0, buffer.length, null)) > 0;) {
        digest?.update(buffer.subarray(0, count));
        for (let offset = 0; offset < count;) offset += fs.writeSync(destination, buffer, offset, count - offset);
        bytes += count;
      }
      if (BigInt(bytes) !== stat.size || !safe.sameFile(stat, fs.fstatSync(source, { bigint: true }))
          || !safe.sameFile(stat, scan(relative).stat)) throw Error(`文件读取期间发生变化：${relative}`);
      if (expected && (bytes !== expected.bytes || digest?.digest('hex') !== expected.sha256)) {
        throw Error(`候选文件与本机部署清单不一致：${relative}`);
      }
    } finally { fs.closeSync(destination); }
  } finally { fs.closeSync(source); }
  return stat;
}

export function loadPlan(root: string, installDir: string, id: string, expectedHash: string) {
  const record = safe.readJson(root, planRelative(id));
  if (!hashPattern.test(expectedHash) || record.entry.sha256 !== expectedHash) throw Error('本机部署清单已变化');
  return checkPlan(record.value, installDir);
}

export async function apply(root: string, installDir: string, id: string, expectedHash: string) {
  const plan = loadPlan(root, installDir, id, expectedHash);
  const protect = (file: string) => /^Resources\/(?:assets|data|dist|docs|scripts)\//.test(file);
  const prior = plan.changed.some(protect) ? bundledOwnership(installDir) ?? new Map() : undefined;
  return applySelectedFiles(root, installDir, plan, prior, protect);
}

async function applySelectedFiles(root: string, installDir: string, plan: Pick<Plan, 'files' | 'changed'> & { host?: FileIdentity },
  previousOwners?: ReadonlyMap<string, Pick<InstallFile, 'bytes' | 'sha256'>>, protect = (_file: string) => true) {
  root = safe.rootPath(root);
  installDir = safe.rootPath(installDir);
  const scratch = safe.resolveSafe(installDir, `.huiyu-local-${randomUUID()}`, true);
  fs.mkdirSync(scratch);
  const scratchFiles: string[] = [];
  const applied: { relative: string; backup?: string }[] = [];
  let keepBackups = false;
  try {
    const changed = new Set(plan.changed);
    const prepared = plan.files.filter(file => changed.has(file.path)).map((file, i) => {
      const relative = file.path;
      const next = path.join(scratch, `${i}.next`);
      scratchFiles.push(next);
      if (relative === hostPath) {
        if (!plan.host) throw Error('静态修复不允许写入桌面宿主');
        const bytes = installer.installedHostBytes(root, plan.host);
        if (bytes.length !== file.bytes || safe.sha256(bytes) !== file.sha256) throw Error('候选宿主与 NSS 清单不一致');
        fs.writeFileSync(next, bytes, { flag: 'wx' });
      } else {
        const source = relative === iconPath ? 'desktop-tauri/src-tauri/icons/icon.ico' : `${stage}/${relative}`;
        copyFile(root, source, next, file);
        validateStagedNativeManifest(relative, next);
      }
      const previous = chooseTarget(installDir, relative);
      const backup = previous.stat ? path.join(scratch, `${i}.previous`) : undefined;
      if (backup) scratchFiles.push(backup);
      const owners = protect(relative) ? previousOwners : undefined;
      const old = owners?.get(relative);
      // The icon is the explicit, fixed application icon (it is bound separately,
      // not in the bundled resource inventory). Everything else must show the
      // old packaged bytes before overwriting a conflicting existing file.
      if (backup && owners && !old && relative !== iconPath) {
        throw Error('未登记的同名本地文件已保留；请先移走再部署：' + relative);
      }
      const previousStat = backup ? copyFile(installDir, relative, backup, old && { path: relative, ...old }) : undefined;
      return { relative, next, backup, previousStat };
    });
    // Publish the launcher after the files it opens on startup.
    prepared.sort((left, right) => Number(left.relative === hostPath) - Number(right.relative === hostPath));
    for (const entry of prepared) {
      const { relative, next, backup, previousStat } = entry;
      const { target, stat } = chooseTarget(installDir, relative);
      if (previousStat ? !stat || !safe.sameFile(previousStat, stat) : stat) throw Error(`安装目标在部署期间发生变化：${relative}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const pending = chooseTarget(installDir, path.relative(installDir, next));
      if (!pending.stat) throw Error(`暂存文件已消失：${relative}`);
      fs.renameSync(pending.target, chooseTarget(installDir, relative).target);
      applied.push({ relative, backup });
    }
    const detail = await installer.compareInstalledFilesParallel(plan.files, installDir);
    if (detail.mismatchCount) throw Error(`安装后文件与绑定清单不一致：${detail.mismatches.join(', ')}`);
    return { files: detail.fileCount, changed: applied.length };
  } catch (error) {
    const failures = [];
    for (const { relative, backup } of applied.reverse()) {
      try {
        const { target, stat } = chooseTarget(installDir, relative);
        if (backup) fs.renameSync(backup, target);
        else if (stat) fs.unlinkSync(target);
      } catch (rollbackError) { failures.push(`${relative}: ${errorMessage(rollbackError)}`); }
    }
    if (failures.length) {
      keepBackups = true;
      throw Error(`${errorMessage(error)}。部分文件无法回滚，备份在 ${scratch}：${failures.join('；')}`, { cause: error });
    }
    throw error;
  } finally {
    if (!keepBackups) {
      for (const owned of scratchFiles) {
        try { fs.unlinkSync(owned); } catch (error) { if (errorCode(error) !== 'ENOENT') console.error(errorMessage(error)); }
      }
      try { fs.rmdirSync(scratch); } catch (error) { if (errorCode(error) !== 'ENOENT') console.error(errorMessage(error)); }
    }
  }
}

/** Resource-only deploy can write only the subset already owned by its former
 * PowerShell branch; there is no recursive copy or destination enumeration. */
export async function syncStaticFiles(root: string, installDir: string, files: InstallFile[], startupRepair: boolean) {
  const selected = files.filter(file => {
    if (!managed(file.path)) return false;
    if (file.path === iconPath || file.path.startsWith('Resources/docs/')) return true;
    if (startupRepair) return false;
    return /^(Resources\/(?:data|assets|dist|scripts\/lib)\/|Tools\/|Engine\/native-licenses\/|Extensions\/)/.test(file.path)
      || ['Resources/resource-layers.json', 'Engine/rust-runtime-build.json', 'Engine/native-dependencies.windows-x64.json',
        'System/Manifests/bundled-resource-inventory.json', 'Resources/remote-scene-recipes.sqlite'].includes(file.path);
  });
  const start = performance.now();
  const compared = await installer.compareInstalledFilesParallel(selected, installDir);
  if (compared.unsafePaths.length) throw Error('安装资源路径含链接、硬链接或不可读：' + compared.unsafePaths.slice(0, 5).join(', '));
  if (compared.mismatchCount) {
    const owners = bundledOwnership(installDir) ?? new Map();
    await applySelectedFiles(root, installDir, { files: selected, changed: compared.mismatchPaths }, owners);
  }
  return { skipped: selected.length - compared.mismatchCount, updated: compared.mismatchCount, elapsedMs: Math.round(performance.now() - start) };
}

async function main() {
  const [action, worktree, installed, id, sha256] = process.argv.slice(2);
  if (!worktree || !installed || !id) throw Error('需要工作区、已登记安装目录和部署编号');
  const root = exactRoot(worktree);
  const installDir = exactRoot(installed);
  let result;
  if (action === 'static' && ['resources', 'startup'].includes(id) && !sha256) {
    const receipt = await binding.verifyBuildParallel(root);
    const { files } = installer.installedBuildFiles(root, receipt);
    // Keep the same native-compatibility gate as the PowerShell preflight at
    // the actual write boundary, even when invoking this helper directly.
    const native = files.filter(file => installer.REQUIRED.includes(file.path)
      && !file.path.startsWith('Tools/') && !file.path.startsWith('System/Manifests/'));
    if ((await installer.compareInstalledFilesParallel(native, installDir)).mismatchCount) {
      throw Error('DESKTOP_FULL_INSTALL_REQUIRED: 已安装宿主或原生运行组件与候选不一致，未同步静态资源');
    }
    result = await syncStaticFiles(root, installDir, files, id === 'startup');
  } else if (action === 'prepare') result = await prepare(root, installDir, id);
  else if (action === 'validate' && sha256) result = { files: loadPlan(root, installDir, id, sha256).files.length };
  else if (action === 'apply' && sha256) result = await apply(root, installDir, id, sha256);
  else throw Error('仅支持 prepare、validate 或 apply');
  console.log(JSON.stringify(result));
}

if (import.meta.main) main().catch((error: unknown) => { console.error(errorMessage(error)); process.exitCode = 1; });
