import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { resolveSafe } from './delivery-paths.ts';

export const CATALOG_PACK = 'data/catalog/seed.sqlite';
export const LEGACY_CATALOG_MANIFEST = 'data/catalog/manifest.json';
export const DEFAULT_CATALOG_SEED_CACHE_DIR = 'runtime/desktop-build-cache/catalog-seed';
const CATALOG_SEED_CACHE_VERSION = 2;
const require = createRequire(import.meta.url);
const openSqlite = () => (require('node:sqlite') as typeof import('node:sqlite')).DatabaseSync;
const APPLICATION_ID = 0x48594353; // HYCS
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_RECORDS = 50_000;
const MAX_PACK_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

const KINDS = new Set(['character', 'outfit', 'scene', 'blueprint', 'document']);
type RecordRow = { kind: string; id: string; revision: number; sortOrder: number; createdAt: string | null; updatedAt: string | null; data: any };
function canonical(value: any): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
const SLIM_DEFERRED_PORTRAIT = /^popular-[a-z0-9_-]+\.(?:png|jpe?g|webp)$/i;
function isSlimResourceGateway(root: string): boolean {
  const layersFile = path.join(root, 'resource-layers.json');
  if (!fs.existsSync(layersFile)) return false;
  try {
    const layers = JSON.parse(fs.readFileSync(layersFile, 'utf8'));
    return layers?.kind === 'desktop-resource-layers' && layers?.profile === 'slim';
  } catch {
    return false;
  }
}
// A synchronous aggregate build reads one validated catalog for every product.
// Restore the outer scope even on failure; standalone reads always check disk.
let building: { root: string; records: RecordRow[] | null; view: ReturnType<typeof project> | null } | undefined;

export function withBuildSnapshot<T>(root: string, run: (view: ReturnType<typeof project> | null) => T): T {
  const records = readValidatedSnapshot(root)?.records ?? null;
  const view = records && project(records);
  const previous = building;
  building = { root, records, view };
  try { return run(view); } finally { building = previous; }
}

/** Build/review reads committed snapshots. Runtime editing uses the native record service. */
function read(root: string): RecordRow[] | null {
  if (building?.root === root) return building.records;
  return readValidatedSnapshot(root)?.records ?? null;
}

