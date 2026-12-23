import { readKreaStyles, kreaStyleState } from '@/utils/kreaStyleSelection'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import type { Ref } from 'vue'
import type { PromptDraftState } from './usePromptDraft'
import { activeRandomVariation, hasEditedSceneStyle, sceneStyleBaseline } from '@/utils/randomVariationContext'
import { DIRECTOR_CONTROL_KEYS, normalizeDirectorSources, restoreDirectorSources } from '@/utils/promptPrimitives'
import { inferBlueprintDecisions } from '@/utils/popularScenePresentation'
import { sceneLighting, sceneShot, sceneColorMood, sceneComposition, sceneRecommendedSize } from '@/utils/sceneInference'
import { normalizeArtistStyleIds } from '@/config/artistStyles'
import { COLOR_MOODS, COMPOSITION, EMOTION, LIGHTING, SHOT } from '@/config/promptConstants'
import { endfieldAnimaBinding } from '@/utils/loraCatalog'
import type { useAnimaSession } from '@/composables/generation/useAnimaSession'
import type { usePromptBuilderStore, Scene } from '@/stores/promptBuilderStore'
import {
  cloneReferenceInput, parseReferenceInput, readPromptCastSnapshot, isSDParamKey,
  type DraftRandomVariation, type PromptBuilderDraft, type SDParams,
} from '@/utils/promptBuilderPersistence'
import { parseOutfitOverride } from '@/utils/wardrobeContent'
import { defaultOutfit, findBlueprint, findCharacter, findOutfit, type SceneBlueprint } from '@/utils/popularContent'
import type { DrawEngine } from '@/storage/settingsRepository'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type AnimaSession = ReturnType<typeof useAnimaSession>

interface BlueprintContext {
  isCurrent?: () => boolean
  getDrawEngine?: () => DrawEngine
  getAnimaSettingsRevision?: () => number
  pb: PromptBuilderStore
  selectScene: (scene: Scene) => void
  selectPopularSource: (source: 'studio' | 'popular') => void
  selectBlueprint: (blueprint: SceneBlueprint) => void
  setDirectorMode: (mode: 'basic' | 'pro') => void
  setDrawEngine: (engine: DrawEngine) => void
  applyRecommendedSize: (size: string) => void
  refreshAnimaBackend: AnimaSession['refreshBackend']
  animaState: AnimaSession['state']
  patchAnimaState: AnimaSession['patchState']
  sdSize: Ref<string>
}

interface BlueprintLoadResult {
  applied: boolean
  message: string
  warnings: string[]
}

const SCHEMA = 'aics-director-blueprint-v1'
const ids = <T extends { id: string }>(items: readonly T[]) => new Set(items.map(item => item.id))
const EMOTION_IDS = ids(EMOTION)
const SHOT_IDS = ids(SHOT)
const LIGHTING_IDS = ids(LIGHTING)
const COMPOSITION_IDS = ids(COMPOSITION)
const COLOR_MOOD_IDS = ids(COLOR_MOODS)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, max = 256): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function stringList(value: unknown, limit = 512): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.flatMap(item => {
    const value = text(item, 160)
    return value ? [value] : []
  }))].slice(0, limit)
}

function finite(value: unknown, min: number, max: number): number | undefined {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : undefined
}

function safeSDParams(value: Partial<SDParams> | undefined): Partial<SDParams> {
  if (!value) return {}
  const result: Partial<SDParams> = { ...value }
  if (value.cfg !== undefined) result.cfg = finite(value.cfg, 1, 20)
  if (value.steps !== undefined) result.steps = finite(value.steps, 1, 150)
  if (value.hiresScale !== undefined) result.hiresScale = finite(value.hiresScale, 1, 4)
  if (value.hiresSteps !== undefined) result.hiresSteps = finite(value.hiresSteps, 1, 150)
  if (value.hiresDenoise !== undefined) result.hiresDenoise = finite(value.hiresDenoise, 0, 1)
  if (value.seed !== undefined) result.seed = Math.round(finite(value.seed, -1, 2_147_483_647) ?? -1)
  for (const key of ['sampler', 'scheduler', 'size', 'hiresUpscaler'] as const) {
    if (value[key] !== undefined) result[key] = text(value[key])
  }
  if (value.negativeCustom !== undefined) result.negativeCustom = text(value.negativeCustom, 12_000)
  return result
}

