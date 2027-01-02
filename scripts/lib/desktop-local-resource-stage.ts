import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createRequire, registerHooks } from 'node:module';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import type { CompiledRecipe, Row } from './remote-scene-recipes.ts';
import * as safe from './delivery-paths.ts';
import type { DesktopStageTrace } from './desktop-stage-trace.ts';
import type { FileIdentity, Snapshot } from './delivery-core.ts';

export type BytesIdentity = Pick<FileIdentity, 'bytes' | 'sha256'>;
type Scan = ReturnType<typeof safe.pathScan>;
type CheckedPath = ReturnType<Scan>;
type VerifiedFile = { identity: FileIdentity; checked: CheckedPath };
type PlannedFile = VerifiedFile & { changed: boolean };
type StageChange = { name: string; prior?: string; installed?: boolean };
const rel = (root: string, file: string) => safe.relative(path.relative(root, file));
const same = (a: BytesIdentity, b: BytesIdentity) => a.bytes === b.bytes && a.sha256 === b.sha256;

function verifyFile(root: string, name: string, scan: Scan, trace?: DesktopStageTrace, checked = scan(name)): VerifiedFile {
  const read = () => safe.fileEntry(root, name, scan, checked, trace?.localDigestRead);
  const info = trace ? trace.time('incrementalFileIdentity', read) : read();
  if (info.status !== 'file') throw Error('Cannot stage resource ' + name + ': ' + info.message);
  return { identity: info, checked };
}

function verifyBinding(root: string, scan: Scan, item: VerifiedFile, trace?: DesktopStageTrace, checked = scan(item.identity.path)) {
  if (safe.cacheableFile(checked.stat) && (
    (checked.file === item.checked.file && safe.sameFile(checked.stat, item.checked.stat))
    || (checked.file !== item.checked.file && safe.sameInodeContent(checked.stat, item.checked.stat))
  )) {
    if (checked.file !== item.checked.file) {
      safe.rememberLocalFileHash(checked.file, checked.stat, item.identity.sha256);
      item.checked = checked;
    }
    return;
  }
  const current = verifyFile(root, item.identity.path, scan, trace, checked);
  if (!same(current.identity, item.identity)) throw Error('Staged resource changed: ' + item.identity.path);
  item.checked = checked;
}

function regular(file: string) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw Error('Staging refuses non-regular or linked files: ' + file);
  return info;
}

/** Prepare only different output bytes, leaving the previous stage intact until
 * complete. All reuse is checked against hashes, including paths from untracked
 * products like Vite, Node, SDK modules and generated resource summaries. */
export class LocalResourceStage {
  private readonly inputs = new Map<string, FileIdentity>();
  private readonly priorFiles = new Map<string, VerifiedFile | undefined>();
  private readonly priorDirs = new Set<string>();
  private readonly files = new Map<string, PlannedFile>();
  private readonly dirs = new Set<string>();
  private readonly priorScan: Scan;
  private readonly sourceScan: Scan;
  private readonly candidateScan: Scan;
  private readonly changes: StageChange[] = [];
  requiresRecovery = false;
  private readonly removedDirs: string[] = [];
  private readonly createdDirs: string[] = [];
  private readonly candidates: string;
  private readonly backup: string;

  private readonly owned?: ReadonlyMap<string, BytesIdentity>;
  private readonly fallbackOwner?: (name: string, actual: BytesIdentity) => boolean;
  private readonly root: string;
  private readonly stage: string;
  private readonly trace?: DesktopStageTrace;

