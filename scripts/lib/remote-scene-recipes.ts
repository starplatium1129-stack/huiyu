import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import * as snapshots from './catalog-snapshot.ts';
import * as anima from './generation/anima-model-catalog.ts';
import adapters from '../../tools/inference/adapter-models.json' with { type: 'json' };
import { compilePromptRecipe, type PromptRecipe } from '../../src/utils/promptRecipe.ts';
import { parsePopularCharacter, parseSceneBlueprint, defaultOutfit, findOutfit } from '../../src/utils/popularContent.ts';
import { parsePromptScenes, parsePromptLoras } from '../../src/utils/promptCatalog.ts';
import { parsePresetCatalog } from '../../src/utils/modelProfileDefaults.ts';
import { parseScenePromptLoras, resolveModelProfile } from '../../src/utils/promptPolicy.ts';
import { sceneRecommendedSize } from '../../src/utils/sceneInference.ts';
import { MOSS_NEGATIVE, renderMossDrawingPrompt } from '../../src/utils/mossPrompt.ts';
import { MOSS_DEFAULT_ACCELERATION, MOSS_DEFAULT_FLEX_WINDOW } from '../../src/config/directImageModels.ts';
import { OUTFIT_BUNDLES } from '../../src/composables/scene/useDirectorCatalog.ts';
import presets from '../../data/presets.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const { endfieldAnimaBinding } = require('../../src/utils/loraCatalog.ts') as {
  endfieldAnimaBinding: (characterId: string | null | undefined, family?: string, modelId?: string) => { character: string; loraId: string; loraStrength: number } | null;
};

export type Row = NonNullable<ReturnType<typeof snapshots.read>>[number];
export type CompiledRecipe = { order: number; kind: string; id: string; outfit?: string; data: Uint8Array };
const ANIMA = 'anima-miaomiao-v1.6';
const MOSS = adapters.models['moss-miaomiao-base-v1.1-sdcpp'];

const WARDROBE = OUTFIT_BUNDLES.map(outfit => ({ ...outfit, key: `studio/${outfit.id}` }));
const WARDROBE_BY_KEY = new Map(WARDROBE.map(outfit => [outfit.key, outfit]));
type Binding = { character: string; loraId: string; loraStrength: number };

function utf8StringPatch(base: string, next: string): [number, number, string] | null {
  const a = Buffer.from(base, 'utf8');
  const b = Buffer.from(next, 'utf8');
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  // Align prefix back to a UTF-8 character boundary.
  while (prefix > 0 && (a[prefix] & 0xc0) === 0x80) prefix--;
  let suffix = 0;
  const maxSuffix = limit - prefix;
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  // Align suffix boundary back to a UTF-8 character boundary.
  while (suffix > 0 && (a[a.length - suffix] & 0xc0) === 0x80) suffix--;
  const middle = b.subarray(prefix, b.length - suffix).toString('utf8');
  return [prefix, a.length - suffix, middle];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function diffRecipe(base: unknown, next: unknown): unknown {
  if (typeof base === 'string' && typeof next === 'string') {
    const patch = utf8StringPatch(base, next);
    if (patch) {
      const encoded = { $s: patch };
      if (JSON.stringify(encoded).length < JSON.stringify(next).length) return encoded;
    }
    return next;
  }
  if (isPlainObject(base) && isPlainObject(next)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(next)) {
      if (!(key in base)) out[key] = next[key];
      else if (JSON.stringify(base[key]) !== JSON.stringify(next[key])) out[key] = diffRecipe(base[key], next[key]);
    }
    for (const key of Object.keys(base)) {
      if (!(key in next)) out[key] = null;
    }
    return out;
  }
  return next;
}

