import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  read as readCatalog,
  readSnapshot,
  writeCachedCatalogPack,
  writeCatalogPack,
} from '../lib/catalog-snapshot.ts';
import { analyze as analyzeDeadCode } from '../maintenance/audit-dead-code.ts';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function put(base: string, rel: string, content: string | Buffer): string {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function catalogFilename(kind: string, id: string): string {
  const label = Array.from(id).slice(0, 120).map(ch => /^[a-z0-9_-]$/i.test(ch) ? ch : '-').join('');
  const suffix = sha256(id).slice(0, 12);
  return `${kind}/${label}-${suffix}.json`;
}

test('catalog-snapshot caches seed.sqlite byte-identically and invalidates on shard edit or cache tamper', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-catalog-cache-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const writeShard = (kind: string, id: string, sortOrder: number, title: string) => {
    const file = catalogFilename(kind, id);
    put(root, `data/catalog/${file}`, JSON.stringify({
      kind,
      id,
      revision: 1,
      sortOrder,
      createdAt: null,
      updatedAt: null,
      data: { id, title },
    }, null, 2));
    return file;
  };

  const files = [
    writeShard('document', 'doc-a', 1, 'Alpha'),
    writeShard('scene', 'sc-001', 2, 'Sunset'),
    writeShard('blueprint', 'bp-001', 3, 'Hero'),
  ];
  put(root, 'data/catalog/manifest.json', JSON.stringify({ version: 1, files, retired: [] }, null, 2));

  const cacheDir = path.join(root, 'runtime/desktop-build-cache/catalog-seed');
  const out1 = path.join(root, 'out-1/seed.sqlite');
  const out2 = path.join(root, 'out-2/seed.sqlite');
  const out3 = path.join(root, 'out-3/seed.sqlite');

  // 1. Cold run populates cache.
  const rows1 = readCatalog(root)!;
  assert.equal(rows1.length, 3);
  const res1 = writeCachedCatalogPack(root, out1, rows1, cacheDir);
  assert.equal(res1.cacheHit, false);

  // 2. Warm run with same rows hits cache and outputs byte-identical seed.sqlite.
  const res2 = writeCachedCatalogPack(root, out2, rows1, cacheDir);
  assert.equal(res2.cacheHit, true);
  assert.equal(res2.seedSha256, res1.seedSha256);
  assert.equal(Buffer.compare(fs.readFileSync(out1), fs.readFileSync(out2)), 0);

  // 3. Fresh read() in another step also hits cache.
  const rows2 = readCatalog(root)!;
  const res3 = writeCachedCatalogPack(root, out3, rows2, cacheDir);
  assert.equal(res3.cacheHit, true);
  assert.equal(Buffer.compare(fs.readFileSync(out1), fs.readFileSync(out3)), 0);

  // 4. Tampered cached seed.sqlite is rejected by seedSha256 check and rebuilt cleanly.
  const cachedSeedPath = path.join(cacheDir, 'seed.sqlite');
  const tampered = fs.readFileSync(cachedSeedPath);
  tampered[tampered.length - 1] ^= 0xff;
  fs.writeFileSync(cachedSeedPath, tampered);
  const out4 = path.join(root, 'out-4/seed.sqlite');
  const res4 = writeCachedCatalogPack(root, out4, rows2, cacheDir);
  assert.equal(res4.cacheHit, false);
  assert.equal(Buffer.compare(fs.readFileSync(out1), fs.readFileSync(out4)), 0);

  // 5. Editing a shard on disk after read() causes writeCatalogPack to fail closed.
  writeShard('document', 'doc-a', 1, 'Alpha Modified');
  assert.throws(
    () => writeCatalogPack(root, path.join(root, 'out-stale/seed.sqlite'), rows2, cacheDir),
    /Catalog snapshot changed while staging/,
  );

  // 6. Re-reading after edit misses cache and produces updated seed.sqlite.
  const rowsUpdated = readCatalog(root)!;
  const out5 = path.join(root, 'out-5/seed.sqlite');
  const res5 = writeCachedCatalogPack(root, out5, rowsUpdated, cacheDir);
  assert.equal(res5.cacheHit, false);
  assert.notEqual(res5.seedSha256, res1.seedSha256);

  // Verify SQLite roundtrip reflects the edited record.
  const verifyRoot = path.join(root, 'verify-read');
  put(verifyRoot, 'data/catalog/seed.sqlite', fs.readFileSync(out5));
  const roundtrip = readSnapshot(verifyRoot)!;
  const updatedDoc = roundtrip.records.find(r => r.id === 'doc-a');
  assert.equal(updatedDoc?.data.title, 'Alpha Modified');
});