  constructor(root: string, stage: string, scratch: string, source?: Snapshot, trace?: DesktopStageTrace,
    owned?: ReadonlyMap<string, BytesIdentity>, fallbackOwner?: (name: string, actual: BytesIdentity) => boolean) {
    this.owned = owned;
    this.fallbackOwner = fallbackOwner;
    this.trace = trace;
    this.root = root;
    this.stage = stage;
    for (const entry of source?.entries ?? []) if (entry.status === 'file') this.inputs.set(entry.path, entry);
    this.priorScan = safe.pathScan(stage);
    this.sourceScan = safe.pathScan(root);
    this.candidates = path.join(scratch, 'candidates');
    this.backup = path.join(scratch, 'rollback');
    fs.mkdirSync(this.candidates);
    fs.mkdirSync(this.backup);
    this.candidateScan = safe.pathScan(this.candidates);
    this.walk(stage, this.priorDirs, (name, checked) => {
      const identity = safe.cachedFileEntry(name, checked);
      this.priorFiles.set(name, identity && { identity, checked });
    });
  }

  private walk(directory: string, dirs: Set<string>, visit: (name: string, checked: CheckedPath) => void, prefix = '') {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const name = safe.relative(prefix + entry.name);
      const checked = this.priorScan(name);
      if (entry.isDirectory() && checked.stat.isDirectory()) {
        dirs.add(name);
        this.walk(checked.file, dirs, visit, name + '/');
      } else if (entry.isFile() && checked.stat.isFile() && checked.stat.nlink === 1n) visit(name, checked);
      else throw Error('Staging refuses non-regular or linked files: ' + checked.file);
    }
  }

  directory(destination: string) {
    this.includeDirectory(rel(this.stage, destination));
  }

  private includeDirectory(name: string) {
    while (name !== '.' && !this.dirs.has(name)) {
      this.dirs.add(name);
      name = path.posix.dirname(name);
    }
  }

  private source(file: string) {
    const name = rel(this.root, file);
    const checked = this.sourceScan(name);
    if (!checked.stat.isFile() || checked.stat.nlink !== 1n) throw Error('Staging refuses non-regular or linked files: ' + file);
    const expected = this.inputs.get(name);
    if (expected && checked.stat.size !== BigInt(expected.bytes)) throw Error('Source changed during desktop staging: ' + name);
    const current = verifyFile(this.root, name, this.sourceScan, this.trace, checked).identity;
    if (expected && current.sha256 !== expected.sha256) throw Error('Source changed during desktop staging: ' + name);
    return current;
  }

  readSource(file: string) {
    const expected = this.source(file);
    const data = fs.readFileSync(safe.resolveSafe(this.root, rel(this.root, file)));
    if (!same(expected, { bytes: data.length, sha256: safe.sha256(data) }) || !same(expected, this.source(file))) {
      throw Error('Source changed during desktop staging: ' + file);
    }
    this.trace?.volume('profileSourceReads', 1, data.length);
    return data;
  }

  copy(source: string, destination: string, include?: (sourceBytes: number) => boolean) {
    const identity = this.source(source);
    if (include && !include(identity.bytes)) return;
    this.plan(destination, identity, candidate => {
      const copy = () => fs.copyFileSync(safe.resolveSafe(this.root, rel(this.root, source)), candidate, fs.constants.COPYFILE_EXCL);
      if (this.trace) this.trace.time('candidateCopy', copy); else copy();
      this.trace?.volume('candidateCopies', 1, identity.bytes);
      if (!same(identity, this.source(source))) throw Error('Source changed during desktop staging: ' + source);
    });
  }

  /** The caller built this tree in a private sibling on this volume. Consume only
   * differing candidate files; identical output paths retain their file identity. */
  takeGenerated(source: string, destination: string, preverified?: BytesIdentity) {
    const name = rel(this.root, source);
    const checked = this.sourceScan(name);
    let identity: BytesIdentity;
    if (preverified) {
      if (!checked.stat.isFile() || checked.stat.nlink !== 1n) throw Error('Staging refuses non-regular or linked files: ' + source);
      if (checked.stat.size !== BigInt(preverified.bytes)) throw Error('Source changed during desktop staging: ' + name);
      identity = preverified;
    } else {
      identity = this.source(source);
    }
    this.plan(destination, identity, candidate => fs.renameSync(source, candidate), checked.stat);
  }

  write(destination: string, data: Buffer) {
    this.plan(destination, { bytes: data.length, sha256: safe.sha256(data) }, candidate => {
      fs.writeFileSync(candidate, data, { flag: 'wx' });
    });
  }

  private plan(destination: string, expected: BytesIdentity, produce: (candidate: string) => void, movedFromStat?: fs.BigIntStats) {
    const name = rel(this.stage, destination);
    if (this.files.has(name)) throw Error('Duplicate bundled resource: ' + name);
    this.includeDirectory(path.posix.dirname(name));
    if (this.priorFiles.has(name)) {
      const current = this.priorFiles.get(name) ?? verifyFile(this.stage, name, this.priorScan, this.trace);
      if (same(current.identity, expected)) {
        this.files.set(name, { ...current, changed: false });
        return;
      }
    }
    const candidate = safe.resolveSafe(this.candidates, name, true);
    fs.mkdirSync(path.dirname(candidate), { recursive: true });
    produce(candidate);
    const candidateChecked = this.candidateScan(name);
    if (movedFromStat && safe.cacheableFile(movedFromStat) && safe.sameInodeContent(movedFromStat, candidateChecked.stat)) {
      safe.rememberLocalFileHash(candidateChecked.file, candidateChecked.stat, expected.sha256);
    }
    const candidateFile = verifyFile(this.candidates, name, this.candidateScan, this.trace, candidateChecked);
    if (!same(candidateFile.identity, expected)) throw Error('Copied resource differs from source: ' + name);
    this.files.set(name, { ...candidateFile, changed: true });
  }

  stagedBytes(name: string) {
    const item = this.files.get(name);
    if (!item) throw Error('Missing staged resource: ' + name);
    const tree = item.changed ? this.candidates : this.stage;
    const data = fs.readFileSync(safe.resolveSafe(tree, name));
    if (!same(item.identity, { bytes: data.length, sha256: safe.sha256(data) })) throw Error('Staged resource changed: ' + name);
    this.trace?.volume('profileThumbnailReads', 1, data.length);
    return data;
  }

  inventory() {
    return Array.from(this.files, ([path, item]) => {
      if (item.changed) verifyBinding(this.candidates, this.candidateScan, item, this.trace);
      else verifyBinding(this.stage, this.priorScan, item, this.trace);
      return { path, bytes: item.identity.bytes, sha256: item.identity.sha256 };
    }).sort((a, b) => a.path.localeCompare(b.path, 'en'));
  }

  private retire(name: string) {
    const destination = safe.resolveSafe(this.stage, name);
    if (!regular(destination)) throw Error('Staged resource disappeared: ' + name);
    if (this.owned) {
      const expected = this.owned.get(name);
      const actual = verifyFile(this.stage, name, this.priorScan, this.trace).identity;
      if (!(expected && same(expected, actual)) && !this.fallbackOwner?.(name, actual)) {
        throw Error('保留未登记或已自行修改的文件；请先将其移出构建产物目录，再重试：' + destination);
      }
    }
    const prior = safe.resolveSafe(this.backup, name, true);
    fs.mkdirSync(path.dirname(prior), { recursive: true });
    fs.renameSync(destination, prior);
    const change = { name, prior, installed: false };
    this.changes.push(change);
    safe.forgetLocalFileHash(destination);
    return change;
  }

  publish(commitMetadata?: () => void) {
    let written = 0, writtenBytes = 0, keptBytes = 0;
    try {
      for (const name of this.priorFiles.keys()) {
        if (!this.files.has(name) || this.files.get(name)?.changed) this.retire(name);
      }
      // Only remove a retired directory if the previous manifest proves it held
      // application files. Preserve unknown empty folders as well as their parents.
      if (this.owned) {
        const ownedDirs = new Set<string>();
        for (const file of this.owned.keys()) {
          for (let dir = path.posix.dirname(file); dir !== '.' && !ownedDirs.has(dir); dir = path.posix.dirname(dir)) ownedDirs.add(dir);
        }
        for (const dir of this.priorDirs) if (!ownedDirs.has(dir)) this.includeDirectory(dir);
      }
      for (const name of [...this.priorDirs].filter(name => !this.dirs.has(name)).sort((a, b) => b.length - a.length)) {
        const directory = safe.resolveSafe(this.stage, name);
        fs.rmdirSync(directory);
        this.removedDirs.push(name);
      }
      for (const name of [...this.dirs].sort((a, b) => a.length - b.length)) {
        const directory = safe.resolveSafe(this.stage, name, true);
        if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
          fs.mkdirSync(directory);
          this.createdDirs.push(name);
        }
      }
      const changes = new Map(this.changes.map(change => [change.name, change]));
      for (const [name, item] of this.files) {
        if (!item.changed) { keptBytes += item.identity.bytes; continue; }
        const destination = safe.resolveSafe(this.stage, name, true);
        if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw Error('Unexpected staged resource: ' + name);
        const change: StageChange = changes.get(name) ?? { name };
        if (!changes.has(name)) this.changes.push(change);
        fs.renameSync(safe.resolveSafe(this.candidates, name), destination);
        change.installed = true;
        written++;
        writtenBytes += item.identity.bytes;
      }
      const pending = new Map(this.files), dirs = new Set<string>();
      this.walk(this.stage, dirs, (name, checked) => {
        const planned = pending.get(name);
        if (!planned) throw Error('Unexpected staged resource: ' + name);
        verifyBinding(this.stage, this.priorScan, planned, this.trace, checked);
        pending.delete(name);
      });
      if (pending.size || dirs.size !== this.dirs.size || [...dirs].some(name => !this.dirs.has(name))) {
        throw Error('Resource staging contents changed before publication');
      }
      commitMetadata?.();
    } catch (error) {
      try {
        for (const change of this.changes) if (change.installed) {
          const destination = safe.resolveSafe(this.stage, change.name);
          if (!regular(destination)) throw Error('Staged resource disappeared: ' + change.name);
          fs.unlinkSync(destination);
        }
        for (const name of this.createdDirs.reverse()) fs.rmdirSync(safe.resolveSafe(this.stage, name));
        for (const name of this.removedDirs.reverse()) fs.mkdirSync(safe.resolveSafe(this.stage, name, true));
        for (const change of this.changes) if (change.prior) {
          const destination = safe.resolveSafe(this.stage, change.name, true);
          if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw Error('Unexpected staged resource: ' + change.name);
          fs.renameSync(change.prior, destination);
        }
      } catch (rollback) {
        this.requiresRecovery = true;
        throw Error('Resource staging rollback needs recovery: ' + this.backup, { cause: new AggregateError([error, rollback]) });
      }
      throw error;
    }
    this.trace?.volume('publishedWrites', written, writtenBytes);
    this.trace?.volume('publishedUnchanged', this.files.size - written, keptBytes);
    return { skipped: this.files.size - written, written, removed: this.changes.filter(change => change.prior && !change.installed).length };
  }
}

