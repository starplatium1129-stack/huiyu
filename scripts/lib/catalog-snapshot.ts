import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { resolveSafe } from './delivery-paths.ts';

export const CATALOG_PACK = 'data/catalog/seed.sqlite';
export const LEGACY_CATALOG_MANIFEST = 'data/catalog/manifest.json';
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

function readDirectory(directory: string, packed?: { manifest: Buffer; raw: Map<string, Buffer> }) {
  const manifestFile = path.join(directory, 'manifest.json');
  if (!fs.existsSync(manifestFile)) return null;
  const manifest = JSON.parse(packed ? packed.manifest.toString('utf8') : fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length > MAX_RECORDS) throw Error('Catalog snapshot manifest is invalid');
  const seen = new Set<string>();
  const records: RecordRow[] = manifest.files.map((file: unknown) => {
    if (typeof file !== 'string' || !file.endsWith('.json') || file.includes('\\') || file.includes(':') || file.split('/').some(p => !p || p.startsWith('.'))) throw Error('Catalog snapshot path is invalid');
    const resolved = path.resolve(directory, file);
    if (!resolved.startsWith(path.resolve(directory) + path.sep)) throw Error('Catalog snapshot path escapes its directory');
    const raw = fs.readFileSync(packed ? resolveSafe(directory, file) : resolved);
    const record: RecordRow = JSON.parse(raw.toString('utf8'));
    if (!validRecord(record) || seen.has(record.kind + ':' + record.id)) throw Error('Catalog record key/revision is invalid');
    seen.add(record.kind + ':' + record.id);
    if (packed) {
      if (file !== snapshotName(record.kind, record.id)) throw Error('Catalog seed filename does not match record key');
      packed.raw.set(record.kind + ':' + record.id, raw);
    }
    return record;
  }).sort((a: RecordRow, b: RecordRow) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  return { records, retired: (manifest.retired ?? []) as RecordRow[] };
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

// Use the original record/manifest bytes so string formatting or JSON number
// representations cannot drift across a packaging round trip.
export function writeCatalogPack(root: string, destination: string, expected: RecordRow[]) {
  const raw = new Map<string, Buffer>();
  const manifest = fs.readFileSync(resolveSafe(root, LEGACY_CATALOG_MANIFEST));
  if (manifest.length > MAX_MANIFEST_BYTES) throw Error('Catalog seed manifest is too large');
  const source = readDirectory(path.join(root, 'data/catalog'), { raw, manifest });
  // The common case is two independently parsed, identical JSON trees. Compare
  // those directly instead of allocating two full, recursively sorted strings.
  // Fall back per row for JSON-equivalent representations (e.g. -0 and 0).
  if (!source?.records.length || !Array.isArray(source.retired) || source.records.length + source.retired.length > MAX_RECORDS) throw Error('Catalog snapshot changed while staging');
  const matches = process.env.AICS_DESKTOP_CATALOG_FAST_COMPARE === '0'
    ? canonical(source.records) === canonical(expected)
    : source.records.length === expected.length && source.records.every((row, index) =>
      isDeepStrictEqual(row, expected[index]) || canonical(row) === canonical(expected[index]));
  if (!matches) throw Error('Catalog snapshot changed while staging');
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
    db.prepare('INSERT INTO seed_metadata VALUES(1, ?)').run(manifest);
    const insert = db.prepare('INSERT INTO seed_records VALUES(?, ?, ?)');
    for (const record of source.records) insert.run(record.kind, record.id, raw.get(record.kind + ':' + record.id)!);
    db.exec('COMMIT');
  } finally { db.close(); }
  if (fs.statSync(destination).size > MAX_PACK_BYTES) throw Error('Catalog seed pack exceeds the file size limit');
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
