import { object } from './content-history-reader.ts';
import fs from 'node:fs';
import path from 'node:path';
import * as io from './maintenance-lease.ts';
import { jsonText } from './atomic-files.ts';
import { errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import { resolveContentRoot } from './content-contract-root.ts';

export type ReferenceOutfit = Record<string, unknown> & { id: string; name: string; tokens?: string[]; prose?: string; isNsfw?: boolean; isDefault?: boolean };
export type ReferenceCharacter = Record<string, unknown> & { id: string; displayName: string; identityProse?: string; identityTokens?: string[]; outfits: ReferenceOutfit[] };
export type ReferencePerspective = Record<string, unknown> & { id: string; name: string };
export type ReferenceStandards = Record<string, unknown> & { characters: ReferenceCharacter[]; perspectives: ReferencePerspective[] };
export type ViewReference = Record<string, unknown> & { id: string; url?: string; pending?: boolean };
export type ReferenceViewOutfit = Record<string, unknown> & { outfitId: string; outfitName?: string; prose?: string; isNsfw?: boolean; isDefault?: boolean; references?: ViewReference[] | null };
export type ReferenceView = Record<string, Record<string, unknown> & { characterId: string; outfits: ReferenceViewOutfit[] }>;

export function readReferenceStandards(value: unknown): ReferenceStandards {
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every(item => typeof item === 'string');
  if (!object(value) || !Array.isArray(value.characters) || !Array.isArray(value.perspectives)
    || !value.perspectives.every((pers: unknown) => object(pers) && typeof pers.id === 'string' && typeof pers.name === 'string')
    || !value.characters.every((char: unknown) => object(char) && typeof char.id === 'string'
      && typeof char.displayName === 'string' && (char.identityTokens === undefined || strings(char.identityTokens))
      && (char.identityProse === undefined || typeof char.identityProse === 'string')
      && Array.isArray(char.outfits) && char.outfits.every((outfit: unknown) => object(outfit)
        && typeof outfit.id === 'string' && typeof outfit.name === 'string'
        && (outfit.tokens === undefined || strings(outfit.tokens))
        && (outfit.isNsfw === undefined || typeof outfit.isNsfw === 'boolean')
        && (outfit.isDefault === undefined || typeof outfit.isDefault === 'boolean')
        && (outfit.prose === undefined || typeof outfit.prose === 'string')))) {
    throw new Error('Invalid character reference standards');
  }
  return value as ReferenceStandards;
}

export function readReferenceView(value: unknown): ReferenceView {
  if (!object(value) || !Object.values(value).every(character => object(character)
    && typeof character.characterId === 'string' && Array.isArray(character.outfits)
    && character.outfits.every((outfit: unknown) => object(outfit) && typeof outfit.outfitId === 'string'
      && (outfit.isDefault === undefined || typeof outfit.isDefault === 'boolean')
      && (outfit.isNsfw === undefined || typeof outfit.isNsfw === 'boolean')
      && (outfit.outfitName === undefined || typeof outfit.outfitName === 'string')
      && (outfit.prose === undefined || typeof outfit.prose === 'string')
      && (outfit.references == null || (Array.isArray(outfit.references)
        && outfit.references.every((ref: unknown) => object(ref) && typeof ref.id === 'string'
          && (ref.url === undefined || typeof ref.url === 'string')
          && (ref.pending === undefined || typeof ref.pending === 'boolean'))))))) {
    throw new Error('Invalid character reference view');
  }
  return value as ReferenceView;
}

/** Per-character reference sources; aggregate files remain compatible build products. */

type Lease = ReturnType<typeof io.acquireMaintenanceLease>;
type ContextOptions = Parameters<typeof io.context>[0];
function prepareMaintenanceTransaction(lease: Lease, options: ContextOptions, snapshot: ReturnType<typeof io.snapshotFiles>, label = 'content') {
  lease.assertOwned();
  const ctx = io.context(options);
  for (const item of snapshot) {
    const expected = { exists: item.exists, sha256: item.exists ? io.digest(item.content) : null, size: item.exists ? item.content.length : 0 };
    if (!io.equal(io.fileState(io.targetPath(ctx, item.file)), expected)) throw io.failure('MAINTENANCE_CONFLICT', '快照准备后文件已变化：' + item.file);
  }
  const directory = io.saveSnapshotBackup(snapshot, ctx.backupRoot, label, options);
  lease.setBackup(directory);
  return directory;
}
function commitMaintenanceTransaction(lease: Lease) {
  lease.complete('committed');
  lease.release();
}
function rollbackMaintenanceTransaction(lease: Lease | null | undefined, options: ContextOptions) {
  if (!lease) return { ok: true };
  try {
    const journal = lease.assertOwned();
    if (journal.backup) {
      lease.beginRollback();
      const backup = io.readBackup(options, journal.backup.id, journal.backup.sha256);
      io.restoreEntries(options, backup.entries, lease.assertOwned);
      lease.complete('rolled-back');
    }
    lease.release();
    return { ok: true };
  } catch (error) {
    try { lease.markInconsistent(runtimeErrorMessage(error)); } catch { /* A lost or damaged lease stays blocked. */ }
    return { ok: false, error: runtimeErrorMessage(error), dataIntegrity: 'INCONSISTENT' };
  }
}

export type Library = { standards: ReferenceStandards; view: ReferenceView };
const defaultRoot = () => resolveContentRoot();
const directory = (root: string) => path.join(root, 'data/references');
const products = (root: string) => ['character-reference-standards.json', 'character-reference-view.json'].map(name => path.join(root, 'data', name));
const read = (file: string): unknown => JSON.parse(io.readBytes(file, false)!.toString('utf8'));
function validId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-z0-9_]+$/.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)) throw new Error(`Invalid reference character ID: ${String(id)}`);
}
function uniqueIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) throw new Error('Reference manifest IDs must be arrays');
  const validated = ids.map((id: unknown) => { validId(id); return id; });
  if (new Set(validated).size !== validated.length) throw new Error('Duplicate reference character ID');
  return validated;
}
function validateLibrary(raw: { standards: unknown; view: unknown }): Library {
  const standards = readReferenceStandards(raw.standards);
  const view = readReferenceView(raw.view);
  const ids = uniqueIds(standards.characters.map(entry => entry.id));
  const viewIds = uniqueIds(Object.keys(view));
  if (ids.length !== viewIds.length || ids.some(id => !Object.hasOwn(view, id))) throw new Error('Reference standards/view character sets differ');
  for (const character of standards.characters) {
    const profile = view[character.id];
    if (profile.characterId !== character.id) throw new Error(`Invalid reference profile: ${character.id}`);
    // Keep existing content verbatim; semantic checks remain in the contract gate.
  }
  return { standards, view };
}
export function loadReferenceShards(root = defaultRoot()): Library {
  const manifest = read(path.join(directory(root), 'manifest.json'));
  if (!object(manifest) || manifest.version !== 1 || !object(manifest.standards) || Object.hasOwn(manifest.standards, 'characters')) throw new Error('Invalid reference manifest');
  const ids = uniqueIds(manifest.characterIds);
  const viewIds = uniqueIds(manifest.viewOrder);
  if (ids.length !== viewIds.length || viewIds.some(id => !ids.includes(id))) throw new Error('Reference manifest orders differ');
  const records = new Map(ids.map(id => {
    const record = read(path.join(directory(root), `${id}.json`));
    if (!object(record) || !object(record.standard) || !object(record.view)
      || record.standard.id !== id || record.view.characterId !== id) throw new Error(`Reference shard ID mismatch: ${id}`);
    return [id, record];
  }));
  const expectedFiles = new Set(['manifest.json', ...ids.map(id => `${id}.json`)]);
  for (const name of fs.readdirSync(directory(root))) {
    if (name.endsWith('.json') && !expectedFiles.has(name)) throw new Error(`Unregistered reference shard: ${name}`);
  }
  const library = {
    standards: { ...manifest.standards, characters: ids.map(id => records.get(id)!.standard) },
    view: Object.fromEntries(viewIds.map(id => [id, records.get(id)!.view])),
  };
  return validateLibrary(library);
}
/** Legacy isolated fixtures may still supply the two aggregate inputs. */
export function readReferenceLibrary(root = defaultRoot()): Library {
  if (fs.existsSync(path.join(directory(root), 'manifest.json'))) return loadReferenceShards(root);
  const [standardsFile, viewFile] = products(root);
  const library = { standards: read(standardsFile), view: read(viewFile) };
  return validateLibrary(library);
}
export function aggregateIsCurrent(root = defaultRoot()) {
  const { standards, view } = loadReferenceShards(root);
  return products(root).every((file, index) => fs.existsSync(file) && fs.readFileSync(file, 'utf8') === jsonText(index ? view : standards));
}
function productEntries(root: string, library: Library): Array<[string, string]> {
  return products(root).map((file, index) => [file, jsonText(index ? library.view : library.standards)]);
}
function writeEntries(entries: Array<[string, string]>) {
  for (const [file, content] of entries) {
    if (fs.existsSync(file) && io.readBytes(file)!.toString('utf8') === content) continue;
    io.atomicWrite(file, content, true);
    // Old compressed companions must never hide a newly written JSON.
    for (const ext of ['.br', '.gz']) if (io.safePath(file + ext)) fs.unlinkSync(file + ext);
  }
}
export function writeReferenceAggregate(root = defaultRoot()) {
  const library = loadReferenceShards(root);
  writeEntries(productEntries(root, library));
  return library.standards.characters.length;
}
/** Used by all legacy writers as well as registration: one source, rollback on failure. */
export function writeReferenceLibrary(root: string, rawStandards: unknown, rawView: unknown) {
  const { standards, view } = validateLibrary({ standards: rawStandards, view: rawView });
  const { characters, ...metadata } = standards;
  const entries: Array<[string, string]> = characters.map(standard => [path.join(directory(root), `${standard.id}.json`), jsonText({ standard, view: view[standard.id] })]);
  entries.push([path.join(directory(root), 'manifest.json'), jsonText({ version: 1, standards: metadata, characterIds: characters.map(c => c.id), viewOrder: Object.keys(view) })]);
  entries.push(...productEntries(root, { standards, view }));
  const obsolete = fs.existsSync(directory(root)) ? fs.readdirSync(directory(root)).filter(name => name.endsWith('.json') && !entries.some(([file]) => file === path.join(directory(root), name))).map(name => path.join(directory(root), name)) : [];
  const changed = entries.filter(([file, content]) => !fs.existsSync(file) || io.readBytes(file)!.toString('utf8') !== content);
  if (!changed.length && !obsolete.length) return { changed: 0 };
  const options = { rootDir: root };
  const lease = io.acquireMaintenanceLease(options);
  try {
    const files = [...changed.map(([file]) => file), ...obsolete];
    for (const file of [...files]) for (const ext of ['.br', '.gz']) if (io.safePath(file + ext)) files.push(file + ext);
    prepareMaintenanceTransaction(lease, options, io.snapshotFiles(files), 'reference-sources');
    writeEntries(changed);
    for (const file of obsolete) { io.safePath(file, 'file', false); fs.unlinkSync(file); }
    commitMaintenanceTransaction(lease);
    return { changed: changed.length + obsolete.length };
  } catch (error) {
    const rollback = rollbackMaintenanceTransaction(lease, options);
    if (!rollback.ok) throw new Error(`Reference write failed; recovery required: ${rollback.error}`, { cause: error });
    throw error;
  }
}