// Load the compiler under the resolver hook in both the staging process and each recipe worker.
const require = createRequire(import.meta.url);
const RECIPE_DATABASE = 'remote-scene-recipes.sqlite';
const RECIPE_CACHE = 'runtime/desktop-build-cache';
const COMPILER = './remote-scene-recipes.ts';
type RecipeJob = { recipeRows: SharedArrayBuffer; lane: number; lanes: number; compilerSha256: string };
type PackedRecipes = { data: Uint8Array; entries: (Omit<CompiledRecipe, 'data'> & { start: number; end: number })[] };
type CacheReceipt = { inputs: string; sha256: string; count: number };
type CacheDeps = { compiler: string; loras: string; items: Record<string, string> };
const RECIPE_DEPS = 'recipes-deps.json';

function computeRecipeDeps(rows: Row[], compilerSha256: string): CacheDeps {
  const hashOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const lorasRow = rows.find(row => row.kind === 'document' && row.id === 'loras');
  const loras = hashOf(lorasRow ?? null);
  const characters = new Map<string, string>();
  const outfitsByChar = new Map<string, { id: string; hash: string }[]>();
  for (const row of rows) {
    if (row.kind === 'character') characters.set(row.id, hashOf(row));
    else if (row.kind === 'outfit') {
      const cid = String((row.data as any)?.characterId || '');
      if (!outfitsByChar.has(cid)) outfitsByChar.set(cid, []);
      outfitsByChar.get(cid)!.push({ id: row.id, hash: hashOf(row) });
    }
  }
  const wardrobeHashByChar = new Map<string, string>();
  for (const [cid, list] of outfitsByChar) {
    list.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    wardrobeHashByChar.set(cid, hashOf(list));
  }
  const items: Record<string, string> = {};
  for (const row of rows) {
    if (row.kind === 'scene') {
      items[`scene:${row.id}`] = hashOf([row]);
    } else if (row.kind === 'outfit') {
      const cid = String((row.data as any)?.characterId || '');
      items[`outfit:${row.id}`] = hashOf([characters.get(cid) ?? null, row]);
    } else if (row.kind === 'blueprint') {
      const cid = String((row.data as any)?.characterId || '');
      items[`blueprint:${row.id}`] = hashOf([characters.get(cid) ?? null, wardrobeHashByChar.get(cid) ?? null, row]);
    }
  }
  return { compiler: compilerSha256, loras, items };
}

