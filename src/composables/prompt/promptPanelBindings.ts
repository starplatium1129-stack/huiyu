import { LIVE_ANIMA_MODEL } from '@/config/animaPreview'
import {
  computed, inject, reactive, toRef, type ComputedRef, type InjectionKey, type Ref, nextTick,
  onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch, type Component,
} from 'vue'
import type { InpaintSource } from '@/components/inpaint/useInpaintImageSource'
import type { AnimaCompositionBindings } from '@/composables/generation/useAnimaComposition'
import type { useAnimaInpaint } from '@/composables/generation/useAnimaInpaint'
import type { useAnimaSession } from '@/composables/generation/useAnimaSession'
import type { useLegacySdTasks } from '@/composables/generation/useLegacySdTasks'
import type { useDirectorDerived } from '@/composables/scene/directorScenes'
import type { useDirectorEngine } from '@/composables/scene/useDirectorEngine'
import type { useDirectorPopular } from '@/composables/scene/useDirectorPopular'
import type { useCompareSnapshots, CompareSide, ResultSnapshot } from '@/composables/prompt/usePromptResultActions'
import { useTaskCenter } from '@/composables/useTaskCenter'
import type { useUnifiedPromptAssembly } from '@/composables/useUnifiedPromptAssembly'
import type { DrawEngine } from '@/storage/settingsRepository'
import type { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import type { useSceneStore } from '@/stores/sceneStore'
import type { AnimaPhase } from '@/types/anima'
import type { PromptBatchRunnersDeps } from './usePromptBatchRunners'
import type { usePromptMaterials, VoiceStudioHandle } from './usePromptLifecycle'
import type { usePromptSdQueue } from './usePromptSdQueue'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

export const BUSY_HINT = computed(() => tComposablesPrompt('ppbBusyHint'))

// ── Drawing Navigation Injection ─────────────────────────────────────────────

export type DrawingEngine = 'anima' | 'krea2' | 'moss' | 'qwen'

interface DrawingNavigation {
  mode: Readonly<Ref<'moss' | 'qwen' | null>>
  selectEngine: (engine: DrawingEngine) => Promise<void>
  editImage: (url: string) => Promise<void>
  openRecentQwen: (kind: 'artwork' | 'job', id: string) => Promise<boolean>
  importing: Ref<boolean>
  openingEditor: Ref<boolean>
  error: Ref<string>
}

export const drawingNavigationKey: InjectionKey<DrawingNavigation> = Symbol('drawing-navigation')

export function useDrawingNavigation() {
  const navigation = inject(drawingNavigationKey)
  if (!navigation) throw new Error(tComposablesPrompt('ppbStudioOnly'))
  return navigation
}

/** Workspace tools initialize only after intent survives their module import. */
export function useDeferredToolLauncher(load: () => Promise<{ default: Component }>, disabled: () => boolean, onError: () => void) {
  const host = ref<HTMLElement | null>(null)
  const panel = shallowRef<Component | null>(null)
  const loading = ref(false), requested = ref(false), open = ref(false)
  let available: Component | null = null, active = true, disposed = false
  watch(disabled, value => { if (value) requested.value = false }, { flush: 'sync' })

  function dismissPending(event: Event) {
    if (!event.composedPath().includes(host.value as HTMLElement)) requested.value = false
  }
  function pendingKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    event.preventDefault(); event.stopPropagation(); requested.value = false
  }
  function stopListening() {
    document.removeEventListener('pointerdown', dismissPending, true)
    document.removeEventListener('focusin', dismissPending, true)
    document.removeEventListener('keydown', pendingKey, true)
  }
  watch([loading, requested], ([pending, wantsOpen]) => {
    stopListening()
    if (!active || !pending || !wantsOpen) return
    document.addEventListener('pointerdown', dismissPending, { capture: true, passive: true })
    document.addEventListener('focusin', dismissPending, true)
    document.addEventListener('keydown', pendingKey, true)
  }, { flush: 'sync' })
  function focusTrigger() { host.value?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true }) }
  async function toggle() {
    if (disabled()) return
    requested.value = !requested.value
    if (loading.value || !requested.value) return
    loading.value = true
    try {
      const component = available ?? (await load()).default
      if (disposed) return
      available = component
      if (!active || !requested.value) return
      const ownedFocus = Boolean(host.value?.contains(document.activeElement))
      panel.value = available
      await nextTick()
      if (!active || disposed) return
      // The ready trigger must own focus before its popover hands off to a dialog.
      if (requested.value || ownedFocus && document.activeElement === document.body) focusTrigger()
      open.value = requested.value
      requested.value = false
    } catch {
      const notify = requested.value && active && !disposed
      requested.value = false
      if (notify) onError()
    } finally { if (!disposed) loading.value = false }
  }
  onActivated(() => { active = true })
  onDeactivated(() => { active = false; requested.value = false; open.value = false; stopListening() })
  onBeforeUnmount(() => { disposed = true; active = false; stopListening() })
  function update(value: boolean) { open.value = value }
  return { host, panel, loading, requested, open, toggle, update }
}