export function readValidatedSnapshot(root: string) {
  const snapshot = readSnapshot(root);
  const records = snapshot?.records;
  const policyFile = path.join(root, 'data/prompt-pinned-scenes.json');
  if (records && fs.existsSync(policyFile)) {
    const pinned = records.find(record => record.kind === 'document' && record.id === 'prompt-pinned-scenes');
    if (!pinned || canonical(pinned.data) !== canonical(JSON.parse(fs.readFileSync(policyFile, 'utf8')))) {
      throw Error('CATALOG_PIN_CONFLICT: 项目内容快照与定稿保护基线不一致；拒绝构建或同步，请先从正确工作库恢复并定向导出。');
    }
  }
  if (records) {
    const slimDeferred = isSlimResourceGateway(root);
    const assetRoot = path.resolve(root, 'assets/characters');
    const thumbRoot = path.resolve(assetRoot, 'thumbs');
    for (const record of records) {
      if (record.kind !== 'character') continue;
      const image = record.data?.profile?.portrait?.image;
      if (typeof image !== 'string' || !image.startsWith('../assets/characters/')) continue;
      const relative = image.split('?')[0].slice('../assets/characters/'.length);
      const asset = path.resolve(assetRoot, relative);
      const isExistingFile = (file: string) => file.startsWith(assetRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile();
      const hasOriginal = isExistingFile(asset) || (/\.png$/i.test(relative) && isExistingFile(asset.replace(/\.png$/i, '.webp')));
      if (hasOriginal) continue;
      if (slimDeferred && SLIM_DEFERRED_PORTRAIT.test(relative)) {
        const thumb = path.resolve(thumbRoot, relative.replace(/\.[^.]+$/, '.webp'));
        if (thumb.startsWith(thumbRoot + path.sep) && fs.existsSync(thumb) && fs.statSync(thumb).isFile()) {
          continue;
        }
      }
      throw Error(`CATALOG_PORTRAIT_MISSING: ${record.id} 指向不存在的立绘 ${image}；请补齐素材或使用 portrait-pending.svg。`);
    }
  }
  return snapshot;
}
function snapshotName(kind: string, id: string) {
  const label = Array.from(id).slice(0, 120).map(ch => /^[a-z0-9_-]$/i.test(ch) ? ch : '-').join('');
  const suffix = createHash('sha256').update(id).digest('hex').slice(0, 12);
  return `${kind}/${label}-${suffix}.json`;
}

function validRecord(record: RecordRow): boolean {
  return KINDS.has(record?.kind) && typeof record.id === 'string' && record.id.length > 0
    && Number.isSafeInteger(record.revision) && record.revision > 0 && Number.isSafeInteger(record.sortOrder);
}

interface CapturedDirectorySnapshot {
  directory: string;
  manifestBytes: Buffer;
  filesDigest: string;
  catalogSha256: string;
  raw: Map<string, Buffer>;
  retired: RecordRow[];
  recordsLength: number;
  validFilenames: boolean;
}

export interface CatalogPackWriteResult {
  cacheHit: boolean;
  filesDigest: string;
  catalogSha256: string;
  seedSha256: string;
}

const capturedSnapshots = new WeakMap<RecordRow[], CapturedDirectorySnapshot>();

function statTupleLine(rel: string, stat: fs.BigIntStats): string {
  return `${rel}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\n`;
}

function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function validateCatalogRelativeFile(file: unknown, directory: string): string {
  if (typeof file !== 'string' || !file.endsWith('.json') || file.includes('\\') || file.includes(':') || file.split('/').some(p => !p || p.startsWith('.'))) {
    throw Error('Catalog snapshot path is invalid');
  }
  const resolved = path.resolve(directory, file);
  if (!resolved.startsWith(path.resolve(directory) + path.sep)) throw Error('Catalog snapshot path escapes its directory');
  return resolved;
}

function fingerprintCatalogDirectory(root: string) {
  const manifestPath = resolveSafe(root, LEGACY_CATALOG_MANIFEST);
  const manifestStat = fs.lstatSync(manifestPath, { bigint: true });
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > BigInt(MAX_MANIFEST_BYTES)) {
    throw Error('Catalog seed manifest is too large');
  }
  const manifestBytes = fs.readFileSync(manifestPath);
  if (manifestBytes.length > MAX_MANIFEST_BYTES) throw Error('Catalog seed manifest is too large');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length > MAX_RECORDS) {
    throw Error('Catalog snapshot manifest is invalid');
  }
  const catalogDir = path.dirname(manifestPath);
  const checkedParents = new Set<string>();
  const filesHash = createHash('sha256');
  filesHash.update(statTupleLine('manifest.json', manifestStat));
  for (const file of manifest.files as unknown[]) {
    const resolved = validateCatalogRelativeFile(file, catalogDir);
    const relFile = file as string;
    const parent = path.posix.dirname(relFile);
    if (parent !== '.' && !checkedParents.has(parent)) {
      resolveSafe(root, `data/catalog/${parent}`);
      checkedParents.add(parent);
    }
    const stat = fs.lstatSync(resolved, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) throw Error(`不允许 symlink/junction 或非常规文件: data/catalog/${relFile}`);
    filesHash.update(statTupleLine(relFile, stat));
  }
  return {
    catalogDir: path.resolve(catalogDir),
    manifestBytes,
    manifest,
    filesDigest: filesHash.digest('hex'),
  };
}