function validSize(value: unknown): string {
  const normalized = text(value, 32).replace('×', 'x')
  return /^\d{3,4}x\d{3,4}$/.test(normalized) ? normalized : ''
}

function selection(value: unknown, allowed: ReadonlySet<string>): string | null {
  if (value === null) return null
  return typeof value === 'string' && allowed.has(value) ? value : null
}

/** Versioned, allowlisted blueprint import. Legacy v1 objects without schema remain readable. */
export async function loadBlueprint(raw: Record<string, unknown>, ctx: BlueprintContext): Promise<BlueprintLoadResult> {
  const { pb } = ctx
  const interrupted = (): BlueprintLoadResult => ({ applied: false, message: tComposablesPrompt('pbaInterrupted'), warnings: [] })
  if (ctx.isCurrent && !ctx.isCurrent()) return interrupted()
  if (raw.schema !== undefined && raw.schema !== SCHEMA) {
    return { applied: false, message: tComposablesPrompt('pbaUnsupportedVersion'), warnings: [] }
  }
  const draft = parsePromptBuilderDraft({ ...raw, updatedAt: raw.updatedAt ?? raw.exportedAt ?? Date.now() })
  if (!draft) return { applied: false, message: tComposablesPrompt('pbaMissingContent'), warnings: [] }
  if(draft.char==='triad')return {applied:false,message:tComposablesPrompt('pbaLegacyTriad'),warnings:[]}
  const retiredSD=raw.drawEngine==='sd'

  const warnings: string[] = []
  const subject = draft.subject === 'popular' ? 'popular' : 'studio'
  if (draft.coStars?.some(member => member.source === 'popular')) {
    await pb.loadPopularCatalog()
    if (ctx.isCurrent && !ctx.isCurrent()) return interrupted()
  }
  if (subject === 'popular') {
    const character = findCharacter(pb.popularCharacters, draft.characterId || '')
    const outfit = character
      ? (findOutfit(character, draft.outfitId || '') ?? (!draft.outfitId ? defaultOutfit(character) : null))
      : null
    const blueprint = draft.blueprintId ? findBlueprint(pb.sceneBlueprints, draft.blueprintId) : null
    if (!character || !outfit) return { applied: false, message: tComposablesPrompt('pbaPopularUnavailable'), warnings }
    if (draft.blueprintId && (!blueprint || (blueprint.characterId && blueprint.characterId !== character.id))) {
      return { applied: false, message: tComposablesPrompt('pbaSceneUnavailable'), warnings }
    }
    // Reusing the same character may not trigger a context change. Retire
    // the previous wardrobe before adopting any matching saved tags.
    pb.clearRandomVariation()
    ctx.selectPopularSource('popular')
    pb.setPopularSubject(character.id, outfit.id, blueprint?.id ?? null, { outfitExplicit: draft.outfitExplicit })
    if (blueprint) ctx.selectBlueprint(blueprint)
    // Loading the scene seeds defaults; restore the saved wardrobe choice afterwards.
    pb.subject = { kind: 'popular', characterId: character.id, outfitId: outfit.id, blueprintId: blueprint?.id ?? null, outfitExplicit: draft.outfitExplicit }
  } else {
    if (pb.isPopular) ctx.selectPopularSource('studio')
    if (draft.char === 'none') pb.setUnboundSubject()
    else if (draft.char) pb.setChar(draft.char)
    const scene = draft.sceneId ? pb.scenes.find(item => item.id === draft.sceneId) : null
    if (scene && !pb.isUnbound) ctx.selectScene(scene)
    else {
      pb.clearScene({ keepStory: true })
      if (draft.sceneId) warnings.push(tComposablesPrompt('pbaSceneMissingKeepCustom', { sceneId: draft.sceneId }))
    }
  }

  if (draft.directorMode) ctx.setDirectorMode(draft.directorMode)
  pb.storyOrigin = readStoryOrigin(draft.storyOrigin)
  if (draft.story !== undefined) pb.story = draft.story
  if (draft.visualDescription !== undefined) pb.visualDescription = draft.visualDescription
  if (draft.selections) {
    const validEmotions = draft.selections.emotion?.filter(id => EMOTION_IDS.has(id)) ?? []
    if (validEmotions.length !== (draft.selections.emotion?.length ?? 0)) warnings.push(tComposablesPrompt('pbaUnknownEmotionsSkipped'))
    pb.selections.emotion = validEmotions
  }
  pb.restoreDirectorState({
    shot: draft.selections ? selection(draft.selections.shot, SHOT_IDS) : pb.selections.shot,
    lighting: draft.selections ? selection(draft.selections.lighting, LIGHTING_IDS) : pb.selections.lighting,
    composition: draft.selections ? selection(draft.selections.composition, COMPOSITION_IDS) : pb.selections.composition,
    colorMood: selection(draft.colorMood, COLOR_MOOD_IDS),
  }, draft.directorSources, draft.sceneStyleBaseline ?? pb.inheritedDirectorValues)
  pb.manualTags = new Set(stringList(draft.manualTags))
  pb.referenceInput = cloneReferenceInput(draft.referenceInput)
  pb.coStars = draft.coStars ?? []
  pb.castFormation = draft.castFormation
  pb.castInteraction = draft.castInteraction ?? ''
  pb.leadCast = draft.leadCast ?? null
  pb.leadPosition = draft.leadPosition ?? 0
  pb.setArtistStyleIds(draft.artistStyleIds || [])
  if (draft.projectId !== undefined) pb.projectId = draft.projectId

  const outfitOverride = parseOutfitOverride(raw.outfitOverride)
  if (outfitOverride) pb.setOutfitOverride(outfitOverride.tokens, outfitOverride.replaced, outfitOverride)
  else pb.clearOutfitOverride()

  // Adopt the editable layer last, just like a draft. A replaced scene
  // must not receive an overlay based on a different source.
  const source = pb.subject.kind === 'popular'
    ? findBlueprint(pb.sceneBlueprints, pb.subject.blueprintId ?? '') : pb.activeScene
  pb.randomVariation = activeRandomVariation(draft.randomVariation ?? null, pb, source)
  if (draft.randomVariation && !pb.randomVariation) warnings.push(tComposablesPrompt('pbaInspirationChanged'))

  if(!retiredSD){
    const sdParams = safeSDParams(draft.sdParams)
    Object.assign(pb.sdParams, sdParams)
    const touched = draft.sdParamsTouched?.length ? draft.sdParamsTouched : Object.keys(sdParams)
    touched.filter(isSDParamKey).forEach(pb.markParamTouched)
  }

  const engine: DrawEngine = raw.drawEngine === 'krea2' ? 'krea2' : 'anima'
  if(retiredSD)warnings.push(tComposablesPrompt('pbaRetiredSdNoMigrate'))
  ctx.setDrawEngine(engine)

  const size = validSize(raw.size)
  if(!retiredSD) {
    const anima = isRecord(raw.anima) ? raw.anima : {}
    const requestedModel = text(anima.modelId)
    if (requestedModel) ctx.patchAnimaState({ modelId: requestedModel })
    const draftFingerprint = () => {
      const { updatedAt: _updatedAt, ...draft } = pb.snapshotDraft()
      return JSON.stringify(draft)
    }
    const before = draftFingerprint(), sizeBefore = ctx.sdSize.value
    const settingsBefore = ctx.getAnimaSettingsRevision?.()
    const refreshed = await ctx.refreshAnimaBackend()
    if (!refreshed || ctx.isCurrent && !ctx.isCurrent() || before !== draftFingerprint()
      || ctx.getDrawEngine && ctx.getDrawEngine() !== engine
      || settingsBefore !== ctx.getAnimaSettingsRevision?.() || sizeBefore !== ctx.sdSize.value) return interrupted()
    if (requestedModel && ctx.animaState.value.modelId !== requestedModel) {
      warnings.push(tComposablesPrompt('pbaModelFallback', { model: requestedModel }))
    }
    const patch: Parameters<AnimaSession['patchState']>[0] = {}
    const loraId = text(anima.loraId)
    if (pb.isUnbound) patch.loraId = ''
    else if (subject === 'popular') patch.loraId = endfieldAnimaBinding(ctx.pb.subject.kind === 'popular' ? ctx.pb.subject.characterId : null,
      engine, ctx.animaState.value.modelId)?.loraId ?? ''
    else if (engine === 'anima' && typeof anima.characterLoraEnabled === 'boolean') {
      patch.characterLoraEnabled = anima.characterLoraEnabled
      patch.loraId = anima.characterLoraEnabled && loraId && ctx.animaState.value.loras.some(item => item.id === loraId && item.available !== false) ? loraId : ''
      if (anima.characterLoraEnabled && loraId && !patch.loraId) warnings.push(tComposablesPrompt('pbaLoraUnavailable', { loraId }))
    }
    else if (loraId && ctx.animaState.value.loras.some(item => item.id === loraId)) { patch.loraId = loraId; if (engine === 'anima') patch.characterLoraEnabled = true }
    else if (loraId) warnings.push(tComposablesPrompt('pbaLoraUnavailable', { loraId }))
    if (engine === 'krea2') {
      const styles = readKreaStyles(anima).filter(row => {
        const ready = ctx.animaState.value.styleLoras.some(item => item.id === row.id && item.available)
        if (!ready) warnings.push(tComposablesPrompt('pbaStyleLoraUnavailable', { id: row.id }))
        return ready
      })
      Object.assign(patch, kreaStyleState(styles), { kreaStyleRecipeId: text(anima.kreaStyleRecipeId) || '' })
    }
    const loraStrength = finite(anima.loraStrength, 0, 2)
    const steps = finite(anima.steps, 1, 150)
    const cfg = finite(anima.cfg, 0, 20)
    const seed = anima.seed === null ? null : finite(anima.seed, 0, 2_147_483_647)
    const hiresScale = finite(anima.hiresScale, 1, 4)
    const hiresDenoise = finite(anima.hiresDenoise, 0, 1)
    const teaCacheThresh = finite(anima.teaCacheThresh, 0, 1)
    if (loraStrength !== undefined) patch.loraStrength = loraStrength
    if (steps !== undefined) patch.steps = Math.round(steps)
    if (cfg !== undefined) patch.cfg = cfg
    if (seed !== undefined) patch.seed = seed === null ? null : Math.round(seed)
    if (typeof anima.sampler === 'string') patch.sampler = text(anima.sampler)
    if (typeof anima.scheduler === 'string') patch.scheduler = text(anima.scheduler)
    if (typeof anima.hiresFix === 'boolean') patch.hiresFix = anima.hiresFix
    if (hiresScale !== undefined) patch.hiresScale = hiresScale
    if (hiresDenoise !== undefined) patch.hiresDenoise = hiresDenoise
    const hiresSteps = finite(anima.hiresSteps, 1, 60), hiresCfg = finite(anima.hiresCfg, 0.5, 10)
    if (hiresSteps !== undefined) patch.hiresSteps = Math.round(hiresSteps)
    if (hiresCfg !== undefined) patch.hiresCfg = hiresCfg
    if (['Auto', 'Latent', 'Remacri', '4x-UltraSharp'].includes(String(anima.hiresUpscaler))) patch.hiresUpscaler = anima.hiresUpscaler as typeof ctx.animaState.value.hiresUpscaler
    if (typeof anima.teaCache === 'boolean') patch.teaCache = anima.teaCache
    else if (ctx.animaState.value.provider === 'native' && anima.teaCache === undefined) patch.teaCache = undefined
    if (teaCacheThresh !== undefined) patch.teaCacheThresh = teaCacheThresh
    else if (ctx.animaState.value.provider === 'native' && anima.teaCacheThresh === undefined) patch.teaCacheThresh = undefined
    ctx.patchAnimaState(patch)
    const animaSize = size || validSize(`${anima.width ?? ''}x${anima.height ?? ''}`)
    if (animaSize) ctx.applyRecommendedSize(animaSize)
  }

  return { applied: true, message: tComposablesPrompt('pbaLoadedFull'), warnings }
}