function loadValidatedRecipeCache(root: string, expectedCompiler: string, expectedLoras: string) {
  try {
    const receipt: CacheReceipt = JSON.parse(fs.readFileSync(safe.resolveSafe(root, `${RECIPE_CACHE}/recipes.json`), 'utf8'));
    if (!Number.isSafeInteger(receipt.count) || receipt.count <= 0) return;
    const deps: CacheDeps = JSON.parse(fs.readFileSync(safe.resolveSafe(root, `${RECIPE_CACHE}/${RECIPE_DEPS}`), 'utf8'));
    if (deps.compiler !== expectedCompiler || deps.loras !== expectedLoras || !deps.items || typeof deps.items !== 'object') return;
    const bytes = fs.readFileSync(safe.resolveSafe(root, `${RECIPE_CACHE}/${RECIPE_DATABASE}`));
    if (safe.sha256(bytes) !== receipt.sha256) return;
    return { bytes, deps };
  } catch {
    return;
  }
}

function applyRecipeDelta(file: string, removedKeys: string[], changedKeys: string[], compiled: Iterable<CompiledRecipe>) {
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN;');
    const delRecipe = db.prepare('DELETE FROM recipes WHERE kind = ? AND id = ?');
    const delOverrides = db.prepare('DELETE FROM outfit_overrides WHERE kind = ? AND scene = ?');
    const putRecipe = db.prepare('INSERT OR REPLACE INTO recipes (kind, id, recipe) VALUES (?, ?, ?)');
    const putOverride = db.prepare('INSERT OR REPLACE INTO outfit_overrides (kind, scene, outfit, recipe) VALUES (?, ?, ?, ?)');
    const removedSet = new Set(removedKeys);
    for (const key of [...removedKeys, ...changedKeys]) {
      const split = key.indexOf(':');
      if (split <= 0) continue;
      const kind = key.slice(0, split), id = key.slice(split + 1);
      if (removedSet.has(key)) delRecipe.run(kind, id);
      if (kind === 'scene' || kind === 'blueprint') delOverrides.run(kind, id);
    }
    for (const { kind, id, outfit, data } of compiled) {
      if (outfit !== undefined) putOverride.run(kind, id, outfit, data);
      else putRecipe.run(kind, id, data);
    }
    const row = db.prepare("SELECT COUNT(*) AS count FROM recipes WHERE kind IN ('scene', 'blueprint')").get() as { count: number };
    if (!row.count) throw Error(`增量更新后远程场景配方为空 ${file}`);
    db.exec('COMMIT;');
    return Number(row.count);
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { }
    throw error;
  } finally {
    db.close();
  }
}
let loaded: { compiler: typeof import('./remote-scene-recipes.ts'); files: string[]; digest: string } | undefined;