// Store uncompressed JSON (v4) and structural+UTF-8-range diffs for outfit overrides so
// NSIS SOLID LZMA compresses across all scenes/outfits instead of 40k isolated deflate streams.
export function* compileRecipes(rows: Row[], lane = 0, lanes = 1, only?: ReadonlySet<string>): Generator<CompiledRecipe> {
  const profile = resolveModelProfile(parsePresetCatalog(presets).modelProfiles, ANIMA, 'anima');
  if (!profile || profile.model_id !== ANIMA) throw Error('远程场景缺少 MiaoMiao 1.6 编译配置');
  const loras = rows.find(row => row.kind === 'document' && row.id === 'loras');
  if (!loras) throw Error('远程场景缺少 LoRA 目录');
  const loraMeta = parsePromptLoras(loras.data);
  const characters = new Map(rows.filter(row => row.kind === 'character').map(row => [row.id, row]));
  const outfits = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.kind !== 'outfit') continue;
    const group = outfits.get(row.data.characterId) ?? [];
    group.push(row);
    outfits.set(row.data.characterId, group);
  }
  const popular = new Map([...outfits].map(([id, wardrobe]) => [id, parsePopularCharacter({
    ...characters.get(id)?.data.popular, id, outfits: wardrobe.map(item => item.data.outfit),
  })]));
  const model = anima.MODELS[ANIMA];
  function bytes(recipe: PromptRecipe, desired: string, sources: string[][], binding: Binding | null = null) {
    const size = desired.replace('×', 'x');
    const [width, height] = anima.closestSceneSize(model.sizes, size).split('x').map(Number);
    const [mossWidth, mossHeight] = anima.closestSceneSize(MOSS.sizes, size).split('x').map(Number);
    const renderAnima = (input: PromptRecipe) => {
      const { prompt, negative } = compilePromptRecipe(input);
      return { prompt, negative, width, height, steps: model.steps, cfg: model.cfg, sampler: model.sampler, scheduler: model.scheduler };
    };
    const primary = renderAnima(recipe);
    const withLora = binding ? {
      ...renderAnima(recipe.kind === 'studio' ? { ...recipe, activeLoras: { [recipe.character]: binding.loraId }, loraMeta } : recipe), ...binding,
    } : null;
    const moss = compilePromptRecipe({ ...recipe, engine: 'moss', profile: null });
    const { prompt, negative } = renderMossDrawingPrompt(moss.plan, '', MOSS_NEGATIVE, { width: mossWidth, height: mossHeight });
    if (!primary.prompt.trim() || !prompt.trim()) throw Error(`远程场景编译结果为空 ${JSON.stringify(sources)}`);
    return Buffer.from(JSON.stringify({ sources, anima: primary, animaWithLora: withLora,
      animaLoraSource: binding && recipe.kind === 'studio' ? ['document', 'loras'] : null,
      moss: { prompt, negative, width: mossWidth, height: mossHeight, steps: MOSS.steps, cfg: MOSS.cfg,
        mossSampler: 'euler', mossAcceleration: MOSS_DEFAULT_ACCELERATION, mossSpectrumFlexWindow: MOSS_DEFAULT_FLEX_WINDOW },
    }));
  }
  function studioBinding(character: string, weight = 0.85): Binding | null {
    const lora = Object.entries(anima.LORAS).find(([, value]) => value.character === character && value.compatibleModels.includes(ANIMA));
    if (!lora) return null;
    const [loraId, spec] = lora;
    return { character, loraId, loraStrength: Math.max(spec.minStrength, Math.min(spec.maxStrength, weight)) };
  }
  const defaultSize = profile.size || '832x1216';
  let order = -1;
  function selected(targetKey?: string) {
    if (only && targetKey && !only.has(targetKey)) return false;
    return ++order % lanes === lane;
  }
  function record(kind: string, id: string, raw: Buffer, outfit?: string, baseRaw?: Buffer): CompiledRecipe {
    if (outfit !== undefined && baseRaw !== undefined) {
      const patch = diffRecipe(JSON.parse(baseRaw.toString('utf8')), JSON.parse(raw.toString('utf8')));
      return { order, kind, id, outfit, data: Buffer.from(JSON.stringify(patch), 'utf8') };
    }
    return { order, kind, id, outfit, data: raw };
  }
  for (const outfit of WARDROBE) {
    if (!selected(`outfit:${outfit.key}`)) continue;
    const recipe: PromptRecipe = { kind: 'studio', character: outfit.character, scene: null, engine: 'anima', profile,
      outfitOverride: { tokens: outfit.tags, replaced: null },
    };
    yield record('outfit', outfit.key, bytes(recipe, defaultSize, [['character', outfit.character]], studioBinding(outfit.character)));
  }
  for (const [id, wardrobe] of outfits) {
    const character = popular.get(id);
    if (!character) throw Error(`服装缺少角色 ${id}`);
    const binding = endfieldAnimaBinding(id, 'anima', ANIMA);
    for (const row of wardrobe) {
      if (!selected(`outfit:${row.id}`)) continue;
      const outfit = findOutfit(character, row.data.outfit.id);
      if (!outfit) throw Error(`无法编译远程服装 ${row.id}`);
      const recipe: PromptRecipe = { kind: 'popular', character, outfit, blueprint: null, outfitExplicit: true, engine: 'anima', profile };
      yield record('outfit', row.id, bytes(recipe, defaultSize, [['character', id], ['outfit', row.id]], binding));
    }
  }
  for (const row of rows) {
    if ((row.kind !== 'scene' && row.kind !== 'blueprint') || !selected(`${row.kind}:${row.id}`)) continue;
    if (row.kind === 'scene') {
      const [scene] = parsePromptScenes([row.data]);
      if (!scene || !['nene', 'natsume', 'triad', 'none'].includes(scene.char || '')) throw Error(`无法编译远程场景 ${row.id}`);
      const character = scene.char || 'none';
      const recipe: PromptRecipe = { kind: 'studio', character, scene, engine: 'anima', profile };
      const desired = sceneRecommendedSize(scene);
      const binding = studioBinding(character, parseScenePromptLoras(scene)[0]?.weight ?? undefined);
      const sources = [['scene', row.id]];
      const base = bytes(recipe, desired, sources, binding);
      yield record(row.kind, row.id, base);
      for (const outfit of WARDROBE.filter(outfit => outfit.character === character)) {
        const replacement = bytes({ ...recipe, outfitOverride: { tokens: outfit.tags, replaced: null } }, desired, sources, binding);
        yield record(row.kind, row.id, replacement, outfit.key, base);
      }
    } else {
      const blueprint = parseSceneBlueprint(row.data);
      const character = blueprint && popular.get(blueprint.characterId || '');
      const original = character && blueprint && (blueprint.outfitId ? findOutfit(character, blueprint.outfitId) : defaultOutfit(character));
      const wardrobe = character && outfits.get(character.id);
      const originalRecord = original && wardrobe?.find(item => item.data.outfit?.id === original.id);
      if (!blueprint || !character || !original || !originalRecord || !wardrobe) throw Error(`远程蓝图缺少有效的人物或服装绑定 ${row.id}`);
      const recipe: PromptRecipe = { kind: 'popular', character, outfit: original, blueprint, engine: 'anima', profile };
      const desired = blueprint.recommendedSize || defaultSize;
      const binding = endfieldAnimaBinding(character.id, 'anima', ANIMA);
      const sources = [['blueprint', row.id], ['character', character.id], ['outfit', originalRecord.id]];
      const base = bytes(recipe, desired, sources, binding);
      yield record(row.kind, row.id, base);
      for (const target of wardrobe) {
        const outfit = findOutfit(character, target.data.outfit.id)!;
        const input = outfit.id === original.id && blueprint.adult
          ? { ...recipe, outfitOverride: outfit.tokens, outfitOverrideProse: outfit.prose }
          : { ...recipe, outfit, outfitExplicit: true };
        const replacementSources = target.id === originalRecord.id ? sources : [...sources, ['outfit', target.id]];
        const replacement = bytes(input, desired, replacementSources, binding);
        yield record(row.kind, row.id, replacement, target.id, base);
      }
    }
  }
}

