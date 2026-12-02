import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { randomUUID } from 'node:crypto';

export interface TagDictionaryPolicy {
  duplicates?: Record<string, { canonical: string; members: string[]; meaning?: string }>;
  aliasOverrides?: Record<string, { target: string; shadowed: string[] }>;
}

export interface TagEntry {
  id: string;
  cat: string;
  en: string;
  cn: string;
  weight?: number;
  aliases?: string[];
  desc?: string;
  related?: string[];
  status?: 'active' | 'retired';
  [key: string]: unknown;
}

interface TagManifestEntry {
  file: string;
  category: string;
  label?: string;
  count?: number;
}

export interface TagManifest {
  version?: number;
  description?: string;
  files: TagManifestEntry[];
  dictionary?: TagDictionaryPolicy;
}

interface TagShardFile {
  version: number;
  category: string;
  label?: string;
  tags: TagEntry[];
}

import fs from 'fs';
import path from 'path';
import zlib from 'node:zlib';
import { resolveContentRoot } from './content-contract-root.ts';

const root = resolveContentRoot();
const dataDir = path.join(root, 'data');
const shardsDir = path.join(dataDir, 'tags');
const manifestPath = path.join(shardsDir, 'manifest.json');
const aggregatePath = path.join(dataDir, 'tags.json');
const dictionaryPath = path.join(dataDir, 'tags-dictionary.json');

export interface TagDictionaryOutput {
  version: number;
  meanings: Record<string, string>;
  aliases: Record<string, string>;
}