// ── Generation Presentation ──────────────────────────────────────────────────

export interface GenerationPresentation {
  phase: AnimaPhase | 'preparing'
  message: string
  progress: number | null
  previewUrl?: string | null
  resultRead?: 'reading' | 'retry'
  needsReview: boolean
  completed: boolean
  canRetryCancellation: boolean
  review(): void
}

/** Presentation follows receipts and preparation; it never advances task state. */
export function useGenerationPresentation(
  engine: Pick<ReturnType<typeof useDirectorEngine>,
    'generationPhase' | 'generationStatusText' | 'generationRunningText' | 'generationProgress' | 'generationPreview' | 'generationNeedsReview' | 'generationError'>,
  preparation: () => string,
  completed: () => boolean,
  review: () => void = openGenerationTasks,
) {
  return computed<GenerationPresentation>(() => {
    const preparing = preparation(), phase = preparing ? 'preparing' : engine.generationPhase.value
    const needsReview = !preparing && engine.generationNeedsReview.value
    const value = engine.generationProgress.value
    // Native stages and step counts are product copy; other provider node names stay diagnostic.
    const runningMessage = phase === 'running' && !needsReview ? engine.generationRunningText.value || tComposablesPrompt('ppbDrawing') : ''
    return {
      phase, needsReview, review, completed: !preparing && phase === 'succeeded' && completed(),
      canRetryCancellation: phase === 'cancelling' && Boolean(engine.generationError.value),
      message: preparing || runningMessage || engine.generationStatusText.value || ({ submitting: tComposablesPrompt('ppbSubmitting'), cancelling: tComposablesPrompt('ppbCancelling') } as Partial<Record<AnimaPhase, string>>)[phase as AnimaPhase] || '',
      progress: phase === 'running' && typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null,
      previewUrl: phase === 'running' ? engine.generationPreview.value : null,
    }
  })
}

export function openGenerationTasks() { useTaskCenter().opened.value = true }

// ── Per-Panel Binding Contracts & Projection ─────────────────────────────────

type Store = ReturnType<typeof usePromptBuilderStore>
type SceneStore = ReturnType<typeof useSceneStore>
type Anima = ReturnType<typeof useAnimaSession>
type Engine = ReturnType<typeof useDirectorEngine>
type Derived = ReturnType<typeof useDirectorDerived>
type Popular = ReturnType<typeof useDirectorPopular>
type Materials = ReturnType<typeof usePromptMaterials>
type Queue = ReturnType<typeof usePromptSdQueue>
type Assembly = ReturnType<typeof useUnifiedPromptAssembly>
type Inpaint = ReturnType<typeof useAnimaInpaint>
type Compare = ReturnType<typeof useCompareSnapshots<ResultSnapshot>>
type LegacySd = ReturnType<typeof useLegacySdTasks>