function compilerDigest(files: string[]) {
  const hash = createHash('sha256').update(JSON.stringify(process.versions));
  for (const file of files) hash.update(JSON.stringify([file, safe.sha256(fs.readFileSync(file))]));
  return hash.digest('hex');
}

function loadCompiler() {
  if (!loaded) {
    // Staging can cache this shared import before the resolver hook is installed.
    // Include it explicitly so the parent and fresh recipe workers hash the same inputs.
    const files = new Set([import.meta.filename, require.resolve('./delivery-paths.ts'),
      path.resolve(import.meta.dirname, '../../package.json')]);
    // CommonJS's module.children omits transitive ES module imports.
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        const resolution = next(specifier, context);
        if (resolution.url.startsWith('file:')) files.add(fileURLToPath(resolution.url));
        return resolution;
      },
    });
    try {
      const compiler: typeof import('./remote-scene-recipes.ts') = require(COMPILER);
      const dependencies = [...files].sort();
      loaded = { compiler, files: dependencies, digest: compilerDigest(dependencies) };
    } finally {
      hooks.deregister();
    }
  }
  return loaded;
}

function runRecipeJob({ recipeRows, lane, lanes, compilerSha256 }: RecipeJob) {
  const { compiler, digest } = loadCompiler();
  if (digest !== compilerSha256) throw Error('并行编译期间场景配方编译器已变化');
  const rows: Row[] = JSON.parse(Buffer.from(recipeRows).toString('utf8'));
  const records = [...compiler.compileRecipes(rows, lane, lanes)];
  const data = new Uint8Array(records.reduce((bytes, record) => bytes + record.data.byteLength, 0));
  let offset = 0;
  const entries = records.map(({ data: recipe, ...entry }) => {
    const start = offset;
    data.set(recipe, offset);
    offset += recipe.byteLength;
    return { ...entry, start, end: offset };
  });
  parentPort!.postMessage({ data, entries } satisfies PackedRecipes, [data.buffer]);
}
if (parentPort && workerData?.recipeRows instanceof SharedArrayBuffer) runRecipeJob(workerData as RecipeJob);

