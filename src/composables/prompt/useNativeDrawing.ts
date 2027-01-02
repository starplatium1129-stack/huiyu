import { useCompareSnapshots, type CompareSide, type ResultSnapshot } from '@/composables/prompt/usePromptResultActions'
import { runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { usePromptHistoryStore } from '@/stores/promptHistoryStore'
import { computed, effectScope, nextTick, onActivated, onDeactivated, onScopeDispose, ref, shallowRef, triggerRef, watch, type EffectScope } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDrawingNavigation, type GenerationPresentation } from './promptPanelBindings'
import type { usePromptWorkspace } from './usePromptWorkspace'
import { imageTaskArtworkId } from '@/composables/tasks/useImageTaskSession'
import { useQwenStudio } from '@/composables/generation/useQwenStudio'
import { useSdCppPrewarm } from './useSdCppPrewarm'
import { cancelSpeculative } from '@/api/speculativeApi'
import { recordImagePrepareMetric } from '@/utils/localDiagnostics'
import type { PromptPlan } from '@/types/prompt'

function nativeDrawingPrompt(plan: PromptPlan | null, description: string, negative: string) {
  const authored = description.trim()
  const tags = plan ? [...(!plan.subjectProse ? [...plan.identity, ...plan.characterTokens] : []), ...plan.copyrightTokens,
    ...plan.sceneVisualFragments, ...plan.emotion, ...plan.camera, ...plan.lighting, ...plan.palette, ...plan.composition, ...plan.manual] : []
  const facts = [...new Set(tags.map(value => value.replace(/<lora:[^>]+>/gi, '').replace(/\(([^():]+):[\d.]+\)/g, '$1').replace(/_/g, ' ').trim()).filter(Boolean))]
  const prose = plan ? [plan.subjectProse, plan.outfitProse, plan.scene?.promptProse || plan.sceneProse] : []
  const prompt = [...new Set([...prose, facts.join(', '), plan?.artistProse, authored].filter(Boolean))].join('\n')
  const exclude = [...new Set([negative, ...(plan?.negative ?? [])].flatMap(value => value.split(',')).map(value => value.trim()).filter(Boolean))].join(', ')
  return { raw: prompt, prompt, negative: exclude }
}
import { renderMossDrawingPrompt } from '@/utils/mossPrompt'
import { compileMossLayout, isMossLayoutInput } from '@/utils/mossLayout'
import { isCustomCastOutfit } from '@/utils/promptCast'
import { captureResultContext } from '@/utils/resultContext'
import { mossModels } from '@/config/directImageModels'
import {
  applyMossStyleModifiers, atmosphereBoostTokens, drawingAtmosphereBoosts,
  drawingStyleEra, stripEraConflictingNegative, stripPromptConflictingNegative, styleEraTokens,
} from '@/storage/styleEra'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

function layoutHash(input: string) {
  let hash = 2166136261
  for (let index = 0; index < input.length; index++) hash = Math.imul(hash ^ input.charCodeAt(index), 16777619)
  return (hash >>> 0).toString(16)
}