function readDirectory(directory: string, packed?: { manifest: Buffer; raw: Map<string, Buffer> }) {
  const manifestFile = path.join(directory, 'manifest.json');
  const manifestStat = fs.lstatSync(manifestFile, { bigint: true, throwIfNoEntry: false });
  if (!manifestStat) return null;
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) throw Error('Catalog snapshot manifest is invalid');
  const manifestBytes = packed ? packed.manifest : fs.readFileSync(manifestFile);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length > MAX_RECORDS) throw Error('Catalog snapshot manifest is invalid');
  const seen = new Set<string>();
  const capturedRaw = packed ? packed.raw : new Map<string, Buffer>();
  const filesHash = createHash('sha256');
  const contentHash = createHash('sha256');
  filesHash.update(statTupleLine('manifest.json', manifestStat));
  contentHash.update(`manifest.json\0${manifestBytes.length}\0`);
  contentHash.update(manifestBytes);
  const checkedParents = new Set<string>();
  let validFilenames = true;
  const records: RecordRow[] = manifest.files.map((file: unknown) => {
    const resolved = validateCatalogRelativeFile(file, directory);
    const relFile = file as string;
    if (packed) {
      const parent = path.posix.dirname(relFile);
      if (parent !== '.' && !checkedParents.has(parent)) {
        resolveSafe(directory, parent);
        checkedParents.add(parent);
      }
    }
    const stat = fs.lstatSync(resolved, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) throw Error('Catalog snapshot path is invalid');
    filesHash.update(statTupleLine(relFile, stat));
    const raw = fs.readFileSync(resolved);
    contentHash.update(`${relFile}\0${raw.length}\0`);
    contentHash.update(raw);
    const record: RecordRow = JSON.parse(raw.toString('utf8'));
    if (!validRecord(record) || seen.has(record.kind + ':' + record.id)) throw Error('Catalog record key/revision is invalid');
    seen.add(record.kind + ':' + record.id);
    const filenameMatches = relFile === snapshotName(record.kind, record.id);
    if (!filenameMatches) {
      validFilenames = false;
      if (packed) throw Error('Catalog seed filename does not match record key');
    }
    capturedRaw.set(record.kind + ':' + record.id, raw);
    return record;
  }).sort((a: RecordRow, b: RecordRow) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const retired = (manifest.retired ?? []) as RecordRow[];
  const snapshot: CapturedDirectorySnapshot = {
    directory: path.resolve(directory),
    manifestBytes,
    filesDigest: filesHash.digest('hex'),
    catalogSha256: contentHash.digest('hex'),
    raw: capturedRaw,
    retired,
    recordsLength: records.length,
    validFilenames,
  };
  capturedSnapshots.set(records, snapshot);
  return { records, retired, filesDigest: snapshot.filesDigest, catalogSha256: snapshot.catalogSha256 };
}

export function readSnapshot(root: string): { records: RecordRow[]; retired: RecordRow[] } | null {
  const file = path.join(root, CATALOG_PACK);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return readDirectory(path.join(root, 'data/catalog'));
  if (!info.isFile() || info.size > MAX_PACK_BYTES) throw Error('Catalog seed pack is not a bounded regular file');
  const DatabaseSync = openSqlite();
  const db = new DatabaseSync(resolveSafe(root, CATALOG_PACK), { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
    const userVersion = db.prepare('PRAGMA user_version').get()?.user_version;
    if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID || (userVersion !== 1 && userVersion !== 2)) {
      throw Error('Unsupported catalog seed pack');
    }
    const decodeBlob = (rawBlob: Uint8Array, maxOutputLength: number) => {
      if (userVersion === 1) return gunzipSync(rawBlob, { maxOutputLength });
      if (rawBlob.byteLength > maxOutputLength) throw Error('Catalog seed blob exceeds decoded size limit');
      return Buffer.from(rawBlob.buffer, rawBlob.byteOffset, rawBlob.byteLength);
    };
    const blob = db.prepare('SELECT manifest FROM seed_metadata WHERE id = 1').get()?.manifest;
    if (!(blob instanceof Uint8Array)) throw Error('Catalog seed manifest is missing');
    const manifest = JSON.parse(decodeBlob(blob, MAX_MANIFEST_BYTES).toString('utf8'));
    if (manifest.version !== 1 || !Array.isArray(manifest.files) || !Array.isArray(manifest.retired ?? [])) throw Error('Catalog seed manifest is invalid');
    const names = new Set(manifest.files);
    if (!names.size || names.size !== manifest.files.length || names.size + (manifest.retired?.length ?? 0) > MAX_RECORDS) throw Error('Catalog seed manifest contains an invalid record count');
    const records: RecordRow[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const row of db.prepare('SELECT kind, id, record FROM seed_records').iterate()) {
      if (records.length >= MAX_RECORDS || !(row.record instanceof Uint8Array)) throw Error('Invalid catalog seed record count or kind');
      const data = decodeBlob(row.record, MAX_RECORD_BYTES);
      total += data.length;
      if (total > MAX_TOTAL_BYTES) throw Error('Catalog seed records exceed the decoded size limit');
      const record: RecordRow = JSON.parse(data.toString('utf8'));
      if (!validRecord(record) || record.kind !== row.kind || record.id !== row.id || !names.delete(snapshotName(record.kind, record.id))) throw Error('Catalog seed key mismatch');
      seen.add(record.kind + ':' + record.id);
      records.push(record);
    }
    if (names.size) throw Error('Catalog seed record count disagrees with manifest');
    for (const record of manifest.retired ?? []) {
      const key = record?.kind + ':' + record?.id;
      if (!validRecord(record) || seen.has(key)) throw Error('Invalid retired catalog record');
      seen.add(key);
    }
    return { records: records.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)), retired: manifest.retired ?? [] };
  } finally { db.close(); }
}