/** Ref identities are shared with their owners; each async panel receives only its own contract. */
export interface PromptMaterialBindings extends
  Pick<Derived, 'availableScenes' | 'visibleScenes' | 'personaCoreCount' | 'curatedCount' | 'personaCoreIds'>,
  Pick<Popular, 'popularBlueprintPool' | 'blueprintCategories' | 'recommendedBlueprints' | 'filteredPopularBlueprints' | 'popularCategory' | 'showAllBlueprints' | 'selectBlueprint' | 'rotateBlueprintSet' | 'toggleBlueprintList'>,
  Pick<Materials, 'sceneCollection' | 'sceneLimit' | 'setSceneCollection' | 'selectScene'> {
  retryInitialization: () => Promise<void>
}

export interface PromptRenderBindings extends
  Pick<Engine, 'displayResultUrl' | 'generationBusy' | 'generationPresetSummary' | 'setDrawEngine' | 'supportsDualCharacter' | 'selectAnimaModel' | 'displayResultSeed' | 'animaNoLoraMode' | 'currentCapabilities'>,
  Pick<Popular, 'managedRoute' | 'applyManagedRoute'>,
  Pick<Derived, 'vramHint' | 'vramLevel' | 'baseResolutionRisk' | 'baseResolutionHint' | 'canUseFaceDetailer'> {
  pb: Pick<Store, 'directorMode' | 'history' | 'subject' | 'isPopular' | 'char' | 'castRequiresNoLora' | 'visualDescription' | 'sdModelName' | 'sdParams' | 'markParamTouched'>
  drawEngine: Ref<DrawEngine>
  animaState: Anima['state']
  generationPresentation: Readonly<Ref<GenerationPresentation>>
  patchAnimaState: Anima['patchState']
  resetAnimaDefaults: Anima['resetModelDefaults']
  refreshAnimaBackend: Anima['refreshBackend']
  engineTitle: (engine: DrawEngine) => string | undefined
  BUSY_HINT: Readonly<Ref<string>>
  reuseSuccessfulRecipe: (id: string | number) => Promise<void>
  reuseLastSeed: () => void
  resetSdParams: () => void
  retryAnima: () => void
}

export interface PromptStyleBindings {
  pb: Pick<Store, 'directorMode' | 'artistStyleIds' | 'currentCuratedArtistStyles' | 'setArtistStyleIds'>
  drawEngine: Ref<DrawEngine>
  onArtistLimitReached: (max: number) => void
}

export interface PromptHealthBindings {
  structuredPlan: Assembly['structuredPlan']
  loraText: Readonly<Ref<string>>
  previewPromptView: Assembly['previewPrompt']
  previewContext: Assembly['previewContext']
  modelProfileView: Assembly['modelProfile']
  reportView: Assembly['promptReport']
  artViolationsView: Assembly['artViolations']
  copyPrompt: () => Promise<boolean>
  saveDraft: Store['saveDraft']
}

export interface PromptDeliveryBindings extends Pick<Engine, 'generationBusy'> {
  pb: Pick<Store, 'char' | 'activeScene' | 'story'>
  voiceStudioRef: Ref<VoiceStudioHandle | null>
  legacyProgress: Readonly<Ref<number | null>>
  animaOnline: Readonly<Ref<boolean>>
  scenes: Readonly<Ref<ReturnType<PromptBatchRunnersDeps['sceneBlueprints']>>>
  sdQueue: Pick<Queue['sdQueue'], 'total' | 'done' | 'paused' | 'activeJob' | 'queue' | 'pause' | 'resume' | 'clear' | 'remove'>
  BUSY_HINT: Readonly<Ref<string>>
  autoSaveToGallery: Ref<boolean>
  batchRunning: Ref<boolean>
  batchOpen: Ref<boolean>
  queuePausedReason: Readonly<Ref<string>>
  batchPanelDeps: PromptBatchRunnersDeps
}

