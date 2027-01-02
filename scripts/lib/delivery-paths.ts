import { errorCode as runtimeErrorCode, errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import * as cacheFs from './resource-install-fs.ts';
import type { DesktopBuildProfile } from './desktop-build-environment.ts';
import type { FileIdentity, FileFailure, JsonRecord } from './delivery-core.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
type FileStat = import('node:fs').BigIntStats;
type CheckedPath = { file: string; stat: FileStat };
type LocalHash = { stat: FileStat; sha256: string };
type DiskHashes = { file: string; entries: JsonRecord; count: number; dirty: Set<string> };
type LocalHashes = { files?: Map<string, LocalHash>; disk?: DiskHashes };
type HashOptions = { buildProfile: DesktopBuildProfile; cacheFile?: string };
const localHashes = new AsyncLocalStorage<LocalHashes>();
const HASH_CACHE_VERSION = 1;
const MAX_HASH_ENTRIES = 50_000;

function loadDiskHashes(file: string): DiskHashes {
  let entries: JsonRecord = {};
  try {
    const raw: unknown = JSON.parse(cacheFs.readBytes(fs, file, 64 * 1024 * 1024).toString('utf8'));
    if (object(raw) && raw.version === HASH_CACHE_VERSION && object(raw.entries)
      && raw.checksum === sha256(JSON.stringify(raw.entries))) entries = raw.entries;
  } catch { /* A missing, unreadable or malformed cache starts cold. */ }
  return { file, entries, count: Object.keys(entries).length, dirty: new Set() };
}

function saveDiskHashes(files: Map<string, LocalHash>, disk: DiskHashes) {
  let temporary: string | undefined;
  try {
    // Newly hashed staging candidates may already have been moved or discarded.
    // Old rows absent from this run are pruned without probing paths supplied by JSON.
    for (const file of disk.dirty) {
      let current: FileStat | undefined;
      try { current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }); } catch { /* Discard inaccessible paths. */ }
      if (!current || !sameFile(current, files.get(file)!.stat)) {
        files.delete(file);
        disk.dirty.delete(file);
      }
    }
    if (!disk.dirty.size && files.size === disk.count && files.size <= MAX_HASH_ENTRIES) return;
    const entries = Object.create(null) as JsonRecord;
    let count = 0;
    for (const [file, { stat, sha256 }] of files) {
      if (count++ === MAX_HASH_ENTRIES) break;
      entries[file] = { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size),
        mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), sha256 };
    }
    cacheFs.mkdir(fs, path.dirname(disk.file));
    cacheFs.noLinks(fs, disk.file, { missing: true });
    const candidate = `${disk.file}.tmp-${process.pid}-${randomUUID()}`;
    const fd = fs.openSync(candidate, 'wx', 0o600);
    temporary = candidate;
    try {
      const entriesJson = JSON.stringify(entries);
      const checksum = sha256(entriesJson);
      fs.writeFileSync(fd, `{"version":${HASH_CACHE_VERSION},"checksum":${JSON.stringify(checksum)},"entries":${entriesJson}}`);
    } finally { fs.closeSync(fd); }
    cacheFs.noLinks(fs, candidate);
    cacheFs.noLinks(fs, disk.file, { missing: true });
    fs.renameSync(candidate, disk.file);
    temporary = undefined;
  } catch { /* Cache I/O cannot fail a build or mask its original error. */ }
  finally {
    if (temporary) {
      try { cacheFs.unlink(fs, temporary); } catch { /* Best-effort cleanup of our own file. */ }
    }
  }
}

function withLocalFileHashes<T>(run: () => T, options?: HashOptions): T;
function withLocalFileHashes<T>(run: () => T | Promise<T>, options?: HashOptions): T | Promise<T> {
  const active = localHashes.getStore();
  // A release scope and its children can cache checked parents only.
  if (active && !active.files) return run();
  if (options && options.buildProfile !== 'desktop-local') return localHashes.run({}, run);
  const file = options?.cacheFile ? path.resolve(options.cacheFile) : undefined;
  if (active && active.disk?.file === file) return run();
  const files = new Map<string, LocalHash>();
  if (!file) return localHashes.run({ files }, run);
  const disk = loadDiskHashes(file);
  let result: T | Promise<T> | undefined;
  try {
    result = localHashes.run({ files, disk }, run);
    return result instanceof Promise ? result.finally(() => saveDiskHashes(files, disk)) : result;
  } finally {
    if (!(result instanceof Promise)) saveDiskHashes(files, disk);
  }
}

