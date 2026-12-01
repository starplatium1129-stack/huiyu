import type { AdultEligibility, CharacterDirectoryEntry, PopularOutfit, PopularCharacter } from '../types/character'
export type { AdultEligibility, PopularOutfit, PopularCharacter } from '../types/character'

// 热门角色无 LoRA 创作模式 —— 数据解析、资格门控与结构化输入构建。
// 纯 TS 无 DOM：数据经 sceneStore 单例加载后传入，本模块只做派生与门控。
// 命名遵循 src/utils/ 既有风格（promptPolicy / sceneInference）。

import type { SceneBlueprint } from '../types/sceneBlueprint'
export type { SceneBlueprint } from '../types/sceneBlueprint'

import {
  isRecord,
  negativeStringList,
  parseCompositionIntent,
  requiredString,
  requiredStringList,
  stringList,
  stringValue,
} from './popularParseGuards.ts'
import { parseGeneratedRecipe } from './generatedSceneDraft.ts'

export type DrawSubject =
  | { kind: 'studio' }
  | { kind: 'popular'; characterId: string; outfitId: string; blueprintId: string | null; outfitExplicit?: boolean }

// ── 严格解析 ───────────────────────────────────────────────────────────────
// 解析守卫已收敛至 ./popularParseGuards.ts（2026-09-05 单体拆分）。

function parseAdultEligibility(value: unknown): AdultEligibility {
  if (value === 'adult' || value === 'unknown' || value === 'underage') return value
  throw new Error('popular data: adultEligibility must be one of adult/unknown/underage')
}

function parseOutfit(value: unknown): PopularOutfit | null {
  if (!isRecord(value)) return null
  const id = requiredString(value, 'id')
  const tokens = stringList(value.tokens)
  if (!tokens.length) throw new Error(`popular data: outfit ${id} requires tokens`)
  return {
    id,
    name: requiredString(value, 'name'),
    prose: requiredString(value, 'prose'),
    tokens,
    default: value.default === true,
    identityTokensOverride: value.identityTokensOverride === undefined ? undefined : requiredStringList(value, 'identityTokensOverride'),
    identityProseOverride: stringValue(value.identityProseOverride),
  }
}

export function characterDirectoryEntry(value: Record<string, unknown>): CharacterDirectoryEntry {
  return {
    id: requiredString(value, 'id'),
    displayName: requiredString(value, 'displayName'),
    originalName: requiredString(value, 'originalName'),
    franchise: requiredString(value, 'franchise'),
    portraitPending: value.portraitPending === true,
    aliases: stringList(value.aliases),
    characterTokens: stringList(value.characterTokens),
  }
}

export function parsePopularCharacter(value: unknown): PopularCharacter | null {
  if (!isRecord(value)) return null
  const id = requiredString(value, 'id')
  const identityTokens = requiredStringList(value, 'identityTokens')
  const exactTokens = stringList(value.exactTokens)
  const exactPrefixes = stringList(value.exactPrefixes)
  const outfits = (Array.isArray(value.outfits) ? value.outfits : [])
    .map(parseOutfit)
    .filter((outfit): outfit is PopularOutfit => outfit !== null)
  if (!outfits.length) throw new Error(`popular data: ${id} requires at least one outfit`)
  const adultEligibility = parseAdultEligibility(value.adultEligibility)
  // Character DNA 锁（可选策展层）：must/flexible/avoid 三分类，缺省为空契约。
  const dnaRaw = isRecord(value.dnaLock) ? value.dnaLock : null
  const dnaLock = dnaRaw
    ? { must: stringList(dnaRaw.must), flexible: stringList(dnaRaw.flexible), avoid: stringList(dnaRaw.avoid) }
    : undefined
  return {
    ...characterDirectoryEntry(value),
    identityProse: requiredString(value, 'identityProse'),
    identityTokens,
    copyrightTokens: stringList(value.copyrightTokens),
    exactTokens,
    exactPrefixes,
    recommendedEngine: requiredString(value, 'recommendedEngine'),
    supportedEngines: stringList(value.supportedEngines),
    adultEligibility,
    outfits,
    curatedArtistStyles: stringList(value.curatedArtistStyles),
    dnaLock,
  }
}

/**
 * 逐条解析并隔离坏数据：单条字段缺失/非法只跳过该条并告警，不再让整份
 * 角色/蓝图解析整体抛错（2026-08-16 审计：fail-hard 会因一条录入错误
 * 丢掉全部数据）。重复 id 等跨条目完整性检查仍由调用方保留（真数据 bug 必须报错）。
 */