// Draft compatibility keeps its original permissive string/list rules. Blueprint
// imports above use a stricter boundary and must not normalize old draft fields.
function draftRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
function draftText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
function draftNullableText(value: unknown): string | null | undefined {
  return value === null ? null : draftText(value)
}

function draftNumber(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : undefined
}

function draftStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function parseRandomVariation(value: unknown): DraftRandomVariation | null {
  if (!draftRecord(value) || typeof value.prompt !== 'string' || typeof value.prose !== 'string' || typeof value.source !== 'string' || typeof value.context !== 'string') return null
  const variation: DraftRandomVariation = {
    context: value.context, source: value.source, prompt: value.prompt, prose: value.prose,
    tags: draftStrings(value.tags), outfit: draftStrings(value.outfit),
  }
  const layer = value.generated
  if (draftRecord(layer) && draftRecord(layer.controls) && Array.isArray(layer.tags)
    && Array.isArray(layer.artists) && Array.isArray(layer.emotions)) {
    const controls: NonNullable<DraftRandomVariation['generated']>['controls'] = {}
    for (const key of DIRECTOR_CONTROL_KEYS) {
      const stored = draftNullableText(layer.controls[key])
      if (stored !== undefined) controls[key] = stored
    }
    variation.generated = {
      tags: draftStrings(layer.tags), artists: normalizeArtistStyleIds(layer.artists),
      emotions: draftStrings(layer.emotions), controls,
    }
  }
  return variation
}

