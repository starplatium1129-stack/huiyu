import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as safe from './delivery-paths.ts';
import { validateSnapshot } from './delivery-core.ts';
import type { BytesIdentity } from './desktop-local-resource-stage.ts';

type OwnedFile = BytesIdentity & { path: string };
const bundled = 'System/Manifests/bundled-resource-inventory.json';
export type UiOutput = 'dist' | 'desktop-tauri/web';
const webLedger = (output: UiOutput) => 'runtime/desktop-build-cache/' + (output === 'dist' ? 'gateway' : 'desktop') + '-ui-owned.json';
function checkedRows(value: unknown) {
  if (!Array.isArray(value) || value.length > 100_000) throw Error('缺少构建产物所有权条目或条目过多');
  const result = new Map<string, BytesIdentity>(), names = new Set<string>();
  for (const row of value) {
    if (!safe.object(row) || typeof row.path !== 'string' || safe.relative(row.path) !== row.path
      || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)
      || !Number.isSafeInteger(row.bytes) || Number(row.bytes) < 0 || names.has(row.path.toLowerCase())) throw Error('构建产物所有权条目无效或重复');
    names.add(row.path.toLowerCase());
    result.set(row.path, { bytes: Number(row.bytes), sha256: row.sha256 });
  }
  return result;
}

// On migration, only a previous complete build receipt proves ownership of old
// files. Never adopt a file for deletion just because it lives under dist/.
function previousBuild(root: string, dir: string) {
  const record = 'runtime/delivery-evidence/desktop-build-binding.json';
  if (!fs.existsSync(safe.resolveSafe(root, record, true))) return new Map<string, BytesIdentity>();
  const { value } = safe.readJson(root, record, true);
  if (value.kind !== 'desktop-build-binding' || value.schemaVersion !== 1) throw Error('原桌面构建回执无效');
  const snapshot = validateSnapshot(value.build);
  if (snapshot.status !== 'complete') throw Error('原桌面构建回执不完整');
  const prefix = dir + '/';
  return checkedRows(snapshot.entries.flatMap(e => e.status === 'file' && e.path.startsWith(prefix)
    ? [{ path: e.path.slice(prefix.length), bytes: e.bytes, sha256: e.sha256 }] : []));
}

export function resourceOwnership(root: string, stage: string) {
  root = safe.rootPath(root);
  stage = safe.rootPath(stage);
  return bundledOwnership(stage) ?? previousBuild(root, path.relative(root, stage).split(path.sep).join('/'));
}

export function bundledOwnership(stage: string) {
  stage = safe.rootPath(stage);
  if (!fs.existsSync(safe.resolveSafe(stage, bundled, true))) return undefined;
  const { value, entry } = safe.readJson(stage, bundled);
  if (value.schemaVersion !== 1 || value.kind !== 'huiyu-bundled-resources') throw Error('原暂存资源清单无效');
  const files = checkedRows(value.files);
  files.set(bundled, entry); // Inventories never list their own digest.
  return files;
}

/** A zero-diff build can still follow a crash after publication but before
 * cleanup. Consult only the installer's ledger, never enumerate the install.
 * Locally edited retired files must not prompt for elevation on every launch. */
export function hasPendingStaticRetirements(installDir: string, currentFiles: { path: string }[]) {
  installDir = safe.rootPath(installDir);
  const name = 'System/Manifests/installed-resources.json';
  if (!fs.existsSync(safe.resolveSafe(installDir, name, true))) return true;
  const { value } = safe.readJson(installDir, name);
  if (value.schemaVersion !== 1 || value.kind !== 'huiyu-bundled-resources' || !Array.isArray(value.files)
      || value.files.length > 100_000) throw Error('已安装资源清单无效，未忽略清理');
  const current = new Set(currentFiles.map(row => row.path.toLowerCase()));
  const scan = safe.pathScan(installDir);
  for (const row of value.files) {
    if (!safe.object(row) || typeof row.path !== 'string' || typeof row.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(row.sha256) || !Number.isSafeInteger(row.bytes) || Number(row.bytes) < 0) throw Error('已安装资源条目无效');
    // Match only retired static application namespaces. Native legacy launcher
    // compatibility and installer migration stay with ResourceCleanup.exe.
    if (current.has(row.path.toLowerCase()) || !/^(?:Resources\/(?:data|assets|dist|docs|scripts)\/|Tools\/|Extensions\/qq-sdk\/|Engine\/native-licenses\/)/.test(row.path)) continue;
    if (safe.relative(row.path) !== row.path) throw Error('已安装静态资源路径无效');
    const actual = safe.fileEntry(installDir, row.path, scan);
    if (actual.status === 'file' && actual.bytes === row.bytes && actual.sha256 === row.sha256) return true;
  }
  return false;
}

export function uiOwnership(root: string, output: UiOutput) {
  const relative = webLedger(output);
  if (!fs.existsSync(safe.resolveSafe(root, relative, true))) return { files: previousBuild(root, output) };
  const { value } = safe.readJson(root, relative);
  if (value.version !== 1 || value.output !== output || value.digest !== safe.sha256(JSON.stringify(value.files))) {
    throw Error('原 UI 产物清单损坏，未写入或清理：' + relative);
  }
  const files = checkedRows(value.files);
  // A normal release build may have run since the last local build. Try its
  // complete recorded output hashes on a conflict, not fresher-looking mtimes.
  let release: ReturnType<typeof checkedRows> | undefined;
  const fallback = (name: string, actual: BytesIdentity) => {
    const prior = (release ??= previousBuild(root, output)).get(name);
    return prior?.bytes === actual.bytes && prior.sha256 === actual.sha256;
  };
  return { files, fallback };
}

export function saveUiOwnership(root: string, output: UiOutput, files: OwnedFile[]) {
  const target = safe.resolveSafe(root, webLedger(output), true);
  checkedRows(files);
  const data = JSON.stringify({ version: 1, output, digest: safe.sha256(JSON.stringify(files)), files });
  if (fs.existsSync(target) && safe.readJson(root, webLedger(output)).entry.sha256 === safe.sha256(data)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const next = target + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(next, data, { flag: 'wx' }); fs.renameSync(next, target); }
  finally { fs.rmSync(next, { force: true }); }
}
