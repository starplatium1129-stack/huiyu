import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { compilePromptRecipe } from '../../src/utils/promptRecipe.ts';
import { parsePopularCharacter, parseSceneBlueprint, defaultOutfit } from '../../src/utils/popularContent.ts';
import { parsePromptScenes, parsePromptLoras } from '../../src/utils/promptCatalog.ts';
import { parsePresetCatalog } from '../../src/utils/modelProfileDefaults.ts';
import { resolveModelProfile, parseScenePromptLoras } from '../../src/utils/promptPolicy.ts';
import * as models from './generation/anima-model-catalog.ts';
import { createPromptTagDictionary, type PromptTagSource } from '../../src/utils/promptTagDictionary.ts';
import { tokenize } from '../../src/utils/promptPrimitives.ts';
import { tagKey } from '../../src/utils/animaPromptOrder.ts';

const require = createRequire(import.meta.url);
const { endfieldAnimaBinding } = require('../../src/utils/loraCatalog.ts') as {
  endfieldAnimaBinding: (characterId: string | null | undefined, family?: string, modelId?: string) => { loraId: string; loraStrength: number } | null;
};

export type Data = Record<string, unknown>;
export type Kind = 'blueprint' | 'scene';
interface ContentRecord<T = Data> { kind: Kind | 'character' | 'outfit' | 'document'; id: string; revision: number; data: T }
export interface Context { record: ContentRecord; authoring: Data; dependencies: ContentRecord<Data | unknown[]>[] }
export const referenceId = 'hoolheyak_arknights_river_postcards';
export const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item: unknown) =>
  object(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item) ?? 'undefined').digest('hex');
const runFile = promisify(execFile);

export function record<T = Data>(value: unknown): ContentRecord<T> {
  if (!object(value) || !['blueprint', 'scene', 'character', 'outfit', 'document'].includes(String(value.kind))
    || typeof value.id !== 'string' || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1
    || !(object(value.data) || value.kind === 'document' && Array.isArray(value.data)))
    throw new Error('内容记录缺少有效身份、修订或数据');
  return value as unknown as ContentRecord<T>;
}

