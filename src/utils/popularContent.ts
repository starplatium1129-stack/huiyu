import {
  isRecord, negativeStringList, parseCompositionIntent, requiredString,
  requiredStringList, stringList, stringValue,
} from './dataRecords.ts'
import { kreaStyleSnapshot } from './kreaStyleSelection.ts'
import type { SceneDraft, SceneRating } from '@/types/api'
import type { BlueprintCompositionIntent, SceneBlueprint } from '@/types/scene'
import type { GeneratedRecipe, HistorySnapshot } from '@/types/prompt'
import { parseOutfitOverride } from './wardrobeContent.ts'
import { normalizeDirectorSources } from './promptPrimitives.ts'
import type { AdultEligibility, CharacterDirectoryEntry, PopularOutfit, PopularCharacter } from '../types/character'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

interface GeneratedSceneSource {
  recipe: HistorySnapshot
  scene?: SceneDraft
  blueprint?: SceneBlueprint
}
interface GeneratedSceneDetails {
  id: string
  title: string
  story: string
  rating: SceneRating
  category?: string
  compositionIntent?: BlueprintCompositionIntent
}

const textKeys = ['character', 'characterId', 'outfitId', 'blueprintId', 'subject', 'scene', 'sceneTitle',
  'story', 'visualDescription', 'shot', 'lighting', 'composition', 'colorMood', 'lora', 'loraId',
  'checkpoint', 'model', 'profile', 'provider', 'sampler', 'scheduler', 'size', 'kreaStyleRecipeId', 'hiresUpscaler'] as const
const numberKeys = ['seed', 'steps', 'cfg', 'loraStrength', 'width', 'height', 'hiresScale', 'hiresSteps', 'hiresCfg', 'hiresDenoise'] as const
const booleanKeys = ['noLora', 'hiresFix', 'faceDetailer', 'outfitExplicit'] as const
const listKeys = ['emotion', 'manual_tags', 'artistStyleIds'] as const
function parameters(value: Record<string, unknown>): HistorySnapshot {
  const output: Record<string, unknown> = {}
  for (const key of textKeys) if (typeof value[key] === 'string' || value[key] === null) output[key] = value[key]
  for (const key of numberKeys) {
    const raw = value[key]
    if (typeof raw === 'number' && Number.isFinite(raw)) output[key] = raw
    else if ((key === 'steps' || key === 'cfg') && typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw))) output[key] = raw
  }
  for (const key of booleanKeys) if (typeof value[key] === 'boolean') output[key] = value[key]
  for (const key of listKeys) if (Array.isArray(value[key]) && value[key].every(item => typeof item === 'string')) output[key] = [...value[key]]
  if ('styleLoraId' in value || 'styleLoras' in value) Object.assign(output, kreaStyleSnapshot(value))
  if (value.outfitOverride !== undefined) output.outfitOverride = parseOutfitOverride(value.outfitOverride)
  if (value.directorSources !== undefined) output.directorSources = normalizeDirectorSources(value.directorSources)
  if (Array.isArray(value.loras) && value.loras.every(item => isRecord(item) && typeof item.id === 'string'
    && typeof item.strength === 'number' && Number.isFinite(item.strength))) {
    output.loras = value.loras.map(item => ({ id: item.id, strength: item.strength }))
  }
  return output as HistorySnapshot
}

/** Reject malformed saved provenance and discard unrelated fields at the data boundary. */
export function parseGeneratedRecipe(value: unknown): GeneratedRecipe {
  if (!isRecord(value) || value.version !== 1 || !['sd', 'anima', 'krea2'].includes(String(value.engine))
    || typeof value.prompt !== 'string' || !value.prompt.trim() || typeof value.negative !== 'string'
    || !isRecord(value.parameters) || (value.engine === 'krea2' && value.negative !== '')) {
    throw new Error(tUtilsDrawing('popularRecipeIncomplete'))
  }
  return { version: 1, engine: value.engine as GeneratedRecipe['engine'], prompt: value.prompt,
    negative: value.negative, parameters: parameters(value.parameters) }
}