function parsePopularList<T>(source: unknown[], parseOne: (item: unknown) => T | null, label: string): T[] {
  const list: T[] = []
  for (const item of source) {
    try {
      const parsed = parseOne(item)
      if (parsed !== null) list.push(parsed)
    } catch (error) {
      console.warn(`[popular-data] 跳过无效${label}条目：`, error instanceof Error ? error.message : String(error))
    }
  }
  return list
}

function finalizePopularCharacters(list: PopularCharacter[]): PopularCharacter[] {
  const seen = new Set<string>()
  for (const character of list) {
    if (seen.has(character.id)) throw new Error(`popular data: duplicated character id ${character.id}`)
    seen.add(character.id)
    const outfitIds = new Set<string>()
    for (const outfit of character.outfits) {
      if (outfitIds.has(outfit.id)) throw new Error(`popular data: ${character.id} has duplicated outfit id ${outfit.id}`)
      outfitIds.add(outfit.id)
    }
  }
  return list
}

export function parsePopularCharacters(value: unknown): PopularCharacter[] {
  const source = isRecord(value) && Array.isArray(value.characters)
    ? value.characters
    : Array.isArray(value) ? value : []
  return finalizePopularCharacters(parsePopularList(source, parsePopularCharacter, '角色'))
}

async function yieldToMainThread(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (scheduler && typeof scheduler.yield === 'function') {
    await scheduler.yield()
    return
  }
  await new Promise<void>(resolve => setTimeout(resolve, 0))
}

/** 分片解析热门角色目录，每 ~50ms 主动让出主线程以防冷切换卡顿。 */
export async function parsePopularCharactersAsync(value: unknown): Promise<PopularCharacter[]> {
  const source = isRecord(value) && Array.isArray(value.characters)
    ? value.characters
    : Array.isArray(value) ? value : []
  const list: PopularCharacter[] = []
  let deadline = performance.now() + 50
  for (let i = 0; i < source.length; i++) {
    try {
      const parsed = parsePopularCharacter(source[i])
      if (parsed !== null) list.push(parsed)
    } catch (error) {
      console.warn('[popular-data] 跳过无效角色条目：', error instanceof Error ? error.message : String(error))
    }
    if ((i & 31) === 31 && performance.now() >= deadline) {
      await yieldToMainThread()
      deadline = performance.now() + 50
    }
  }
  return finalizePopularCharacters(list)
}

function sameStringList(raw: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(raw) || raw.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) {
    if (raw[i] !== expected[i]) return false
  }
  return true
}

export function parseSceneBlueprint(value: unknown): SceneBlueprint | null {
  if (!isRecord(value)) return null
  const id = requiredString(value, 'id')
  const generatedRecipe = value.generatedRecipe === undefined ? undefined : parseGeneratedRecipe(value.generatedRecipe)
  const descriptive = (key: string) => generatedRecipe ? stringValue(value[key]) ?? '' : requiredString(value, key)
  if (generatedRecipe) {
    const prose = generatedRecipe.engine === 'krea2' ? generatedRecipe.prompt : ''
    const tokens = generatedRecipe.engine === 'krea2' ? [] : [generatedRecipe.prompt]
    const negative = generatedRecipe.negative ? [generatedRecipe.negative] : []
    if (value.promptProse !== prose || !sameStringList(value.promptTokens, tokens)
      || !sameStringList(value.negativeTokens, negative)) throw new Error('生成场景提示词与保存配方不一致')
  }
  return {
    id,
    title: requiredString(value, 'title'),
    category: requiredString(value, 'category'),
    description: requiredString(value, 'description'),
    characterId: stringValue(value.characterId) || undefined,
    location: descriptive('location'),
    action: descriptive('action'),
    timeOfDay: descriptive('timeOfDay'),
    lighting: descriptive('lighting'),
    camera: descriptive('camera'),
    mood: descriptive('mood'),
    sceneTags: stringList(value.sceneTags),
    promptProse: generatedRecipe ? value.promptProse as string : requiredString(value, 'promptProse'),
    animaCaption: stringValue(value.animaCaption),
    promptTokens: generatedRecipe ? [...value.promptTokens as string[]] : requiredStringList(value, 'promptTokens'),
    negativeTokens: generatedRecipe ? [...value.negativeTokens as string[]] : negativeStringList(value.negativeTokens),
    recommendedSize: requiredString(value, 'recommendedSize'),
    adult: value.adult === true,
    compositionIntent: parseCompositionIntent(value.compositionIntent),
    allowRepeatedSubject: value.allowRepeatedSubject === true,
    identityTokensOverride: value.identityTokensOverride === undefined ? undefined : requiredStringList(value, 'identityTokensOverride'),
    identityProseOverride: stringValue(value.identityProseOverride),
    characterTokens: stringList(value.characterTokens),
    kreaStyleHint: stringValue(value.kreaStyleHint),
    animaStyleHint: stringValue(value.animaStyleHint),
    adultArtistHint: stringValue(value.adultArtistHint),
    sampleRating: stringValue(value.sampleRating),
    // 2026-08-16 审计：nsfwTokens 与 negativeTokens 同属「标签清单」字段，此前用
    // stringList（字符串→[] 静默丢词），与 negativeStringList 不一致；统一走
    // negativeStringList，历史「逗号串」形态不再丢词。
    nsfwTokens: negativeStringList(value.nsfwTokens),
    nsfwProse: stringValue(value.nsfwProse),
    outfitId: stringValue(value.outfitId),
    // 2026-08-23 场景库二次优化：验收覆盖标注（iconic/daily/special_nsfw）。
    coverageTags: stringList(value.coverageTags),
    ...(generatedRecipe ? { generatedRecipe } : {}),
  }
}