async function parallelRecipes(rows: Buffer, lanes: number, compilerSha256: string) {
  const recipeRows = new SharedArrayBuffer(rows.byteLength);
  new Uint8Array(recipeRows).set(rows);
  const workers: Worker[] = [];
  try {
    const batches = await Promise.all(Array.from({ length: lanes }, (_, lane) => new Promise<PackedRecipes>((resolve, reject) => {
      const worker = new Worker(import.meta.filename, { workerData: { recipeRows, lane, lanes, compilerSha256 } satisfies RecipeJob });
      workers.push(worker);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(Error(`场景配方编译线程 ${lane + 1} 退出 (${code})`)));
    })));
    return batches.flatMap(({ data, entries }) => entries.map(({ start, end, ...entry }) => ({
      ...entry, data: data.subarray(start, end),
    }))).sort((a, b) => a.order - b.order);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

function restoreRecipeCache(root: string, destination: string, inputs: string) {
  let receipt: CacheReceipt, bytes: Buffer;
  try {
    receipt = JSON.parse(fs.readFileSync(safe.resolveSafe(root, `${RECIPE_CACHE}/recipes.json`), 'utf8'));
    if (receipt.inputs !== inputs || !Number.isSafeInteger(receipt.count) || receipt.count <= 0) return;
    bytes = fs.readFileSync(safe.resolveSafe(root, `${RECIPE_CACHE}/${RECIPE_DATABASE}`));
    if (safe.sha256(bytes) !== receipt.sha256) return;
  } catch {
    return;
  }
  fs.writeFileSync(destination, bytes, { flag: 'wx' });
  return receipt.count;
}

function saveRecipeCache(root: string, file: string, inputs: string, count: number, deps?: CacheDeps) {
  const directory = safe.resolveSafe(root, RECIPE_CACHE, true);
  fs.mkdirSync(directory, { recursive: true });
  const suffix = `${randomUUID()}.tmp`;
  const database = safe.resolveSafe(root, `${RECIPE_CACHE}/${RECIPE_DATABASE}`, true), receipt = safe.resolveSafe(root, `${RECIPE_CACHE}/recipes.json`, true);
  const depsFile = safe.resolveSafe(root, `${RECIPE_CACHE}/${RECIPE_DEPS}`, true);
  const dataTemp = `${database}.${suffix}`, receiptTemp = `${receipt}.${suffix}`, depsTemp = `${depsFile}.${suffix}`;
  try {
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(dataTemp, bytes, { flag: 'wx' });
    if (deps) fs.writeFileSync(depsTemp, JSON.stringify(deps), { flag: 'wx' });
    fs.writeFileSync(receiptTemp, JSON.stringify({ inputs, sha256: safe.sha256(bytes), count } satisfies CacheReceipt), { flag: 'wx' });
    fs.renameSync(dataTemp, database);
    if (deps) fs.renameSync(depsTemp, depsFile);
    // Until this rename succeeds, the old receipt cannot validate new bytes.
    fs.renameSync(receiptTemp, receipt);
  } finally {
    for (const temporary of [dataTemp, receiptTemp, depsTemp]) fs.rmSync(temporary, { force: true });
  }
}

export async function stageRemoteSceneRecipes(root: string, gateway: string, rows: Row[], _local: boolean, logger: (message: string) => void) {
  const destination = path.join(gateway, RECIPE_DATABASE);
  const { compiler, files, digest } = loadCompiler();
  if (compilerDigest(files) !== digest) throw Error('场景配方编译器已变化，请重新运行桌面构建');
  const encoded = Buffer.from(JSON.stringify(rows));
  const inputs = createHash('sha256').update(digest).update(encoded).digest('hex');
  const cached = restoreRecipeCache(root, destination, inputs);
  if (cached !== undefined) {
    logger('[stage] 复用远程场景配方缓存');
    return cached;
  }
  const deps = computeRecipeDeps(rows, digest);
  const prevCache = loadValidatedRecipeCache(root, deps.compiler, deps.loras);
  if (prevCache) {
    const prevItems = prevCache.deps.items;
    const changedKeys = Object.keys(deps.items).filter(k => prevItems[k] !== deps.items[k]);
    const removedKeys = Object.keys(prevItems).filter(k => !(k in deps.items));
    const total = Math.max(1, Object.keys(deps.items).length);
    if (changedKeys.length <= Math.max(40, Math.floor(total * 0.15))) {
      logger(`[stage] 增量更新远程场景配方（变更 ${changedKeys.length} / 删除 ${removedKeys.length}）`);
      fs.writeFileSync(destination, prevCache.bytes, { flag: 'wx' });
      const only = new Set(changedKeys);
      const compiled = changedKeys.length ? [...compiler.compileRecipes(rows, 0, 1, only)] : [];
      if (compilerDigest(files) !== digest) throw Error('编译期间场景配方编译器已变化');
      const count = applyRecipeDelta(destination, removedKeys, changedKeys, compiled);
      try {
        saveRecipeCache(root, destination, inputs, count, deps);
      } catch (error) {
        logger(`[stage] 远程场景配方缓存未写入：${error instanceof Error ? error.message : String(error)}`);
      }
      return count;
    }
  }
  const lanes = Math.min(12, availableParallelism(), Math.max(1, Math.ceil(rows.length / 128)));
  logger(`[stage] 编译远程场景配方（${lanes} 线程）`);
  const recipes = lanes === 1 ? compiler.compileRecipes(rows) : await parallelRecipes(encoded, lanes, digest);
  if (compilerDigest(files) !== digest) throw Error('编译期间场景配方编译器已变化');
  const count = compiler.writeRecipes(destination, recipes);
  try {
    saveRecipeCache(root, destination, inputs, count, deps);
  } catch (error) {
    logger(`[stage] 远程场景配方缓存未写入：${error instanceof Error ? error.message : String(error)}`);
  }
  return count;
}