function parseSDParams(value: unknown): Partial<SDParams> {
  if (!draftRecord(value)) return {}
  const result: Partial<SDParams> = {}
  const cfg = draftNumber(value.cfg)
  const steps = draftNumber(value.steps)
  const hiresScale = draftNumber(value.hiresScale)
  const hiresSteps = draftNumber(value.hiresSteps)
  const hiresDenoise = draftNumber(value.hiresDenoise)
  const seed = draftNumber(value.seed)
  if (cfg !== undefined) result.cfg = cfg
  if (steps !== undefined) result.steps = steps
  if (hiresScale !== undefined) result.hiresScale = hiresScale
  if (hiresSteps !== undefined) result.hiresSteps = hiresSteps
  if (hiresDenoise !== undefined) result.hiresDenoise = hiresDenoise
  if (seed !== undefined) result.seed = seed
  for (const key of ['sampler', 'scheduler', 'size', 'hiresUpscaler', 'negativeCustom'] as const) {
    const text = draftText(value[key])
    if (text !== undefined) result[key] = text
  }
  for (const key of ['hiresFix', 'faceDetailer', 'seedLock', 'quality', 'tail', 'negative'] as const) {
    if (typeof value[key] === 'boolean') result[key] = value[key]
  }
  return result
}

export function parsePromptBuilderDraft(value: unknown): PromptBuilderDraft | null {
  if (!draftRecord(value)) return null
  const updatedAt = draftNumber(value.updatedAt)
  const story = draftText(value.story)
  const visualDescription = draftText(value.visualDescription) || ''
  const sceneId = draftNullableText(value.sceneId)
  // 参数和模式也属于草稿；尚未填写画面内容的工作区仍须能恢复。
  if (!updatedAt) return null

  const rawSelections = draftRecord(value.selections) ? value.selections : null
  const selections = rawSelections
    ? {
        emotion: draftStrings(rawSelections.emotion),
        shot: draftNullableText(rawSelections.shot) ?? null,
        lighting: draftNullableText(rawSelections.lighting) ?? null,
        composition: draftNullableText(rawSelections.composition) ?? null,
      }
    : undefined
  const char = value.char === 'nene' || value.char === 'natsume' || value.char === 'triad' || value.char === 'none'
    ? value.char
    : undefined
  const directorMode = value.directorMode === 'basic' || value.directorMode === 'pro'
    ? value.directorMode
    : undefined

  return {
    ...readPromptCastSnapshot(value),
    storyOrigin: readStoryOrigin(value.storyOrigin),
    updatedAt,
    randomVariation: parseRandomVariation(value.randomVariation),
    directorSources: normalizeDirectorSources(value.directorSources),
    sceneStyleBaseline: draftRecord(value.sceneStyleBaseline) ? {
      shot: draftNullableText(value.sceneStyleBaseline.shot) ?? null,
      lighting: draftNullableText(value.sceneStyleBaseline.lighting) ?? null,
      composition: draftNullableText(value.sceneStyleBaseline.composition) ?? null,
      colorMood: draftNullableText(value.sceneStyleBaseline.colorMood) ?? null,
    } : undefined,
    story,
    visualDescription,
    char,
    sceneId,
    sceneTitle: draftNullableText(value.sceneTitle),
    selections,
    colorMood: draftNullableText(value.colorMood),
    manualTags: draftStrings(value.manualTags),
    outfitOverride: parseOutfitOverride(value.outfitOverride),
    referenceInput: parseReferenceInput(value.referenceInput),
    artistStyleIds: normalizeArtistStyleIds(value.artistStyleIds),
    sceneBaseStory: draftText(value.sceneBaseStory),
    directorMode,
    sdParams: parseSDParams(value.sdParams),
    // 只保留已知参数键，避免脏键污染 touched 集合。
    sdParamsTouched: draftStrings(value.sdParamsTouched).filter(key => isSDParamKey(key)),
    projectId: draftText(value.projectId),
    subject: value.subject === 'popular' ? 'popular' : 'studio',
    characterId: draftText(value.characterId),
    outfitId: draftText(value.outfitId),
    outfitExplicit: typeof value.outfitExplicit === 'boolean' ? value.outfitExplicit : undefined,
    blueprintId: draftNullableText(value.blueprintId),
    noLora: typeof value.noLora === 'boolean' ? value.noLora : undefined,
  }
}

