/**
 * scripts/lib/data-version.js — DATA_VERSION 单一事实源
 *
 * 浏览器读取 data/*.json 时带 ?v=DATA_VERSION，服务端按 immutable 缓存；
 * 此处用数据内容的稳定哈希锁定版本号。Vite 构建通过 virtual:data-version
 * 注入这个值，任何改动 data 产物都不会再改写手写的 sceneStore.ts。
 *
 * 调用方：
 *   - scripts/maintenance/build-scenes.js  （构建后计算）
 *   - scripts/maintenance/build-popular.js （构建后计算）
 *   - scripts/maintenance/validate-content-contracts.js （校验一致性）
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/** 哈希域 = 浏览器直接读取的 13 个 data 产物（与 validate-content-contracts.js 口径一致）。 */
const VERSIONED_FILES = [
  'scenes.json', 'scenes-index.json', 'scenes-core.json',
  'scenes-nene.json', 'scenes-natsume.json', 'scenes-shared.json',
  'curation.json', 'characters.json', 'loras.json', 'tags.json', 'presets.json',
  'popular-characters.json', 'scene-blueprints.json'
];

type FileStamp = { size: string; mtimeNs: string };
type CachedDataVersion = { version: 1; dataVersion: number; stamps: Record<string, FileStamp> };
const memoryCache = new Map<string, CachedDataVersion>();

function writeCacheAtomic(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, text, 'utf8');
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* ignore cleanup errors */ }
    throw error;
  }
}

function readStamps(root: string): Record<string, FileStamp> {
  const stamps: Record<string, FileStamp> = {};
  for (const name of VERSIONED_FILES) {
    const stat = fs.statSync(path.join(root, 'data', name), { bigint: true });
    stamps[name] = { size: stat.size.toString(), mtimeNs: stat.mtimeNs.toString() };
  }
  return stamps;
}

function stampsMatch(a: Record<string, FileStamp>, b: Record<string, FileStamp>): boolean {
  for (const name of VERSIONED_FILES) {
    const left = a[name], right = b[name];
    if (!left || !right || left.size !== right.size || left.mtimeNs !== right.mtimeNs) return false;
  }
  return true;
}

function loadDiskCache(cacheFile: string): CachedDataVersion | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (parsed && parsed.version === 1 && Number.isSafeInteger(parsed.dataVersion) && parsed.stamps && typeof parsed.stamps === 'object') {
      return parsed as CachedDataVersion;
    }
  } catch { /* Missing or unreadable cache: compute normally. */ }
  return null;
}

/** 依据当前 data 产物内容计算期望的 DATA_VERSION（按文件 size+mtimeNs 缓存命中时免全文重读）。 */
function expectedDataVersion(root: string) {
  const resolvedRoot = path.resolve(root);
  const stamps = readStamps(resolvedRoot);
  const mem = memoryCache.get(resolvedRoot);
  if (mem && stampsMatch(mem.stamps, stamps)) return mem.dataVersion;

  const cacheFile = path.join(resolvedRoot, '.cache', 'data-version-v1.json');
  const disk = loadDiskCache(cacheFile);
  if (disk && stampsMatch(disk.stamps, stamps)) {
    memoryCache.set(resolvedRoot, disk);
    return disk.dataVersion;
  }

  const hash = crypto.createHash('sha1');
  for (const name of VERSIONED_FILES) {
    const file = path.join(resolvedRoot, 'data', name);
    const bytes = fs.readFileSync(file);
    hash.update(name + '=' + bytes.toString('utf8').length + ';');
    hash.update(bytes);
  }
  const dataVersion = Number.parseInt(hash.digest('hex').slice(0, 8), 16);
  const entry: CachedDataVersion = { version: 1, dataVersion, stamps };
  memoryCache.set(resolvedRoot, entry);
  try {
    writeCacheAtomic(cacheFile, JSON.stringify(entry));
  } catch { /* Cache I/O must not break callers. */ }
  return dataVersion;
}

export { VERSIONED_FILES, expectedDataVersion };
