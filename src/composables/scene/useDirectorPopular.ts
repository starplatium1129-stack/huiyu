import { computed, ref, watch, type Ref } from 'vue'
import { apiClient } from '@/api/client'
import { supportsDrawingSize, type AnimaStatusResponse } from '@/composables/generation/animaSessionContract'
import { inferBlueprintDecisions } from '@/utils/popularScenePresentation'
import { nativeRunnerMode } from '@/storage/nativeRunnerMode'
import {
  blueprintCategories as collectBlueprintCategories,
  eligibleBlueprints,
  findBlueprint as findPopularBlueprint,
  findCharacter as findPopularCharacter,
  type PopularCharacter,
  type SceneBlueprint,
} from '@/utils/popularContent'

function hashString(value: string): number {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function mulberry32(seed: number): () => number {
  let state = seed
  return () => {
    state |= 0
    state = (state + 0x6D2B79F5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function rotateBlueprints(list: SceneBlueprint[], key: string, cursor: number): SceneBlueprint[] {
  const rng = mulberry32(hashString(`${key}#${cursor}`))
  const shuffled = [...list]
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = Math.floor(rng() * (index + 1))
    ;[shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]]
  }
  return shuffled
}

function sameBlueprintIds(left: SceneBlueprint[], right: string[] | null): boolean {
  if (!right || !right.length || left.length !== right.length) return false
  return left.every((blueprint, index) => blueprint.id === right[index])
}

function recommendBlueprints(
  list: SceneBlueprint[],
  key: string,
  cursor: number,
  previousIds: string[] | null,
  count = 3,
  characterId?: string | null,
): SceneBlueprint[] {
  const pool = characterId ? list.filter(blueprint => blueprint.characterId === characterId) : list
  if (pool.length === 0) return []
  const maxAttempts = pool.length <= count ? 1 : 8
  let attempt = cursor
  let picked = rotateBlueprints(pool, key, attempt).slice(0, count)
  while (sameBlueprintIds(picked, previousIds) && attempt < cursor + maxAttempts) {
    attempt += 1
    picked = rotateBlueprints(pool, key, attempt).slice(0, count)
  }
  return picked
}
import type { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import type { useLegacySdTasks } from '@/composables/generation/useLegacySdTasks'
import type { useAnimaSession } from '@/composables/generation/useAnimaSession'
import type { DrawingRouteRecommendation } from '@/utils/drawingRoute'
import type { DrawEngine } from '@/storage/settingsRepository'
import { applyGeneratedSceneSettings } from './directorScenes'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import { resolveModelProfile } from '@/utils/promptPolicy'
import { tComposablesScene } from '@/i18n/composablesScene'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type SDGenerate = ReturnType<typeof useLegacySdTasks>
type AnimaSession = ReturnType<typeof useAnimaSession>

export interface UseDirectorPopularInput {
  pb: PromptBuilderStore
  sd: SDGenerate
  drawEngine: Readonly<Ref<DrawEngine>>
  setDrawEngine: (engine: DrawEngine, options?: { silent?: boolean }) => void
  applyRecommendedSize: (size: string) => void
  generationBusy: Readonly<Ref<boolean>>
  animaState: AnimaSession['state']
  patchAnimaState: AnimaSession['patchState']
  refreshAnimaBackend: AnimaSession['refreshBackend']
  applyModel: AnimaSession['applyModel']
  sdSize: Ref<string>
  flash: (message: string) => void
  getAnimaSettingsRevision?: () => number
}

/**
 * 热门角色编排层（2026-08-28 编排下沉）：subject/服装/蓝图选择与轮换、
 * 蓝图池过滤与推荐、受控绘图路线（recommendDrawingRoute）的采用与同步、
 * 热门草稿恢复。工作室角色的 selectScene/深链仍归宿主视图编排。
 */
export function useDirectorPopular(input: UseDirectorPopularInput) {
  const {
    pb,
    drawEngine,
    setDrawEngine,
    applyRecommendedSize,
    generationBusy,
    animaState,
    patchAnimaState,
    refreshAnimaBackend,
    applyModel,
    sdSize,
    flash,
  } = input

  const popularCategory = ref('all')
  const showAllBlueprints = ref(false)
  const blueprintCursor = ref(0)
  const previousBlueprintIds = ref<string[] | null>(null)

  const popularCharacter = computed<PopularCharacter | null>(() => {
    if (pb.subject.kind !== 'popular') return null
    return findPopularCharacter(pb.popularCharacters, pb.subject.characterId)
  })
  const managedRoute = ref<DrawingRouteRecommendation | null>(null)
  async function refreshManagedRoute(): Promise<DrawingRouteRecommendation> {
    const { recommendDrawingRoute } = await import('@/utils/drawingRoute')
    const route = recommendDrawingRoute({
      subjectKind: pb.isPopular ? 'popular' : 'studio',
      character: pb.char,
      characterLoraEnabled: animaState.value.characterLoraEnabled,
      popularCharacterId: pb.subject.kind === 'popular' ? pb.subject.characterId : null,
      recommendedModelId: popularCharacter.value?.recommendedEngine,
      preferSdCpp: animaState.value.provider === 'native' && nativeRunnerMode.value === 'sdcpp',
    })
    managedRoute.value = route
    return route
  }
  watch([() => animaState.value.characterLoraEnabled, () => animaState.value.provider, nativeRunnerMode], () => { void refreshManagedRoute() })
  const popularBlueprintPool = computed(() =>
    eligibleBlueprints(pb.sceneBlueprints, popularCharacter.value),
  )
  const filteredPopularBlueprints = computed(() =>
    eligibleBlueprints(pb.sceneBlueprints, popularCharacter.value, {
      category: popularCategory.value,
    }),
  )
  const blueprintCategories = computed(() =>
    collectBlueprintCategories(popularBlueprintPool.value),
  )
  const recommendedBlueprints = computed(() => {
    const pool = popularBlueprintPool.value
    if (!pool.length) return []
    if (pb.subject.kind !== 'popular') return pool.slice(0, 3)
    const key = `${pb.subject.characterId}#${pb.subject.outfitId}`
    return recommendBlueprints(pool, key, blueprintCursor.value, previousBlueprintIds.value, 3)
  })

  function resetBlueprintRotation() {
    blueprintCursor.value = 0
    previousBlueprintIds.value = null
    showAllBlueprints.value = false
    popularCategory.value = 'all'
  }

  function selectPopularSource(source: 'studio' | 'popular' | 'none') {
    if (source === 'none') {
      pb.setUnboundSubject()
      patchAnimaState({ loraId: '', styleLoraId: '' })
      void refreshAnimaBackend()
      syncManagedRoute()
      return
    }
    if (source === 'studio' && (pb.isPopular || pb.isUnbound)) {
      patchAnimaState({ online: false, checkMsg: tComposablesScene('restoringStudioModels') })
      if (!pb.referenceInput) pb.clearScene({ keepStory: true })
      pb.setStudioSubject()
      if (pb.char === 'none') pb.setChar('nene')
      // 立即恢复 nene/natsume 的 model/lora 白名单，不等 15s 状态轮询。
      void refreshAnimaBackend()
      syncManagedRoute()
      flash(animaState.value.characterLoraEnabled === false ? tComposablesScene('switchedStudioNoLora') : tComposablesScene('switchedStudioLora'))
      return
    }
    if (source === 'popular' && !pb.isPopular) {
      // 进入热门模式：整体清空工作室场景、词条、画面描述与故事。热门组装不读
      // story，且故事属于 studio 场景/蓝图的上下文——不清的话故事框会残留上一个
      // 宁宁/夏目场景的故事（裸 ?popular= 深链/页内切换均可见）。选中蓝图后故事
      // 由 selectBlueprint 写回蓝图的 description。
      if (!pb.referenceInput) pb.clearScene()
      // 2026-08-29 需求变更：热门角色画师默认不注入——清掉从工作室/上一会话
      // 继承的画师，保持角色原滋原味；画师完全由用户手动选择。
      pb.setArtistStyleIds([])
      resetBlueprintRotation()
      if (pb.popularCharacters.length) {
        const first = pb.popularCharacters[0]
        pb.setPopularSubject(first.id, first.outfits.find(o => o.default)?.id ?? first.outfits[0].id, null, { preserveReference: true })
      } else {
        pb.setPopularSubject('', '', null, { preserveReference: true })
      }
      void refreshAnimaBackend()
      syncManagedRoute()
      flash(tComposablesScene('switchedPopular'))
    }
  }

  function selectPopularCharacter(character: PopularCharacter) {
    if (pb.subject.kind !== 'popular' || pb.subject.characterId === character.id) return
    const slot = pb.cast.findIndex(member => member.source === 'popular' && member.characterId === character.id)
    if (slot >= 0) { pb.selectCastLead(slot); return }
    pb.clearInheritedDirectorValues()
    const outfitId = character.outfits.find(o => o.default)?.id ?? character.outfits[0].id
    // Changing identity keeps the reference scene and clothing across successive characters.
    pb.setPopularSubject(character.id, outfitId, null, { preserveReference: true, preserveOutfitOverride: true })
    // 2026-08-29 需求变更：切换热门角色时清空上一角色继承的画师（保持角色
    // 原滋原味），画师由用户按角色手动选择。
    pb.setArtistStyleIds([])
    resetBlueprintRotation()
    syncManagedRoute()
    if (pb.directorMode === 'pro') void refreshAnimaBackend()
  }

  function selectPopularOutfit(outfitId: string) {
    if (pb.subject.kind !== 'popular') return
    pb.setPopularSubject(pb.subject.characterId, outfitId, pb.subject.blueprintId, { preserveReference: true, outfitExplicit: true })
    resetBlueprintRotation()
  }

  function selectBlueprint(blueprint: SceneBlueprint) {
    if (generationBusy.value) { flash(tComposablesScene('busyWaitSceneLoad')); return }
    if (pb.subject.kind !== 'popular') return
    // 若蓝图本身绑定了专属服装形态（如泳池蓝图绑定 summer_swimsuit_night），
    // 则自动将当前角色的服装同步切换到该形态，确保生图与故事描述 100% 一致。
    const targetOutfitId = blueprint.outfitId || pb.subject.outfitId
    pb.setPopularSubject(pb.subject.characterId, targetOutfitId, blueprint.id)
    const decision = inferBlueprintDecisions(blueprint)
    pb.setShot(decision.shot, 'scene')
    pb.setLighting(decision.lighting, 'scene')
    pb.setComposition(decision.composition, 'scene')
    pb.setColorMood(decision.colorMood, 'scene')
    // 蓝图推荐尺寸必须收敛到当前底模白名单：Krea 已激活时 832x1216 会让
    // 服务端 400 INVALID_PARAMETER。
    applyRecommendedSize(decision.size)
    patchAnimaState({ styleLoraId: '' })
    pb.visualDescription = ''
    // 场景故事跟随所选蓝图（与工作室 selectScene → loadScene 写 story 对齐）：
    // 否则从工作室切热门后 story 框会残留上一个场景的故事。
    pb.setStory(blueprint.description)
    if (blueprint.generatedRecipe) {
      try { flash(tComposablesScene('loadedGeneratedScene', { notes: applyGeneratedSceneSettings(blueprint.generatedRecipe, input).join('；') })) }
      catch (error) { flash(error instanceof Error ? error.message : tComposablesScene('recipeLoadFailed')) }
    } else flash(tComposablesScene('blueprintSelected', { title: blueprint.title }))
  }

  function rotateBlueprintSet() {
    previousBlueprintIds.value = recommendedBlueprints.value.map(blueprint => blueprint.id)
    blueprintCursor.value += 1
  }

  function toggleBlueprintList() {
    showAllBlueprints.value = !showAllBlueprints.value
  }

  function currentGeneratedRecipe() {
    const subject = pb.subject
    return subject.kind === 'popular'
      ? pb.sceneBlueprints.find(item => item.id === subject.blueprintId)?.generatedRecipe
      : pb.activeScene?.generatedRecipe
  }
  async function applyPreparedModel(modelId: string, isCurrent: () => boolean, firstDraw = false) {
    if (generationBusy.value || !isCurrent()) return false
    const family = pb.modelProfiles.find(profile => profile.model_id === modelId)?.engine
      ?? (resolveModelProfile(pb.modelProfiles, modelId, 'anima')?.model_id === modelId ? 'anima' : undefined)
    if (family !== 'anima' && family !== 'krea2') {
      flash(tComposablesScene('preparedModelUnregistered'))
      return false
    }
    const revision = input.getAnimaSettingsRevision?.(), selection = JSON.stringify([pb.subject, pb.char, drawEngine.value])
    const current = () => isCurrent() && !generationBusy.value && revision === input.getAnimaSettingsRevision?.()
      && selection === JSON.stringify([pb.subject, pb.char, drawEngine.value])
    let status: AnimaStatusResponse
    try {
      // Read all families before changing the workspace; failed handoffs retain its recipe.
      status = await apiClient.request<AnimaStatusResponse>('/api/creative/status', {
        cache: 'no-store', timeoutMs: 10_000, validate: value => value.ok === true,
      })
    } catch {
      if (current()) flash(tComposablesScene('modelCheckFailed'))
      return false
    }
    if (!current()) return false
    const model = Array.isArray(status.models)
      ? status.models.find(model => model.id === modelId && model.family === family && model.available === true) : undefined
    const popularId = pb.subject.kind === 'popular' ? pb.subject.characterId : null
    if (!model || family === 'anima' && (pb.isUnbound && model.capabilities?.noLora !== true || (popularId && (model.capabilities?.noLora !== true
      || (endfieldAnimaBinding(popularId, 'anima') && !endfieldAnimaBinding(popularId, 'anima', modelId) && !isNoLoraNativeAnimaModel(model)))))) {
      flash(tComposablesScene('preparedModelUnavailable'))
      return false
    }
    setDrawEngine(family, { silent: true })
    if (drawEngine.value !== family) return false
    const appliedRevision = input.getAnimaSettingsRevision?.(), subject = JSON.stringify([pb.subject, pb.char])
    // Adopt the checked response through the session's existing whitelist/default policy.
    if (!await refreshAnimaBackend(status) || !isCurrent() || generationBusy.value
      || drawEngine.value !== family || appliedRevision !== input.getAnimaSettingsRevision?.()
      || subject !== JSON.stringify([pb.subject, pb.char])) return false
    applyModel(modelId)
    if (firstDraw && family === 'anima' && model.capabilities?.noLora === true && !animaState.value.loraId
      && !pb.isPopular && !pb.isUnbound) {
      patchAnimaState({ characterLoraEnabled: false })
    }
    flash(tComposablesScene('preparedModelSelected'))
    return true
  }
  async function applyManagedRoute(): Promise<void> {
    // Only the explicit "采用推荐路线" action may replace the selected model.
    const selection = () => JSON.stringify([pb.subject, pb.char, pb.sceneId, pb.directorMode,
      drawEngine.value, animaState.value.modelId, input.getAnimaSettingsRevision?.()])
    const before = selection()
    const route = await refreshManagedRoute()
    if (generationBusy.value || before !== selection() || route.engine === 'sd') return
    const alreadyApplied = drawEngine.value === route.engine && animaState.value.modelId === route.modelId
      && (route.engine === 'krea2' || animaState.value.loraId === route.loraId)
    if (alreadyApplied) return
    if (route.engine !== drawEngine.value) setDrawEngine(route.engine, { silent: true })
    if (drawEngine.value !== route.engine) return
    if (animaState.value.modelId !== route.modelId) applyModel(route.modelId)
    const binding = pb.subject.kind === 'popular'
      ? endfieldAnimaBinding(pb.subject.characterId, route.engine, route.modelId) : null
    patchAnimaState({ loraId: route.loraId, styleLoraId: '',
      ...(binding && animaState.value.loraId !== binding.loraId ? { loraStrength: binding.loraStrength } : {}) })
    await refreshAnimaBackend()
    flash(tComposablesScene('routeAdopted', { title: route.title }))
  }

  function syncManagedRoute() { void refreshManagedRoute() }

  /** 热门角色草稿恢复：同步角色绑定与蓝图尺寸/导演决策，并立即刷新 backend，
   *  让面板的 model/lora 列表立刻收敛到热门角色（不等 15s 轮询）。
   *  由宿主 onMounted 在 loadData/loadHistory 之后调用。 */
  function restorePopularDraft({ keepDrawingSettings }: { keepDrawingSettings: boolean }) {
    if (!pb.isPopular || pb.subject.kind !== 'popular') return
    const savedRecipe = currentGeneratedRecipe()
    if (savedRecipe) {
      // The scene is a source, not a second import on resume. Only old drafts
      // without newer drawing settings or references still need its recipe.
      if (!keepDrawingSettings && !pb.referenceInput && !pb.outfitOverride) {
        const director = pb.snapshotStyleLayers()
        try {
          flash(applyGeneratedSceneSettings(savedRecipe, input).join('；'))
          // Draft choices may also be newer than the source scene's saved recipe.
          pb.restoreDirectorState(director, director.directorSources)
        }
        catch (error) { flash(error instanceof Error ? error.message : tComposablesScene('recipeLoadFailed')) }
      }
      void refreshAnimaBackend()
      return
    }
    if (pb.subject.blueprintId) {
      const restoredBlueprint = findPopularBlueprint(pb.sceneBlueprints, pb.subject.blueprintId)
      if (restoredBlueprint) {
        const decision = inferBlueprintDecisions(restoredBlueprint)
        let restoredSize = decision.size
        const activeModel = animaState.value.models.find(model => model.id === animaState.value.modelId)
        if (activeModel?.sizes?.length && !supportsDrawingSize(activeModel, restoredSize)) {
          restoredSize = activeModel.sizes[0]
        }
        sdSize.value = restoredSize
        const [blueprintWidth, blueprintHeight] = restoredSize.split('x').map(Number)
        if (Number.isInteger(blueprintWidth) && Number.isInteger(blueprintHeight)) patchAnimaState({ width: blueprintWidth, height: blueprintHeight })
      }
    }
    void refreshAnimaBackend()
  }

  return {
    popularCategory,
    showAllBlueprints,
    managedRoute,
    refreshManagedRoute,
    popularBlueprintPool,
    filteredPopularBlueprints,
    blueprintCategories,
    recommendedBlueprints,
    resetBlueprintRotation,
    selectPopularSource,
    selectPopularCharacter,
    selectPopularOutfit,
    selectBlueprint,
    rotateBlueprintSet,
    toggleBlueprintList,
    applyManagedRoute,
    applyPreparedModel,
    syncManagedRoute,
    restorePopularDraft,
  }
}