export interface CatalogPackOptions {
  bundleJsonAssets?: boolean;
  includeParticles?: boolean;
}

interface BundledJsonAsset {
  path: string;
  sha256: string;
  body: Buffer;
}

function collectBundledJsonAssets(root: string, includeParticles: boolean): { assets: BundledJsonAsset[]; assetsDigest: string } {
  const specs: Array<{ dir: string; prefix: string; filter: (name: string) => boolean }> = [
    { dir: 'data/l10n', prefix: 'data/l10n/', filter: name => /\.json$/i.test(name) },
    { dir: 'data/references', prefix: 'data/references/', filter: name => /\.json$/i.test(name) },
  ];
  if (includeParticles) {
    specs.push({ dir: 'assets/particles', prefix: 'assets/particles/', filter: name => /^p_[a-z0-9_-]+\.json$/i.test(name) });
  }
  const assets: BundledJsonAsset[] = [];
  const digestHash = createHash('sha256');
  digestHash.update(includeParticles ? 'particles:1\0' : 'particles:0\0');
  for (const spec of specs) {
    const dir = path.join(root, spec.dir);
    if (!fs.existsSync(dir)) continue;
    const names = fs.readdirSync(dir).filter(spec.filter).sort((a, b) => a.localeCompare(b, 'en'));
    for (const name of names) {
      const rel = spec.prefix + name;
      const file = resolveSafe(root, rel);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw Error('Bundled JSON asset is not a regular file: ' + rel);
      const raw = fs.readFileSync(file);
      JSON.parse(raw.toString('utf8'));
      const sha256 = sha256Buffer(raw);
      const body = gzipSync(raw, { level: 6 });
      assets.push({ path: rel, sha256, body });
      digestHash.update(rel + '\0' + sha256 + '\0');
    }
  }
  return { assets, assetsDigest: digestHash.digest('hex') };
}

function tryReadCachedSeed(cacheDir: string, filesDigest: string, catalogSha256: string, assetsDigest = ''): { seedBytes: Buffer; seedSha256: string } | null {
  try {
    const metaPath = path.join(cacheDir, 'meta.json');
    const seedPath = path.join(cacheDir, 'seed.sqlite');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      version?: number;
      filesDigest?: string;
      catalogSha256?: string;
      assetsDigest?: string;
      seedSha256?: string;
    };
    if (
      meta?.version !== CATALOG_SEED_CACHE_VERSION
      || meta.filesDigest !== filesDigest
      || meta.catalogSha256 !== catalogSha256
      || (meta.assetsDigest ?? '') !== assetsDigest
      || typeof meta.seedSha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(meta.seedSha256)
    ) {
      return null;
    }
    const stat = fs.lstatSync(seedPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PACK_BYTES) return null;
    const seedBytes = fs.readFileSync(seedPath);
    if (seedBytes.length > MAX_PACK_BYTES || sha256Buffer(seedBytes) !== meta.seedSha256) return null;
    return { seedBytes, seedSha256: meta.seedSha256 };
  } catch {
    return null;
  }
}

function saveCachedSeed(cacheDir: string, meta: { filesDigest: string; catalogSha256: string; assetsDigest?: string; seedSha256: string }, seedBytes: Buffer): void {
  const token = `${process.pid}-${randomUUID()}`;
  const seedPath = path.join(cacheDir, 'seed.sqlite');
  const metaPath = path.join(cacheDir, 'meta.json');
  const seedTmp = `${seedPath}.tmp-${token}`;
  const metaTmp = `${metaPath}.tmp-${token}`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(seedTmp, seedBytes);
    fs.renameSync(seedTmp, seedPath);
    fs.writeFileSync(metaTmp, JSON.stringify({
      version: CATALOG_SEED_CACHE_VERSION,
      filesDigest: meta.filesDigest,
      catalogSha256: meta.catalogSha256,
      assetsDigest: meta.assetsDigest ?? '',
      seedSha256: meta.seedSha256,
    }, null, 2) + '\n', 'utf8');
    fs.renameSync(metaTmp, metaPath);
  } catch {
    try { fs.rmSync(seedTmp, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(metaTmp, { force: true }); } catch { /* ignore */ }
  }
}