function finalizeSceneBlueprints(list: SceneBlueprint[]): SceneBlueprint[] {
  const seen = new Set<string>()
  for (const blueprint of list) {
    if (seen.has(blueprint.id)) throw new Error(`blueprints: duplicated blueprint id ${blueprint.id}`)
    seen.add(blueprint.id)
  }
  return list
}

export function parseSceneBlueprints(value: unknown): SceneBlueprint[] {
  const source = isRecord(value) && Array.isArray(value.blueprints)
    ? value.blueprints
    : Array.isArray(value) ? value : []
  return finalizeSceneBlueprints(parsePopularList(source, parseSceneBlueprint, '场景蓝图'))
}

/** 分片解析场景蓝图全量文件，每 ~50ms 主动让出主线程以防远程回退或全量载入掉帧。 */
export async function parseSceneBlueprintsAsync(value: unknown): Promise<SceneBlueprint[]> {
  const source = isRecord(value) && Array.isArray(value.blueprints)
    ? value.blueprints
    : Array.isArray(value) ? value : []
  const list: SceneBlueprint[] = []
  let deadline = performance.now() + 50
  for (let i = 0; i < source.length; i++) {
    try {
      const parsed = parseSceneBlueprint(source[i])
      if (parsed !== null) list.push(parsed)
    } catch (error) {
      console.warn('[popular-data] 跳过无效场景蓝图条目：', error instanceof Error ? error.message : String(error))
    }
    if ((i & 31) === 31 && performance.now() >= deadline) {
      await yieldToMainThread()
      deadline = performance.now() + 50
    }
  }
  return finalizeSceneBlueprints(list)
}

// ── 查询 ──────────────────────────────────────────────────────────────────

const characterIndexCache = new WeakMap<readonly PopularCharacter[], Map<string, PopularCharacter>>()
const blueprintIndexCache = new WeakMap<readonly SceneBlueprint[], Map<string, SceneBlueprint>>()

export function findCharacter(characters: PopularCharacter[], id: string): PopularCharacter | null {
  if (characters.length < 16) return characters.find(character => character.id === id) ?? null
  let index = characterIndexCache.get(characters)
  if (!index || index.size !== characters.length) {
    index = new Map(characters.map(character => [character.id, character]))
    characterIndexCache.set(characters, index)
  }
  return index.get(id) ?? null
}

export function findOutfit(character: PopularCharacter, outfitId: string): PopularOutfit | null {
  return character.outfits.find(outfit => outfit.id === outfitId) ?? null
}

export function defaultOutfit(character: PopularCharacter): PopularOutfit {
  return character.outfits.find(outfit => outfit.default) ?? character.outfits[0]
}

export function findBlueprint(blueprints: SceneBlueprint[], id: string): SceneBlueprint | null {
  if (blueprints.length < 16) return blueprints.find(blueprint => blueprint.id === id) ?? null
  let index = blueprintIndexCache.get(blueprints)
  if (!index || index.size !== blueprints.length) {
    index = new Map(blueprints.map(blueprint => [blueprint.id, blueprint]))
    blueprintIndexCache.set(blueprints, index)
  }
  return index.get(id) ?? null
}

export function eligibleBlueprints(
  blueprints: SceneBlueprint[],
  character: PopularCharacter | null,
  opts: { category?: string } = {},
): SceneBlueprint[] {
  return blueprints.filter(blueprint =>
    (character == null || blueprint.characterId === character.id)
    && (!opts.category || opts.category === 'all' || blueprint.category === opts.category),
  )
}

export function blueprintCategories(blueprints: SceneBlueprint[]): string[] {
  return [...new Set(blueprints.map(blueprint => blueprint.category))].sort((a, b) => a.localeCompare(b, 'zh'))
}