/** Called synchronously only after the mounted owner checks the original pointer. */
export function restorePromptDraft(state: PromptDraftState, raw: string): boolean {
  const draft = parsePromptBuilderDraft(JSON.parse(raw))
  if (!draft) return false
  const { subject, story, visualDescription, char, sceneId, selections, colorMood, directorSources, manualTags,
    outfitOverride, referenceInput, randomVariation, artistStyleIds, sceneBaseStory, directorMode,
    sdParams, sdParamsTouched, projectId, scenes, lastRecommendedSize } = state
  function applyDraft(d: PromptBuilderDraft) {
    const scene = d.subject !== 'popular' ? scenes.value.find(item => item.id === d.sceneId) : null
    const blueprint = d.subject === 'popular' ? state.sceneBlueprints.value.find(item => item.id === d.blueprintId) : null
    const inherited = d.sceneStyleBaseline ?? (blueprint ? inferBlueprintDecisions(blueprint) : scene ? sceneStyleBaseline(scene) : {})
    d.directorSources = restoreDirectorSources(d.directorSources, { ...d.selections, colorMood: d.colorMood }, inherited)
    // Context watchers must not retire the previous overlay against restored tags.
    // The saved overlay is adopted last, after all subject/outfit changes.
    randomVariation.value = null
    state.storyOrigin.value = readStoryOrigin(d.storyOrigin)
    if (typeof d.story === 'string') story.value = d.story
    if (typeof d.visualDescription === 'string') visualDescription.value = d.visualDescription
    if (d.char) char.value = d.char
    if (d.sceneId !== undefined) {
      sceneId.value = d.sceneId
      const currentScene = scenes.value.find(s => s.id === d.sceneId)
      if (currentScene) {
        lastRecommendedSize.value = sceneRecommendedSize(currentScene)
        // 场景未被用户魔改时，镜头与推荐配置自动跟随最新场景定义更新，避免旧草稿锁死过时机位
        const isUnmodifiedScene = (!d.story || d.story === currentScene.story) && (d.sceneBaseStory === currentScene.story || !d.sceneBaseStory)
        if (isUnmodifiedScene && !hasEditedSceneStyle(d)) {
          sceneBaseStory.value = currentScene.story ?? ''
          story.value = currentScene.story ?? story.value
          selections.shot = sceneShot(currentScene)
          selections.lighting = sceneLighting(currentScene)
          selections.composition = sceneComposition(currentScene)
          colorMood.value = sceneColorMood(currentScene)
          applySharedDraft(d)
          return
        }
      }
    }
    if (d.sceneBaseStory !== undefined) sceneBaseStory.value = d.sceneBaseStory
    if (d.selections) {
      selections.emotion = d.selections.emotion ?? []
      selections.shot = d.selections.shot ?? null
      selections.lighting = d.selections.lighting ?? null
      selections.composition = d.selections.composition ?? null
    }
    if (typeof d.colorMood === 'string' || d.colorMood === null) colorMood.value = d.colorMood
    applySharedDraft(d)
  }

  function applySharedDraft(d: PromptBuilderDraft) {
    directorSources.value = normalizeDirectorSources(d.directorSources)
    if (d.manualTags) manualTags.value = new Set(d.manualTags)
    referenceInput.value = cloneReferenceInput(d.referenceInput)
    artistStyleIds.value = normalizeArtistStyleIds(d.artistStyleIds)
    if (d.directorMode) directorMode.value = d.directorMode
    if (d.sdParams) Object.assign(sdParams, d.sdParams)
    // 2026-08-16 审计：恢复草稿时同步重建 touched 集合——否则恢复的用户参数会被
    // 后续 applyModelProfile（切底模/引擎等）当默认值静默覆盖。缺省（旧草稿）
    // 保持原行为：不标记任何键。
    sdParamsTouched.value = new Set((d.sdParamsTouched ?? []).filter(isSDParamKey))
    if (typeof d.projectId === 'string') projectId.value = d.projectId
    if (d.subject === 'popular' && d.characterId && d.outfitId) {
      subject.value = { kind: 'popular', characterId: d.characterId, outfitId: d.outfitId, blueprintId: d.blueprintId ?? null, outfitExplicit: d.outfitExplicit }
    } else {
      subject.value = { kind: 'studio' }
    }
    state.coStars.value = d.coStars ?? []
    state.castFormation.value = d.castFormation
    state.castInteraction.value = d.castInteraction ?? ''
    state.leadCast.value = d.leadCast ?? null
    state.leadPosition.value = d.leadPosition ?? 0
    outfitOverride.value = parseOutfitOverride(d.outfitOverride)
    randomVariation.value = d.randomVariation ? JSON.parse(JSON.stringify(d.randomVariation)) : null
  }

  applyDraft(draft)
  return true
}