function writeCatalogSqlite(destination: string, manifestBytes: Buffer, records: RecordRow[], raw: Map<string, Buffer>, extraAssets: BundledJsonAsset[] = []): void {
  let total = 0;
  for (const value of raw.values()) {
    total += value.length;
    if (value.length > MAX_RECORD_BYTES || total > MAX_TOTAL_BYTES) throw Error('Catalog seed exceeds the decoded size limit');
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.closeSync(fs.openSync(destination, 'wx'));
  const DatabaseSync = openSqlite();
  const db = new DatabaseSync(destination);
  try {
    // Store raw UTF-8 JSON (v2) so NSIS SOLID LZMA compresses across all records
    // instead of fighting 7,000+ independent per-row gzip streams.
    db.exec(`PRAGMA page_size=16384; PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=2; PRAGMA journal_mode=DELETE;
      CREATE TABLE seed_metadata(id INTEGER PRIMARY KEY CHECK(id=1), manifest BLOB NOT NULL) STRICT;
      CREATE TABLE seed_records(kind TEXT NOT NULL, id TEXT NOT NULL, record BLOB NOT NULL, PRIMARY KEY(kind,id)) STRICT;
      BEGIN;`);
    db.prepare('INSERT INTO seed_metadata VALUES(1, ?)').run(manifestBytes);
    const insert = db.prepare('INSERT INTO seed_records VALUES(?, ?, ?)');
    for (const record of records) insert.run(record.kind, record.id, raw.get(record.kind + ':' + record.id)!);
    if (extraAssets.length) {
      db.exec('CREATE TABLE seed_json_assets(path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, encoding TEXT NOT NULL, body BLOB NOT NULL) STRICT;');
      const insertAsset = db.prepare('INSERT INTO seed_json_assets VALUES(?, ?, ?, ?)');
      for (const asset of extraAssets) insertAsset.run(asset.path, asset.sha256, 'gzip', asset.body);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  if (fs.statSync(destination).size > MAX_PACK_BYTES) throw Error('Catalog seed pack exceeds the file size limit');
}

function writeCatalogPackInternal(root: string, destination: string, expected: RecordRow[], cacheDir?: string, options?: CatalogPackOptions): CatalogPackWriteResult {
  const bundled = options?.bundleJsonAssets
    ? collectBundledJsonAssets(root, options.includeParticles !== false)
    : { assets: [] as BundledJsonAsset[], assetsDigest: '' };
  const live = fingerprintCatalogDirectory(root);
  const captured = capturedSnapshots.get(expected);
  const canReuseCaptured = Boolean(
    captured
    && captured.directory === live.catalogDir
    && captured.filesDigest === live.filesDigest
    && captured.recordsLength === expected.length
    && process.env.AICS_DESKTOP_CATALOG_FAST_COMPARE !== '0',
  );

  if (canReuseCaptured && captured) {
    if (!captured.validFilenames) throw Error('Catalog seed filename does not match record key');
    if (!expected.length || !Array.isArray(captured.retired) || expected.length + captured.retired.length > MAX_RECORDS) {
      throw Error('Catalog snapshot changed while staging');
    }
    if (cacheDir) {
      const cached = tryReadCachedSeed(cacheDir, live.filesDigest, captured.catalogSha256, bundled.assetsDigest);
      if (cached) {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, cached.seedBytes, { flag: 'wx' });
        return {
          cacheHit: true,
          filesDigest: live.filesDigest,
          catalogSha256: captured.catalogSha256,
          seedSha256: cached.seedSha256,
        };
      }
    }
    writeCatalogSqlite(destination, captured.manifestBytes, expected, captured.raw, bundled.assets);
    const seedBytes = fs.readFileSync(destination);
    const seedSha256 = sha256Buffer(seedBytes);
    if (cacheDir) saveCachedSeed(cacheDir, { filesDigest: live.filesDigest, catalogSha256: captured.catalogSha256, assetsDigest: bundled.assetsDigest, seedSha256 }, seedBytes);
    return { cacheHit: false, filesDigest: live.filesDigest, catalogSha256: captured.catalogSha256, seedSha256 };
  }

  // Fallback: full disk read + deep comparison against `expected`.
  const raw = new Map<string, Buffer>();
  const source = readDirectory(live.catalogDir, { raw, manifest: live.manifestBytes });
  if (!source?.records.length || !Array.isArray(source.retired) || source.records.length + source.retired.length > MAX_RECORDS) {
    throw Error('Catalog snapshot changed while staging');
  }
  const matches = process.env.AICS_DESKTOP_CATALOG_FAST_COMPARE === '0'
    ? canonical(source.records) === canonical(expected)
    : source.records.length === expected.length && source.records.every((row, index) =>
      isDeepStrictEqual(row, expected[index]) || canonical(row) === canonical(expected[index]));
  if (!matches) throw Error('Catalog snapshot changed while staging');

  if (cacheDir) {
    const cached = tryReadCachedSeed(cacheDir, source.filesDigest, source.catalogSha256, bundled.assetsDigest);
    if (cached) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, cached.seedBytes, { flag: 'wx' });
      return {
        cacheHit: true,
        filesDigest: source.filesDigest,
        catalogSha256: source.catalogSha256,
        seedSha256: cached.seedSha256,
      };
    }
  }
  writeCatalogSqlite(destination, live.manifestBytes, source.records, raw, bundled.assets);
  const seedBytes = fs.readFileSync(destination);
  const seedSha256 = sha256Buffer(seedBytes);
  if (cacheDir) saveCachedSeed(cacheDir, { filesDigest: source.filesDigest, catalogSha256: source.catalogSha256, assetsDigest: bundled.assetsDigest, seedSha256 }, seedBytes);
  return { cacheHit: false, filesDigest: source.filesDigest, catalogSha256: source.catalogSha256, seedSha256 };
}