export function buildGeneratedSceneDraft(source: GeneratedSceneSource, details: GeneratedSceneDetails):
  { kind: 'scene'; draft: SceneDraft } | { kind: 'blueprint'; draft: SceneBlueprint } {
  if (!details.id.trim() || !details.title.trim() || !details.story.trim()
    || !['All', 'R15', 'R18'].includes(details.rating)) throw new Error(tUtilsDrawing('popularDetailsRequired'))
  const input = source.recipe
  const recipe = parseGeneratedRecipe({ version: 1, engine: input.engine, prompt: input.prompt,
    negative: input.negative, parameters: input })
  const category = details.category?.trim() || tUtilsDrawing('popularMyScenesCategory')
  const size = typeof input.size === 'string' ? input.size.replace('×', 'x') : ''
  const recommendedSize = /^\d{3,4}x\d{3,4}$/.test(size) ? size : ''
  if (!recommendedSize || recommendedSize.split('x').some(part => Number(part) < 512 || Number(part) > 4096 || Number(part) % 8 !== 0)) {
    throw new Error(tUtilsDrawing('popularInvalidSize'))
  }
  if (input.subject === 'popular') {
    if (!input.characterId || !input.outfitId) throw new Error(tUtilsDrawing('popularMissingCharOutfit'))
    const base = source.blueprint
    const draft: SceneBlueprint = {
      id: details.id, title: details.title.trim(), category, description: details.story.trim(),
      characterId: input.characterId, outfitId: input.outfitId,
      location: base?.location || '', action: base?.action || '', timeOfDay: base?.timeOfDay || '',
      lighting: input.lighting || '', camera: input.shot || '', mood: (input.emotion || []).join(', '),
      sceneTags: [...(base?.sceneTags || [])],
      // A rendered request is not a tag inventory. Keep it intact; never split weighted commas.
      promptTokens: recipe.engine === 'krea2' ? [] : [recipe.prompt],
      promptProse: recipe.engine === 'krea2' ? recipe.prompt : '',
      negativeTokens: recipe.negative ? [recipe.negative] : [],
      recommendedSize: recommendedSize || base?.recommendedSize || '832x1216',
      adult: details.rating === 'R18', sampleRating: details.rating,
      compositionIntent: details.compositionIntent || base?.compositionIntent || 'single',
      generatedRecipe: recipe,
    }
    return { kind: 'blueprint', draft }
  }
  if (input.subject !== undefined && input.subject !== 'studio') throw new Error(tUtilsDrawing('popularInvalidSubject'))
  const char = input.characterId || input.character
  if (char !== 'nene' && char !== 'natsume' && char !== 'triad') throw new Error(tUtilsDrawing('popularMissingStudioChar'))
  const base = source.scene
  const draft: SceneDraft = {
    id: details.id, title: details.title.trim(), category, char,
    character: char === 'triad' ? ['nene', 'natsume'] : [char],
    lora: input.lora || input.loraId || '', emotion: (input.emotion || []).join(', '),
    season: typeof base?.season === 'string' ? base.season : '', time: '', timeOfDay: 'all_day',
    rating: details.rating, mature: details.rating === 'R18',
    location: base?.location || '', weather: base?.weather || '', camera: input.shot || '', lighting: input.lighting || '',
    tags: [...(base?.tags || [])], usage: [], story: details.story.trim(), storyJa: '',
    prompt: recipe.prompt, negative: recipe.negative, generatedRecipe: recipe,
    ...(recommendedSize ? { recommendedSize: recommendedSize.replace('x', '×') } : {}),
  }
  return { kind: 'scene', draft }
}

export type { AdultEligibility, PopularOutfit, PopularCharacter } from '../types/character'

// 热门角色无 LoRA 创作模式 —— 数据解析、资格门控与结构化输入构建。
// 纯 TS 无 DOM：数据经 sceneStore 单例加载后传入，本模块只做派生与门控。

export type { SceneBlueprint, BlueprintMossObject, NormalizedBox } from '../types/scene'

export type DrawSubject =
  | { kind: 'studio' }
  | { kind: 'popular'; characterId: string; outfitId: string; blueprintId: string | null; outfitExplicit?: boolean }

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
function catalogRows(value: unknown, key: 'characters' | 'blueprints'): unknown[] {
  const rows = isRecord(value) ? value[key] : undefined
  return Array.isArray(rows) ? rows : Array.isArray(value) ? value : []
}

function appendParsed<T>(list: T[], item: unknown, parse: (item: unknown) => T | null, label: string) {
  try {
    const parsed = parse(item)
    if (parsed !== null) list.push(parsed)
  } catch (error) {
    console.warn(`[popular-data] 跳过无效${label}条目：`, error instanceof Error ? error.message : String(error))
  }
}