function checkTagPath(tagRoot: string, file: string, allowMissing = false): void {
  const relative = path.relative(tagRoot, file);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Tag path escapes root: ${file}`);
  const parts = relative.split(path.sep);
  let current = tagRoot;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    let stat: import('node:fs').Stats;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`Tag path contains a symbolic link: ${current}`);
    if (index < parts.length - 1 && !stat.isDirectory()) throw new Error(`Tag path parent is not a directory: ${current}`);
    if (index === parts.length - 1 && !stat.isFile()) throw new Error(`Tag path is not a regular file: ${current}`);
  }
}

function writeTagFiles(tagRoot: string, files: Array<{ path: string; content: string | null }>): void {
  const paths = files.map(file => process.platform === 'win32' ? path.resolve(file.path).toLowerCase() : path.resolve(file.path));
  if (new Set(paths).size !== paths.length) throw new Error('Duplicate tag output path');
  const states = files.map(file => {
    checkTagPath(tagRoot, file.path, true);
    return { ...file, before: fs.existsSync(file.path) ? fs.readFileSync(file.path) : null,
      temporary: `${file.path}.${randomUUID()}.tmp` };
  });
  const completed: typeof states = [];
  try {
    for (const file of states) if (file.content !== null) fs.writeFileSync(file.temporary, file.content, { encoding: 'utf8', flag: 'wx' });
    for (const file of states) {
      checkTagPath(tagRoot, file.path, true);
      if (file.content !== null) fs.renameSync(file.temporary, file.path);
      else if (file.before !== null) fs.unlinkSync(file.path);
      else continue;
      completed.push(file);
    }
  } catch (error) {
    const failures: unknown[] = [error];
    for (const file of completed.reverse()) {
      try {
        checkTagPath(tagRoot, file.path, true);
        if (file.before === null) fs.unlinkSync(file.path);
        else {
          fs.writeFileSync(file.temporary, file.before, { flag: 'wx' });
          fs.renameSync(file.temporary, file.path);
        }
      } catch (rollback) { failures.push(rollback); }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Tag publication failed; rollback is incomplete');
    throw error;
  } finally {
    for (const file of states) {
      try { fs.unlinkSync(file.temporary); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Tag staging cleanup failed', file.temporary);
      }
    }
  }
}

const tagKey = (value: string): string => value.trim().toLowerCase().replace(/[\s\-/]+/g, '_');
function assertTagText(value: unknown, context: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${context} must be a non-empty string`);
}
function safeTagKey(value: string): string {
  const key = tagKey(value);
  if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`Reserved tag key: ${key}`);
  return key;
}
function assertTagRecord(value: unknown, context: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${context} must be an object`);
}
function sameMembers(actual: string[], expected: unknown): boolean {
  if (!Array.isArray(expected) || expected.length !== actual.length) return false;
  const members = new Set(expected);
  if (members.size !== expected.length) return false;
  for (const member of actual) {
    if (!members.delete(member)) return false;
  }
  return true;
}

function validateTagManifest(value: unknown): asserts value is TagManifest {
  const manifest = value as TagManifest | null;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error('Tag manifest must have version 1 and a non-empty files array');
  }
  const files = new Set<string>();
  const categories = new Set<string>();
  for (const entry of manifest.files) {
    assertTagRecord(entry, 'Tag manifest entry');
    assertTagText(entry.file, 'Tag shard file');
    assertTagText(entry.category, 'Tag shard category');
    const file = entry.file.toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]*\.json$/i.test(entry.file) || file === 'manifest.json'
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\.json$/i.test(file)) throw new Error(`Unsafe tag shard filename: ${entry.file}`);
    if (files.has(file)) throw new Error(`Duplicate tag shard file: ${entry.file}`);
    if (categories.has(entry.category.toLowerCase())) throw new Error(`Duplicate tag category: ${entry.category}`);
    if (entry.category !== entry.category.trim()) throw new Error(`Untrimmed tag category: ${entry.category}`);
    if (!Number.isInteger(entry.count) || Number(entry.count) < 0) throw new Error(`Invalid tag count: ${entry.file}`);
    if (entry.label !== undefined) assertTagText(entry.label, `${entry.file} label`);
    files.add(file);
    categories.add(entry.category.toLowerCase());
  }
  if (manifest.dictionary !== undefined) {
    assertTagRecord(manifest.dictionary, 'Tag dictionary policy');
    for (const field of ['duplicates', 'aliasOverrides'] as const) {
      if (manifest.dictionary[field] !== undefined) assertTagRecord(manifest.dictionary[field], `Tag dictionary ${field}`);
    }
  }
}

function buildValidatedTagDictionary(value: unknown, policy: TagDictionaryPolicy = {}): TagDictionaryOutput {
  if (!Array.isArray(value)) throw new Error('Tags must be an array');
  assertTagRecord(policy, 'Tag dictionary policy');
  const tags = value as TagEntry[];
  const byId = new Map<string, TagEntry>();
  const groups = new Map<string, TagEntry[]>();
  for (const tag of tags) {
    assertTagRecord(tag, 'Tag entry');
    for (const field of ['id', 'cat', 'en', 'cn'] as const) assertTagText(tag[field], `Tag ${tag.id || '?'} ${field}`);
    if (tag.id !== tag.id.trim() || tag.cat !== tag.cat.trim()) throw new Error(`Untrimmed tag ID/category: ${tag.id}`);
    if (byId.has(tag.id)) throw new Error(`Duplicate tag ID: ${tag.id}`);
    if (tag.weight !== undefined && (typeof tag.weight !== 'number' || !Number.isFinite(tag.weight) || tag.weight < 0)) throw new Error(`Invalid tag weight: ${tag.id}`);
    if (tag.desc !== undefined && typeof tag.desc !== 'string') throw new Error(`Invalid tag description: ${tag.id}`);
    if (tag.status !== undefined && !['active', 'retired'].includes(tag.status)) throw new Error(`Invalid tag status: ${tag.id}`);
    for (const field of ['aliases', 'related'] as const) {
      if (tag[field] === undefined) continue;
      if (!Array.isArray(tag[field])) throw new Error(`Tag ${tag.id} ${field} must be an array`);
      for (const item of tag[field]!) assertTagText(item, `Tag ${tag.id} ${field}`);
    }
    byId.set(tag.id, tag);
    if (tag.status === 'retired') continue;
    const key = safeTagKey(tag.en);
    const group = groups.get(key) ?? [];
    group.push(tag);
    groups.set(key, group);
  }
  const meanings = new Map<string, string>();
  const canonical = new Map<string, TagEntry>();
  const usedDuplicates = new Set<string>();
  for (const [key, group] of groups) {
    let chosen = group[0];
    if (group.length > 1) {
      const decision = policy.duplicates?.[key];
      if (!decision || !sameMembers(group.map(tag => tag.id), decision.members)) throw new Error(`Unresolved duplicate tag: ${key} (${group.map(tag => tag.id).join(', ')})`);
      const selected = group.find(tag => tag.id === decision.canonical);
      if (!selected) throw new Error(`Invalid canonical tag: ${key}`);
      chosen = selected;
      if (decision.meaning !== undefined) assertTagText(decision.meaning, `Canonical meaning ${key}`);
      usedDuplicates.add(key);
    }
    canonical.set(key, chosen);
    meanings.set(key, policy.duplicates?.[key]?.meaning ?? chosen.cn);
  }
  for (const key of Object.keys(policy.duplicates ?? {})) if (!usedDuplicates.has(key)) throw new Error(`Stale duplicate tag decision: ${key}`);
  const aliases = new Map<string, string>();
  const aliasOwners = new Map<string, string>();
  const usedOverrides = new Set<string>();
  for (const tag of tags) {
    if (tag.status === 'retired') continue;
    for (const related of tag.related ?? []) if (!byId.has(related)) throw new Error(`Tag ${tag.id} references unknown related ID: ${related}`);
    const owner = tagKey(tag.en);
    for (const alias of tag.aliases ?? []) {
      const key = safeTagKey(alias);
      if (key === owner) continue;
      if (aliasOwners.has(key) && aliasOwners.get(key) !== owner) throw new Error(`Ambiguous tag alias: ${alias}`);
      const shadowed = groups.get(key);
      if (shadowed && key !== owner) {
        const decision = policy.aliasOverrides?.[key];
        if (!decision || !sameMembers(shadowed.map(item => item.id), decision.shadowed)
          || byId.get(decision.target)?.en !== tag.en) throw new Error(`Alias shadows a canonical tag without a decision: ${alias}`);
        usedOverrides.add(key);
      }
      aliasOwners.set(key, owner);
      aliases.set(key, canonical.get(owner)!.en);
    }
  }
  for (const key of Object.keys(policy.aliasOverrides ?? {})) if (!usedOverrides.has(key)) throw new Error(`Stale alias override: ${key}`);
  return { version: 1, meanings: Object.fromEntries(meanings), aliases: Object.fromEntries(aliases) };
}

function buildTagDictionary(tags: TagEntry[], policy: TagDictionaryPolicy = {}): TagDictionaryOutput {
  return buildValidatedTagDictionary(tags, policy);
}

const CATEGORY_LABELS: Record<string, string> = {
  Character: '角色',
  Clothing: '服装',
  Action: '动作',
  Emotion: '情绪',
  Appearance: '外观',
  Body: '身体',
  Scene: '场景',
  Lighting: '光照',
  Camera: '镜头',
  Style: '画风',
  Mature: '成人',
};

function categorySlug(category: string): string {
  const cat = String(category || 'other').trim();
  const slug = cat.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'other';
}

function readJson<T = any>(source: string): T {
  return JSON.parse(fs.readFileSync(source, 'utf8'));
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

function readManifest(): TagManifest {
  checkTagPath(root, manifestPath);
  const manifest = readJson<TagManifest>(manifestPath);
  validateTagManifest(manifest);
  return manifest;
}

export function loadTagShards(): { manifest: TagManifest; sources: Array<{ entry: TagManifestEntry; source: string; tags: TagEntry[] }>; tags: TagEntry[] } {
  const catalog = require('./catalog-snapshot.ts') as typeof import('./catalog-snapshot.ts');
  const records = catalog.read(root);
  if (records) {
    const view = catalog.views(records);
    const tags: TagEntry[] = view.documents.tags;
    const groups = new Map<string, TagEntry[]>();
    for (const tag of tags) { if (!groups.has(tag.cat)) groups.set(tag.cat, []); groups.get(tag.cat)!.push(tag); }
    const sources = [...groups].map(([category, tags]) => ({ entry: { file: categorySlug(category) + '.json', category, count: tags.length }, source: path.join(shardsDir, categorySlug(category) + '.json'), tags }));
    const manifest: TagManifest = { version: 1, files: sources.map(s => s.entry), dictionary: view.documents['tag-dictionary-policy'] };
    buildTagDictionary(tags, manifest.dictionary);
    return { manifest, sources, tags };
  }
  const manifest = readManifest();
  const sources = manifest.files.map((entry) => {
    const source = path.join(shardsDir, entry.file);
    checkTagPath(root, source);
    const data = readJson<TagShardFile>(source);
    if (!data || data.version !== 1 || data.category !== entry.category || !Array.isArray(data.tags)
      || data.tags.length !== entry.count || data.tags.some(tag => !tag || tag.cat !== entry.category)) {
      throw new Error(`${entry.file} version/category/count does not match the manifest`);
    }
    return { entry, source, tags: data.tags };
  });
  const tags = sources.flatMap((item) => item.tags);
  buildTagDictionary(tags, manifest.dictionary);
  return { manifest, sources, tags };
}

/** 聚合各分类分片 -> data/tags.json 与 data/tags-dictionary.json */
export function writeTagAggregate(): number {
  const { tags, manifest } = loadTagShards();
  const dict = buildTagDictionary(tags, manifest.dictionary);
  const products = [{ path: aggregatePath, content: jsonText(tags) }, { path: dictionaryPath, content: jsonText(dict) }];
  // A direct tags:build must never leave old compressed bytes eligible for serving.
  writeTagFiles(root, [...products, ...products.flatMap(file => ['.gz', '.br'].map(suffix => ({ path: file.path + suffix, content: null })))]);
  return tags.length;
}

/** 检查 data/tags.json 与 dictionary 聚合结果是否与分片一致 */
export function aggregateIsCurrent(): boolean {
  if (!fs.existsSync(aggregatePath) || !fs.existsSync(manifestPath) || !fs.existsSync(dictionaryPath)) return false;
  try {
    const { tags, manifest } = loadTagShards();
    checkTagPath(root, aggregatePath);
    checkTagPath(root, dictionaryPath);
    // Existing precompressed responses must describe the same product as JSON.
    for (const product of [aggregatePath, dictionaryPath]) {
      const raw = fs.readFileSync(product);
      for (const suffix of ['.gz', '.br']) {
        const compressed = product + suffix;
        if (!fs.existsSync(compressed)) continue;
        checkTagPath(root, compressed);
        const bytes = fs.readFileSync(compressed);
        const decoded = suffix === '.gz' ? zlib.gunzipSync(bytes) : zlib.brotliDecompressSync(bytes);
        if (!decoded.equals(raw)) return false;
      }
    }
    const current = readJson<TagEntry[]>(aggregatePath);
    if (!Array.isArray(current) || current.length !== tags.length) return false;
    const currentDict = readJson<TagDictionaryOutput>(dictionaryPath);
    const expectedDict = buildTagDictionary(tags, manifest.dictionary);
    if (!currentDict || currentDict.version !== expectedDict.version) return false;
    return jsonText(current) === jsonText(tags) && jsonText(currentDict) === jsonText(expectedDict);
  } catch {
    return false;
  }
}

/** 从已有的 data/tags.json 拆分为各分类分片文件（按 Category 分组） */
export function writeTagShards(): number {
  (require('./catalog-snapshot.ts') as typeof import('./catalog-snapshot.ts')).assertLegacyWrite(root);
  checkTagPath(root, aggregatePath);
  const tags = readJson<TagEntry[]>(aggregatePath);
  const previous = fs.existsSync(manifestPath) ? readManifest() : null;
  buildTagDictionary(tags, previous?.dictionary);
  const groups = new Map<string, TagEntry[]>();
  for (const tag of tags) {
    const items = groups.get(tag.cat) ?? [];
    items.push(tag);
    groups.set(tag.cat, items);
  }
  const manifest: TagManifest = previous
    ? { ...previous, files: previous.files.filter(entry => groups.has(entry.category)).map(entry => ({ ...entry })) }
    : { version: 1, description: '词条分片清单。按分类顺序合并为 data/tags.json。', files: [] };
  for (const [category, items] of groups) {
    let entry = manifest.files.find(item => item.category === category);
    if (!entry) {
      entry = { file: `${categorySlug(category)}.json`, category, label: CATEGORY_LABELS[category] || category };
      manifest.files.push(entry);
    }
    entry.count = items.length;
  }
  validateTagManifest(manifest);
  const files: Array<{ path: string; content: string | null }> = manifest.files.map(entry => ({
    path: path.join(shardsDir, entry.file),
    content: jsonText({ version: 1, category: entry.category, label: entry.label || entry.category, tags: groups.get(entry.category) }),
  }));
  for (const entry of previous?.files ?? []) {
    if (!groups.has(entry.category)) files.push({ path: path.join(shardsDir, entry.file), content: null });
  }
  files.push({ path: manifestPath, content: jsonText(manifest) });
  for (const file of files) checkTagPath(root, file.path, true);
  fs.mkdirSync(shardsDir, { recursive: true });
  writeTagFiles(root, files);
  return tags.length;
}

export {
  aggregatePath,
  dictionaryPath,
  manifestPath,
  shardsDir,
  categorySlug,
  CATEGORY_LABELS,
  jsonText,
  readJson,
};
