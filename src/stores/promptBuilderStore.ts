import { resolveModelProfile, type ModelProfile, normalizeKey } from '@/utils/promptPolicy'
import { tAppArtwork } from '@/i18n/appArtwork'
import {
  type SDParams, isSDParamKey, type DraftRandomVariation,
} from '@/utils/promptBuilderPersistence'
import type {
  DraftReferenceInput, DraftOutfitOverride, DirectorControlSource, DirectorControlSources,
  DirectorControlValues, CastFormation, CastMember, CharKey, Selections,
} from '@/types/prompt'
import { sanitizeOutfitOverride, wardrobeTokens } from '@/utils/wardrobeContent'
import type { Scene, StoryOrigin } from '@/types/scene'
import { usePromptDraft } from '@/composables/prompt/usePromptDraft'
import { usePromptArtworkHistory } from '@/composables/prompt/usePromptArtworkHistory'
import type { randomPromptPlan } from '@/utils/randomPromptAssembler'
import { activeRandomVariation, randomVariationContext, sceneStyleBaseline, withoutRandomOutfit } from '@/utils/randomVariationContext'
import { inferBlueprintDecisions } from '@/utils/popularScenePresentation'
import { DIRECTOR_CONTROL_KEYS, restoreDirectorSources, sceneDirectorSources } from '@/utils/promptPrimitives'
import { defineStore } from 'pinia'
import { ref, reactive, computed, watch, nextTick, onScopeDispose, type Ref } from 'vue'
import { useSceneStore } from '@/stores/sceneStore'
import { usePromptTags } from '@/composables/prompt/usePromptTagTools'
import { parsePromptScenes, parsePromptCharacters, parsePromptLoras, parsePromptTags } from '@/utils/promptCatalog'
import { useToast } from '@/composables/useToast'
import { usePromptCastAndSubject, usePromptSceneOperations } from '@/composables/prompt/usePromptCastAndSubject'
import type { DrawSubject } from '@/utils/popularContent'
import type { RecipeRestoreReport } from '@/utils/recipeComparison'
import { normalizeArtistStyleIds } from '@/config/artistStyles'
import { CHAR_PROMPT, EMOTION } from '@/config/promptConstants'

/**
 * 纯函数：按 checkpoint 匹配 profile 并把推荐参数填入 sdParams
 * 从 promptBuilderStore 抽离，利于单测与复用（原 store 中 applyModelProfile 闭包）
 */
function applyModelProfileToParams(
  modelProfiles: ModelProfile[],
  sdModelName: string,
  sdParams: SDParams,
  sdParamsTouched: Set<keyof SDParams>,
  fallbackSizeRef?: { value: string },
  options: { applySize?: boolean } = {},
): ModelProfile | null {
  const profile = resolveModelProfile(modelProfiles, sdModelName)
  if (!profile) return null
  const touched = sdParamsTouched
  const set = <K extends keyof SDParams>(key: K, value: SDParams[K] | null | undefined) => {
    if (value === undefined || value === null || value === '') return
    if (touched.has(key)) return
    sdParams[key] = value
  }
  set('sampler', profile.sampler as SDParams['sampler'])
  if (!touched.has('scheduler') && profile.scheduler !== undefined) sdParams.scheduler = (profile.scheduler as string) || ''
  set('steps', Number(profile.steps) || undefined)
  set('cfg', Number(profile.cfg) || undefined)
  set('hiresFix', profile.hires_fix as SDParams['hiresFix'])
  set('hiresScale', Number(profile.hires_scale) || undefined)
  set('hiresUpscaler', profile.hires_upscaler as SDParams['hiresUpscaler'])
  set('hiresSteps', Number(profile.hires_steps) || undefined)
  set('hiresDenoise', Number(profile.hires_denoising_strength) || undefined)
  if (options.applySize !== false && !touched.has('size') && profile.size && fallbackSizeRef) {
    const m = String(profile.size).match(/(\d+)\s*[×x]\s*(\d+)/)
    if (m) fallbackSizeRef.value = `${m[1]}x${m[2]}`
  }
  return profile
}