export interface PromptDialogBindings extends Pick<Engine, 'displayResultSeed' | 'generationBusy'>,
  Pick<Inpaint, 'inpaintOpen' | 'inpaintCharacter' | 'handleInpaintSubmit'>,
  Pick<Compare, 'prevResult' | 'lastResult' | 'compareOpen'> {
  inpaintProvider: Readonly<Ref<'comfy' | 'native' | undefined>>
  inpaintActiveModelId: Readonly<Ref<string>>
  inpaintLiveModelAvailable: Readonly<Ref<boolean>>
  inpaintAvailableLoras: Readonly<Ref<string[]>>
  inpaintLoraStrength: Readonly<Ref<number | null>>
  inpaintCharacterLoraEnabled: Readonly<Ref<boolean>>
  inpaintManagedStartAvailable: Readonly<Ref<boolean>>
  inpaintAutomaticMaskAvailable: Readonly<Ref<boolean>>
  inpaintAutomaticMaskStatus: Readonly<Ref<import('@/types/anima').ComfyNodeReadiness | undefined>>
  inpaintPreparing: Readonly<Ref<boolean>>
  inpaintImageSource: Readonly<Ref<InpaintSource>>
  negativePrompt: Assembly['negativePrompt']
  closeCompare: Compare['close']
  compareSaving: Readonly<Ref<Record<CompareSide, boolean>>>
  saveCompareSnapshot: (side: CompareSide) => Promise<void>
  applyCompareSeed: (seed: number, side: CompareSide) => void
}

interface PromptWorkspaceBindingsDeps {
  pb: Store
  sceneStore: SceneStore
  sd: LegacySd
  drawEngine: Ref<DrawEngine>
  currentCharacterId: Readonly<Ref<string>>
  animaSession: Anima
  engine: Engine
  generationBusy: ComputedRef<boolean>
  generationPresentation: Readonly<Ref<GenerationPresentation>>
  unified: Assembly
  materials: Materials
  sdQueue: Queue['sdQueue']
  runJob: Queue['runJob']
  inpaint: Pick<Inpaint, 'inpaintOpen' | 'inpaintCharacter' | 'handleInpaintSubmit'>
  compare: Pick<Compare, 'prevResult' | 'lastResult' | 'compareOpen' | 'close'>
  compareSaving: Readonly<Ref<Record<CompareSide, boolean>>>
  saveCompareSnapshot: (side: CompareSide) => Promise<void>
  applyCompareSeed: (seed: number, side: CompareSide) => void
  displayedResultHistoryId: Readonly<Ref<string | number | null>>
  inpaintPreparing: Ref<boolean>
  compositionPreparing: Ref<boolean>
  cancelCompositionPreparation: Ref<(() => void) | null>
  voiceStudioRef: Ref<VoiceStudioHandle | null>
  autoSaveToGallery: Ref<boolean>
  batchRunning: Ref<boolean>
  batchOpen: Ref<boolean>
  engineTitle: (engine: DrawEngine) => string | undefined
  resetSdParams: () => void
  reuseSuccessfulRecipe: (id: string | number) => Promise<void>
  reuseLastSeed: () => void
  retryAnima: () => void
  onArtistLimitReached: (max: number) => void
  copyPrompt: () => Promise<boolean>
  queuePausedReason: Readonly<Ref<string>>
  retryInitialization: () => Promise<void>
}