// All generated records live here. It is excluded from BOTH content identities.
const EVIDENCE_DIR = 'runtime/delivery-evidence';
const object = (v: unknown): v is JsonRecord => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (value: string | NodeJS.ArrayBufferView) => createHash('sha256').update(value).digest('hex');
const canonical = (value: unknown) => JSON.stringify(sortValue(value));
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortValue(value[key])]));
}
function relative(value: unknown, allowRoot = false) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f:]/.test(value)
    || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) throw Error('路径必须为 root 内相对路径');
  const result = value.replaceAll('\\', '/');
  if (allowRoot && result === '.') return result;
  if (result.split('/').some(v => !v || v === '.' || v === '..' || /[. ]$/.test(v))) throw Error('路径含不安全或不规范的分段');
  return result;
}
const within = (parent: string, child: string) => child === parent || child.startsWith(`${parent}/`);
function excluded(name: string) {
  const lower = name.toLowerCase();
  return within(EVIDENCE_DIR, lower) || lower.split('/').includes('.git');
}
function evidencePath(value: unknown) {
  const name = relative(value);
  if (!within(EVIDENCE_DIR, name.toLowerCase()) || name.toLowerCase() === EVIDENCE_DIR) throw Error(`证据必须位于 ${EVIDENCE_DIR}/`);
  return name;
}
function rootPath(value: string) {
  const root = fs.realpathSync.native(value);
  if (!fs.statSync(root).isDirectory()) throw Error('root 不是目录');
  return root;
}
// Reject links even when they point inside root: aliases could bypass exclusions,
// introduce cycles, or make a saved evidence file part of its own source identity.
function resolveSafe(root: string, value: unknown, allowMissing = false) {
  const name = relative(value, true);
  let current = root, existing = root;
  for (const part of name === '.' ? [] : name.split('/')) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (allowMissing && runtimeErrorCode(error) === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink()) throw Error(`不允许 symlink/junction: ${name}`);
    existing = current;
  }
  // Every existing segment was checked for links. Resolve the complete path once,
  // instead of asking the OS to traverse every prefix again for every input file.
  const rel = path.relative(root, fs.realpathSync.native(existing));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw Error(`真实路径越过 root: ${name}`);
  return current;
}
function pathScan(root: string) {
  const parents = localHashes.getStore() ? new Set<string>() : undefined;
  return (name: string): CheckedPath => {
    name = relative(name, true);
    if (!parents || name === '.') {
      const file = resolveSafe(root, name);
      return { file, stat: fs.lstatSync(file, { bigint: true }) };
    }
    const parent = path.posix.dirname(name);
    if (!parents.has(parent)) {
      resolveSafe(root, parent);
      parents.add(parent);
    }
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.isSymbolicLink()) throw Error(`不允许 symlink/junction: ${name}`);
    // Recheck the current physical path even on a cached parent. A directory
    // replaced by a junction mid-scan must go through the full segment check.
    if (path.relative(file, fs.realpathSync.native(file))) resolveSafe(root, name);
    return { file, stat };
  };
}
function sameFile(a: FileStat, b: FileStat) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode && a.nlink === b.nlink
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs;
}
function sameInodeContent(a: FileStat, b: FileStat) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode
    && a.nlink === 1n && b.nlink === 1n && a.mtimeNs === b.mtimeNs && a.birthtimeNs === b.birthtimeNs;
}
function cacheableFile(stat: FileStat) {
  return stat.isFile() && stat.nlink === 1n && stat.ino !== 0n && stat.ctimeNs !== 0n;
}
function rememberLocalFileHash(file: string, stat: FileStat, sha256: string) {
  if (!cacheableFile(stat)) return;
  const cache = localHashes.getStore();
  if (!cache?.files) return;
  const key = path.resolve(file);
  cache.files.set(key, { stat, sha256 });
  cache.disk?.dirty.add(key);
}
function cachedFileEntry(name: string, { file, stat }: CheckedPath): FileIdentity | undefined {
  const cache = cacheableFile(stat) ? localHashes.getStore() : undefined;
  if (!cache?.files) return;
  const key = path.resolve(file);
  const known = cache.files.get(key);
  let sha256: string;
  if (known) {
    if (!sameFile(stat, known.stat)) return;
    sha256 = known.sha256;
  } else {
    const row = cache.disk?.entries[key];
    if (!object(row) || row.dev !== String(stat.dev) || row.ino !== String(stat.ino) || row.size !== String(stat.size)
      || row.mtimeNs !== String(stat.mtimeNs) || row.ctimeNs !== String(stat.ctimeNs)
      || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) return;
    sha256 = row.sha256;
    cache.files.set(key, { stat, sha256 });
  }
  return { path: name, status: 'file', bytes: Number(stat.size), sha256 };
}
function forgetLocalFileHash(file: string) {
  const cache = localHashes.getStore();
  if (!cache?.files) return;
  const key = path.resolve(file);
  cache.files.delete(key);
  if (cache.disk) {
    delete cache.disk.entries[key];
    cache.disk.dirty.delete(key);
  }
}
function fileEntry(root: string, name: string, scan = pathScan(root), checked?: CheckedPath, measuredRead?: (bytes: number) => void): FileIdentity | FileFailure {
  let fd;
  try {
    checked ??= scan(name);
    const { file, stat } = checked;
    if (!stat.isFile() || stat.nlink !== 1n) throw Error('目标必须为无硬链接的普通文件');
    const cached = cachedFileEntry(name, checked);
    if (cached) return cached;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(stat, before)) throw Error('打开期间文件发生变化');
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0, size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) { hash.update(buffer.subarray(0, size)); bytes += size; }
    const after = fs.fstatSync(fd, { bigint: true });
    if (BigInt(bytes) !== before.size || !sameFile(before, after) || !sameFile(after, scan(name).stat)) throw Error('读取期间文件发生变化');
    const sha256 = hash.digest('hex');
    measuredRead?.(bytes);
    const cache = cacheableFile(after) ? localHashes.getStore() : undefined;
    if (cache?.files) {
      const key = path.resolve(file);
      cache.files.set(key, { stat: after, sha256 });
      cache.disk?.dirty.add(key);
    }
    return { path: name, status: 'file', bytes, sha256 };
  } catch (error) {
    if (checked) forgetLocalFileHash(checked.file);
    return { path: name, status: runtimeErrorCode(error) === 'ENOENT' ? 'missing' : 'unsafe-or-unreadable', message: runtimeErrorMessage(error) };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function fileEntriesParallel(root: string, names: readonly string[]) {
  const workerCount = Math.min(8, availableParallelism(), Math.ceil(names.length / 96));
  if (workerCount <= 1) {
    const scan = pathScan(root);
    return names.map(name => fileEntry(root, name, scan));
  }
  const lanes: string[][] = Array.from({ length: workerCount }, () => []);
  for (const [index, name] of names.entries()) lanes[index % workerCount].push(name);
  const workers = new Set<Worker>();
  try {
    const results = await Promise.all(lanes.map(lane => new Promise<(FileIdentity | FileFailure)[]>((resolve, reject) => {
      const worker = new Worker(path.join(import.meta.dirname, 'delivery-file-worker.ts'), { workerData: { root, names: lane } });
      workers.add(worker);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => {
        workers.delete(worker);
        reject(Error(`文件身份校验线程已退出 (${code})`));
      });
    })));
    return names.map((_, index) => results[index % workerCount][Math.floor(index / workerCount)]);
  } finally {
    await Promise.all([...workers].map(worker => worker.terminate()));
  }
}
function readJson(root: string, name: string, dedicated = false) {
  name = dedicated ? evidencePath(name) : relative(name);
  const entry = fileEntry(root, name);
  if (entry.status !== 'file') throw Error(`${name}: ${entry.message}`);
  const raw = fs.readFileSync(resolveSafe(root, name), 'utf8');
  if (sha256(Buffer.from(raw)) !== entry.sha256) throw Error(`读取期间记录发生变化: ${name}`);
  const value: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!object(value)) throw Error(`记录必须为 JSON 对象: ${name}`);
  return { value, entry };
}
function saveJson(root: string, name: string, value: unknown) {
  name = evidencePath(name);
  if (!name.endsWith('.json')) throw Error('--save 必须为 .json 文件');
  resolveSafe(root, name, true);
  const parts = name.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = resolveSafe(root, parts.slice(0, i).join('/'), true);
    try { fs.mkdirSync(dir); } catch (error) { if (runtimeErrorCode(error) !== 'EEXIST') throw error; }
    if (!fs.statSync(resolveSafe(root, parts.slice(0, i).join('/'))).isDirectory()) throw Error('证据父路径不是目录');
  }
  // Exclusive creation preserves earlier evidence; an existing file is never overwritten.
  fs.writeFileSync(resolveSafe(root, name, true), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
}
export { object, canonical, sha256, relative, within, excluded, evidencePath, rootPath, resolveSafe, pathScan, sameFile, sameInodeContent, cacheableFile, rememberLocalFileHash, cachedFileEntry, forgetLocalFileHash, fileEntry, fileEntriesParallel, withLocalFileHashes, readJson, saveJson };
