import { kreaStyleState } from '@/utils/kreaStyleSelection'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { computed, getCurrentInstance, onUnmounted, ref, watch } from 'vue'
import { ApiClientError, apiClient } from '@/api/client'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { AnimaGenerationState, AnimaOption, AnimaResult, AnimaResultContext } from '@/types/anima'
import type { CharKey } from '@/stores/promptBuilderStore'
import { useAnimaTask } from './useAnimaTask'
import { usePolling } from '@/composables/usePolling'
import { useTrackedTask } from '@/composables/useTaskCenter'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import { extractModelMemory, readDrawingSettings, readModelDrawingSettings, saveDrawingSettings, type DrawingModelMemory } from '@/storage/drawingSettings'
import { backendReadiness } from './animaRequest'
import { ANIMA_HIRES_PRESET } from '@/config/animaHires'
import {
  ANIMA_LORA_BY_CHARACTER,
  closestSupportedSize,
  supportsDrawingSize,
  type AnimaRequest,
  type AnimaSessionOptions,
  type AnimaStatusResponse,
  type AnimaSubmission,
} from './animaSessionContract'
export { ANIMA_LORA_BY_CHARACTER, closestSupportedSize, resolveInpaintRequestBinding } from './animaSessionContract'
export type { AnimaRequest } from './animaSessionContract'
import { tComposablesGeneration } from '@/i18n/composablesGeneration'

/**
 * Anima / Krea 2 生成会话 —— 生成、进度、取消和错误的会话内聚实现。
 *
 * 拥有 Anima 家族引擎的完整生命周期：后端发现与 15s 状态轮询、任务提交、
 * 轮询、取消、结果持有与卸载清理。导演台的 prompt 组装（buildAnimaRequest）
 * 和跨引擎协调（SD 结果互斥）通过注入的选项回调保留在视图侧。
 */

const BUSY_PHASES = ['submitting', 'running', 'cancelling']
const INITIAL_STATE: AnimaGenerationState = {
  phase: 'idle', progress: null, elapsedSeconds: 0, progressText: '', currentNode: null, online: false, checkMsg: '', models: [], loras: [], styleLoras: [], ...kreaStyleState([]), kreaStyleRecipeId: '',
  prompt: '', negative: '', modelId: 'anima-miaomiao-v1.6', loraId: 'L_NENE_V21_ANIMA', characterLoraEnabled: true,
  loraStrength: 0.85, width: 832, height: 1216, steps: 30, cfg: 4.5,
  family: 'anima',
  sampler: 'euler', scheduler: 'normal', seed: null,
  hiresFix: false, hiresScale: 2.0, hiresDenoise: 0.35, hiresUpscaler: 'Auto',
  teaCache: true, teaCacheThresh: 0.10,
  job: null, result: null, resultContext: null, statusText: '', errorMsg: '', errorReport: null,
}

export function initialAnimaState(family: 'anima' | 'krea2'): AnimaGenerationState {
  return { ...INITIAL_STATE, checkMsg: tComposablesGeneration('uasChecking'), ...(family === 'anima' ? ANIMA_HIRES_PRESET : {}), ...readDrawingSettings(family), family, models: [], loras: [], styleLoras: [] }
}