export function writeRecipes(file: string, records: Iterable<CompiledRecipe>) {
  const db = new DatabaseSync(file);
  let written = 0;
  try {
    db.exec(`PRAGMA page_size = 16384;
      PRAGMA user_version = 4;
      CREATE TABLE recipes (kind TEXT NOT NULL, id TEXT NOT NULL, recipe BLOB NOT NULL,
        PRIMARY KEY (kind, id)) WITHOUT ROWID, STRICT;
      CREATE TABLE outfit_overrides (kind TEXT NOT NULL, scene TEXT NOT NULL, outfit TEXT NOT NULL, recipe BLOB NOT NULL,
        PRIMARY KEY (kind, scene, outfit)) WITHOUT ROWID, STRICT;
      CREATE TABLE studio_wardrobe (id TEXT NOT NULL PRIMARY KEY, character TEXT NOT NULL,
        title TEXT NOT NULL, terms TEXT NOT NULL, tags TEXT NOT NULL) STRICT;
      BEGIN;`);
    const insert = db.prepare('INSERT INTO recipes (kind, id, recipe) VALUES (?, ?, ?)');
    const alternate = db.prepare('INSERT INTO outfit_overrides (kind, scene, outfit, recipe) VALUES (?, ?, ?, ?)');
    const insertOutfit = db.prepare('INSERT INTO studio_wardrobe (id, character, title, terms, tags) VALUES (?, ?, ?, ?, ?)');
    for (const { kind, id, outfit, data } of records) {
      if (outfit !== undefined) alternate.run(kind, id, outfit, data);
      else {
        const studioOutfit = kind === 'outfit' ? WARDROBE_BY_KEY.get(id) : undefined;
        if (studioOutfit) {
          insertOutfit.run(id, studioOutfit.character, studioOutfit.label,
            [studioOutfit.label, studioOutfit.id, ...studioOutfit.tags].join(' ').toLowerCase(), JSON.stringify(studioOutfit.tags));
        }
        insert.run(kind, id, data);
        if (kind !== 'outfit') written++;
      }
    }
    if (!written) throw Error(`未生成远程场景配方 ${file}`);
    db.exec('COMMIT;');
  } finally {
    db.close();
  }
  return written;
}