export class RepairCatalog {
  private initialized?: Promise<void>;
  private executable?: string;
  private authoringCache = new Map<string, Promise<Data>>();
  invalidate() { this.authoringCache.clear(); }
  readonly root: string;
  readonly runtime: string;
  readonly signal: AbortSignal;
  constructor(root: string, runtime: string, signal: AbortSignal) {
    this.root = root;
    this.runtime = runtime;
    this.signal = signal;
    if (!fs.existsSync(path.join(runtime, 'content/catalog.sqlite'))) throw new Error('权威内容库不存在，停止；不会从快照新建');
  }
  async call(action: string, args: string[] = []): Promise<Data> {
    this.signal.throwIfAborted();
    this.initialized ??= (async () => {
      await runFile(process.execPath, [path.join(this.root, 'scripts/maintenance/run-rust-runtime.ts'),
        'catalog', 'stats', '--root', this.root, '--runtime-root', this.runtime],
      { cwd: this.root, windowsHide: true, encoding: 'utf8', signal: this.signal, timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
      const binary = path.join(this.root, 'runtime-rs/target/debug', process.platform === 'win32' ? 'huiyu-runtime.exe' : 'huiyu-runtime');
      if (!fs.existsSync(binary)) throw new Error('原生内容工具构建后未找到可执行文件');
      this.executable = binary;
    })();
    await this.initialized;
    const { stdout } = await runFile(this.executable!, [
      'catalog', action, '--root', this.root, '--runtime-root', this.runtime, ...args],
    { cwd: this.root, windowsHide: true, encoding: 'utf8', signal: this.signal, timeout: 180000, maxBuffer: 32 * 1024 * 1024 });
    const value: unknown = JSON.parse(stdout);
    if (!object(value) || value.ok !== true) throw new Error(`内容库 ${action} 失败`);
    return value;
  }
  async read<T = Data>(kind: string, id: string) { return record<T>((await this.call('record', ['--kind', kind, '--id', id])).record); }
  async context(kind: Kind, id: string, refresh = false): Promise<Context> {
    const item = await this.read(kind, id);
    if (kind === 'scene') {
      const authoring = await this.call('authoring', ['--kind', 'scene', '--id', id]);
      if (hash(record(authoring.record)) !== hash(item)) throw new Error('场景在读取上下文时发生变化');
      return { record: item, authoring, dependencies: [await this.read<unknown[]>('document', 'loras')] };
    }
    const character = item.data.characterId;
    if (typeof character !== 'string' || !character) throw new Error('蓝图缺少角色绑定');
    let request = !refresh ? this.authoringCache.get(character) : undefined;
    if (!request) {
      request = this.call('authoring', ['--character', character]);
      this.authoringCache.set(character, request);
    }
    const authoring = await request;
    if (!Array.isArray(authoring.outfits)) throw new Error('角色上下文缺少服装');
    return structuredClone({ record: item, authoring, dependencies: [record(authoring.referenceCharacter), ...authoring.outfits.map(record)] });
  }
  async select(kind: Kind, character?: string): Promise<string[]> {
    const ids: string[] = [];
    for (let page = 1; ; page++) {
      const result = await this.call('query', ['--kind', kind, '--page', String(page), '--page-size', '100',
        ...(character ? ['--character', character] : [])]);
      if (!Array.isArray(result.items) || !Number.isSafeInteger(result.total)) throw new Error('内容查询结果无效');
      for (const item of result.items) {
        if (!object(item) || typeof item.id !== 'string') throw new Error('内容索引缺少 ID');
        ids.push(item.id);
      }
      if (ids.length >= Number(result.total)) return ids;
      if (!result.items.length) throw new Error('内容索引分页提前结束');
    }
  }
}

export function protectedReason(ctx: Context): string | undefined {
  if (ctx.record.id === referenceId) return '用户确认的优质参考场景';
  if (ctx.authoring.pinned === true) return '定稿场景';
  if (ctx.record.data.generatedRecipe !== undefined) return '已保存成片配方，需在工作台核对原参数';
  if (ctx.record.kind === 'scene' && !['nene', 'natsume', 'none'].includes(String(ctx.record.data.char)))
    return '场景角色需要单独核对，不自动选择人物';
}

export function compile(ctx: Context, data: Data, root: string, modelId: string) {
  const catalog = parsePresetCatalog(JSON.parse(fs.readFileSync(path.join(root, 'data/presets.json'), 'utf8')));
  const profile = resolveModelProfile(catalog.modelProfiles, modelId, 'anima');
  const model = models.MODELS[modelId];
  if (!profile || profile.model_id !== modelId || !model || model.family !== 'anima') throw new Error(`不支持的 Anima 模型 ${modelId}`);
  let result: ReturnType<typeof compilePromptRecipe>;
  let binding: Data = {};
  if (ctx.record.kind === 'blueprint') {
    const source = ctx.dependencies.find(item => item.kind === 'character');
    if (!source || !object(source.data) || !object(source.data.popular)) throw new Error('缺少角色绘制身份');
    const character = parsePopularCharacter({ ...source.data.popular, id: source.id,
      outfits: ctx.dependencies.filter(item => item.kind === 'outfit').map(item => object(item.data) ? item.data.outfit : null) });
    const blueprint = parseSceneBlueprint(data);
    if (!character || !blueprint) throw new Error('蓝图或人物无法编译');
    const outfit = blueprint.outfitId ? character.outfits.find(item => item.id === blueprint.outfitId) : defaultOutfit(character);
    if (!outfit) throw new Error('绑定服装不存在，停止；不会自动替换');
    result = compilePromptRecipe({ kind: 'popular', character, outfit, blueprint, engine: 'anima', profile });
    binding = endfieldAnimaBinding(character.id, 'anima', modelId) || {};
  } else {
    const scene = parsePromptScenes([data])[0];
    const character = String(scene.char);
    const choices = Object.entries(models.LORAS).filter(([, item]) => item.character === character && item.compatibleModels.includes(modelId));
    if (character !== 'none' && choices.length !== 1) throw new Error('人物 LoRA 与底模的绑定不唯一或不兼容');
    const loraId = choices[0]?.[0];
    const metadata = ctx.dependencies.find(item => item.id === 'loras')?.data;
    const loras = parsePromptLoras(metadata);
    result = compilePromptRecipe({ kind: 'studio', character, scene, engine: 'anima', profile,
      activeLoras: loraId ? { [character]: loraId } : {}, loraMeta: loras });
    if (loraId) binding = { character, loraId,
      loraStrength: parseScenePromptLoras(scene)[0]?.weight ?? 0.85 };
  }
  if (!result.prompt.trim()) throw new Error('编译后的正向提示词为空');
  const requested = String(data.recommendedSize || profile.size || '832x1216').replace('×', 'x');
  const selected = models.closestSceneSize(model.sizes, requested);
  const [width, height] = selected.split('x').map(Number);
  return { prompt: result.prompt, negative: result.negative, selections: result.selections,
    tagText: result.prompt.split('\n')[0],
    protectedTags: [...result.plan.quality, ...result.plan.rating, ...result.plan.characterTokens,
      ...result.plan.copyrightTokens, ...result.plan.artists, ...result.plan.exactControls,
      ...result.plan.preserveTokens, ...(profile.exact_tokens || []), ...(profile.negative_prefix || '').split(',')],
    payload: { modelId, prompt: result.prompt, negative: result.negative, width, height,
      steps: model.steps, cfg: model.cfg, sampler: model.sampler, scheduler: model.scheduler,
      teaCache: true, teaCacheThresh: model.teaCacheThresh ?? 0.10, ...binding }, requestedSize: requested };
}

export function changedIds(root: string, kind: Kind): string[] {
  // Read current records for identity; never infer an ID from a hashed filename.
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const tracked = execFileSync('git', ['diff', 'HEAD', '--name-only', '-z', '--', `data/catalog/${kind}`], { cwd: root, windowsHide: true });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', `data/catalog/${kind}`], { cwd: root, windowsHide: true });
  return [...new Set(Buffer.concat([tracked, untracked]).toString('utf8').split('\0').filter(Boolean).map(file => {
    if (!fs.existsSync(path.join(root, file))) return '';
    const value = record(JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')));
    return value.kind === kind ? value.id : '';
  }).filter(Boolean))];
}

export interface Issue { field: string; evidence: string; reason: string }

interface Proof { canonicalTag: string; url: string; checkedAt: string; postCount: number; category: string }
interface TagFinding { token: string; status: 'verified' | 'alias' | 'unverified' | 'control'; proof?: Proof }
const key = (value: string) => tagKey(value).replace(/ /g, '_');
function proof(value: unknown): value is Proof {
  if (!object(value) || typeof value.canonicalTag !== 'string' || !value.canonicalTag.trim()
    || typeof value.url !== 'string' || typeof value.checkedAt !== 'string' || !Number.isFinite(Date.parse(value.checkedAt))
    || typeof value.category !== 'string' || typeof value.postCount !== 'number' || value.postCount < 1) return false;
  try { const url = new URL(value.url); return url.protocol === 'https:' && ['gelbooru.com', 'danbooru.donmai.us'].includes(url.hostname); }
  catch { return false; }
}

const replacements: Record<string, { tags: string[]; retained?: RegExp }> = {
  blushing: { tags: ['blush'] },
  looking_at_the_viewer: { tags: ['looking at viewer'] },
  looking_towards_viewer: { tags: ['looking at viewer'] },
  sweet_smile: { tags: ['smile'], retained: /sweet|affection|loving|tender|cheerful/i },
  knit_sweater: { tags: ['sweater'] },
  wooden_spoon: { tags: ['spoon'], retained: /wooden/i },
  steaming_pot: { tags: ['cooking pot', 'steam'] },
  warm_indoor_lighting: { tags: ['warm lighting', 'indoors'] },
};

/** Local source evidence is the fast path. Network enrichment is optional and batched. */
export class RepairTags {
  private proofs = new Map<string, Proof>();
  private dictionary: ReturnType<typeof createPromptTagDictionary>;
  private offline = new Set<string>();
  private checked = new Set<string>();
  private pending = new Map<string, Promise<void>>();
  private enrichment = Promise.resolve();
  readonly signal: AbortSignal;
  readonly saveRaw: (label: string, value: unknown) => void;
  readonly online: boolean;
  constructor(tags: unknown, signal: AbortSignal, saveRaw: (label: string, value: unknown) => void,
    online = false, cache?: unknown) {
    this.signal = signal;
    this.saveRaw = saveRaw;
    this.online = online;
    if (!Array.isArray(tags) || !tags.every(object)) throw new Error('权威词条库无效');
    const verified: PromptTagSource[] = [];
    for (const tag of tags) {
      if (tag.status === 'retired' || typeof tag.en !== 'string' || !proof(tag.verification)
        || key(tag.en) !== key(tag.verification.canonicalTag)) continue;
      this.proofs.set(key(tag.en), tag.verification);
      verified.push(tag as unknown as PromptTagSource);
    }
    if (Array.isArray(cache)) for (const item of cache) if (proof(item)) this.proofs.set(key(item.canonicalTag), item);
    this.dictionary = createPromptTagDictionary(verified);
  }
  snapshot() { return [...this.proofs.values()]; }
  has(tag: string) { return this.proofs.has(key(tag)); }
  vocabulary(tokens: string[]) {
    const words = new Set(tokens.flatMap(token => key(token).split('_')));
    return [...this.proofs.values()].filter(item => key(item.canonicalTag).split('_').some(word => words.has(word)))
      .slice(0, 100).map(item => item.canonicalTag);
  }
  private finding(token: string, controls: ReadonlySet<string>): TagFinding {
    const name = key(token);
    if (controls.has(name) || /^(?:BREAK|<lora:[^>]+>|score_\d+)$/i.test(token.trim())) return { token, status: 'control' };
    const canonical = this.dictionary.lookup(name)?.canonicalTag || name;
    const found = this.proofs.get(key(canonical));
    return !found ? { token, status: 'unverified' }
      : { token, status: name === key(found.canonicalTag) ? 'verified' : 'alias', proof: found };
  }
  private async batch(names: string[], site: 'g' | 'd') {
    if (this.offline.has(site) || !names.length) return;
    const url = site === 'g' ? new URL('https://gelbooru.com/index.php') : new URL('https://danbooru.donmai.us/tags.json');
    if (site === 'g') {
      for (const [name, value] of Object.entries({ page: 'dapi', s: 'tag', q: 'index', json: '1', names: names.join(' '), limit: '100' }))
        url.searchParams.set(name, value);
      if (process.env.GELBOORU_API_KEY && process.env.GELBOORU_USER_ID) {
        url.searchParams.set('api_key', process.env.GELBOORU_API_KEY); url.searchParams.set('user_id', process.env.GELBOORU_USER_ID);
      }
    } else { url.searchParams.set('search[name]', names.join(',')); url.searchParams.set('limit', '100'); }
    try {
      const response = await fetch(url, { redirect: 'error', headers: { Accept: 'application/json', 'User-Agent': 'Huiyu-Scene-Maintenance/2.0' },
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(2500)]) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const chunks: Uint8Array[] = []; let size = 0;
      for await (const part of response.body || []) {
        size += part.length;
        if (size > 2 * 1024 * 1024) throw new Error('来源响应过大');
        chunks.push(part);
      }
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const items = site === 'g' && object(raw) ? raw.tag ?? [] : raw;
      if (!Array.isArray(items) || !items.every(object)) throw new Error('来源响应格式无效');
      this.saveRaw('tag-source', { site, result: raw });
      for (const item of items) {
        if (typeof item.name !== 'string' || !names.includes(item.name) || item.is_deprecated === true) continue;
        const count = Number(site === 'g' ? item.count : item.post_count);
        if (!Number.isSafeInteger(count) || count < 1) continue;
        this.proofs.set(item.name, { canonicalTag: item.name, postCount: count, checkedAt: new Date().toISOString(),
          category: String(site === 'g' ? item.type : item.category), url: site === 'g'
            ? `https://gelbooru.com/index.php?page=post&s=list&tags=${encodeURIComponent(item.name)}`
            : `https://danbooru.donmai.us/posts?tags=${encodeURIComponent(item.name)}` });
      }
    } catch (error) {
      this.signal.throwIfAborted(); this.offline.add(site);
      console.error(`[来源补充] ${site === 'g' ? 'G' : 'D'}站不可用，继续使用本地来源词库：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async scan(kind: Kind, data: Data, compiled: { tagText: string; negative: string; protectedTags: string[] }) {
    const controls = new Set(compiled.protectedTags.map(key));
    const fields = kind === 'blueprint' ? ['promptTokens', 'nsfwTokens', 'negativeTokens'] : ['prompt', 'negative'];
    const tokens = [...new Set([...fields.flatMap(field => Array.isArray(data[field]) ? data[field] as string[] : tokenize(String(data[field] || ''))),
      ...tokenize(compiled.tagText.replace(/\bBREAK\b/g, ',')), ...tokenize(compiled.negative)])];
    if (this.online) {
      const all = [...new Set(tokens.filter(token => this.finding(token, controls).status === 'unverified').map(key))];
      const names = all.filter(name => !this.checked.has(name));
      if (names.length) {
        names.forEach(name => this.checked.add(name));
        const request = this.enrichment.then(async () => {
          for (let offset = 0; offset < names.length; offset += 100) {
            const chunk = names.slice(offset, offset + 100);
            await this.batch(chunk, 'g');
            await this.batch(chunk.filter(name => !this.proofs.has(name)), 'd');
          }
        });
        this.enrichment = request;
        names.forEach(name => this.pending.set(name, request));
      }
      await Promise.all([...new Set(all.map(name => this.pending.get(name)).filter(item => item !== undefined))]);
    }
    const findings = tokens.map(token => this.finding(token, controls));
    const bad = findings.filter(item => item.status === 'unverified'), aliases = findings.filter(item => item.status === 'alias');
    return { findings, bad, aliases, ok: !bad.length && !aliases.length };
  }
  normalize(kind: Kind, source: Data, protectedTags: string[]) {
    const controls = new Set(protectedTags.map(key)), patch: Data = {}, issues: Issue[] = [];
    const fields = kind === 'blueprint' ? ['promptTokens', 'nsfwTokens', 'negativeTokens'] : ['prompt', 'negative'];
    const description = String(source.animaCaption || source.promptProse || '');
    for (const field of fields) {
      if (source[field] === undefined) continue;
      const original = Array.isArray(source[field]) ? source[field] as string[] : tokenize(String(source[field]));
      const next: string[] = [];
      for (const token of original) {
        const finding = this.finding(token, controls), rule = replacements[key(token)];
        let targets: string[] | undefined;
        if (finding.status === 'alias') targets = [finding.proof!.canonicalTag];
        else if (finding.status === 'unverified' && rule && rule.tags.every(tag => this.proofs.has(key(tag)))) {
          // Keep authored prose intact; only simplify when its nuance is already expressed there.
          if (rule.retained && !rule.retained.test(description)
            || (rule.retained || rule.tags.length > 1) && ['negativeTokens', 'negative'].includes(field)) { next.push(token); continue; }
          targets = rule.tags;
        }
        if (!targets) { next.push(token); continue; }
        const weight = /^\((.*):\s*([+-]?(?:\d*\.)?\d+)\)$/.exec(token.trim());
        const updated = targets.map(tag => {
          const canonical = tag.replace(/_/g, ' ');
          return weight ? `(${canonical}:${weight[2]})` : canonical;
        });
        next.push(...updated);
        issues.push({ field, evidence: token, reason: `按已有 D/G 来源词条改为 ${updated.join(', ')}` });
      }
      if (hash(original) !== hash(next)) patch[field] = Array.isArray(source[field]) ? next : next.join(', ');
    }
    return { patch, issues };
  }
}