export type { Scene } from '../types/scene'

const toast = useToast()

export { CHAR_PROMPT } from '@/config/promptConstants'

export type { CharKey, HistoryEntry } from '@/types/prompt'

const sceneSearchCache = new WeakMap<Scene, string[]>()
function sceneSearchTokens(scene: Scene): string[] {
  let cached = sceneSearchCache.get(scene)
  if (!cached) {
    cached = [scene.title || '', scene.story || '', ...(scene.tags || [])].map(text => text.toLowerCase())
    sceneSearchCache.set(scene, cached)
  }
  return cached
}

function usePromptSceneFilters(scenes: Readonly<Ref<Scene[]>>, char: Readonly<Ref<CharKey>>) {
  const focusMode = ref(false)
  const directorMode = ref<'basic' | 'pro'>('basic')
  const sceneSearch = ref('')
  const settledSceneSearch = ref('')
  let sceneSearchTimer: ReturnType<typeof setTimeout> | undefined
  watch(sceneSearch, value => {
    clearTimeout(sceneSearchTimer)
    sceneSearchTimer = undefined
    if (!value.trim()) { settledSceneSearch.value = ''; return }
    sceneSearchTimer = setTimeout(() => {
      sceneSearchTimer = undefined
      settledSceneSearch.value = value
    }, 100)
  }, { flush: 'sync' })
  onScopeDispose(() => { clearTimeout(sceneSearchTimer); sceneSearchTimer = undefined })
  const sceneTheme = ref('all')

  const scopedScenes = computed(() => {
    let list = scenes.value
    if (char.value !== 'triad') {
      list = list.filter(s => !s.char || s.char === char.value || s.char === 'both')
    }
    if (sceneTheme.value && sceneTheme.value !== 'all') {
      list = list.filter(s => s.category === sceneTheme.value || (s.series && s.series.includes(sceneTheme.value)))
    }
    return list
  })

  const filteredScenes = computed(() => {
    const list = scopedScenes.value, keyword = settledSceneSearch.value.trim().toLowerCase()
    if (!keyword) return list
    return list.filter(scene => sceneSearchTokens(scene).some(text => text.includes(keyword)))
  })

  return { focusMode, directorMode, sceneSearch, sceneTheme, filteredScenes }
}

function usePromptCatalogData(sceneStore: ReturnType<typeof useSceneStore>, applyModelProfile: () => void) {
  const modelProfiles = ref<ModelProfile[]>([])
  const dataReady = ref(false)
  const dataLoading = ref(false), dataError = ref('')
  let dataRequest: Promise<void> | null = null
  let dataRequestVersion = -1
  watch(() => sceneStore.version, () => {
    const requested = dataReady.value || dataLoading.value
    dataReady.value = false; modelProfiles.value = []
    if (requested) void nextTick().then(() => loadData()).catch(() => {})
  }, { flush: 'sync' })

  function loadData(): Promise<void> {
    const version = sceneStore.version
    if (dataRequest && dataRequestVersion === version) return dataRequest
    dataRequestVersion = version
    const current = () => version === sceneStore.version
    const check = () => { if (!current()) throw new Error(tAppArtwork('pbSourceUpdated')) }
    dataReady.value = false; dataLoading.value = true
    dataRequest = (async () => {
      try {
        await sceneStore.loadDrawingCatalog()
        check()
        const { parsePresetCatalog, fillMissingModelProfiles } = await import('@/utils/modelProfileDefaults')
        const catalog = parsePresetCatalog(sceneStore.presets)
        const profiles = await fillMissingModelProfiles(catalog.modelProfiles)
        check()
        modelProfiles.value = profiles
        applyModelProfile()
        dataError.value = ''; dataReady.value = true
      } catch (cause) {
        if (current()) dataError.value = tAppArtwork('pbLoadFailed')
        throw cause
      } finally { if (current()) { dataLoading.value = false; dataRequest = null } }
    })()
    return dataRequest
  }
  return { modelProfiles, dataReady, dataLoading, dataError, loadData }
}