// Use the original record/manifest bytes so string formatting or JSON number
// representations cannot drift across a packaging round trip.
export function writeCatalogPack(root: string, destination: string, expected: RecordRow[], cacheDir?: string, options?: CatalogPackOptions) {
  const autoCacheDir = cacheDir
    ? path.resolve(cacheDir)
    : process.env.AICS_DESKTOP_CATALOG_CACHE !== '0' && fs.existsSync(path.join(root, 'runtime/desktop-build-cache'))
      ? path.join(root, DEFAULT_CATALOG_SEED_CACHE_DIR)
      : undefined;
  writeCatalogPackInternal(root, destination, expected, autoCacheDir, options);
}

/** Stat + content-addressed `seed.sqlite` cache helper for desktop staging. */
export function writeCachedCatalogPack(
  root: string,
  destination: string,
  expected: RecordRow[],
  cacheDir: string = path.join(root, DEFAULT_CATALOG_SEED_CACHE_DIR),
): CatalogPackWriteResult {
  return writeCatalogPackInternal(root, destination, expected, path.resolve(cacheDir));
}
function views(records: RecordRow[]) {
  if (building?.records === records && building.view) return building.view;
  return project(records);
}
function project(records: RecordRow[]) {
  const documents: Record<string, RecordRow['data']> = {};
  const characters: RecordRow['data'][] = [];
  const outfitsByCharacter = new Map<RecordRow['data'], RecordRow['data'][]>();
  const scenes: RecordRow['data'][] = [];
  const blueprints: RecordRow['data'][] = [];
  for (const record of records) {
    if (record.kind === 'document') documents[record.id] = record.data;
    else if (record.kind === 'character') characters.push(record.data);
    else if (record.kind === 'outfit') {
      const list = outfitsByCharacter.get(record.data.characterId);
      if (list) list.push(record.data.outfit);
      else outfitsByCharacter.set(record.data.characterId, [record.data.outfit]);
    } else if (record.kind === 'scene') {
      scenes.push({ ...record.data, sortOrder: record.sortOrder, createdAt: record.createdAt, updatedAt: record.updatedAt });
    } else if (record.kind === 'blueprint') {
      blueprints.push(record.data);
    }
  }
  const profiles: RecordRow['data'][] = [];
  const popular: RecordRow['data'][] = [];
  for (const c of characters) {
    if (c.profile) profiles.push(c.profile);
    if (c.popular) {
      popular.push({
        ...c.popular,
        portraitPending: c.profile?.portrait?.image === '../assets/characters/portrait-pending.svg',
        outfits: outfitsByCharacter.get(c.id) ?? [],
      });
    }
  }
  return { characters: profiles, popular, scenes, blueprints, documents };
}
function assertLegacyWrite(root: string) {
  if ([path.join(root, LEGACY_CATALOG_MANIFEST), path.join(root, CATALOG_PACK), path.join(root, 'catalog.identity.json'), path.join(root, 'runtime/content/catalog.identity.json')].some(file => fs.existsSync(file))) throw Error('内容已迁入记录库；请使用场景管理或 content:catalog patch/import，保存后显式 export 项目快照。旧聚合/分片不能回写为主库。');
}
export { read, views, assertLegacyWrite };
