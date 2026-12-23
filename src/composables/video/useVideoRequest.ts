import { isReferenceSteps } from '@/application/studio/videoModels'
import { engineParameters } from '../../../types/engine-manifest.mts'
import { computed, shallowRef, ref, watch, onActivated, onDeactivated, onScopeDispose, type Ref } from 'vue'
import { acceptVideoRequest, cancelVideoRequest, runtimeVideoState } from '@/api/videoRequests'
import { WAN_720_MAX_SECONDS, WAN_A14B_VIDEO_MODEL, type WanResolution } from '@/api/videoApi'
import { DirectRequestRejected } from '@/api/directImageApi'
import { TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import { hasRuntimeTasks, isRuntimeTaskId } from '@/api/runtimeTasks'
import { assertRuntimeTaskSession } from '@/platform/desktop/runtime'
import { runtimeTasks } from '@/stores/runtimeTaskState'
import type {
  H3Decoder, H3StepChoice, H3Steps, VideoAttention, VideoBatch, VideoDefaults,
  VideoJob, VideoMode, VideoModelStatus, VideoStatusResponse,
} from '@/api/videoApi'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { assertRequestOwner, clearRequestDraft, initialRequestWriteRejected, writeRequestDraft } from '@/storage/requestDraft'
import { newTaskRequestDraft, readTaskRequestDraft, type TaskRequestDraft } from '@/storage/taskRequestDraft'
import { tComposablesMedia } from '@/i18n/composablesMedia'

export type StudioMode = VideoMode | 'shots'
export const h3StepLabels = {
  get 2() { return tComposablesMedia('h3Step2') },
  get 4() { return tComposablesMedia('h3Step4') },
  get 8() { return tComposablesMedia('h3Step8') },
  get 20() { return tComposablesMedia('h3Step20') },
}
const needsFourSteps = (attention?: VideoAttention) => attention === 'h3-sla' || attention === 'h3-fused'

/** Keep the user's choice separate from the default resolved for this machine. */
export function useNativeH3Recipe(model: Readonly<Ref<VideoModelStatus | null>>, attention?: Ref<VideoAttention>, quality?: Ref<VideoDefaults['quality']>) {
  const preferredSteps = ref<H3StepChoice>('auto')
  const lightVae = ref(true)
  const notice = ref('')
  const hd = computed(() => !!model.value?.h3HdCanvases && quality?.value === 'fine')
  const fourOnly = computed(() => needsFourSteps(attention?.value))
  const packed = computed(() => model.value?.family === 'minimax-h3' && model.value.turboSteps !== undefined)
  const supportsSteps = (steps: H3Steps) => steps === 2 ? !!model.value?.h3Dwd
    : steps === 20 ? isReferenceSteps(model.value?.h3StandardSteps) : model.value?.turboSteps?.includes(steps) === true
  const defaultSteps = computed<H3Steps>(() => {
    if (fourOnly.value) return 4
    if (model.value?.h3Dwd) return 2
    const reported = model.value?.defaults?.steps
    if (reported && supportsSteps(reported)) return reported
    return model.value?.h3StandardSteps ?? model.value?.turboSteps?.[0] ?? 4
  })
  const choice = computed({
    get: () => preferredSteps.value,
    set: (value: H3StepChoice) => {
      preferredSteps.value = value
      const resetAttention = !!attention && fourOnly.value && value !== 'auto' && value !== 4
      if (attention && resetAttention) {
        attention.value = 'auto'
      }
      notice.value = value === 2
        ? tComposablesMedia('h3DwdEnabled', { extra: resetAttention ? tComposablesMedia('h3AttentionAutoShort') : '' })
        : resetAttention ? tComposablesMedia('h3AttentionAutoMatch') : ''
    },
  })
  const steps = computed(() => hd.value ? 4 : choice.value === 'auto' ? defaultSteps.value : choice.value)
  function chooseAttention(value: VideoAttention) {
    if (!attention) return
    notice.value = ''
    if (needsFourSteps(value) && steps.value !== 4) {
      preferredSteps.value = 4
      notice.value = tComposablesMedia('h3AttentionNeeds4')
    }
    attention.value = value
  }
  watch([model, preferredSteps, () => attention?.value], ([current]) => {
    if (!current) return
    const changes: string[] = []
    if (attention && (current.attentionModes && !current.attentionModes.includes(attention.value)
      || attention.value.startsWith('h3-') && !current.attentionModes?.includes(attention.value))) {
      attention.value = 'auto'
      changes.push(tComposablesMedia('h3AttentionAutoChange'))
    }
    if (current.available && packed.value && preferredSteps.value !== 'auto' && !supportsSteps(preferredSteps.value)) {
      preferredSteps.value = 'auto'
      changes.push(tComposablesMedia('h3StepsChangedTo', { steps: h3StepLabels[defaultSteps.value] }))
    }
    if (fourOnly.value && preferredSteps.value !== 'auto' && preferredSteps.value !== 4) {
      preferredSteps.value = 4
      changes.push(tComposablesMedia('h3StepsSetTo4'))
    }
    if (changes.length) notice.value = tComposablesMedia('h3ChangesJoin', { items: changes.join('，') })
  })
  const issue = computed(() => {
    if (!packed.value || hd.value) return ''
    if (fourOnly.value && steps.value !== 4) return tComposablesMedia('h3SparseNeeds4')
    if (!supportsSteps(steps.value)) return tComposablesMedia('h3RecipeNotReady', { steps: h3StepLabels[steps.value] })
    return ''
  })
  const input = computed<{ steps?: H3Steps; h3Decoder?: H3Decoder }>(() => {
    if (!packed.value) return {}
    if (!hd.value && choice.value === 'auto' && !fourOnly.value) return {}
    if (steps.value === 2) return { steps: 2, h3Decoder: 'dwd' }
    return { steps: steps.value, h3Decoder: lightVae.value && model.value?.h3LightVae ? 'lightvae' : 'original' }
  })
  // The runtime may choose a different default for hybrid packs and durations.
  // Only display a concrete decoder when this exact recipe is sent.
  const summary = computed(() => {
    if (!packed.value) return ''
    if (issue.value) return tComposablesMedia('h3SummaryNotReady')
    const { steps, h3Decoder } = input.value
    if (!steps) return tComposablesMedia('h3SummaryAuto')
    if (h3Decoder === 'dwd') return h3StepLabels[steps]
    return tComposablesMedia('h3SummaryDecoder', { steps: h3StepLabels[steps], decoder: h3Decoder === 'lightvae' ? 'LightVAE' : tComposablesMedia('h3DecoderOriginal') })
  })
  return { choice, chooseAttention, lightVae, steps, defaultSteps, issue, notice, input, summary }
}

export function useVideoModeOptions(
  status: Ref<VideoStatusResponse | null>,
  selectedMode: Ref<StudioMode>, quality: Ref<VideoDefaults['quality']>, activeModel: Readonly<Ref<VideoModelStatus | null>>,
  wanResolution: Ref<WanResolution>,
) {
  const wan = computed(() => activeModel.value?.id === WAN_A14B_VIDEO_MODEL)
  const modes: Array<{ id: StudioMode; label: string; icon: ArchiveIconName }> = [
    { id: 'text', get label() { return tComposablesMedia('videoModeText') }, icon: 'play' },
    { id: 'image', get label() { return tComposablesMedia('videoModeImage') }, icon: 'image' },
    { id: 'first-last-frame', get label() { return tComposablesMedia('videoModeFirstLast') }, icon: 'gallery' },
    { id: 'reference', get label() { return tComposablesMedia('videoModeReference') }, icon: 'image' },
    { id: 'shots', get label() { return tComposablesMedia('videoModeShots') }, icon: 'gallery' },
  ]

  const motionOptions: Array<{ id: VideoDefaults['motion']; label: string }> = [
    { id: 'subtle', get label() { return tComposablesMedia('videoMotionSubtle') } },
    { id: 'natural', get label() { return tComposablesMedia('videoMotionNatural') } },
    { id: 'expressive', get label() { return tComposablesMedia('videoMotionExpressive') } },
  ]

  const aspectOptions = computed(() => {
    const base: Array<{ id: VideoDefaults['aspectRatio']; label: string }> = [
      { id: 'landscape', label: tComposablesMedia('videoAspectLandscape') },
      { id: 'portrait', label: tComposablesMedia('videoAspectPortrait') },
      { id: 'square', label: tComposablesMedia('videoAspectSquare') },
    ]
    if (activeModel.value?.canvases) return base.filter(option => activeModel.value?.canvases?.[option.id])
    if (selectedMode.value === 'image' || selectedMode.value === 'first-last-frame') {
      base.push({ id: 'original', label: tComposablesMedia('videoAspectOriginal') })
    }
    return base
  })

  const qualities = computed(() => (status.value?.qualities ?? []).filter(item =>
    (!activeModel.value?.qualities || activeModel.value.qualities.includes(item.id)) && (!wan.value || item.id !== 'fast'))
    .map(item => activeModel.value?.h3HdCanvases && item.id === 'fine'
      ? { ...item, label: tComposablesMedia('videoQualityHd768'), sizes: Object.fromEntries(Object.entries(activeModel.value.h3HdCanvases)
        .map(([key, size]) => [key, size.join(' × ')])) }
      : item))
  const activeQuality = computed(() => qualities.value.find(item => item.id === quality.value))

  const aspectSize = computed(() => (id: string) => {
    if (id === 'original') return tComposablesMedia('videoAspectAutoMatch')
    if (wan.value) {
      const short = wanResolution.value, long = short === 720 ? 1280 : 832, square = short === 720 ? 960 : 624
      if (id === 'square') return `${square} × ${square}`
      return id === 'portrait' ? `${short} × ${long}` : `${long} × ${short}`
    }
    const canvas = activeModel.value?.canvases?.[id]
    if (canvas) return canvas.join(' × ')
    return activeQuality.value?.sizes[id] ?? ''
  })

  const durationOptions = computed<Array<VideoDefaults['duration']>>(() => {
    const manifest = engineParameters.video.legacy
    const base = Object.values(manifest.DURATIONS).map(entry => entry.seconds)
    const durations = activeModel.value?.id === 'minimax-h3' ? [...base, ...manifest.H3_EXTRA_DURATIONS] : base
    const options = activeModel.value?.durations ?? durations as Array<VideoDefaults['duration']>
    return wan.value && wanResolution.value === 720 ? options.filter(seconds => seconds <= WAN_720_MAX_SECONDS) : options
  })
  return { modes, aspectOptions, aspectSize, motionOptions, durationOptions, qualities, wan }
}

type Result = VideoJob | VideoBatch
export const videoRequestSettled = (value: Result | null) => Boolean(value && value.upstreamSettled && !value.unknown
  && ('shots' in value ? value.status !== 'running' && !value.needsReview : ['succeeded', 'failed', 'cancelled'].includes(value.status)))

/** Terminal views no longer poll. A newer inbox removal must also mask late
 * responses, without using a summary to confirm or retire a pending request. */
export function watchVideoDiscard(display: Ref<Result | null>, checkOwner: () => void) {
  watch(() => {
    const value = display.value
    if (!value || value.resultDiscarded || !videoRequestSettled(value) || !isRuntimeTaskId(value.id) || !hasRuntimeTasks()) return
    const kind = 'shots' in value ? 'batch' : 'video'
    return runtimeTasks.value.find(task => task.taskId === value.id && task.kind === kind && task.deliveryState === 'discarded')
  }, task => {
    const value = display.value
    if (!task || !value) return
    try { checkOwner(); assertRuntimeTaskSession(task) } catch { return }
    const needsReview = value.needsReview || runtimeVideoState(task).needsReview
    display.value = 'shots' in value
      ? { ...value, resultDiscarded: true, needsReview, concatStage: 'none', concatAvailable: false, concatUrl: null,
          shots: value.shots.map(shot => ({ ...shot, resultAvailable: false, resultUrl: null })) }
      : { ...value, resultDiscarded: true, needsReview, resultAvailable: false, resultUrl: null, error: null }
  })
}

/** The submission journal owns admission; route selections only own presentation. */
export function useVideoRequest(kind: 'video' | 'batch', slot: string, onRetired?: (draft: TaskRequestDraft) => Promise<void>) {
  let lifetime = new AbortController()
  let commandVersion = 0, readVersion = 0
  onDeactivated(() => lifetime.abort())
  onActivated(() => { if (lifetime.signal.aborted) lifetime = new AbortController() })
  onScopeDispose(() => lifetime.abort())
  const observeSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  const request = shallowRef<TaskRequestDraft | null>(null), verified = shallowRef<Result | null>(null), issue = ref('')
  try {
    request.value = readTaskRequestDraft(slot)
    if (request.value && request.value.kind !== kind) throw new Error(tComposablesMedia('videoReqTypeMismatch'))
    const draft = request.value, tokens = draft?.details?.tokens
    if (draft?.kind === 'batch' && !draft.details?.retrySource && (!Array.isArray(tokens) || !tokens.length
      || !Array.isArray(draft.input.shots) || tokens.length !== draft.input.shots.length
      || tokens.some(token => typeof token !== 'string' || !token) || new Set(tokens).size !== tokens.length))
      throw new Error(tComposablesMedia('videoShotSourceInvalid'))
  } catch (error) { issue.value = error instanceof Error ? error.message : tComposablesMedia('videoReqUnread') }
  const adopting = computed(() => Boolean(request.value && Array.isArray(request.value.details?.tokens) && request.value.details?.adopted !== true))
  const unconfirmed = computed(() => Boolean(issue.value || adopting.value || request.value && (!verified.value || verified.value.unknown || verified.value.needsReview)))
  const pending = computed(() => Boolean(unconfirmed.value || request.value && !videoRequestSettled(verified.value)))
  function check() {
    if (issue.value) throw new Error(issue.value)
    if (request.value) assertRequestOwner(request.value, hasRuntimeTasks())
  }
  function guard(owned: TaskRequestDraft, signal: AbortSignal, version: number) {
    signal.throwIfAborted()
    if (version !== commandVersion || request.value?.key !== owned.key) throw new DOMException(tComposablesMedia('videoReadTakenOver'), 'AbortError')
    check(); assertRequestOwner(owned, hasRuntimeTasks())
  }
  function keepTerminal(value: Result): Result | null {
    const previous = verified.value
    // Never suppress a fresh recovery warning or an explicitly resumed batch.
    if (!previous || previous.id !== value.id || !videoRequestSettled(previous)
      || previous.status === 'paused' || value.unknown || value.needsReview) return null
    return ['queued', 'running', 'cancelling'].includes(value.status) ? previous : null
  }
  async function accepted(value: Result, current: () => void) {
    current()
    // Re-observing an already-linked ID does not change the saved request.
    // The verified result should remain readable even if profile writes fail.
    if (request.value?.taskId === value.id) {
      verified.value = keepTerminal(value) ?? value
      return verified.value
    }
    const next = { ...request.value!, taskId: value.id }
    await writeRequestDraft(slot, next)
    current()
    // Adoption can finish during the flush. Publish the latest journal details,
    // never the older snapshot captured by an observation or command.
    request.value = { ...request.value!, taskId: value.id }; verified.value = value
    return value
  }
  function update(value: Result) {
    check()
    if (request.value?.taskId !== value.id) return
    if (keepTerminal(value)) return
    readVersion++
    verified.value = value
  }
  async function retire(owned: TaskRequestDraft, current: () => void) {
    current()
    await onRetired?.(owned)
    current()
    await clearRequestDraft(slot, owned)
    current()
    request.value = null; verified.value = null
  }
  async function confirmAdoption() {
    check()
    const owned = request.value
    if (!owned) return
    const signal = observeSignal(), version = commandVersion
    const current = () => guard(owned, signal, version)
    current()
    const next = { ...owned, details: { ...owned.details, adopted: true } }
    await writeRequestDraft(slot, next)
    current()
    request.value = { ...request.value!, details: { ...request.value!.details, adopted: true } }
  }
  async function observe(signal: AbortSignal) {
    check()
    const owned = request.value
    if (!owned) return null
    const observation = observeSignal(signal), version = commandVersion, read = ++readVersion
    const current = () => {
      guard(owned, observation, version)
      if (read !== readVersion) throw new DOMException(tComposablesMedia('videoNewerStatusReceived'), 'AbortError')
    }
    try {
      current()
      return await accepted(await acceptVideoRequest(owned, { signal: observation, resume: true }), current)
    }
    catch (error) {
      current()
      if (error instanceof DirectRequestRejected) await retire(owned, current)
      throw error
    }
  }
  async function submit(input: Record<string, unknown>, signal: AbortSignal, context?: Record<string, unknown>, details?: Record<string, unknown>) {
    check()
    const observation = observeSignal(signal)
    observation.throwIfAborted()
    if (pending.value) throw new Error(tComposablesMedia('videoCheckPrevReqFirst'))
    const version = ++commandVersion
    if (request.value) {
      const previous = request.value
      await clearRequestDraft(slot, previous)
      guard(previous, observation, version); request.value = null
    }
    const owned = { ...newTaskRequestDraft(kind, input, hasRuntimeTasks(), context, details), submitted: true }
    const current = () => guard(owned, observation, version)
    request.value = owned; verified.value = null
    try { await writeRequestDraft(slot, owned) }
    catch (error) {
      // Only the first journal write precedes admission. Never apply this
      // rollback to an accepted task's ID, adoption receipt or later lookup.
      check()
      if (request.value !== owned || !initialRequestWriteRejected(slot, error)) throw error
      request.value = null
      const reason = error instanceof DOMException ? tComposablesMedia('videoStorageFull') : tComposablesMedia('videoReqNotSaved')
      throw new Error(tComposablesMedia('videoNotSubmittedReason', { reason }), { cause: error })
    }
    try {
      current()
      return await accepted(await acceptVideoRequest(owned, { signal: observation }), current)
    }
    catch (error) {
      current()
      // Only a durable rejection proves that no execution was accepted.
      if (error instanceof DirectRequestRejected || error instanceof TaskSubmissionRejected && error.requestKey === owned.key) await retire(owned, current)
      throw error
    }
  }
  async function cancel(signal?: AbortSignal) {
    check()
    const owned = request.value
    if (!owned) return null
    const observation = observeSignal(signal), version = ++commandVersion
    const current = () => guard(owned, observation, version)
    current()
    const value = await cancelVideoRequest(owned, observation)
    if (value) return accepted(value, current)
    await retire(owned, current)
    return null
  }
  return { request, pending, unconfirmed, issue, check, update, observe, submit, cancel, confirmAdoption }
}