export function useNativeDrawing(workspace: ReturnType<typeof usePromptWorkspace>) {
  const navigation = useDrawingNavigation(), route = useRoute(), router = useRouter(), active = ref(true)
  const mode = navigation.mode, session = shallowRef<ReturnType<typeof useQwenStudio> | null>(null)
  let scope: EffectScope | undefined
  const preparingSubmission = shallowRef<AbortController | null>(null)
  const coordinatingCast = ref(false)
  const pb = workspace.pb
  const castLayoutContext = computed(() => Boolean(pb.cast.length > 1 || pb.castLead?.source === 'custom'
    || isCustomCastOutfit(pb.castLead?.outfitId ?? '')))
  const legacyLayoutContext = computed(() => {
    if (!castLayoutContext.value && !pb.referenceInput) return ''
    return layoutHash(JSON.stringify([
      pb.cast.map(({ source, characterId, outfitId, outfitExplicit, action, outfitPrompt, name, appearance, gender }) =>
        [source, characterId, outfitId, outfitExplicit, action, ...(outfitPrompt || source === 'custom' ? [outfitPrompt, name, appearance, gender] : [])]),
      pb.effectiveCastFormation, pb.referenceInput, ...(pb.castInteraction.trim() && pb.cast.length > 1 ? [pb.castInteraction.trim()] : []),
    ]))
  })
  const layoutContext = computed(() => `v2-${layoutHash(JSON.stringify([
    pb.cast.map(({ source, characterId }) => [source, characterId]),
    pb.effectiveCastFormation, session.value?.form.width, session.value?.form.height,
  ]))}`)
  const staleMossLayout = computed(() => {
    const form = session.value?.form
    if (!form?.mossLayout) return false
    const context = form.mossLayoutContext
    if (context === undefined) return castLayoutContext.value
    return context.startsWith('v2-') ? context !== layoutContext.value : context !== legacyLayoutContext.value
  })
  const mossLayout = computed(() => staleMossLayout.value ? '' : session.value?.form.mossLayout || '')
  const usingMossTaskPrompt = computed(() => session.value?.form.mossUseTaskPrompt === true)
  function mossCanvas() {
    const state = session.value
    const { width, height } = state?.form ?? { width: 768, height: 1280 }
    const maxSize = state?.maxSize ?? 1536, alignment = state?.alignment ?? 16
    if (![width, height].every(n => Number.isInteger(n) && n >= 512 && n <= maxSize && n % alignment === 0)) {
      throw new Error(tComposablesPrompt('ndMossSizeRule', { maxSize, alignment }))
    }
    return { width, height }
  }
  const mossDescription = computed(() => {
    if (mode.value !== 'moss') return pb.visualDescription
    const plan = workspace.mossPlan.value
    const lead = pb.leadCast, primary = pb.castLead
    const projected = plan?.mossLayout?.castLayout || !pb.isUnbound && pb.referenceInput?.subjectMode === 'free'
      || Boolean(lead?.action && primary && lead.source === primary.source && lead.characterId === primary.characterId)
    return projected && plan ? plan.visualDescription : pb.visualDescription
  })
  const recipe = computed(() => {
    const form = session.value?.form
    const description = workspace.pb.visualDescription
    const negative = stripEraConflictingNegative(form?.negative ?? '', drawingStyleEra.value)
    try {
      if (mode.value !== 'moss') {
        const rendered = nativeDrawingPrompt(workspace.healthBindings.structuredPlan.value, description, negative)
        return { ...rendered, negative: stripPromptConflictingNegative(rendered.negative, rendered.prompt), error: '' }
      }
      const size = mossCanvas()
      if (usingMossTaskPrompt.value) {
        const raw = form?.prompt ?? ''
        const compiled = isMossLayoutInput(raw) ? compileMossLayout(raw, size).prompt : raw
        const prompt = applyMossStyleModifiers(compiled, styleEraTokens(drawingStyleEra.value), atmosphereBoostTokens(drawingAtmosphereBoosts.value))
        return { raw, prompt, negative, error: '' }
      }
      const rendered = renderMossDrawingPrompt(workspace.mossPlan.value, mossLayout.value || mossDescription.value, negative, size)
      return {
        ...rendered,
        prompt: applyMossStyleModifiers(rendered.prompt, styleEraTokens(drawingStyleEra.value), atmosphereBoostTokens(drawingAtmosphereBoosts.value)),
        error: '',
      }
    }
    catch (cause) { return { raw: workspace.pb.visualDescription, prompt: '', negative: '', error: cause instanceof Error ? cause.message : tComposablesPrompt('ndPromptNotReady') } }
  })
  const busy = computed(() => !!preparingSubmission.value || !!session.value && (session.value.busy.value || session.value.unresolved.value || session.value.importing.value || session.value.cancelling.value))
  const locked = computed(() => !session.value || session.value.locked.value)
  const canPrewarm = () => mode.value === 'moss' ? !busy.value && !locked.value
    : !workspace.generationBusy.value && !workspace.animaSession.hasPending.value && !workspace.inpaintOpen.value
  const warmedRecipeKey = ref('')
  const currentPrewarmRecipeKey = computed(() => {
    if (!mode.value) {
      const anima = workspace.animaState.value
      if (workspace.drawEngine.value !== 'anima' || !anima.online || anima.provider !== 'native') return ''
      const animaReq = workspace.recipePreviewContext.animaRequest()
      if (!animaReq || /<lora:/i.test(animaReq.prompt)) return ''
      return `anima:${layoutHash(JSON.stringify([animaReq.modelId, animaReq.loraId ?? '', animaReq.loraStrength ?? '', animaReq.prompt.trim(), animaReq.negative.trim(), animaReq.cfg]))}`
    }
    const state = session.value, model = state?.selected.value
    if (mode.value !== 'moss' || !state?.ready.value || state.source.value || !model?.available || !model.zeroPython) return ''
    return `moss:${layoutHash(JSON.stringify([model.id, recipe.value.prompt.trim(), recipe.value.negative.trim(), state.form.cfg]))}`
  })
  const warming = useSdCppPrewarm(() => {
    if (route.path !== '/prompt-builder' || !active.value) return null
    if (!mode.value) {
      const anima = workspace.animaState.value
      if (workspace.drawEngine.value !== 'anima' || !anima.online || anima.provider !== 'native') return null
      const animaReq = workspace.recipePreviewContext.animaRequest()
      if (!animaReq || /<lora:/i.test(animaReq.prompt)
        || !anima.models.some(model => model.id === animaReq.modelId && model.available !== false && model.zeroPython)) return null
      const { modelId, loraId, loraStrength, width, height, prompt, negative, cfg } = animaReq
      const trimmedPrompt = prompt.trim()
      return {
        family: 'anima', modelId, width, height,
        ...(loraId ? { loraId, loraStrength: loraStrength ?? undefined } : {}),
        ...(trimmedPrompt && trimmedPrompt.length <= 12_000 ? { prompt: trimmedPrompt, negativePrompt: negative.trim().slice(0, 8_000), cfg, recipeKey: currentPrewarmRecipeKey.value } : {}),
      }
    }
    const state = session.value, model = state?.selected.value
    if (mode.value !== 'moss' || !state?.ready.value || state.source.value
      || !model?.available || !model.zeroPython) return null
    try {
      const trimmedPrompt = recipe.value.prompt.trim()
      return {
        family: 'moss', modelId: model.id, ...mossCanvas(),
        ...(trimmedPrompt && trimmedPrompt.length <= 12_000 ? { prompt: trimmedPrompt, negativePrompt: recipe.value.negative.trim().slice(0, 8_000), cfg: state.form.cfg, recipeKey: currentPrewarmRecipeKey.value } : {}),
      }
    } catch { return null }
  }, canPrewarm, key => { warmedRecipeKey.value = key })
  function mossLayoutDraft(automatic = false) {
    const description = usingMossTaskPrompt.value ? session.value?.form.prompt ?? '' : mossDescription.value
    const plan = usingMossTaskPrompt.value ? null : workspace.mossPlan.value
    const source = !automatic && (mossLayout.value || isMossLayoutInput(description))
      ? mossLayout.value || description
      : renderMossDrawingPrompt(plan, description, '', mossCanvas(), { forceLayout: true }).raw
    try { return compileMossLayout(source, undefined, true).editable }
    catch { return source } // A saved draft with invalid coordinates must still open for editing.
  }
  function applyMossLayout(value: string) {
    const state = session.value
    if (mode.value !== 'moss' || !state || locked.value) throw new Error(tComposablesPrompt('ndCannotEditLayout'))
    const source = value.trim()
    if (source) {
      const { prompt } = compileMossLayout(source, mossCanvas(), true)
      if (source.length > 12000 || prompt.length > 12000) throw new Error(tComposablesPrompt('ndLayoutPromptTooLong'))
    }
    state.form.mossLayout = source
    state.form.mossLayoutContext = source ? layoutContext.value : undefined
    state.form.mossUseTaskPrompt = false
  }
  const blocked = computed(() => {
    const state = session.value
    if (!state?.ready.value) return state?.error.value || tComposablesPrompt('ndRestoringParams')
    if (!pb.dataReady || mode.value === 'moss' && !workspace.draftReady.value) return tComposablesPrompt('ndLoadingAssets')
    if (mode.value === 'moss' && staleMossLayout.value) return tComposablesPrompt('ndStaleLayout')
    if (recipe.value.error) return recipe.value.error
    if (state.saving.value) return tComposablesPrompt('ndSavingArtwork')
    if (state.observing.value && !state.unresolved.value) return tComposablesPrompt('ndReadingTask')
    if (state.draftRecoveryNeeded.value) return tComposablesPrompt('ndHandleDraftFirst')
    if (state.source.value || state.restoredInputMissing.value) return tComposablesPrompt('ndContinueInQwen')
    if (!recipe.value.raw.trim()) return tComposablesPrompt('ndPickSceneOrDesc')
    if (state.issue.value.startsWith('填写画面描述')) return ''
    return state.issue.value
  })
  const sizeLocked = computed(() => locked.value && presentation.value.phase !== 'cancelling')
  const size = computed({ get: () => `${session.value?.form.width || 1024}x${session.value?.form.height || 1024}`,
    set: value => { if (!session.value || sizeLocked.value) return; const [width, height] = value.split('x').map(Number); session.value.form.width = width; session.value.form.height = height } })
  const sizes = computed(() => {
    const presets = mode.value === 'moss'
      ? ['768x1280', '1280x768', '1280x1280', '960x1536', '1536x960', '1536x1536']
      : ['1024x1024', '1024x1536', '1536x1024', '832x1216', '1216x832']
    return presets.includes(size.value) ? presets : [...presets, size.value]
  })
  const presentation = computed<GenerationPresentation>(() => {
    const state = session.value, task = state?.task.value
    const preparation = preparingSubmission.value
    const resultRead = !preparation && task?.status === 'succeeded' && task.upstreamSettled && task.recoveryState === 'normal'
      ? state?.observing.value ? 'reading' : state?.resultReadFailed.value ? 'retry' : undefined
      : undefined
    const needsReview = resultRead === 'retry'
      || !preparation && !!state?.unresolved.value && !state.observing.value && !state.busy.value && !state.cancelling.value
    const phase = preparation ? preparation.signal.aborted ? 'cancelling' : 'preparing'
      : needsReview ? 'failed'
      : state?.cancelling.value || task?.status === 'cancelling' ? 'cancelling'
      : state?.busy.value ? 'submitting' : state?.unresolved.value ? 'running' : task?.status === 'succeeded' ? 'succeeded'
        : task?.status === 'cancelled' ? 'cancelled' : state?.error.value ? 'failed' : 'idle'
    const stopError = !state?.cancelling.value && phase === 'cancelling' && !preparation ? state?.error.value : ''
    let message = state?.taskText.value || state?.notice.value || ''
    if (preparation) {
      if (preparation.signal.aborted) message = tComposablesPrompt('ndStoppingPrep')
      else message = coordinatingCast.value ? tComposablesPrompt('ndCoordinatingCast') : tComposablesPrompt('ndSavingDraft')
    } else if (phase === 'cancelling') message = stopError || tComposablesPrompt('ndWaitingStop')
    else if (resultRead === 'reading') message = tComposablesPrompt('ndReadingOutput')
    else if (resultRead === 'retry') message = tComposablesPrompt('ndReadAgainNoRegen')
    else if (needsReview) message = state?.error.value || tComposablesPrompt('ndTaskNeedsReview')
    return { phase, message, progress: phase === 'running' && state?.progress.value != null ? state.progress.value / 100 : null,
      previewUrl: phase === 'running' ? task?.runtimeTask?.liveProgress?.previewDataUrl ?? task?.directPreviewUrl : null,
      needsReview, resultRead,
      completed: phase === 'succeeded' && state?.result.value?.taskId === task?.taskId && !!state?.resultUrl.value, canRetryCancellation: !!stopError, review: () => { void state?.observe() } }
  })
  function cancel() {
    cancelSpeculative({ lane: 'recipe', reason: 'client-cancel' })
    if (!preparingSubmission.value) return session.value?.cancel()
    preparingSubmission.value.abort()
    // AbortSignal is not reactive; republish the aborted preparation for the action bar.
    triggerRef(preparingSubmission)
  }
  function dispose() {
    preparingSubmission.value?.abort()
    preparingSubmission.value = null
    coordinatingCast.value = false
    scope?.stop()
    scope = undefined
    session.value = null
  }
  async function initialize() {
    dispose()
    if (!active.value || !mode.value) return
    scope = effectScope(); const state = scope.run(() => useQwenStudio(mode.value!))!
    session.value = state
    const entry = { preparedModel: route.query.preparedModel, job: route.query.editor === 'qwen' ? undefined : route.query.job }
    await state.initialize(typeof entry.preparedModel === 'string' ? entry.preparedModel : undefined,
      typeof entry.job === 'string' ? entry.job : undefined)
    if (session.value !== state || !state.ready.value || state.error.value || state.draftRecoveryNeeded.value || state.restoredInputMissing.value || !(entry.job || entry.preparedModel)) return
    if (route.query.firstDraw === '1' && entry.preparedModel
      && (!state.selected.value?.available || state.selected.value.id !== entry.preparedModel)) return
    if (!await state.persistDraft() || session.value !== state || route.query.editor === 'qwen') return
    const query = { ...route.query }
    if (query.job === entry.job) delete query.job
    if (query.preparedModel === entry.preparedModel) delete query.preparedModel
    await router.replace({ query })
  }
  watch(() => [mode.value, route.query.editor === 'qwen' ? undefined : route.query.job, route.query.preparedModel], (next, previous) => {
    if (!previous || next[0] !== previous[0] || next.slice(1).some((value, index) => value && value !== previous[index + 1])) void initialize()
  }, { immediate: true })
  watch(legacyLayoutContext, () => {
    const state = session.value
    if (!workspace.draftReady.value || mode.value !== 'moss' || !state?.ready.value) return
    state.form.mossUseTaskPrompt = false
  })
  watch([() => session.value?.ready.value, workspace.draftReady], ([ready, draftReady]) => {
    const form = session.value?.form
    if (ready && draftReady && form?.mossLayout && !staleMossLayout.value && !form.mossLayoutContext?.startsWith('v2-')) {
      form.mossLayoutContext = layoutContext.value
    }
  }, { flush: 'post' })
  watch([workspace.nativeHistoryRecipe, mode, locked, workspace.draftReady], ([record, activeMode, isLocked, draftReady]) => {
    const state = session.value
    if (!record || activeMode !== 'moss' || !state || isLocked || !draftReady) return
    workspace.nativeHistoryRecipe.value = null
    const form = state.form
    const modelId = record.model || record.checkpoint
    if (mossModels.some(model => model.value === modelId) && state.models.value.some(model => model.id === modelId && model.available)) {
      form.modelId = String(modelId)
    }
    const [width, height] = (record.size || '').replace(/\s/g, '').split(/[x×]/).map(Number)
    if ([width, height].every(value => Number.isInteger(value) && value >= 512 && value <= state.maxSize && value % state.alignment === 0)) {
      form.width = width
      form.height = height
    }
    if (record.mossSampler === 'euler' || record.mossSampler === 'er-sde') state.selectMossSampler(record.mossSampler)
    if (typeof record.steps === 'number' && Number.isInteger(record.steps) && record.steps >= 1 && record.steps <= 100) form.steps = record.steps
    if (typeof record.cfg === 'number' && Number.isFinite(record.cfg) && record.cfg >= 0 && record.cfg <= 20) form.cfg = record.cfg
    if (typeof record.seed === 'number' && Number.isInteger(record.seed) && record.seed >= 0 && record.seed <= 2147483647) {
      form.seed = record.seed
      state.randomSeed.value = false
    } else state.randomSeed.value = true
    const negative = record.negativeCustom ?? record.negative
    if (typeof negative === 'string' && negative.length <= 8000) form.negative = negative
    const layout = record.mossLayout
    form.mossLayout = typeof layout === 'string' && layout.length <= 12000 && isMossLayoutInput(layout) ? layout : ''
    form.mossLayoutContext = form.mossLayout ? layoutContext.value : undefined
    form.mossUseTaskPrompt = record.subject === undefined && typeof record.prompt === 'string' && record.prompt.length <= 12000
    if (form.mossUseTaskPrompt && typeof record.prompt === 'string') form.prompt = record.prompt
  }, { flush: 'post' })
  watch(workspace.genBarSize, value => {
    const state = session.value
    if (!state || locked.value) return
    const dimensions = value.split('x').map(Number).map(value => Math.max(512, Math.min(state.maxSize, Math.round(value / state.alignment) * state.alignment)))
    size.value = dimensions.join('x')
  })
  async function generate(assist = false) {
    const state = session.value
    if (!state || locked.value || blocked.value || preparingSubmission.value) return
    const clickedAt = performance.now()
    const wasRecipeWarmed = Boolean(currentPrewarmRecipeKey.value && warmedRecipeKey.value === currentPrewarmRecipeKey.value)
    let finalMossPrompt = recipe.value.prompt
    if (mode.value === 'moss') {
      const preparation = new AbortController()
      preparingSubmission.value = preparation
      try {
        await nextTick()
        await pb.persistDraft()
        if (preparation.signal.aborted || session.value !== state || locked.value || blocked.value) return
        if (assist && !usingMossTaskPrompt.value && !mossLayout.value && pb.cast.length >= 2 && isMossLayoutInput(finalMossPrompt)) {
          coordinatingCast.value = true
          const { fuseMossCastPrompt } = await import('@/api/interrogateImage.ts')
          const fused = await fuseMossCastPrompt({
            draftPrompt: finalMossPrompt,
            size: mossCanvas(),
            plan: workspace.mossPlan.value,
            cast: pb.cast,
            interaction: pb.castInteraction,
            userDescription: pb.visualDescription,
            reference: pb.referenceInput,
            signal: preparation.signal,
          })
          finalMossPrompt = fused.prompt
          if (fused.warning && !preparation.signal.aborted && session.value === state) {
            pb.flash(fused.warning, 4200, 'warning')
          }
        }
      } catch {
        // The draft store reports why its durable write could not be confirmed.
        return
      } finally {
        if (preparingSubmission.value === preparation) {
          preparingSubmission.value = null
          coordinatingCast.value = false
          if (preparation.signal.aborted) pb.flash(tComposablesPrompt('ndPrepCancelled'))
        }
      }
      if (preparation.signal.aborted || session.value !== state || locked.value || blocked.value) return
    }
    const subject = pb.subject
    const director = mode.value === 'moss' ? captureResultContext(pb) : null
    state.form.prompt = mode.value === 'moss' ? finalMossPrompt : recipe.value.raw
    if (mode.value === 'moss') {
      const stopWatch = watch(
        () => [state.progress.value, state.busy.value, state.unresolved.value] as const,
        ([prog, isBusy, isRunning]) => {
          if (prog !== null && prog > 0) {
            recordImagePrepareMetric({
              engine: 'moss',
              prepareToSamplingMs: performance.now() - clickedAt,
              recipeWarmHit: wasRecipeWarmed,
            })
            stopWatch()
          } else if (!isBusy && !isRunning) {
            stopWatch()
          }
        },
      )
    }
    await state.run({ negative: state.turbo.value ? '' : recipe.value.negative, context: {
      ...(director ? { subject: subject.kind, sceneId: pb.sceneId,
        history: { ...director.history, negativeCustom: state.form.negative, mossLayout: mossLayout.value || undefined } } : {}),
      character: pb.char, characterId: pb.castLead?.characterId ?? pb.char,
      ...(pb.subject.kind === 'popular' ? { outfitId: pb.subject.outfitId, blueprintId: pb.subject.blueprintId } : {}),
      sceneTitle: (subject.kind === 'popular' ? pb.sceneBlueprints.find(scene => scene.id === subject.blueprintId)?.title : pb.activeScene?.title) || '', story: pb.story, visualDescription: pb.visualDescription,
    } })
  }
  async function saveBeforeSwitch() {
    const state = session.value
    if (!state?.ready.value) return true
    if (state.draftRecoveryNeeded.value) throw new Error(tComposablesPrompt('ndDraftRecoverySwitch'))
    if (state.restoredInputMissing.value) throw new Error(tComposablesPrompt('ndRestoreInputSwitch'))
    if (!await state.persistDraft()) throw new Error(state.draftFailed.value ? state.draftStatus.value : tComposablesPrompt('ndParamsUnsavedSwitch'))
    return true
  }
  onDeactivated(() => { active.value = false; dispose() })
  onActivated(() => { if (!active.value) { active.value = true; void initialize() } })
  onScopeDispose(dispose)
  const prewarming = computed(() => warming.value && canPrewarm())
  return { mode, session, recipe, mossLayout, staleMossLayout, usingMossTaskPrompt, mossLayoutDraft, applyMossLayout, busy, locked, prewarming, blocked, size, sizeLocked, setSize: (value: string) => { size.value = value }, sizes, presentation, generate, cancel, initialize, saveBeforeSwitch }
}
export type NativeDrawing = ReturnType<typeof useNativeDrawing>