/** Projects workspace state into explicit per-panel capability contracts. */
export function createPromptWorkspaceBindings(deps: PromptWorkspaceBindingsDeps) {
  const {
    pb, sceneStore, sd, drawEngine, currentCharacterId, animaSession, engine,
    generationBusy, generationPresentation, unified, materials, sdQueue, runJob,
    inpaint, compare, compareSaving, saveCompareSnapshot, applyCompareSeed, displayedResultHistoryId, inpaintPreparing, compositionPreparing,
    cancelCompositionPreparation, voiceStudioRef, autoSaveToGallery, batchRunning, batchOpen,
    engineTitle, resetSdParams, reuseSuccessfulRecipe, reuseLastSeed, retryAnima,
    onArtistLimitReached, copyPrompt, queuePausedReason, retryInitialization,
  } = deps

  const animaState = animaSession.state

  // ── 多场景批量出图（编排由 BatchSceneDrawPanel 持有，宿主只注入依赖快照）──
  const batchPanelDeps: PromptBatchRunnersDeps = {
    pb,
    sd,
    negativePrompt: unified.negativePrompt,
    animaState,
    runJob,
    sceneBlueprints: () => sceneStore.sceneBlueprints,
    scenes: () => pb.scenes,
    currentPlan: () => unified.structuredPlan.value,
    popularCharacters: () => sceneStore.popularCharacters,
    currentLivePrompt: () => unified.positivePrompt.value,
  }

  const compositionBindings: AnimaCompositionBindings = {
    state: animaState,
    busy: generationBusy,
    preparing: compositionPreparing,
    cancelPreparation: cancelCompositionPreparation,
    contextKey: computed(() => JSON.stringify([drawEngine.value, currentCharacterId.value, pb.projectId, animaState.value.modelId, animaState.value.width, animaState.value.height])),
    capture: animaSession.captureSubmission,
    generate: animaSession.generate,
    flash: message => pb.flash(message),
  }

  // Each lazy panel receives a stable, explicit capability surface. Store fields are
  // projected with toRef, so writes still reach the single existing state owner.
  const materialBindings: PromptMaterialBindings = {
    popularBlueprintPool: materials.popular.popularBlueprintPool,
    blueprintCategories: materials.popular.blueprintCategories,
    recommendedBlueprints: materials.popular.recommendedBlueprints,
    filteredPopularBlueprints: materials.popular.filteredPopularBlueprints,
    popularCategory: materials.popular.popularCategory,
    showAllBlueprints: materials.popular.showAllBlueprints,
    availableScenes: materials.derived.availableScenes,
    visibleScenes: materials.derived.visibleScenes,
    sceneCollection: materials.sceneCollection,
    personaCoreCount: materials.derived.personaCoreCount,
    curatedCount: materials.derived.curatedCount,
    personaCoreIds: materials.derived.personaCoreIds,
    sceneLimit: materials.sceneLimit,
    selectBlueprint: materials.popular.selectBlueprint,
    rotateBlueprintSet: materials.popular.rotateBlueprintSet,
    toggleBlueprintList: materials.popular.toggleBlueprintList,
    setSceneCollection: materials.setSceneCollection,
    selectScene: materials.selectScene,
    retryInitialization,
  }

  const renderBindings: PromptRenderBindings = {
    pb: reactive({
      directorMode: toRef(pb, 'directorMode'),
      history: toRef(pb, 'history'),
      subject: toRef(pb, 'subject'),
      isPopular: toRef(pb, 'isPopular'),
      char: toRef(pb, 'char'),
      visualDescription: toRef(pb, 'visualDescription'),
      castRequiresNoLora: toRef(pb, 'castRequiresNoLora'),
      sdModelName: toRef(pb, 'sdModelName'),
      sdParams: toRef(pb, 'sdParams'),
      markParamTouched: pb.markParamTouched,
    }),
    displayResultUrl: engine.displayResultUrl,
    generationBusy,
    generationPresentation,
    animaState,
    drawEngine,
    generationPresetSummary: engine.generationPresetSummary,
    managedRoute: materials.popular.managedRoute,
    applyManagedRoute: materials.popular.applyManagedRoute,
    reuseSuccessfulRecipe,
    engineTitle,
    setDrawEngine: engine.setDrawEngine,
    supportsDualCharacter: engine.supportsDualCharacter,
    currentCapabilities: engine.currentCapabilities,
    BUSY_HINT,
    selectAnimaModel: engine.selectAnimaModel,
    displayResultSeed: engine.displayResultSeed,
    reuseLastSeed,
    resetSdParams,
    animaNoLoraMode: engine.animaNoLoraMode,
    patchAnimaState: animaSession.patchState,
    resetAnimaDefaults: animaSession.resetModelDefaults,
    refreshAnimaBackend: animaSession.refreshBackend,
    retryAnima,
    vramHint: materials.derived.vramHint,
    vramLevel: materials.derived.vramLevel,
    baseResolutionRisk: materials.derived.baseResolutionRisk,
    baseResolutionHint: materials.derived.baseResolutionHint,
    canUseFaceDetailer: materials.derived.canUseFaceDetailer,
  }

  const styleBindings: PromptStyleBindings = {
    pb: reactive({
      directorMode: toRef(pb, 'directorMode'),
      artistStyleIds: toRef(pb, 'artistStyleIds'),
      currentCuratedArtistStyles: toRef(pb, 'currentCuratedArtistStyles'),
      setArtistStyleIds: pb.setArtistStyleIds,
    }),
    drawEngine,
    onArtistLimitReached,
  }

  const healthBindings: PromptHealthBindings = {
    structuredPlan: unified.structuredPlan,
    loraText: computed(() => {
      if (drawEngine.value === 'sd') {
        return pb.isPopular ? '' : unified.studio.loraSpecs.value.map(spec => `${spec.name}:${spec.weight}`).join(' · ')
      }
      const request = engine.buildAnimaRequest(true)
      return request?.loraId ? `${request.loraId}${request.loraStrength == null ? '' : `:${request.loraStrength}`}` : ''
    }),
    previewPromptView: unified.previewPrompt,
    previewContext: unified.previewContext,
    modelProfileView: unified.modelProfile,
    reportView: unified.promptReport,
    artViolationsView: unified.artViolations,
    copyPrompt,
    saveDraft: pb.saveDraft,
  }

  const deliveryBindings: PromptDeliveryBindings = {
    pb: reactive({
      char: toRef(pb, 'char'),
      activeScene: toRef(pb, 'activeScene'),
      story: toRef(pb, 'story'),
    }),
    voiceStudioRef,
    legacyProgress: computed(() => sd.progress.value === null ? null : sd.progress.value / 100),
    animaOnline: computed(() => animaState.value.online),
    scenes: toRef(sceneStore, 'sceneBlueprints'),
    generationBusy,
    sdQueue: {
      total: sdQueue.total,
      done: sdQueue.done,
      paused: sdQueue.paused,
      activeJob: sdQueue.activeJob,
      queue: sdQueue.queue,
      pause: sdQueue.pause,
      resume: sdQueue.resume,
      clear: sdQueue.clear,
      remove: sdQueue.remove,
    },
    BUSY_HINT,
    autoSaveToGallery,
    batchRunning,
    batchOpen,
    queuePausedReason,
    batchPanelDeps,
  }

  const dialogBindings: PromptDialogBindings = {
    inpaintProvider: computed(() => animaState.value.provider),
    inpaintActiveModelId: computed(() => animaState.value.modelId),
    inpaintLiveModelAvailable: computed(() => animaState.value.models.some(model =>
      model.id === LIVE_ANIMA_MODEL && model.available === true && model.zeroPython === true)),
    inpaintAvailableLoras: computed(() => (animaState.value.allLoras ?? animaState.value.loras)
      .filter(lora => lora.available !== false)
      .map(lora => lora.id)),
    inpaintLoraStrength: computed(() => animaState.value.loraStrength),
    inpaintCharacterLoraEnabled: computed(() => animaState.value.characterLoraEnabled !== false),
    inpaintManagedStartAvailable: computed(() => animaState.value.managedStartAvailable === true),
    inpaintAutomaticMaskAvailable: computed(() => animaState.value.automaticMaskAvailable === true),
    inpaintAutomaticMaskStatus: computed(() => animaState.value.automaticMaskStatus),
    inpaintImageSource: computed(() => ({
      url: engine.displayResultUrl.value,
      blob: animaState.value.result?.blob,
      historyId: displayedResultHistoryId.value,
    })),
    generationBusy,
    inpaintPreparing,
    prevResult: compare.prevResult,
    inpaintOpen: inpaint.inpaintOpen,
    compareOpen: compare.compareOpen,
    displayResultSeed: engine.displayResultSeed,
    lastResult: compare.lastResult,
    closeCompare: compare.close,
    compareSaving,
    saveCompareSnapshot,
    applyCompareSeed,
    negativePrompt: unified.studioNegative,
    inpaintCharacter: inpaint.inpaintCharacter,
    handleInpaintSubmit: inpaint.handleInpaintSubmit,
  }

  return {
    batchPanelDeps,
    compositionBindings,
    materialBindings,
    renderBindings,
    styleBindings,
    healthBindings,
    deliveryBindings,
    dialogBindings,
  }
}