export function useAnimaSession(options: AnimaSessionOptions) {
  const client = options.client ?? apiClient
  const savedSettings = readDrawingSettings(options.getFamily())
  const state = ref<AnimaGenerationState>(initialAnimaState(options.getFamily()))
  let settingsRevision = 0, reconcilingSettings = false, teaCacheSettingsTouched = Boolean(savedSettings), loraStrengthTouched = Boolean(savedSettings)
  const modelMemoryCache = new Map<string, DrawingModelMemory>()
  const modelMemoryKey = (family: 'anima' | 'krea2', id: string) => `${family}:${id}`
  function rememberCurrentModel() {
    const snapshot = extractModelMemory(state.value)
    if (snapshot) modelMemoryCache.set(modelMemoryKey(snapshot.family, snapshot.modelId), snapshot)
  }
  function getModelMemory(family: 'anima' | 'krea2', id: string): DrawingModelMemory | null {
    if (!id) return null
    const cached = modelMemoryCache.get(modelMemoryKey(family, id))
    if (cached) return cached
    const stored = readModelDrawingSettings(family, id)
    if (stored) modelMemoryCache.set(modelMemoryKey(family, id), stored)
    return stored
  }
  async function persistSettings() {
    rememberCurrentModel()
    try { await saveDrawingSettings(state.value) }
    catch { options.flash(tComposablesGeneration('uasSettingsUnsaved')) }
  }
  const editableKeys = ['family', 'modelId', 'loraId', 'characterLoraEnabled', 'loraStrength', 'styleLoraId', 'styleLoraStrength', 'secondaryStyleLoraId', 'secondaryStyleLoraStrength', 'kreaStyleRecipeId', 'width', 'height',
    'steps', 'cfg', 'sampler', 'scheduler', 'seed', 'hiresFix', 'hiresScale', 'hiresDenoise', 'hiresSteps', 'hiresCfg', 'hiresUpscaler', 'teaCache', 'teaCacheThresh'] as const
  // Observe direct v-model writes as well as patchState, excluding only our
  // synchronous backend reconciliation, never the time spent awaiting status.
  const stopSettingsWatch = watch(editableKeys.map(key => () => state.value[key]), () => {
    if (!reconcilingSettings) { settingsRevision++; persistSettings() }
  }, { flush: 'sync' })
  const stopTeaCacheWatch = watch([() => state.value.teaCache, () => state.value.teaCacheThresh, () => state.value.loraStrength], (next, previous) => {
    if (!reconcilingSettings) {
      if (next[0] !== previous[0] || next[1] !== previous[1]) teaCacheSettingsTouched = true
      if (next[2] !== previous[2]) loraStrengthTouched = true
    }
  }, { flush: 'sync' })
  const getSettingsRevision = () => settingsRevision

  let statusRequest: AbortController | null = null
  let statusRefresh: Promise<boolean> | null = null
  let statusOwner = ''
  let lastStatus: { owner: string; observedAt: number; data: AnimaStatusResponse } | undefined
  let cachedCatalog: { owner: string; data: AnimaStatusResponse } | undefined
  let statusEpoch = 0, refreshSettingsRevision = 0
  let disposed = false
  let statusVisible = true, stopStatusVisibility: (() => void) | undefined
  const statusPolling = usePolling({ intervalMs: 15_000, tickTimeoutMs: 10_000, immediate: false, paused: () => !statusVisible,
    tick: async () => { await refreshBackend() } })

  /**
   * 上一次成功成片的临时缓冲（2026-09-06 体验报告 F2）。
   *
   * 旧行为：新一轮 generate() 一提交就 clearResult()——新请求哪怕网络失败，
   * 上一张未入册成片也连同 blob URL 一起销毁，用户无从找回。
   * 现在：提交前把当前结果连带冻结上下文移入 stash（不 revoke）；新结果成功
   * 才丢弃 stash；失败/取消时视图可提供「找回上一张」。stash 与舞台结果是
   * 两条独立生命线，互不 revoke。
   */
  const stashedResult = ref<{ result: AnimaResult; context: AnimaResultContext | null } | null>(null)

  const modelId = computed({
    get: () => state.value.modelId,
    set: value => applyModel(value),
  })

  function patchState(patch: Partial<AnimaGenerationState>) {
    if (!reconcilingSettings && 'loraStrength' in patch) loraStrengthTouched = true
    if (patch.provider && patch.provider !== state.value.provider && !('autoHiresModel' in patch)) patch = { ...patch, autoHiresModel: undefined }
    if (patch.family && patch.family !== state.value.family) patch = { ...kreaStyleState([]), kreaStyleRecipeId: '', ...patch }
    if ('styleLoraId' in patch && (!patch.styleLoraId || patch.styleLoraId !== state.value.styleLoraId)) patch = { ...kreaStyleState([]), ...patch }
    if ('secondaryStyleLoraId' in patch && patch.secondaryStyleLoraId !== state.value.secondaryStyleLoraId) patch = { secondaryStyleLoraStrength: 1, ...patch }
    state.value = { ...state.value, ...patch }
  }

  function catalogStyleSelection(options: AnimaGenerationState['styleLoras']) {
    const { styleLoraId, secondaryStyleLoraId } = state.value
    if (!styleLoraId || !options.some(item => item.id === styleLoraId)) return kreaStyleState([])
    if (secondaryStyleLoraId && !options.some(item => item.id === secondaryStyleLoraId)) return { secondaryStyleLoraId: '', secondaryStyleLoraStrength: 1 }
    return {}
  }

  function projectStatus(data: AnimaStatusResponse, character: CharKey = options.getCharacter()) {
    const popular = options.isPopular()
    const popularCharacterId = options.getPopularCharacterId?.()
    const models = Array.isArray(data.models) ? data.models : []
    const loras = (Array.isArray(data.loras) ? data.loras : [])
      .filter(lora => popular
        ? lora.character === popularCharacterId || lora.characters?.includes(popularCharacterId || '')
        : character !== 'none' && lora.character === character)
    const family = options.getFamily()
    const styleLoras = family === 'krea2' ? (data.styleLoras || []) : []
    const familyModels = models.filter(model => model.family === family)
    const compatibleModels = popular || character === 'none'
      ? familyModels.filter(model => model.capabilities?.noLora === true
        && (!popular || !endfieldAnimaBinding(popularCharacterId, family)
          || Boolean(endfieldAnimaBinding(popularCharacterId, family, model))
          || isNoLoraNativeAnimaModel(model)))
      : familyModels
    const provider: 'native' | 'comfy' = data.provider === 'native' ? 'native' : 'comfy'
    const providerChanged = state.value.provider !== provider
    const current = state.value.modelId
    // A character-specific catalog filter is not consent to replace the model.
    // Keep the selected entry visible so the UI can say why it cannot run.
    const selectedInFamily = familyModels.find(model => model.id === current)
    const visibleModels = selectedInFamily && !compatibleModels.some(model => model.id === current)
      ? [...compatibleModels, selectedInFamily] : compatibleModels
    const freshAnima = family === 'anima' && provider === 'native' && !state.value.provider
      && !savedSettings && settingsRevision === 0 && current === INITIAL_STATE.modelId
    const nativeDefault = freshAnima
      ? compatibleModels.find(model => model.available && model.id === `${current}-sdcpp`)?.id
      : undefined
    const modelIdCurrent = nativeDefault ?? (visibleModels.some(model => model.id === current && (!providerChanged || model.available))
      ? current
      : (compatibleModels.find(model => model.available)?.id || compatibleModels[0]?.id || ''))
    const selectedModel = visibleModels.find(model => model.id === modelIdCurrent)
    const endfield = popular ? endfieldAnimaBinding(popularCharacterId, family, selectedModel ?? modelIdCurrent) : null
    const familyLoras = family === 'krea2' ? [] : popular
      ? loras.filter(lora => lora.id === endfield?.loraId) : loras
    return { popular, family, provider, styleLoras, visibleModels, modelIdCurrent, endfield, familyLoras, selectedModel }
  }

  function resolveCharacterLora(character: CharKey, loras: AnimaOption[], modelIdCurrent: string, models: AnimaOption[] = state.value.models) {
    const selectedModel = models.find(model => model.id === modelIdCurrent)
    if (isNoLoraNativeAnimaModel(selectedModel)) {
      return { loraId: '' }
    }
    if (options.isPopular()) {
      const binding = endfieldAnimaBinding(options.getPopularCharacterId?.(), options.getFamily(), selectedModel ?? modelIdCurrent)
      const available = binding && loras.some(lora => lora.id === binding.loraId && lora.available !== false)
      return {
        loraId: available ? binding.loraId : '',
        ...(available && state.value.loraId !== binding.loraId ? { loraStrength: binding.loraStrength } : {}),
      }
    }
    if (character === 'triad' || character === 'none' || state.value.characterLoraEnabled === false) {
      return { loraId: '' }
    }
    const expected = ANIMA_LORA_BY_CHARACTER[character]
    const available = loras.some(lora => lora.id === expected && lora.available !== false)
    return { loraId: available ? expected : '' }
  }

  function syncCharacter(character: CharKey = options.getCharacter()) {
    // Re-project synchronously from the cached full gateway catalog so switching
    // to a LoRA-backed character (e.g. Si / Endfield / Nene / Natsume) populates
    // the LoRA dropdown immediately instead of waiting for the next status poll.
    const cached = cachedCatalog?.owner === runtimeResourceIdentity() ? cachedCatalog.data : undefined
    if (cached) {
      const projected = projectStatus(cached, character)
      const loraPatch = resolveCharacterLora(character, projected.familyLoras, projected.modelIdCurrent, projected.visibleModels)
      const modelChanged = projected.modelIdCurrent !== state.value.modelId
      if (modelChanged && state.value.modelId) rememberCurrentModel()
      const modelPatch = modelChanged && projected.modelIdCurrent
        ? resolveModelPatch(projected.selectedModel, projected.family, projected.modelIdCurrent, projected.provider, projected.styleLoras)
        : {}
      if (modelChanged && projected.modelIdCurrent) defaultsAppliedFor = projected.modelIdCurrent
      patchState({
        ...backendReadiness(cached, projected.selectedModel, projected.family, projected.visibleModels.length, projected.familyLoras.length),
        models: projected.visibleModels,
        loras: projected.familyLoras,
        allLoras: Array.isArray(cached.loras) ? cached.loras : state.value.allLoras,
        styleLoras: projected.styleLoras,
        ...catalogStyleSelection(projected.styleLoras),
        modelId: projected.modelIdCurrent,
        ...modelPatch,
        ...loraPatch,
      })
      return
    }
    patchState(resolveCharacterLora(character, state.value.loras, state.value.modelId))
  }

  /**
   * 记录「当前这套参数默认值属于哪个底模」（2026-08-30 UX 审计 P0-2）。
   * 底模默认值的施加只发生在两个时机：① 首次成功拉取后端；② 用户显式换底模
   * （applyModel）。15s 状态轮询**不再**重施默认值，否则用户刚调好的 CFG
   * 会在下一次心跳被静默改回。
   */
  let defaultsAppliedFor: string | null = savedSettings?.modelId ?? null

  function restoreSettings(patch: Partial<AnimaGenerationState>) {
    if ('teaCache' in patch || 'teaCacheThresh' in patch) teaCacheSettingsTouched = true
    defaultsAppliedFor = patch.modelId ?? state.value.modelId
    patchState(patch)
  }

  function modelDefaults(model: AnimaOption | undefined, provider = state.value.provider, freshModel = false) {
    const defaults = model?.defaults
    const applyModelTeaCache = freshModel || !teaCacheSettingsTouched
    return {
      steps: Number(defaults?.steps) || state.value.steps,
      cfg: typeof defaults?.cfg === 'number' && Number.isFinite(defaults.cfg) ? defaults.cfg : state.value.cfg,
      sampler: String(defaults?.sampler || state.value.sampler),
      scheduler: String(defaults?.scheduler || state.value.scheduler),
      ...((freshModel || (!state.value.provider && !loraStrengthTouched)) && provider === 'native' && !options.isPopular() && ['nene', 'natsume'].includes(options.getCharacter()) && typeof defaults?.loraStrength === 'number'
        ? { loraStrength: defaults.loraStrength } : {}),
      teaCache: applyModelTeaCache && typeof defaults?.teaCache === 'boolean' ? defaults.teaCache : state.value.teaCache,
      teaCacheThresh: applyModelTeaCache && typeof defaults?.teaCacheThresh === 'number' ? defaults.teaCacheThresh : state.value.teaCacheThresh,
    }
  }

  function resolveModelPatch(
    model: AnimaOption | undefined,
    family: 'anima' | 'krea2',
    modelIdToApply: string,
    provider = state.value.provider,
    availableStyleLoras: AnimaGenerationState['styleLoras'] = state.value.styleLoras,
  ): Partial<AnimaGenerationState> {
    const remembered = getModelMemory(family, modelIdToApply)
    if (remembered) {
      const rememberedSize = `${remembered.width}x${remembered.height}`
      const fittedSize = closestSupportedSize(model, rememberedSize)
      const [width, height] = fittedSize.split('x').map(Number)
      const validPrimaryStyle = family === 'krea2' && remembered.styleLoraId
        && availableStyleLoras.some(item => item.id === remembered.styleLoraId)
      const validSecondaryStyle = validPrimaryStyle && remembered.secondaryStyleLoraId
        && availableStyleLoras.some(item => item.id === remembered.secondaryStyleLoraId)
      const fixedSamplingPatch = model?.capabilities?.fixedSampling === true
        ? {
            steps: Number(model.defaults?.steps) || remembered.steps,
            cfg: typeof model.defaults?.cfg === 'number' && Number.isFinite(model.defaults.cfg) ? model.defaults.cfg : remembered.cfg,
            sampler: String(model.defaults?.sampler || remembered.sampler),
            scheduler: String(model.defaults?.scheduler || remembered.scheduler),
          }
        : {}
      return {
        ...remembered,
        ...fixedSamplingPatch,
        modelId: modelIdToApply,
        family,
        ...(validPrimaryStyle
          ? {
              styleLoraId: remembered.styleLoraId,
              styleLoraStrength: remembered.styleLoraStrength,
              secondaryStyleLoraId: validSecondaryStyle ? remembered.secondaryStyleLoraId : '',
              secondaryStyleLoraStrength: validSecondaryStyle ? remembered.secondaryStyleLoraStrength : 1,
            }
          : kreaStyleState([])),
        kreaStyleRecipeId: family === 'krea2' ? remembered.kreaStyleRecipeId : '',
        ...(Number.isInteger(width) && Number.isInteger(height) ? { width, height } : {}),
      }
    }
    const currentSize = `${state.value.width}x${state.value.height}`
    const keepCustom = model?.capabilities?.customSize && !model.sizes?.includes(currentSize)
      && supportsDrawingSize(model, currentSize)
    const size = closestSupportedSize(model, keepCustom ? currentSize : options.preferredSize() || currentSize)
    const [width, height] = size.split('x').map(Number)
    return {
      modelId: modelIdToApply,
      family,
      ...modelDefaults(model, provider, true),
      ...kreaStyleState([]),
      kreaStyleRecipeId: '',
      ...(Number.isInteger(width) && Number.isInteger(height) ? { width, height } : {}),
    }
  }

  function applyModel(modelIdToApply: string) {
    if (!modelIdToApply || modelIdToApply === state.value.modelId || BUSY_PHASES.includes(state.value.phase)) return
    rememberCurrentModel()
    const model = state.value.models.find(item => item.id === modelIdToApply)
    const targetFamily: 'anima' | 'krea2' = model?.family === 'krea2' ? 'krea2' : 'anima'
    const remembered = getModelMemory(targetFamily, modelIdToApply)
    defaultsAppliedFor = modelIdToApply
    if (remembered) {
      teaCacheSettingsTouched = true
      loraStrengthTouched = true
    }
    patchState(resolveModelPatch(model, targetFamily, modelIdToApply))
    syncCharacter(options.getCharacter())
  }

  function resetModelDefaults(): boolean {
    if (BUSY_PHASES.includes(state.value.phase)) return false
    const model = state.value.models.find(item => item.id === state.value.modelId)
    if (!model) {
      options.flash(tComposablesGeneration('uasModelNotLoaded'))
      return false
    }
    const targetFamily: 'anima' | 'krea2' = model.family === 'krea2' ? 'krea2' : 'anima'
    const size = closestSupportedSize(model, options.preferredSize())
    const [width, height] = size.split('x').map(Number)
    const defaults = model.defaults
    defaultsAppliedFor = model.id
    teaCacheSettingsTouched = false
    loraStrengthTouched = false
    modelMemoryCache.delete(modelMemoryKey(targetFamily, model.id))
    patchState({
      modelId: model.id,
      family: targetFamily,
      steps: Number(defaults?.steps) || INITIAL_STATE.steps,
      cfg: typeof defaults?.cfg === 'number' && Number.isFinite(defaults.cfg) ? defaults.cfg : INITIAL_STATE.cfg,
      sampler: String(defaults?.sampler || INITIAL_STATE.sampler),
      scheduler: String(defaults?.scheduler || INITIAL_STATE.scheduler),
      loraStrength: typeof defaults?.loraStrength === 'number' && Number.isFinite(defaults.loraStrength) ? defaults.loraStrength : INITIAL_STATE.loraStrength,
      teaCache: typeof defaults?.teaCache === 'boolean' ? defaults.teaCache : INITIAL_STATE.teaCache,
      teaCacheThresh: typeof defaults?.teaCacheThresh === 'number' && Number.isFinite(defaults.teaCacheThresh) ? defaults.teaCacheThresh : INITIAL_STATE.teaCacheThresh,
      ...(targetFamily === 'anima'
        ? { ...ANIMA_HIRES_PRESET, hiresFix: false }
        : { hiresFix: false, ...kreaStyleState([]), kreaStyleRecipeId: '' }),
      ...(Number.isInteger(width) && Number.isInteger(height) ? { width, height } : {}),
    })
    options.flash(tComposablesGeneration('uasDefaultsRestored', { model: model.label || model.id }))
    return true
  }

  /**
   * 拉取 ComfyUI / 网关状态并按当前角色与引擎族收敛 model / lora 白名单。
   * 成功响应即使 offline 也采用（清空列表）；只有请求失败才标记离线。
   */
  // The gateway returns all families and characters in one reply. Reapply the
  // same discovery when startup restores the engine or subject just after it arrives.
  function refreshBackend(checkedStatus?: AnimaStatusResponse): Promise<boolean> {
    if (disposed) return Promise.resolve(false)
    const family = options.getFamily()
    if (family !== state.value.family) {
      rememberCurrentModel()
      const stored = readDrawingSettings(family)
      reconcilingSettings = true
      try {
        patchState({ ...stored, family, characterLoraEnabled: stored?.characterLoraEnabled ?? true })
        defaultsAppliedFor = stored?.modelId ?? null
        teaCacheSettingsTouched = Boolean(stored); loraStrengthTouched = Boolean(stored)
      } finally { reconcilingSettings = false }
    }
    const owner = runtimeResourceIdentity()
    if (!checkedStatus && statusRequest && statusRefresh && statusOwner === owner) return statusRefresh
    const recent = lastStatus?.owner === owner && performance.now() - lastStatus.observedAt < 1000
      ? lastStatus.data : undefined
    // Superseding discovery still belongs to the pending read's edit baseline.
    if (!statusRequest) refreshSettingsRevision = settingsRevision
    statusRequest?.abort()
    const controller = new AbortController()
    statusRequest = controller
    statusOwner = owner
    statusRefresh = readBackendStatus(controller, statusEpoch, refreshSettingsRevision, owner, checkedStatus, recent)
    return statusRefresh
  }

  async function readBackendStatus(controller: AbortController, epoch: number, initialSettingsRevision: number,
    owner: string, checkedStatus?: AnimaStatusResponse, recent?: AnimaStatusResponse): Promise<boolean> {
    const latest = () => epoch === statusEpoch && statusRequest !== controller ? statusRefresh ?? false : false
    try {
      const data = checkedStatus ?? recent ?? await client.request<AnimaStatusResponse>('/api/creative/status', {
        cache: 'no-store', signal: controller.signal, timeoutMs: 10_000,
        validate: value => value.ok === true,
      })
      if (statusRequest !== controller || controller.signal.aborted) return latest()
      if (runtimeResourceIdentity() !== owner) return false
      if (checkedStatus || !recent) lastStatus = { owner, observedAt: performance.now(), data }
      cachedCatalog = { owner, data }
      const { family, provider, styleLoras, visibleModels, modelIdCurrent, endfield, familyLoras, selectedModel } = projectStatus(data)
      const loraId = !options.isPopular() && state.value.characterLoraEnabled === false ? '' : familyLoras.some(lora => lora.id === state.value.loraId)
        ? state.value.loraId
        : (familyLoras[0]?.id || '')
      // Keep custom sizes across status refreshes while the model accepts them.
      let width = state.value.width
      let height = state.value.height
      if (selectedModel?.sizes?.length && !supportsDrawingSize(selectedModel, `${width}x${height}`)) {
        const [nextWidth, nextHeight] = String(selectedModel.sizes[0]).split('x').map(Number)
        if (Number.isInteger(nextWidth) && Number.isInteger(nextHeight)) { width = nextWidth; height = nextHeight }
      }
      /**
       * 底模默认值只在「换底模」时才重施（2026-08-30 UX 审计 P0-2）。
       *
       * 原实现每次心跳都无条件把 steps/cfg/sampler/scheduler 写成
       * selectedModel.defaults：底模没变时 defaults 是常量，用户把 CFG 从 5
       * 调到 7.5，15 秒内就被静默改回 5；styleLoraId 更是每次心跳无条件置空。
       * 现在：首次拉取 / 底模真的变了（用户换的，或原底模从后端消失导致的回落）
       * 才套用默认值，其余心跳只更新在线状态与候选列表。
       */
      const modelChanged = state.value.modelId !== modelIdCurrent
      const shouldApplyDefaults = (defaultsAppliedFor !== modelIdCurrent || (state.value.provider && state.value.provider !== provider)) && settingsRevision === initialSettingsRevision
      const rememberedModel = shouldApplyDefaults && modelIdCurrent ? getModelMemory(family, modelIdCurrent) : null
      if (modelChanged && state.value.modelId) rememberCurrentModel()
      // 风格 LoRA 只在候选里已经不存在时才清空，而不是每 15 秒清一次
      reconcilingSettings = true
      try {
        patchState({
          ...backendReadiness(data, selectedModel, family, visibleModels.length, familyLoras.length),
          models: visibleModels, loras: familyLoras, allLoras: Array.isArray(data.loras) ? data.loras : [], styleLoras, ...catalogStyleSelection(styleLoras), modelId: modelIdCurrent, loraId, width, height,
          ...(endfield && loraId === endfield.loraId && state.value.loraId !== loraId ? { loraStrength: endfield.loraStrength } : {}),
          family,
          ...(shouldApplyDefaults
            ? (rememberedModel
                ? resolveModelPatch(selectedModel, family, modelIdCurrent, provider, styleLoras)
                : modelDefaults(selectedModel, provider, modelChanged))
            : {}),
        })
        if (rememberedModel) {
          teaCacheSettingsTouched = true
          loraStrengthTouched = true
        }
        // An edit during discovery owns these defaults for this model, including later polls.
        defaultsAppliedFor = modelIdCurrent
        patchState(resolveCharacterLora(options.getCharacter(), familyLoras, modelIdCurrent, visibleModels))
      } finally { reconcilingSettings = false }
      persistSettings()
      return true
    } catch (error) {
      if (statusRequest !== controller || controller.signal.aborted) return latest()
      if (error instanceof ApiClientError && error.kind === 'aborted') return false
      patchState({ online: false, managedStartAvailable: false, automaticMaskAvailable: false, automaticMaskStatus: undefined, autoHiresModel: undefined, checkMsg: error instanceof Error ? tComposablesGeneration('uasStatusUnconfirmedErr', { error: error.message }) : tComposablesGeneration('uasStatusUnconfirmed') })
      return true
    } finally {
      if (statusRequest === controller) statusRequest = null
    }
  }

  function startStatusPolling() {
    stopStatusPolling()
    if (disposed) return
    let initial = true
    stopStatusVisibility = observeWindowVisibility(visible => {
      statusVisible = visible
      if (initial) { initial = false; if (visible) statusPolling.start(); return }
      statusVisibilityChanged()
    })
  }

  function statusVisibilityChanged() {
    if (!statusVisible) {
      statusPolling.stop()
      discardStatusRead()
    } else if (!statusPolling.isActive()) {
      statusPolling.start()
      void refreshBackend()
    }
  }

  function stopStatusPolling() {
    statusPolling.stop()
    stopStatusVisibility?.()
    stopStatusVisibility = undefined
  }

  function discardStatusRead() {
    statusEpoch++
    lastStatus = undefined
    statusRefresh = null
    statusRequest?.abort()
    statusRequest = null
  }

  /** Health discovery is separate from accepted-job observation and result recovery. */
  function pauseStatusPolling() {
    stopStatusPolling()
    discardStatusRead()
  }

  function resetResult() {
    patchState({ result: null, job: null, progress: null, elapsedSeconds: 0, progressText: '', currentNode: null, resultContext: null })
  }

  function clearResult() {
    const previous = state.value.result
    if (previous) URL.revokeObjectURL(previous.url)
    resetResult()
  }

  /** generate 提交前调用：当前结果移入 stash（所有权移交，不 revoke）。 */
  function stashCurrentResult() {
    const current = state.value.result
    if (!current) return // 连续失败重试仍保留最近一次成功成片。
    if (stashedResult.value && stashedResult.value.result.url !== current.url) {
      URL.revokeObjectURL(stashedResult.value.result.url)
    }
    stashedResult.value = { result: current, context: state.value.resultContext ?? null }
    resetResult()
  }

  /** 新结果成功：stash 被超越，释放其 blob URL。 */
  function discardStashedResult() {
    if (stashedResult.value) URL.revokeObjectURL(stashedResult.value.result.url)
    stashedResult.value = null
  }

  /** 失败/取消后找回上一张：stash 回舞台，错误态复位为「已恢复」。 */
  function restoreStashedResult(): boolean {
    if (['submitting', 'running', 'cancelling'].includes(state.value.phase)) return false
    const stashed = stashedResult.value
    if (!stashed) return false
    stashedResult.value = null
    patchState({
      result: stashed.result,
      job: stashed.result.metadata,
      resultContext: stashed.context,
      phase: 'succeeded',
      progress: 1,
      statusText: tComposablesGeneration('uasRestoredStashed'),
      errorMsg: '',
      errorReport: null,
    })
    return true
  }

  function captureSubmission(overrides: Partial<AnimaRequest> = {}): AnimaSubmission | null {
    if (disposed || BUSY_PHASES.includes(state.value.phase)) return null
    const request = options.getRequest()
    return request ? JSON.parse(JSON.stringify({ family: state.value.family, request: { ...request, ...overrides }, context: options.getSubmitContext?.() ?? null })) as AnimaSubmission : null
  }

  const task = useAnimaTask(options, client, state, { capture: captureSubmission, patch: patchState,
    stash: stashCurrentResult, discardStashed: discardStashedResult })

  // Surface direct single-image Anima/Krea 2 runs in TaskCenter when the workspace
  // runtime task queue is inactive; useTrackedTask automatically yields when active.
  useTrackedTask(() => {
    const current = state.value
    const activeModel = current.models.find(model => model.id === current.modelId)
    const engineLabel = current.family === 'krea2' ? 'Krea 2' : 'Anima'
    const modelLabel = activeModel?.label || current.modelId
    const status = BUSY_PHASES.includes(current.phase) ? 'running'
      : current.phase === 'succeeded' ? 'succeeded'
        : current.phase === 'cancelled' ? 'cancelled'
          : current.phase === 'failed' ? 'failed'
            : 'idle'
    return {
      kind: 'image',
      title: modelLabel ? tComposablesGeneration('uasTaskTitleModel', { engine: engineLabel, model: modelLabel }) : tComposablesGeneration('uasTaskTitle', { engine: engineLabel }),
      status,
      message: current.errorMsg || current.progressText || current.statusText || '',
      progress: typeof current.progress === 'number' && Number.isFinite(current.progress) ? Math.round(current.progress * 100) : null,
      route: '/prompt-builder',
      resultRoute: current.phase === 'succeeded' && current.result ? '/prompt-builder' : undefined,
    }
  }, { cancel: () => task.cancel() }, () => state.value.phase !== 'idle')

  /** Leaving releases page observations and URLs; accepted execution belongs to the service. */
  function dispose() {
    disposed = true
    cachedCatalog = undefined
    stopSettingsWatch()
    stopTeaCacheWatch()
    pauseStatusPolling()
    task.dispose()
    const result = state.value.result
    if (result) URL.revokeObjectURL(result.url)
    // stash 一并释放（blob 本体已在成功时写入临时成片记录，可跨页找回）。
    discardStashedResult()
  }

  // 在组件上下文里自动挂载清理；被普通函数调用时（非组件消费者）跳过
  if (getCurrentInstance()) onUnmounted(dispose)

  return {
    state,
    // Status discovery also saves defaults; only the pre-discovery record belongs to a prior visit.
    hadSavedSettings: savedSettings !== null,
    getSettingsRevision,
    modelId,
    patchState,
    restoreSettings,
    syncCharacter,
    applyModel,
    resetModelDefaults,
    refreshBackend,
    startStatusPolling,
    stopStatusPolling,
    pauseStatusPolling,
    ...task,
    captureSubmission,
    clearResult,
    dispose,
    stashedResult,
    restoreStashedResult,
    discardStashedResult,
  }
}