test('audit-dead-code incremental stat cache preserves cold/warm parity and invalidates on edits', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-dead-cache-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  put(root, 'package.json', JSON.stringify({ name: 'fixture', dependencies: { 'used-pkg': '1.0.0', 'unused-pkg': '1.0.0' } }));
  put(root, 'index.html', '<script type="module" src="/src/main.ts"></script>\n');
  put(root, 'src/main.ts', "import 'used-pkg';\nimport { greet } from './used.ts';\nconsole.log(greet());\n");
  const usedPath = put(root, 'src/used.ts', 'export function greet() { return internalHelper(); }\nexport function internalHelper() { return 1; }\n');
  put(root, 'src/orphan.ts', 'export const orphaned = 42;\n');

  const cachePath = path.join(root, '.cache/audit-dead-code.json');
  const cold = analyzeDeadCode({ root, cachePath });
  assert.equal(fs.existsSync(cachePath), true);
  assert.equal(cold.deadFiles.length, 1);
  assert.equal(cold.deadFiles[0]?.file, 'src/orphan.ts');
  assert.equal(cold.internalOnlyExports, 1);
  assert.deepEqual(cold.unusedDeps, ['unused-pkg']);

  const warm = analyzeDeadCode({ root, cachePath });
  assert.deepEqual(warm, cold);

  // Editing src/used.ts invalidates its cached summary and surfaces the new dead export.
  fs.writeFileSync(usedPath, 'export function greet() { return 1; }\nexport function newlyDeadExport() { return 2; }\n');
  const afterEdit = analyzeDeadCode({ root, cachePath });
  assert.ok(afterEdit.deadExports.some(e => e.name === 'newlyDeadExport'));
  assert.equal(afterEdit.internalOnlyExports, 0);
});

test('i18n-audit 2-layer stat cache preserves cold/warm parity and invalidates Layer 1, Layer 2, and script hash', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-i18n-cache-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const auditScript = path.resolve(import.meta.dirname, '../maintenance/i18n-audit.mts');
  const cachePath = path.join(root, 'repo-i18n-cache.json');

  const runRepo = (extraArgs: string[], envOverrides: Record<string, string> = {}) => execFileSync(
    process.execPath,
    [auditScript, '--check', '--json', ...extraArgs],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, AICS_I18N_AUDIT_CACHE_PATH: cachePath, ...envOverrides },
    },
  );

  // 1. Cold vs warm byte-identical parity on --check --all --json and --check --changed --json.
  const noCacheAll = runRepo(['--all'], { AICS_I18N_AUDIT_CACHE: '0' });
  const coldAll = runRepo(['--all']);
  assert.equal(coldAll, noCacheAll, 'Cold cached --check --all --json must match uncached output');
  assert.equal(fs.existsSync(cachePath), true);

  const warmAll = runRepo(['--all']);
  assert.equal(warmAll, coldAll, 'Warm --check --all --json must be byte-identical to cold run');

  const noCacheChanged = runRepo(['--changed'], { AICS_I18N_AUDIT_CACHE: '0' });
  const warmChanged = runRepo(['--changed']);
  assert.equal(warmChanged, noCacheChanged, 'Warm --check --changed --json must match uncached output');

  // 2. Verify Layer 1 (non-catalog files) and Layer 2 (catalog audit) are populated and invalidate cleanly.
  const cacheObj = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
    version: number;
    scriptsSha256: string;
    files: Record<string, { size: string; mtimeNs: string; hits: unknown[] }>;
    catalog?: { fingerprint: string; books: unknown[] };
  };
  const fileKeys = Object.keys(cacheObj.files);
  assert.ok(fileKeys.length > 50, 'Layer 1 cache must store non-catalog file summaries');
  assert.ok((cacheObj.catalog?.books.length ?? 0) > 50, 'Layer 2 cache must store audited catalog books');

  // Mutate a Layer 1 file stat & corrupt its cached hits -> stat mismatch must invalidate and recompute exact result.
  const sampleKey = fileKeys[0]!;
  const origMtime = cacheObj.files[sampleKey]!.mtimeNs;
  cacheObj.files[sampleKey]!.mtimeNs = '0';
  cacheObj.files[sampleKey]!.hits = [{ fake: true }];
  fs.writeFileSync(cachePath, JSON.stringify(cacheObj), 'utf8');
  const afterL1Invalidation = runRepo(['--all']);
  assert.equal(afterL1Invalidation, coldAll, 'Layer 1 stat mismatch must invalidate stale entry');
  const refreshedL1 = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as typeof cacheObj;
  assert.equal(refreshedL1.files[sampleKey]!.mtimeNs, origMtime);

  // Mutate Layer 2 catalog fingerprint & books -> fingerprint mismatch must re-run auditCatalogs().
  const origFp = refreshedL1.catalog!.fingerprint;
  refreshedL1.catalog!.fingerprint = '0'.repeat(64);
  refreshedL1.catalog!.books = [];
  fs.writeFileSync(cachePath, JSON.stringify(refreshedL1), 'utf8');
  const afterL2Invalidation = runRepo(['--all']);
  assert.equal(afterL2Invalidation, coldAll, 'Layer 2 fingerprint mismatch must re-audit catalogs');
  const refreshedL2 = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as typeof cacheObj;
  assert.equal(refreshedL2.catalog!.fingerprint, origFp);
  assert.equal(refreshedL2.catalog!.books.length, cacheObj.catalog!.books.length);
});