const PROMPT_MAP_EMOTION: Record<string, string> = Object.fromEntries(EMOTION.map(item => [item.id, item.prompt || '']))

export const usePromptBuilderStore = defineStore('promptBuilder', () => {
  // ── Core director state ─────────────────────────────────────────────────
  const storyOrigin = ref<StoryOrigin>()
  const story = ref('')
  const visualDescription = ref('')
  const char = ref<CharKey>('nene')
  /** 热门角色无 LoRA 创作模式与工作室角色互斥；studio 路径继续用 char。 */
  const subject = ref<DrawSubject>({ kind: 'studio' })
  const isPopular = computed(() => subject.value.kind === 'popular')
  const colorMood = ref<string | null>(null)
  const concise = ref(false)
  const sceneId = ref<string | null>(null)
  const sceneBaseStory = ref('')
  const selections = reactive<Selections>({ emotion: [], shot: null, lighting: null, composition: null })
  const directorSources = ref<DirectorControlSources>(sceneDirectorSources())
  /** 参考图或衣橱选择的服装；清空后恢复场景原有衣装。 */
  const outfitOverride = ref<DraftOutfitOverride | null>(null)
  const referenceInput = ref<DraftReferenceInput | null>(null)
  const coStars = ref<CastMember[]>([])
  const castFormation = ref<CastFormation>()
  const castInteraction = ref('')
  const effectiveCastFormation = computed(() => castFormation.value ?? (castInteraction.value.trim() ? 'close' : 'row'))
  const leadCast = ref<CastMember | null>(null)
  const leadPosition = ref(0)
  const isUnbound = computed(() => !isPopular.value && char.value === 'none' && leadCast.value?.source !== 'custom')
  const randomVariation = ref<DraftRandomVariation | null>(null)
  watch([char, sceneId, subject, outfitOverride], ([nextChar, nextScene, next, override], [oldChar, oldScene, old, oldOverride]) => {
    if (!randomVariation.value) return
    if (nextChar !== oldChar || nextScene !== oldScene || next.kind !== old.kind
      || (next.kind === 'popular' && old.kind === 'popular' && (next.characterId !== old.characterId || next.blueprintId !== old.blueprintId))) {
      clearRandomVariation()
      return
    }
    const outfitChanged = next.kind === 'popular' && old.kind === 'popular'
      && (next.outfitId !== old.outfitId || next.outfitExplicit !== old.outfitExplicit)
    const nextTokens = override?.tokens
    const oldTokens = oldOverride?.tokens
    const tokensChanged = nextTokens !== oldTokens && (
      !nextTokens || !oldTokens || nextTokens.length !== oldTokens.length
      || nextTokens.some((token, idx) => token !== oldTokens[idx])
    )
    if (outfitChanged || tokensChanged) {
      const source = next.kind === 'popular' ? sceneBlueprints.value.find(item => item.id === next.blueprintId) ?? null : activeScene.value
      const variation = activeRandomVariation(randomVariation.value, { char: oldChar, sceneId: oldScene, subject: old }, source)
      if (!variation) { clearRandomVariation(); return }
      const adjusted = withoutRandomOutfit(variation, source, tags.value)
      randomVariation.value = { ...adjusted, context: randomVariationContext({ char: nextChar, sceneId: nextScene, subject: next }) }
      removeRandomOutfitTags(variation)
    }
  }, { flush: 'sync' })
  const artistStyleIds = ref<string[]>([])
  const projectId = ref('')

  // ── Loaded data (proxy to sceneStore, single source, no drift) ───────
  const sceneStore = useSceneStore()
  const { history, historyLoading, historyError, readHistoryEntry, commitHistoryEntry, removeHistoryEntry, restoreHistoryEntry, loadHistory } = usePromptArtworkHistory(entry => resolveLegacyArtworkDefaults(entry))
  const scenes = computed(() => parsePromptScenes(sceneStore.scenes))
  const curation = computed(() => sceneStore.curation)
  const loraMeta = computed(() => parsePromptLoras(sceneStore.loras))
  const tags = computed(() => parsePromptTags(sceneStore.tags))
  const { manualTags, tagDictionary, addManualTag, addManualTags, toggleManualTag } = usePromptTags(() => tags.value, flash, referenceInput, outfitOverride)
  const characters = computed(() => parsePromptCharacters(sceneStore.drawingProfiles))
  const popularCharacters = computed(() => sceneStore.popularCharacters)
  const loadPopularCatalog = sceneStore.loadPopularCharacters
  const currentCuratedArtistStyles = computed<string[]>(() => {
    if (isUnbound.value) return []
    if (isPopular.value) {
      const charId = subject.value.kind === 'popular' ? subject.value.characterId : ''
      const current = popularCharacters.value.find(c => c.id === charId)
      return current?.curatedArtistStyles || []
    }
    // 工作室角色（宁宁 / 夏目 -> 柚子社画风 Kobuichi / Muririn / Kantoku）
    return ['kobuichi', 'muririn', 'kantoku']
  })
  const sceneBlueprints = computed(() => sceneStore.sceneBlueprints)
  const { modelProfiles, dataReady, dataLoading, dataError, loadData } = usePromptCatalogData(sceneStore, applyModelProfile)
  const historyRestoreReport = ref<RecipeRestoreReport | null>(null)

  // ── SD state ────────────────────────────────────────────────────────────
  // 生成生命周期状态（online/generating/progress/result/error）由 Anima/MOSS
  // 会话组合函数拥有，store 只保留跨引擎的底模选择与种子记忆。
  const sdModelName = ref('')
  const lastSeed = ref<number | null>(null)

  // ── SD params (synced from UI) ──────────────────────────────────────────
  // 默认值对齐 data/presets.json 的 WAI Illustrious v17（本站 LoRA 的训练底模）
  // 实际值在 loadData 后由 applyModelProfile() 按当前 checkpoint 覆盖
  const sdParams = reactive<SDParams>({
    cfg: 6, steps: 30, sampler: 'Euler a', scheduler: '',
    size: '2:3', hiresFix: false, hiresScale: 1.5,
    hiresUpscaler: 'Auto', hiresSteps: 20, hiresDenoise: 0.4,
    faceDetailer: true,
    seedLock: false, seed: -1, quality: true, tail: true, negative: true,
    negativeCustom: '',
  })

  /** 用户是否手动改过某个参数（改过就不再被 profile 覆盖） */
  const sdParamsTouched = ref<Set<keyof SDParams>>(new Set())
  function markParamTouched(key: string) {
    if (isSDParamKey(key) && !sdParamsTouched.value.has(key)) {
      sdParamsTouched.value.add(key)
      markDraftDirty()
    }
  }

  // ── Voice state ─────────────────────────────────────────────────────────
  // 配音状态（online/mode/caption/custom）由 VoiceStudio.vue 与 useVoice 拥有，
  // 这里不再重复存放，避免两份状态漂移。

  const { focusMode, directorMode, sceneSearch, sceneTheme, filteredScenes } = usePromptSceneFilters(scenes, char)
  const lastRecommendedSize = ref('832x1216')

  // ── Derived ─────────────────────────────────────────────────────────────
  const activeScene = computed(() =>
    sceneId.value ? scenes.value.find(s => s.id === sceneId.value) ?? null : null
  )
  const inheritedDirectorValues = computed<DirectorControlValues>(() => {
    const current = subject.value
    if (current.kind === 'popular') {
      const blueprint = sceneBlueprints.value.find(item => item.id === current.blueprintId)
      return blueprint ? inferBlueprintDecisions(blueprint) : {}
    }
    return activeScene.value ? sceneStyleBaseline(activeScene.value) : {}
  })

  const charPrompt = computed(() => CHAR_PROMPT[char.value] ?? '')

  let warnedFreeReference: DraftReferenceInput | null = null
  watch(isUnbound, (unbound, wasUnbound) => {
    if (wasUnbound && !unbound && referenceInput.value?.subjectMode === 'free' && warnedFreeReference !== referenceInput.value) {
      warnedFreeReference = referenceInput.value
      flash(tAppArtwork('pbFreeRefWarning'), 4400)
    }
  })

  const loraLine = computed(() => {
    if (isUnbound.value || !characters.value.length) return ''
    const match = characters.value.find(c =>
      char.value === 'triad'
        ? c.lora?.name?.includes('ayachi') || c.lora?.name?.includes('shiki')
        : c.id.includes(char.value) || c.lora?.name?.toLowerCase().includes(char.value)
    )
    if (!match?.lora) return ''
    if (char.value === 'triad') {
      const both = characters.value.filter(c =>
        c.lora && (c.lora.name.includes('ayachi') || c.lora.name.includes('shiki'))
      )
      return both.map(c => `<${c.lora!.name}:${c.lora!.weight}>`).join(', ')
    }
    return `<${match.lora.name}:${match.lora.weight}>`
  })

  const emotionPrompt = computed(() =>
    selections.emotion.map(e => PROMPT_MAP_EMOTION[e] || e).filter(Boolean).join(', ')
  )

  // ── Mutations ───────────────────────────────────────────────────────────
  // A roll is an editable layer, not a second copy of the whole workspace.
  // Keep ownership with the draft so rerolls, Clear and a reopened tab agree.
  function inspirationInputs() {
    const generated = randomVariation.value?.generated
    const keepControls: DirectorControlValues & { emotions?: string[] } = {}
    for (const key of DIRECTOR_CONTROL_KEYS) {
      const value = key === 'colorMood' ? colorMood.value : selections[key]
      if (directorSources.value[key] === 'manual' && generated?.controls[key] !== value) keepControls[key] = value
    }
    const emotions = selections.emotion.filter(id => !generated?.emotions.includes(id))
    if (emotions.length) keepControls.emotions = emotions
    const additions = new Set(generated?.tags.map(tagDictionary.value.canonicalize))
    return {
      keepControls,
      keepManualTags: [...manualTags.value].filter(tag => !additions.has(tag)),
      keepArtists: artistStyleIds.value.filter(id => !generated?.artists.includes(id)),
    }
  }

  function applyInspiration(draw: ReturnType<typeof randomPromptPlan>) {
    const { keepControls, keepManualTags, keepArtists } = inspirationInputs()
    const { emotions, ...controls } = keepControls
    const sources = { ...draw.directorSources }
    const generatedControls: DirectorControlValues = {}
    for (const key of DIRECTOR_CONTROL_KEYS) {
      if (key in controls) sources[key] = 'manual'
      else if (sources[key] === 'manual') generatedControls[key] = draw[key]
    }

    randomVariation.value = null
    selections.emotion = [...(emotions ?? draw.emotions)]
    restoreDirectorState({ ...draw, ...controls }, sources)
    manualTags.value = new Set([...keepManualTags, ...draw.manualTags])
    setArtistStyleIds([...keepArtists, ...draw.artistStyleIds])
    const retained = new Set(keepManualTags)
    randomVariation.value = {
      ...draw.variation, tags: [...draw.variation.tags], outfit: [...draw.variation.outfit],
      generated: {
        tags: [...manualTags.value].filter(tag => !retained.has(tag)),
        artists: artistStyleIds.value.filter(id => !keepArtists.includes(id)),
        emotions: emotions ? [] : [...draw.emotions], controls: generatedControls,
      },
    }
  }

  // Removing an item releases it: adding the very same word/artist later is
  // a new manual choice. Compare exact canonical chips, not stripped weights.
  watch(() => [...manualTags.value], current => {
    const active = randomVariation.value
    if (!active) return
    const present = new Set(current)
    const retained = (tag: string) => present.has(tagDictionary.value.canonicalize(tag))
    if (active.generated) {
      const nextTags = active.generated.tags.filter(retained)
      if (nextTags.length !== active.generated.tags.length) {
        active.generated.tags = nextTags
        markDraftDirty()
      }
    }
    const outfit = active.outfit.filter(retained)
    if (outfit.length === active.outfit.length) return
    const currentSubject = subject.value
    const source = currentSubject.kind === 'popular'
      ? sceneBlueprints.value.find(item => item.id === currentSubject.blueprintId) ?? null : activeScene.value
    randomVariation.value = withoutRandomOutfit(active, source, tags.value, outfit)
  }, { flush: 'sync' })
  watch(() => artistStyleIds.value.join('\0'), () => {
    const layer = randomVariation.value?.generated
    if (!layer) return
    const ids = artistStyleIds.value
    const nextArtists = layer.artists.filter(id => ids.includes(id))
    if (nextArtists.length !== layer.artists.length) {
      layer.artists = nextArtists
      markDraftDirty()
    }
  }, { flush: 'sync' })
  watch(() => selections.emotion.join('\0'), () => {
    const layer = randomVariation.value?.generated
    if (!layer) return
    const ids = selections.emotion
    const nextEmotions = layer.emotions.filter(id => ids.includes(id))
    if (nextEmotions.length !== layer.emotions.length) {
      layer.emotions = nextEmotions
      markDraftDirty()
    }
  }, { flush: 'sync' })

  function removeRandomOutfitTags(variation: DraftRandomVariation) {
    const owned = variation.generated?.tags
    const outfit = new Set(variation.outfit.map(tagDictionary.value.canonicalize).filter(tag => !owned || owned.includes(tag)))
    if (outfit.size) manualTags.value = new Set([...manualTags.value].filter(token => !outfit.has(token)))
  }
  function clearRandomVariation(resetLegacy = false) {
    const variation = randomVariation.value
    if (!variation) return
    const { keepManualTags, keepArtists, keepControls } = inspirationInputs()
    randomVariation.value = null
    if (!variation.generated) {
      // No ownership proof in older drafts. A context change may only release
      // the known wardrobe. A confirmed full clear can reset the legacy layer.
      removeRandomOutfitTags(variation)
      if (resetLegacy) {
        selections.emotion = []
        restoreDirectorState(inheritedDirectorValues.value, sceneDirectorSources())
        setArtistStyleIds([])
      }
      return
    }
    const { emotions, ...controls } = keepControls
    const sources = sceneDirectorSources()
    for (const key of DIRECTOR_CONTROL_KEYS) if (key in controls) sources[key] = 'manual'
    restoreDirectorState({ ...inheritedDirectorValues.value, ...controls }, sources)
    selections.emotion = emotions ?? []
    manualTags.value = new Set(keepManualTags)
    setArtistStyleIds(keepArtists)
  }
  function setStory(t: string) { story.value = t }
  function setDirection(key: keyof DirectorControlValues, id: string | null, source: DirectorControlSource) {
    if (randomVariation.value?.generated) delete randomVariation.value.generated.controls[key]
    if (key === 'colorMood') colorMood.value = id
    else selections[key] = id
    directorSources.value[key] = source
    markDraftDirty()
  }
  function setShot(id: string | null, source: DirectorControlSource = 'manual') { setDirection('shot', id, source) }
  function setLighting(id: string | null, source: DirectorControlSource = 'manual') { setDirection('lighting', id, source) }
  function setComposition(id: string | null, source: DirectorControlSource = 'manual') { setDirection('composition', id, source) }
  function setColorMood(id: string | null, source: DirectorControlSource = 'manual') { setDirection('colorMood', id, source) }
  function restoreDirectorState(values: DirectorControlValues, sources: unknown, inherited = inheritedDirectorValues.value) {
    selections.shot = values.shot ?? null; selections.lighting = values.lighting ?? null
    selections.composition = values.composition ?? null; colorMood.value = values.colorMood ?? null
    directorSources.value = restoreDirectorSources(sources, values, inherited)
  }
  function clearInheritedDirectorValues() {
    for (const key of DIRECTOR_CONTROL_KEYS) {
      if (directorSources.value[key] !== 'scene') continue
      if (key === 'colorMood') colorMood.value = null
      else selections[key] = null
    }
  }
  function setArtistStyleIds(ids: string[]) { artistStyleIds.value = normalizeArtistStyleIds(ids) }

  /** 反推出跨族服装：顶替角色默认服装（replaced 为被顶替的服装族名，用于提示）。 */
  function setOutfitOverride(tokens: string[], replaced: string | null, preset?: Pick<DraftOutfitOverride, 'presetId' | 'label' | 'prose' | 'suppressedTags'>) {
    const normalized = [...new Set(wardrobeTokens(tokens.map(tagDictionary.value.canonicalize)))]
    if (tokens.length && !normalized.length) return
    outfitOverride.value = sanitizeOutfitOverride({
      tokens: normalized, replaced,
      ...(preset?.presetId ? { presetId: preset.presetId } : {}), ...(preset?.label ? { label: preset.label } : {}),
      ...(preset?.prose ? { prose: preset.prose } : {}), ...(preset?.suppressedTags?.length ? { suppressedTags: [...preset.suppressedTags] } : {}),
    })
  }
  /** 一键恢复角色默认服装。 */
  function clearOutfitOverride() { outfitOverride.value = null }

  /** A new scene owns its environment; retain tags explicitly adopted or entered by the user. */
  function clearReferenceInput() {
    if (!referenceInput.value) return
    if (referenceInput.value.captionInEditor && referenceInput.value.caption === visualDescription.value) visualDescription.value = ''
    const owned = new Set(referenceInput.value.tags.map(tagDictionary.value.canonicalize).map(normalizeKey))
    referenceInput.value = null
    manualTags.value = new Set([...manualTags.value].filter(tag => !owned.has(normalizeKey(tag))))
  }

  const {
    popularBlueprintReady, popularBlueprintLoading, popularBlueprintError, loadPopularCharacter,
    castLead, cast, castRequiresNoLora,
    setChar, setStudioSubject, setUnboundSubject, setPopularSubject, setPopularBlueprint,
    addCoStar, updateCastMember, moveCastMember, selectCastLead, removeCastMember,
  } = usePromptCastAndSubject({
    char, subject, isPopular, isUnbound, storyOrigin, story, sceneId, sceneBaseStory,
    selections, colorMood, directorSources, outfitOverride, referenceInput,
    coStars, castFormation, castInteraction, leadCast, leadPosition, artistStyleIds, manualTags,
    popularCharacters, sceneBlueprints, activeScene, sceneStore, loadPopularCatalog,
    clearRandomVariation, clearReferenceInput, clearInheritedDirectorValues,
  })

  const { loadScene, clearScene, snapshotStyleLayers, restoreStyleLayers, resolveLegacyArtworkDefaults } = usePromptSceneOperations({
    storyOrigin, story, visualDescription, char, subject, sceneId, sceneBaseStory,
    selections, colorMood, directorSources, manualTags, referenceInput, outfitOverride,
    randomVariation, artistStyleIds, sdParams, sdParamsTouched, sdModelName, lastSeed,
    lastRecommendedSize, projectId, directorMode, activeScene, loraLine,
    popularCharacters, sceneBlueprints, restoreDirectorState, clearRandomVariation,
  })

  function flash(msg: string, duration = 2500, type: 'info' | 'success' | 'warning' | 'error' = 'info') {
    toast.show(msg, type, duration)
  }

  function applyModelProfile(modelName?: string, options: { applySize?: boolean } = {}): ModelProfile | null {
    return applyModelProfileToParams(modelProfiles.value, modelName || sdModelName.value, sdParams, sdParamsTouched.value, lastRecommendedSize, options)
  }

  /**
   * 把出图参数恢复为当前底模的推荐值。
   *
   * 关键是先清 touched：applyModelProfileToParams 会跳过用户碰过的字段，
   * 不清的话「恢复默认」点下去界面纹丝不动，用户只会判定按钮坏了。
   * 返回是否真的套上了 profile（false 表示没有匹配档位，调用方据此提示）。
   */
  function resetParamsToProfile(): boolean {
    sdParamsTouched.value = new Set<keyof SDParams>()
    return Boolean(applyModelProfile(sdModelName.value, { applySize: true }))
  }

  const { snapshotDraft, saveDraft, persistDraft, restoreDraft, draftSaveState, draftSaveError, retryDraftSave, draftRevision, markDraftDirty } = usePromptDraft({ subject, storyOrigin, story, visualDescription, char, sceneId, activeScene, selections, colorMood, directorSources, inheritedDirectorValues, sceneBlueprints, loadPopularCharacter, loadPopularCatalog, manualTags, outfitOverride, referenceInput, coStars, castFormation, castInteraction, leadCast, leadPosition, randomVariation, artistStyleIds, sceneBaseStory, directorMode, sdParams, sdParamsTouched, projectId, scenes, lastRecommendedSize, dataReady, flash })

  return {
    storyOrigin, story, visualDescription, char, colorMood, concise, sceneId, sceneBaseStory,
    selections, directorSources, inheritedDirectorValues, manualTags, tagDictionary, artistStyleIds, projectId, historyRestoreReport,
    subject, isPopular, isUnbound, outfitOverride, referenceInput, randomVariation,
    cast, castLead, castRequiresNoLora, coStars, castFormation, castInteraction, effectiveCastFormation, leadCast, leadPosition, addCoStar, updateCastMember, moveCastMember, selectCastLead, removeCastMember,
    scenes, curation, loraMeta, modelProfiles, tags, characters,
    popularCharacters, sceneBlueprints, dataReady, dataLoading, dataError, loadPopularCharacter,
    loadPopularCatalog,
    popularBlueprintReady, popularBlueprintLoading, popularBlueprintError,
    history, historyLoading, historyError, readHistoryEntry,
    sdModelName, lastSeed, sdParams,
    focusMode, directorMode, sceneSearch, sceneTheme, lastRecommendedSize,
    activeScene, charPrompt, loraLine, emotionPrompt, filteredScenes, currentCuratedArtistStyles,
    setChar, setStory, setShot, setLighting, setComposition,
    setColorMood, toggleManualTag, addManualTag, addManualTags, setArtistStyleIds, loadScene, clearScene, flash,
    setOutfitOverride, clearOutfitOverride, clearReferenceInput, clearRandomVariation, inspirationInputs, applyInspiration,
    snapshotStyleLayers, restoreStyleLayers,
    restoreDirectorState, clearInheritedDirectorValues,
    setStudioSubject, setUnboundSubject, setPopularSubject, setPopularBlueprint,
    loadData, loadHistory,
    saveDraft, persistDraft, restoreDraft, snapshotDraft, draftSaveState, draftSaveError, retryDraftSave, draftRevision, markDraftDirty,
    commitHistoryEntry, removeHistoryEntry, restoreHistoryEntry,
    sdParamsTouched, markParamTouched, applyModelProfile, resetParamsToProfile,
  }
})
