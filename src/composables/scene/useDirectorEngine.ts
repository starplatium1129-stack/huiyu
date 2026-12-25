import { computed, type Ref } from 'vue'
import {
  closestSupportedSize,
  type AnimaRequest,
} from '@/composables/generation/useAnimaSession'
import type { useAnimaSession } from '@/composables/generation/useAnimaSession'
import type { useUnifiedPromptAssembly } from '@/composables/useUnifiedPromptAssembly'
import type { AnimaPhase, AnimaResult } from '@/types/anima'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { resolveDrawCapabilities } from '@/utils/drawCapabilities'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import { buildAnimaRequest as buildBoundAnimaRequest } from '@/composables/generation/animaRequest'
import {
  DRAW_ENGINE_SETTING,
  settingsRepository,
  type DrawEngine,
} from '@/storage/settingsRepository'
import { tComposablesScene } from '@/i18n/composablesScene'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type AnimaSession = ReturnType<typeof useAnimaSession>
type UnifiedAssembly = ReturnType<typeof useUnifiedPromptAssembly>

export interface UseDirectorEngineInput {
  pb: PromptBuilderStore
  /** 出图尺寸（视图/参数面板共享的可写 ref，由宿主持有） */
  sdSize: Ref<string>
  /** 激活引擎：持久化 UI 设置，ref 由宿主持有，切换动作在本模块内收口 */
  drawEngine: Ref<DrawEngine>
  animaState: AnimaSession['state']
  patchAnimaState: AnimaSession['patchState']
  refreshAnimaBackend: AnimaSession['refreshBackend']
  syncAnimaCharacter: AnimaSession['syncCharacter']
  applyModel: AnimaSession['applyModel']
  cancelAnimaJob: AnimaSession['cancel']
  clearAnimaResult: AnimaSession['clearResult']
  /** 组装层输出：宿主在组装 composables 创建后注入（引擎请求装配的懒依赖） */
  livePrompt: UnifiedAssembly['positivePrompt']
  effectiveNegative: UnifiedAssembly['negativePrompt']
  modelProfileView: UnifiedAssembly['modelProfile']
  flash: (message: string) => void
}

/**
 * 导演台跨引擎协调层（2026-08-28 编排下沉，照 useAnimaInpaint 的依赖注入样板）：
 * 引擎切换守卫、能力表、在线/进度/错误聚合展示、Anima 请求装配与推荐尺寸收敛。
 * 只做协调与派生，不持有历史（usePromptHistoryApply）与深链（usePromptDeepLink）生命周期。
 */