/** One canvas and action bar; each generation session keeps its own parameters and results. */
export function useDrawingCanvas(workspace: ReturnType<typeof usePromptWorkspace>) {
  const native = useNativeDrawing(workspace), enabled = computed(() => !!native.mode.value)
  const state = native.session
  const preparedModelPending = computed(() => workspace.route.query.firstDraw === '1'
    && typeof workspace.route.query.preparedModel === 'string'
    && (!enabled.value || state.value?.selected.value?.id !== workspace.route.query.preparedModel || !state.value?.selected.value?.available))
  const mossCompare = useCompareSnapshots<ResultSnapshot>({
    build: url => {
      const task = state.value?.result.value
      if (!task || task.kind !== 'moss') throw new Error(tComposablesPrompt('ndMossNotReady'))
      const input = { ...task.input, ...task.metadata }
      return {
        url,
        sourceKey: task.taskId,
        engineLabel: 'MiaoMiao MOSS',
        seed: typeof input.seed === 'number' && input.seed >= 0 ? input.seed : null,
        styleLoraId: null, size: `${input.width}x${input.height}`,
        sampler: typeof input.sampler === 'string' ? input.sampler : '—',
        cfg: Number(input.cfg), steps: Number(input.steps),
        hires: input.mossUpscaleScale === 1.5 || input.mossUpscaleScale === 2
          ? `${input.mossUpscaler === 'kandinsky-imagesr-2b' ? 'Kandinsky 2B' : input.mossUpscaler === '2x-AnimeSharpV2_MoSR_Sharp' ? 'AnimeSharpV2' : 'Remacri'} ×${input.mossUpscaleScale}`
          : tComposablesPrompt('ndSwitchOff'),
        at: new Date(task.createdAt).toLocaleTimeString(),
        archived: Boolean(state.value?.saved.value),
        archive: { kind: 'moss', task: structuredClone(task) },
      }
    },
  })
  const mossCompareSaving = ref<Record<CompareSide, boolean>>({ previous: false, current: false })
  let comparedTask = ''
  watch(() => state.value?.resultUrl.value, url => {
    const task = state.value?.result.value
    if (native.mode.value !== 'moss' || !url || !task || task.taskId === comparedTask) return
    comparedTask = task.taskId
    mossCompare.rotate(url)
  }, { flush: 'sync' })
  watch(() => state.value?.saved.value, saved => {
    const taskId = state.value?.result.value?.taskId
    if (native.mode.value === 'moss' && saved && taskId) mossCompare.markArchived(taskId)
  }, { flush: 'sync' })
  watch(runtimeResourceIdentity, () => { comparedTask = ''; mossCompare.clear() }, { flush: 'sync' })
  watch(native.mode, () => mossCompare.close(), { flush: 'sync' })
  const prevResult = computed(() => enabled.value ? native.mode.value === 'moss' ? mossCompare.prevResult.value : null : workspace.prevResult.value)
  const lastResult = computed(() => enabled.value ? native.mode.value === 'moss' ? mossCompare.lastResult.value : null : workspace.dialogBindings.lastResult.value)
  const compareOpen = computed({
    get: () => enabled.value ? native.mode.value === 'moss' && mossCompare.compareOpen.value : workspace.compareOpen.value,
    set: value => { if (native.mode.value === 'moss') mossCompare.compareOpen.value = value; else if (!enabled.value) workspace.compareOpen.value = value },
  })
  const closeCompare = () => { mossCompare.close(); workspace.dialogBindings.closeCompare() }
  const compareSaving = computed<Record<CompareSide, boolean>>(() =>
    enabled.value && native.mode.value === 'moss' ? mossCompareSaving.value : workspace.dialogBindings.compareSaving.value,
  )
  async function saveCompareSnapshot(side: CompareSide) {
    if (!enabled.value) {
      await workspace.dialogBindings.saveCompareSnapshot(side)
      return
    }
    if (native.mode.value !== 'moss' || !state.value) return
    const snap = side === 'previous' ? mossCompare.prevResult.value : mossCompare.lastResult.value
    if (!snap || snap.archived || mossCompareSaving.value[side]) return
    if (side === 'current' && state.value.result.value?.taskId === snap.sourceKey && !state.value.saved.value) {
      mossCompareSaving.value = { ...mossCompareSaving.value, current: true }
      try {
        await state.value.exportResult('save')
        if (state.value.saved.value) {
          mossCompare.markSideArchived('current')
          workspace.pb.flash(tComposablesPrompt('ndCurrentSaved'))
        }
      } finally {
        mossCompareSaving.value = { ...mossCompareSaving.value, current: false }
      }
      return
    }
    const archive = snap.archive
    if (!archive || archive.kind !== 'moss') {
      workspace.pb.flash(tComposablesPrompt('ndMissingGenRecord'))
      return
    }
    mossCompareSaving.value = { ...mossCompareSaving.value, [side]: true }
    try {
      let blob: Blob | null = null
      try {
        const response = await runtimeFetch(snap.url, { cache: 'no-store' })
        if (response.ok) {
          const nextBlob = await response.blob()
          if (nextBlob.size) blob = nextBlob
        }
      } catch {
        // Runtime tasks can still archive by taskId even if the transient compare blob URL expired.
      }
      if (!blob && !archive.task.runtimeTask) throw new Error(tComposablesPrompt('ndCompareDataExpired'))
      const saved = await state.value.archiveSnapshot(archive.task, blob)
      usePromptHistoryStore().rememberArtwork(saved)
      mossCompare.markSideArchived(side, saved.id)
      workspace.pb.flash(side === 'previous' ? tComposablesPrompt('ndPrevSaved') : tComposablesPrompt('ndCurrentSaved'))
    } catch (cause) {
      console.warn('[moss-compare-save]', cause)
      workspace.pb.flash(tComposablesPrompt('ndArchiveFailedRetry'))
    } finally {
      mossCompareSaving.value = { ...mossCompareSaving.value, [side]: false }
    }
  }
  function applyCompareSeed(seed: number, side: CompareSide) {
    if (!enabled.value) {
      workspace.dialogBindings.applyCompareSeed(seed, side)
      return
    }
    if (native.mode.value !== 'moss' || !state.value || !Number.isFinite(seed) || seed < 0) return
    const normalized = Math.round(seed)
    state.value.form.seed = normalized
    state.value.randomSeed.value = false
    workspace.pb.flash(side === 'previous' ? tComposablesPrompt('ndLockedPrevSeed', { seed: normalized }) : tComposablesPrompt('ndLockedCurrentSeed', { seed: normalized }))
  }
  return {
    ...workspace, native,
    prevResult, lastResult, compareOpen, closeCompare,
    dialogBindings: { ...workspace.dialogBindings, prevResult, lastResult, compareOpen, closeCompare, compareSaving, saveCompareSnapshot, applyCompareSeed },
    displayResultUrl: computed(() => enabled.value ? state.value?.resultUrl.value || '' : workspace.displayResultUrl.value),
    resultRevealUrl: computed(() => enabled.value ? state.value?.resultUrl.value || '' : workspace.resultRevealUrl.value),
    drawEngine: computed(() => native.mode.value || workspace.drawEngine.value),
    drawEngineLabel: computed(() => native.mode.value === 'moss' ? 'MiaoMiao MOSS' : native.mode.value === 'qwen' ? 'Qwen' : workspace.drawEngineLabel.value),
    engineOnline: computed(() => enabled.value ? !!state.value?.selected.value?.available : workspace.engineOnline.value),
    engineChecking: computed(() => enabled.value && !state.value?.modelsChecked.value),
    engineNeedsPreparation: computed(() => enabled.value && !!state.value?.modelsChecked.value
      && !state.value.statusError.value && !state.value.selected.value?.available),
    engineConnected: computed(() => enabled.value ? !!state.value?.selected.value?.available : workspace.animaState.value.online),
    engineStatusText: computed(() => !enabled.value ? (native.prewarming.value ? tComposablesPrompt('ndPrewarmingReady') : workspace.engineStatusText.value)
      : !state.value?.modelsChecked.value ? tComposablesPrompt('ndCheckingModels')
        : state.value?.statusError.value || state.value?.selected.value?.unavailableReason
        || (native.prewarming.value ? tComposablesPrompt('ndPrewarmingReady') : state.value?.selected.value?.available ? tComposablesPrompt('ndModelReady') : tComposablesPrompt('ndNativeModelPending'))),
    generationBusy: computed(() => workspace.generationBusy.value || native.busy.value),
    generationError: computed(() => enabled.value ? state.value?.error.value || '' : workspace.generationError.value),
    generationStopped: computed(() => enabled.value ? state.value?.task.value?.status === 'cancelled' : workspace.generationStopped.value),
    generationPresentation: computed(() => enabled.value ? native.presentation.value : workspace.generationPresentation.value),
    preparedModelPending,
    generateBlockReason: computed(() => enabled.value ? native.blocked.value : preparedModelPending.value
      ? tComposablesPrompt('ndConfirmPreparedModel') : workspace.generateBlockReason.value),
    genBarSize: computed({
      get: () => enabled.value ? native.size.value : workspace.genBarSize.value,
      set: value => { if (enabled.value) native.size.value = value; else workspace.genBarSize.value = value },
    }),
    animaBarSizes: computed(() => enabled.value ? native.sizes.value : workspace.animaBarSizes.value),
    // Read the displayed result, not the latest attempted task or the hidden Anima canvas.
    displayedResultHistoryId: computed(() => {
      if (!enabled.value) return workspace.displayedResultHistoryId.value
      const output = state.value?.result.value
      return output && output.kind === native.mode.value && state.value?.saved.value ? imageTaskArtworkId(output) : null
    }),
    resultArchived: computed(() => enabled.value ? state.value?.result.value ? state.value.saved.value : null : workspace.resultArchived.value),
    savingResult: computed(() => enabled.value ? !!state.value?.saving.value : workspace.savingResult.value),
    resultTemporary: computed(() => enabled.value ? !!state.value?.result.value && !state.value.saved.value : workspace.resultTemporary.value),
    hasStashedResult: computed(() => !enabled.value && workspace.hasStashedResult.value),
    inpaintOriginalUrl: computed(() => enabled.value ? null : workspace.inpaintOriginalUrl.value),
    inpaintCompareActive: computed({
      get: () => !enabled.value && workspace.inpaintCompareActive.value,
      set: value => { if (!enabled.value) workspace.inpaintCompareActive.value = value },
    }),
    callGenerate: (assist = false) => preparedModelPending.value ? Promise.resolve() : enabled.value ? native.generate(assist) : workspace.callGenerate(),
    cancelGeneration: () => enabled.value ? native.cancel() : workspace.cancelGeneration(),
    recheckEngineConnection: () => enabled.value ? state.value?.refresh() : workspace.recheckEngineConnection(),
    saveResult: () => enabled.value ? state.value?.exportResult('save') : workspace.saveResult(),
    onClearResult: () => enabled.value ? state.value?.clearResult() : workspace.onClearResult(),
  }
}
