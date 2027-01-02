#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { readValidatedSnapshot, writeCatalogPack } from '../lib/catalog-snapshot.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

interface CatalogRecordRow {
  kind: string;
  id: string;
  revision: number;
  sortOrder: number;
  createdAt?: string | null;
  updatedAt?: string | null;
  data: Record<string, unknown>;
}

function strOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Exact 1:1 derived-column extraction matching
 * `blood-runtime/crates/huiyu-sqlite-ffi/src/write.blood::extract_derived_fields`.
 */
function extractDerivedFields(kind: string, id: string, data: Record<string, unknown>, payloadJson: string, removed: boolean) {
  const popular = asObj(data.popular);
  const outfit = asObj(data.outfit);
  const profile = asObj(data.profile);

  const rawTitle = kind === 'character'
    ? strOrEmpty(popular?.displayName)
    : kind === 'outfit'
      ? strOrEmpty(outfit?.name)
      : kind === 'document'
        ? id
        : strOrEmpty(data.title);
  const title = rawTitle || strOrEmpty(profile?.name) || id;

  const characterId = kind === 'character'
    ? id
    : kind === 'scene'
      ? strOrEmpty(data.char)
      : strOrEmpty(data.characterId);

  const category = kind === 'character'
    ? strOrEmpty(popular?.franchise)
    : kind === 'outfit'
      ? strOrEmpty(outfit?.category)
      : strOrEmpty(data.category);

  const adultFlag = data.adult === true || data.mature === true || outfit?.adult === true;
  const rating = adultFlag
    ? 'R18'
    : (strOrEmpty(data.rating) || strOrEmpty(data.sampleRating) || 'All');

  const searchText = removed ? '' : `${id} ${title} ${payloadJson}`.toLowerCase();
  return { title, characterId, category, rating, searchText };
}

function encodeHyz1Record(row: CatalogRecordRow): Buffer {
  const json = JSON.stringify({
    kind: row.kind,
    id: row.id,
    revision: row.revision,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
    data: row.data,
  });
  return Buffer.concat([Buffer.from('HYZ1', 'ascii'), zlib.deflateSync(Buffer.from(json, 'utf8'))]);
}

const CATALOG_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE content_records (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TEXT,
  updated_at TEXT,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  title TEXT NOT NULL,
  character_id TEXT NOT NULL,
  category TEXT NOT NULL,
  rating TEXT NOT NULL,
  search_text TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN(0,1)),
  PRIMARY KEY(kind,id)
);
CREATE TABLE content_seed (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  record TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(kind,id)
);
CREATE TABLE content_history (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  batch TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  at TEXT NOT NULL,
  record TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  UNIQUE(kind,id,revision)
);

CREATE VIRTUAL TABLE catalog_search USING fts5(
  search_text, content='content_records', content_rowid='rowid',
  tokenize='trigram case_sensitive 1', detail=none, columnsize=0
);

CREATE TRIGGER catalog_search_insert AFTER INSERT ON content_records BEGIN
  INSERT INTO catalog_search(rowid,search_text) VALUES(new.rowid,new.search_text);
END;
CREATE TRIGGER catalog_search_delete AFTER DELETE ON content_records BEGIN
  INSERT INTO catalog_search(catalog_search,rowid,search_text) VALUES('delete',old.rowid,old.search_text);
END;
CREATE TRIGGER catalog_search_update AFTER UPDATE OF search_text ON content_records
WHEN old.search_text IS NOT new.search_text BEGIN
  INSERT INTO catalog_search(catalog_search,rowid,search_text) VALUES('delete',old.rowid,old.search_text);
  INSERT INTO catalog_search(rowid,search_text) VALUES(new.rowid,new.search_text);
END;

CREATE TRIGGER catalog_relations_insert AFTER INSERT ON content_records
     BEGIN DELETE FROM catalog_meta WHERE key='relationsV1'; END;
CREATE TRIGGER catalog_relations_delete AFTER DELETE ON content_records
     BEGIN DELETE FROM catalog_meta WHERE key='relationsV1'; END;
CREATE TRIGGER catalog_relations_update AFTER UPDATE ON content_records
     WHEN old.rowid IS NOT new.rowid OR old.kind IS NOT new.kind OR old.id IS NOT new.id
       OR old.deleted IS NOT new.deleted OR old.character_id IS NOT new.character_id
       OR (old.payload IS NOT new.payload AND CASE
           WHEN new.kind='character' THEN
               json_type(old.payload,'$.popular') IS NOT json_type(new.payload,'$.popular')
           WHEN new.kind='outfit' THEN
               json_extract(old.payload,'$.outfit.default') IS NOT json_extract(new.payload,'$.outfit.default')
           WHEN new.kind IN ('scene','blueprint') THEN
               CAST(json_extract(old.payload,'$.outfitId') AS TEXT)
               IS NOT CAST(json_extract(new.payload,'$.outfitId') AS TEXT)
           ELSE 0 END)
     BEGIN DELETE FROM catalog_meta WHERE key='relationsV1'; END;

CREATE INDEX catalog_browse ON content_records(kind,deleted,character_id,category,rating,sort_order,id);
CREATE INDEX catalog_category ON content_records(kind,deleted,category,sort_order,id);
CREATE INDEX catalog_character_newest ON content_records(kind,deleted,character_id,created_at DESC,sort_order,id);
CREATE INDEX catalog_character_order ON content_records(kind,deleted,character_id,sort_order,id);
CREATE INDEX catalog_character_popular ON content_records(kind,deleted,json_type(payload,'$.popular'),id)
  WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular')='object';