function parsePopularList<T>(rows: unknown[], parse: (item: unknown) => T | null, label: string): T[] {
  const list: T[] = []
  for (const item of rows) appendParsed(list, item, parse, label)
  return list
}

async function parsePopularListAsync<T>(rows: unknown[], parse: (item: unknown) => T | null, label: string): Promise<T[]> {
  const list: T[] = []
  let deadline = performance.now() + 50
  for (let i = 0; i < rows.length; i++) {
    appendParsed(list, rows[i], parse, label)
    if ((i & 31) === 31 && performance.now() >= deadline) {
      await yieldToMainThread()
      deadline = performance.now() + 50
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
  return finalizePopularCharacters(parsePopularList(catalogRows(value, 'characters'), parsePopularCharacter, tUtilsDrawing('popularCharactersLabel')))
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
  return finalizePopularCharacters(await parsePopularListAsync(catalogRows(value, 'characters'), parsePopularCharacter, tUtilsDrawing('popularCharactersLabel')))
}

function sameStringList(raw: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(raw) || raw.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) {
    if (raw[i] !== expected[i]) return false
  }
  return true
}

function parseNormalizedBox(value: unknown): import('../types/scene').NormalizedBox | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined
  if (!value.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)) return undefined
  const [y1, x1, y2, x2] = value as [number, number, number, number]
  return y1 < y2 && x1 < x2 ? [y1, x1, y2, x2] : undefined
}

function parseBlueprintMossObjects(value: unknown): import('../types/scene').BlueprintMossObject[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined
  const items: import('../types/scene').BlueprintMossObject[] = []
  for (const entry of value.slice(0, 8)) {
    if (!isRecord(entry)) continue
    const caption = stringValue(entry.caption)
    const bbox = parseNormalizedBox(entry.bbox)
    if (caption && bbox) items.push({ caption, bbox })
  }
  return items.length ? items : undefined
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
      || !sameStringList(value.negativeTokens, negative)) throw new Error(tUtilsDrawing('popularPromptMismatch'))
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
    ...(parseNormalizedBox(value.mossCharacterBox) ? { mossCharacterBox: parseNormalizedBox(value.mossCharacterBox) } : {}),
    ...(parseBlueprintMossObjects(value.mossObjects) ? { mossObjects: parseBlueprintMossObjects(value.mossObjects) } : {}),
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
  return finalizeSceneBlueprints(parsePopularList(catalogRows(value, 'blueprints'), parseSceneBlueprint, tUtilsDrawing('popularBlueprintsLabel')))
}

/** 分片解析场景蓝图全量文件，每 ~50ms 主动让出主线程以防远程回退或全量载入掉帧。 */
export async function parseSceneBlueprintsAsync(value: unknown): Promise<SceneBlueprint[]> {
  return finalizeSceneBlueprints(await parsePopularListAsync(catalogRows(value, 'blueprints'), parseSceneBlueprint, tUtilsDrawing('popularBlueprintsLabel')))
}

// ── 查询 ──────────────────────────────────────────────────────────────────

const characterIndexCache = new WeakMap<readonly PopularCharacter[], Map<string, PopularCharacter>>()
const blueprintIndexCache = new WeakMap<readonly SceneBlueprint[], Map<string, SceneBlueprint>>()

function findById<T extends { id: string }>(rows: T[], id: string, cache: WeakMap<readonly T[], Map<string, T>>): T | null {
  if (rows.length < 16) return rows.find(row => row.id === id) ?? null
  let index = cache.get(rows)
  if (!index || index.size !== rows.length) {
    index = new Map(rows.map(row => [row.id, row]))
    cache.set(rows, index)
  }
  return index.get(id) ?? null
}

export function findCharacter(characters: PopularCharacter[], id: string): PopularCharacter | null {
  return findById(characters, id, characterIndexCache)
}

export function findOutfit(character: PopularCharacter, outfitId: string): PopularOutfit | null {
  return character.outfits.find(outfit => outfit.id === outfitId) ?? null
}

export function defaultOutfit(character: PopularCharacter): PopularOutfit {
  return character.outfits.find(outfit => outfit.default) ?? character.outfits[0]
}

export function findBlueprint(blueprints: SceneBlueprint[], id: string): SceneBlueprint | null {
  return findById(blueprints, id, blueprintIndexCache)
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