export function useDirectorEngine(input: UseDirectorEngineInput) {
  const {
    pb,
    sdSize,
    drawEngine,
    animaState,
    patchAnimaState,
    refreshAnimaBackend,
    syncAnimaCharacter,
    applyModel,
    cancelAnimaJob,
    clearAnimaResult,
    livePrompt,
    effectiveNegative,
    modelProfileView,
    flash,
  } = input

  /** 当前引擎/底模能力表：UI 与请求组装统一从这里判断，不再散落写 engine === '...'。 */
  const currentCapabilities = computed(() => {
    const selected = animaState.value.models.find(model => model.id === animaState.value.modelId)
    const caps = resolveDrawCapabilities(
      drawEngine.value === 'krea2' ? 'krea2' : 'anima',
      modelProfileView.value,
      selected?.capabilities ?? null,
    )
    return isNoLoraNativeAnimaModel(selected) ? { ...caps, lora: false } : caps
  })

  /** 自由画面或热门角色在支持 noLora 的底模上不加载角色 LoRA。 */
  const animaNoLoraMode = computed(() => {
    if (drawEngine.value === 'anima' && pb.castRequiresNoLora) return true
    if (!pb.isPopular && !pb.isUnbound) return false
    if (!currentCapabilities.value.noLora) return false
    const selected = animaState.value.models.find(model => model.id === animaState.value.modelId)
    return selected?.capabilities?.noLora === true && !(pb.subject.kind === 'popular'
      && endfieldAnimaBinding(pb.subject.characterId, animaState.value.family, animaState.value.modelId))
  })

  /** 引擎按钮禁用态由能力表驱动（双人支持等）。 */
  function supportsDualCharacter(engine: DrawEngine): boolean {
    return resolveDrawCapabilities(engine).dualCharacter
  }

  function setDrawEngine(v: DrawEngine, options: { silent?: boolean; restoreExistingResult?: boolean } = {}) {
    if (v === 'sd') {
      flash(tComposablesScene('sdRetiredNotice'))
      return
    }
    if (options.restoreExistingResult) { drawEngine.value = v; return }
    if (!supportsDualCharacter(v) && pb.char === 'triad' && !pb.isPopular) {
      flash(tComposablesScene('dualUnsupported'))
      return
    }
    if (drawEngine.value === v) {
      return
    }
    try {
      settingsRepository.set(DRAW_ENGINE_SETTING, v)
    } catch {
      flash(tComposablesScene('saveEngineFailed'))
      return
    }
    drawEngine.value = v
    // Restore the new family's saved settings before reconciling the character with its catalog.
    void refreshAnimaBackend()
    syncAnimaCharacter(pb.char)
    if (!options.silent) flash(v === 'anima'
      ? (pb.isUnbound || !pb.isPopular && animaState.value.characterLoraEnabled === false ? tComposablesScene('switchedAnimaNoLora') : tComposablesScene('switchedAnimaLora'))
      : tComposablesScene('switchedKrea2'))
  }

  /** 保留底模支持的尺寸，超出范围时按画幅比例选择预设。 */
  function applyRecommendedSize(size: string) {
    const normalized = size.replace('×', 'x')
    sdSize.value = normalized
    const activeModel = animaState.value.models.find(model => model.id === animaState.value.modelId)
    const supported = closestSupportedSize(activeModel, normalized)
    const [width, height] = supported.split('x').map(Number)
    if (Number.isInteger(width) && Number.isInteger(height)) patchAnimaState({ width, height })
  }

  // ── 引擎统一结果：Anima 结果带不可变 job metadata，历史不再读取当前面板状态。
  function onAnimaResult(_result: AnimaResult) {}
  function clearDisplayedResult() {
    clearAnimaResult()
  }
  const displayResultUrl = computed(() => animaState.value.result?.url ?? '')
  const displayResultSeed = computed(() => animaState.value.result?.metadata.seed ?? null)

  const drawEngineLabel = computed(() => drawEngine.value === 'krea2' ? 'Krea 2' : 'Anima')
  const generationStatusText = computed(() => ['submitting', 'running'].includes(animaState.value.phase)
    ? animaState.value.progressText || animaState.value.statusText : animaState.value.statusText)
  const generationRunningText = computed(() => animaState.value.provider === 'native'
    ? generationStatusText.value : tComposablesScene('drawingInProgress'))
  const engineOnline = computed(() => {
    const ready = animaState.value.online || animaState.value.managedStartAvailable === true
    if (drawEngine.value === 'anima') {
      if (pb.castRequiresNoLora) return ready && currentCapabilities.value.noLora
      return ready && animaState.value.models.some(model => model.id === animaState.value.modelId && model.available !== false)
    }
    if (drawEngine.value === 'krea2') return ready && animaState.value.models.some(model => model.id === animaState.value.modelId && model.available !== false)
    return false
  })
  const generationBusy = computed(() => (['submitting', 'running', 'cancelling'] as string[]).includes(animaState.value.phase))
  const generationProgress = computed<number | null>(() => animaState.value.progress)
  const generationPreview = computed(() => animaState.value.previewDataUrl)
  const generationError = computed(() => animaState.value.errorMsg)
  const generationStopped = computed(() => animaState.value.phase === 'cancelled')
  const generationPhase = computed<AnimaPhase>(() => animaState.value.phase)
  const generationNeedsReview = computed(() => animaState.value.phase === 'failed' && animaState.value.backendStatus === 'unknown')
  const engineStatusText = computed(() =>
    animaState.value.checkMsg || tComposablesScene('engineDisconnected', { engine: drawEngineLabel.value }))

  let connectionCheck = 0
  async function recheckEngineConnection() {
    const check = ++connectionCheck, engine = drawEngine.value
    await refreshAnimaBackend()
    if (check === connectionCheck && drawEngine.value === engine) flash(animaState.value.checkMsg)
  }
  const generationPresetSummary = computed(() =>
    `${animaState.value.steps} steps · CFG ${animaState.value.cfg} · ${animaState.value.sampler} / ${animaState.value.scheduler} · ${animaState.value.width}×${animaState.value.height}`)

  function cancelGeneration() {
    void cancelAnimaJob()
  }

  // 去原生化的连带清理（2026-09-22）：原签名读 event.target.value，
  // 是原生 <select> 的产物；改用 StudioSelect 后回写的就是模型 id。
  function selectAnimaModel(modelId: string) {
    applyModel(modelId)
  }

  function updateAnimaPromptState() {
    patchAnimaState({
      prompt: livePrompt.value,
      negative: effectiveNegative.value,
    })
  }

  function buildAnimaRequest(preview = false): AnimaRequest | null {
    try {
      const request = buildBoundAnimaRequest({ subject: pb.subject, char: pb.char, state: animaState.value,
        multiCast: pb.castRequiresNoLora,
        profile: modelProfileView.value,
        prompt: livePrompt.value, negative: effectiveNegative.value })
      if (!preview) updateAnimaPromptState()
      return request
    } catch (error) {
      if (!preview) flash(error instanceof Error ? error.message : tComposablesScene('configCannotGenerate'))
      return null
    }
  }

  return {
    currentCapabilities,
    animaNoLoraMode,
    supportsDualCharacter,
    setDrawEngine,
    applyRecommendedSize,
    onAnimaResult,
    clearDisplayedResult,
    displayResultUrl,
    displayResultSeed,
    drawEngineLabel,
    generationStatusText,
    generationRunningText,
    engineOnline,
    generationBusy,
    generationProgress, generationPreview,
    generationError,
    generationStopped,
    generationPhase,
    generationNeedsReview,
    engineStatusText,
    recheckEngineConnection,
    generationPresetSummary,
    cancelGeneration,
    selectAnimaModel,
    updateAnimaPromptState,
    buildAnimaRequest,
  }
}