CREATE INDEX catalog_character_profile_id ON content_records(json_extract(payload,'$.profile.id'))
  WHERE kind='character' AND deleted=0 AND json_type(payload,'$.profile.id')='text';
CREATE INDEX catalog_character_updated ON content_records(kind,deleted,character_id,updated_at DESC,sort_order,id);
CREATE INDEX catalog_history_kind ON content_history(kind,sequence DESC);
CREATE INDEX catalog_newest ON content_records(kind,deleted,created_at DESC,sort_order,id);
CREATE INDEX catalog_order ON content_records(kind,deleted,sort_order,id);
CREATE INDEX catalog_outfit_default ON content_records(kind,deleted,character_id,json_extract(payload,'$.outfit.default'),sort_order,id)
  WHERE kind='outfit' AND deleted=0 AND json_extract(payload,'$.outfit.default')=1;
CREATE INDEX catalog_outfit_ref ON content_records(kind,deleted,character_id,json_extract(payload,'$.outfitId'),id)
  WHERE deleted=0 AND kind IN('blueprint','scene') AND COALESCE(json_extract(payload,'$.outfitId'),'')<>'';
CREATE INDEX catalog_rating ON content_records(kind,deleted,rating,sort_order,id);
CREATE INDEX catalog_title ON content_records(kind,deleted,title COLLATE NOCASE,sort_order,id);
CREATE INDEX catalog_updated ON content_records(kind,deleted,updated_at DESC,sort_order,id);
`;

export function buildBloodCatalogDatabases(outDir: string) {
  const snapshot = readValidatedSnapshot(ROOT);
  if (!snapshot) {
    throw new Error('Unable to read validated data/catalog snapshot from repository');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const seedDest = path.join(outDir, 'seed.sqlite');
  const initialDest = path.join(outDir, 'catalog-initial.sqlite');
  const tmpDest = `${initialDest}.tmp-${process.pid}`;

  // 1. Build validated compact seed.sqlite for CatalogApi.SqliteFfi static asset lookups
  writeCatalogPack(ROOT, seedDest, snapshot.records, undefined, { bundleJsonAssets: true, includeParticles: false });

  // 2. Build ready-to-copy initial catalog.sqlite for fresh Windows installations
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(tmpDest + suffix)) fs.unlinkSync(tmpDest + suffix);
  }
  const db = new DatabaseSync(tmpDest);
  try {
    db.exec(CATALOG_DDL);
    const insertRec = db.prepare(
      'INSERT OR REPLACE INTO content_records(kind,id,revision,sort_order,created_at,updated_at,payload,title,character_id,category,rating,search_text,deleted) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const insertSeed = db.prepare(
      'INSERT OR REPLACE INTO content_seed(kind,id,record,deleted) VALUES(?,?,?,?)',
    );
    const insertMeta = db.prepare(
      'INSERT OR REPLACE INTO catalog_meta(key,value) VALUES(?,?)',
    );
    const nowIso = new Date().toISOString();

    db.exec('BEGIN');
    const writeRows = (rows: readonly CatalogRecordRow[], deleted: number) => {
      for (const row of rows) {
        const payload = JSON.stringify(row.data);
        const derived = extractDerivedFields(row.kind, row.id, row.data, payload, deleted === 1);
        insertRec.run(
          row.kind,
          row.id,
          row.revision,
          row.sortOrder,
          row.createdAt ?? null,
          row.updatedAt ?? null,
          payload,
          derived.title,
          derived.characterId,
          derived.category,
          derived.rating,
          derived.searchText,
          deleted,
        );
        insertSeed.run(row.kind, row.id, encodeHyz1Record(row), deleted);
      }
    };
    writeRows(snapshot.records as unknown as CatalogRecordRow[], 0);
    writeRows(snapshot.retired as unknown as CatalogRecordRow[], 1);

    insertMeta.run('schema', '1');
    insertMeta.run('seedPolicy', '2');
    insertMeta.run('version', '1');
    insertMeta.run('importedAt', nowIso);
    db.exec('COMMIT');

    // Certify query planner statistics & checkpoint to a clean single-file DB
    db.exec('ANALYZE;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec('PRAGMA journal_mode = DELETE;');
  } finally {
    db.close();
  }

  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(tmpDest + suffix)) fs.unlinkSync(tmpDest + suffix);
  }
  if (fs.existsSync(initialDest)) fs.unlinkSync(initialDest);
  fs.renameSync(tmpDest, initialDest);

  const seedMiB = (fs.statSync(seedDest).size / 1024 / 1024).toFixed(2);
  const initMiB = (fs.statSync(initialDest).size / 1024 / 1024).toFixed(2);
  console.log(`[build-blood-catalog-db] Generated seed.sqlite (${seedMiB} MiB) & catalog-initial.sqlite (${initMiB} MiB) — ${snapshot.records.length} active + ${snapshot.retired.length} retired records`);
}

if (import.meta.main) {
  const outArg = process.argv.find(a => a.startsWith('--out-dir='))?.slice('--out-dir='.length)
    || path.join(ROOT, 'runtime/blood-desktop-stage/Resources/data/catalog');
  buildBloodCatalogDatabases(path.resolve(outArg));
}
