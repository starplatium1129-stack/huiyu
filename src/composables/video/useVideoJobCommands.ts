import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router'
import { cancelVideoJob, fetchVideoJob, WAN_A14B_VIDEO_MODEL, type VideoAttention, type VideoDefaults, type VideoDriver, type VideoJob, type WanResolution } from '@/api/videoApi'
import { generationTask } from '@/utils/generationTask'
import { classifySDError } from '@/utils/sdError'
import { flushVideoWrites } from '@/storage/videoDraftStorage'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { useVideoStore } from '@/stores/videoStore'
import type { VideoPromptSource } from '../../../types/videoPrompt'
import { videoRequestSettled, type StudioMode, type useVideoRequest } from './useVideoRequest'
import { tComposablesMedia } from '@/i18n/composablesMedia'

type ReadMode = 'selected' | 'recovery' | 'poll'

/** One display read owns recovery, deep links and the current video's polling. */
export function useVideoJobObservation(options: {
  job: Ref<VideoJob | null>
  selectedId(): string
  available(): boolean
  hasRecovery(): boolean
  check(): void
  recover(signal: AbortSignal): Promise<VideoJob | null>
  update(job: VideoJob): void
  displayed(): void
  selected(): void
}) {
  const mode = ref<ReadMode | null>(null), selectedJobError = ref(''), pollError = ref(''), recoveryError = ref('')
  const reconnectState = ref<'idle' | 'reading' | 'failed'>(options.hasRecovery() && !options.selectedId() ? 'reading' : 'idle')
  let pending: { mode: ReadMode; id: string; controller: AbortController; promise: Promise<boolean> } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined, revision = 0, active = true, disposed = false
  const available = () => !disposed && active && options.available()
  const jobActive = computed(() => generationTask(options.job.value?.status || 'idle').active)
  const jobSelectionPending = computed(() => Boolean(options.selectedId() && options.selectedId() !== options.job.value?.id))
  function stop() {
    revision++; clearTimeout(timer); timer = undefined
    pending?.controller.abort(); pending = undefined; mode.value = null
    if (reconnectState.value === 'reading') reconnectState.value = 'idle'
  }
  function schedule() {
    clearTimeout(timer); timer = undefined
    if (!available() || pending || jobSelectionPending.value || !jobActive.value) return
    timer = setTimeout(() => { void poll() }, 1500)
  }
  function read(selectedMode: ReadMode, id = ''): Promise<boolean> {
    if (!available()) return Promise.resolve(false)
    if (pending?.mode === selectedMode && pending.id === id) return pending.promise
    stop()
    const controller = new AbortController(), expected = revision, selectedId = options.selectedId()
    const current = () => available() && !controller.signal.aborted && expected === revision
      && selectedId === options.selectedId() && (selectedMode !== 'poll' || options.job.value?.id === id)
    mode.value = selectedMode
    if (selectedMode === 'recovery') { reconnectState.value = 'reading'; recoveryError.value = '' }
    else if (selectedMode === 'selected') selectedJobError.value = ''
    const promise = Promise.resolve().then(async () => {
      try {
        if (!current()) return false
        options.check()
        const value = selectedMode === 'recovery' ? await options.recover(controller.signal)
          : (await fetchVideoJob(id, controller.signal)).job
        if (!current()) return false
        options.check()
        if (value) {
          options.update(value)
          // Recovering the original request must not replace another deep-linked clip.
          if (!selectedId || selectedId === value.id) { options.job.value = value; options.displayed() }
        }
        if (selectedMode === 'selected') { selectedJobError.value = ''; options.selected() }
        if (selectedMode === 'recovery') reconnectState.value = 'idle'
        pollError.value = ''
        return true
      } catch (error) {
        if (!current()) return false
        const message = error instanceof Error ? error.message : tComposablesMedia('videoStatusUnread')
        if (selectedMode === 'selected') selectedJobError.value = message
        else if (selectedMode === 'recovery') {
          reconnectState.value = options.hasRecovery() ? 'failed' : 'idle'
          recoveryError.value = message
        } else pollError.value = message
        return false
      } finally {
        if (pending?.controller === controller) {
          pending = undefined; mode.value = null; schedule()
        }
      }
    })
    pending = { mode: selectedMode, id, controller, promise }
    return promise
  }
  function select(force = false) {
    const id = options.selectedId()
    // Environment refreshes without a deep link cannot interrupt request recovery.
    if (!id || !force && id === options.job.value?.id) { schedule(); return Promise.resolve(false) }
    return read('selected', id)
  }
  function poll(force = false) {
    if (pending || jobSelectionPending.value || !options.job.value || !force && !jobActive.value) return Promise.resolve(false)
    return read('poll', options.job.value.id)
  }
  async function recover() {
    if (pending?.mode === 'selected') {
      // Original-request lookup must not discard an unfinished deep-link read.
      const expected = revision
      await pending.promise
      if (!available() || expected !== revision) return false
    }
    return read('recovery')
  }
  onDeactivated(() => { active = false; stop() })
  onActivated(() => { active = true })
  onScopeDispose(() => { disposed = true; stop() })
  return { stop, schedule, select, poll, recover, reconnectState, recoveryError, pollError,
    selectedJobError, jobSelectionPending, jobActive, jobReading: computed(() => mode.value === 'poll'),
    selectedJobReading: computed(() => mode.value === 'selected') }
}

interface VideoJobCommandsDeps {
  route: RouteLocationNormalizedLoaded
  router: Router
  videoStore: ReturnType<typeof useVideoStore>
  submission: ReturnType<typeof useVideoRequest>
  observation: ReturnType<typeof useVideoJobObservation>
  job: Ref<VideoJob | null>
  submitting: Ref<boolean>
  cancelling: Ref<boolean>
  ownsTrackedTask: Ref<boolean>
  unboundTaskStatus: Ref<'interrupted' | 'failed' | 'cancelled'>
  statusError: Ref<string>
  selectedTaskId: Ref<string>
  selectedMode: Ref<StudioMode>
  selectedModelId: Ref<string>
  aspectRatio: Ref<VideoDefaults['aspectRatio']>
  quality: Ref<VideoDefaults['quality']>
  wanResolution: Ref<WanResolution>
  steps: Ref<4 | 8>
  videoAttention: Ref<VideoAttention>
  nativeVideo: ComputedRef<boolean>
  promptSource: ComputedRef<VideoPromptSource>
  parsedSeed: ComputedRef<number | null | undefined>
  driver: ComputedRef<VideoDriver | null>
  h3Input: ComputedRef<Record<string, unknown>>
  canGenerate: ComputedRef<boolean>
  isDisposed: () => boolean
  isPageActive: () => boolean
  getSelectionVersion: () => number
  bumpSelectionVersion: () => number
  checkOwner: () => void
  resolveSubmitFrames: (mode: StudioMode, signal: AbortSignal) => Promise<Record<string, unknown>>
  loadStatus: () => Promise<void>
  reconnectVideo: () => Promise<void>
  retrySelectedJob: () => Promise<boolean>
}

export function useVideoJobCommands(deps: VideoJobCommandsDeps) {
  let submitRequest: AbortController | null = null
  let submitSession = imageMediaSession()

  function invalidateSubmission() {
    const next = imageMediaSession()
    if (submitSession !== next) {
      submitSession = next
      submitRequest?.abort()
    }
  }

  // Keep the command signal current through the journal flush and first POST,
  // including the gap after frame preparation has already completed.
  const stopSubmitRuntime = onRuntimeChange(invalidateSubmission)
  const stopSubmitSessionWatch = watch(runtimeResourceIdentity, invalidateSubmission, { flush: 'sync' })

  function abortSubmit(clear = false) {
    submitRequest?.abort()
    if (clear) submitRequest = null
  }

  function dispose() {
    stopSubmitRuntime()
    stopSubmitSessionWatch()
    abortSubmit(true)
  }

  async function submitVideo() {
    if (deps.isDisposed() || !deps.isPageActive() || !deps.canGenerate.value) return
    const previousJob = deps.job.value
    deps.ownsTrackedTask.value = false
    deps.statusError.value = ''
    deps.submitting.value = true
    deps.job.value = null
    deps.unboundTaskStatus.value = 'interrupted'
    deps.observation.stop()
    const selection = deps.bumpSelectionVersion()
    deps.selectedTaskId.value = ''
    if (typeof deps.route.query.job === 'string') void deps.router.replace({ query: { ...deps.route.query, job: undefined }, hash: deps.route.hash })
    deps.ownsTrackedTask.value = true
    const controller = new AbortController()
    submitRequest?.abort()
    submitRequest = controller
    try {
      // Only a new explicit generation prepares its input; recovery reads the journal.
      const mode = deps.selectedMode.value
      const request = {
        ...deps.promptSource.value,
        aspectRatio: deps.aspectRatio.value,
        seed: typeof deps.parsedSeed.value === 'number' ? deps.parsedSeed.value : undefined,
        quality: deps.quality.value,
        ...(deps.selectedModelId.value === WAN_A14B_VIDEO_MODEL ? { wanResolution: deps.wanResolution.value } : {}),
        ...(deps.driver.value?.kind === 'audio' ? { drivingAudio: deps.driver.value.name }
          : deps.driver.value?.kind === 'video' ? { drivingVideo: deps.driver.value.name } : {}),
        ...(deps.nativeVideo.value ? { videoAttention: deps.videoAttention.value } : {}),
        ...(deps.nativeVideo.value ? deps.h3Input.value : deps.selectedModelId.value === 'minimax-h3' ? { steps: deps.steps.value } : {}),
      }
      const frames = await deps.resolveSubmitFrames(mode, controller.signal)
      if (deps.isDisposed() || !deps.isPageActive() || selection !== deps.getSelectionVersion()) return
      deps.checkOwner()
      if (deps.videoStore.videoTask) {
        if (!videoRequestSettled(previousJob) || previousJob?.id !== deps.videoStore.videoTask.jobId) throw new Error(tComposablesMedia('videoCheckOldFirst'))
        deps.videoStore.clearVideoTask()
        await flushVideoWrites()
      }
      if (deps.isDisposed() || !deps.isPageActive() || selection !== deps.getSelectionVersion()) return
      controller.signal.throwIfAborted()
      deps.checkOwner()
      const accepted = await deps.submission.submit({ ...request, ...frames }, controller.signal, undefined, { mode })
      if ('shots' in accepted) throw new Error(tComposablesMedia('videoWrongTaskType'))
      if (deps.isDisposed() || !deps.isPageActive() || selection !== deps.getSelectionVersion()) return
      deps.job.value = accepted
      deps.observation.pollError.value = ''
      deps.observation.recoveryError.value = ''
      deps.observation.reconnectState.value = 'idle'
    } catch (error) {
      if (deps.isDisposed() || !deps.isPageActive() || selection !== deps.getSelectionVersion()) return
      // 按当前引擎给出中文恢复建议，未知错误保留原始消息。
      const report = classifySDError(error, deps.nativeVideo.value ? 'native' : 'comfy')
      const submissionError = report.kind === 'unknown'
        ? (error instanceof Error ? error.message : tComposablesMedia('videoSubmitFailed'))
        : `${report.title}：${report.message}`
      if (deps.submission.pending.value) deps.observation.reconnectState.value = 'failed'
      else deps.unboundTaskStatus.value = 'failed'
      await deps.loadStatus()
      if (!deps.isDisposed() && deps.isPageActive() && selection === deps.getSelectionVersion()) {
        deps.statusError.value = deps.submission.pending.value ? tComposablesMedia('videoAcceptancePending', { error: submissionError }) : submissionError
      }
    } finally {
      if (submitRequest === controller) submitRequest = null
      deps.submitting.value = false
      if (deps.observation.jobSelectionPending.value) void deps.retrySelectedJob()
      else if (deps.isPageActive() && selection !== deps.getSelectionVersion() && deps.submission.unconfirmed.value) void deps.reconnectVideo()
      else deps.observation.schedule()
    }
  }

  async function cancelJob(original = false) {
    if (deps.isDisposed() || deps.cancelling.value || !original && (deps.observation.jobSelectionPending.value || deps.observation.selectedJobReading.value)) return
    const preparing = submitRequest
    preparing?.abort()
    if (!deps.job.value && !deps.submission.request.value) {
      if (preparing) {
        deps.bumpSelectionVersion()
        deps.unboundTaskStatus.value = 'cancelled'
        deps.statusError.value = tComposablesMedia('videoPrepStopped')
      }
      return
    }
    const id = deps.job.value?.id || ''
    const selection = deps.getSelectionVersion()
    // An explicit command can claim this visit; cancelling a different original
    // request cannot make the cached selected clip authoritative.
    if (!original || !deps.job.value || deps.submission.request.value?.taskId === id) deps.ownsTrackedTask.value = true
    deps.cancelling.value = true
    // Cancellation owns the next status; an earlier read cannot turn it back
    // into a running job, and no fresh reads should race the pending command.
    deps.observation.stop()
    try {
      deps.checkOwner()
      const owned = deps.submission.request.value
      const value = owned && (original || !id || owned.taskId === id) ? await deps.submission.cancel() : (await cancelVideoJob(id)).job
      deps.checkOwner()
      if (!deps.isDisposed() && deps.isPageActive() && selection === deps.getSelectionVersion()) {
        if (value && !('shots' in value) && (!deps.job.value || value.id === deps.job.value.id)) deps.job.value = value
        deps.observation.reconnectState.value = 'idle'
        deps.observation.pollError.value = ''
        deps.observation.recoveryError.value = ''
        deps.statusError.value = value ? '' : tComposablesMedia('videoCancelSaved')
        if (!value && !deps.job.value) deps.unboundTaskStatus.value = 'cancelled'
      }
    } catch (error) {
      if (!deps.isDisposed() && deps.isPageActive() && selection === deps.getSelectionVersion()) {
        deps.statusError.value = error instanceof Error ? error.message : tComposablesMedia('videoCancelFailed')
      }
    } finally {
      deps.cancelling.value = false
      if (deps.observation.jobSelectionPending.value) void deps.retrySelectedJob()
      else if (deps.isPageActive() && selection !== deps.getSelectionVersion() && deps.submission.unconfirmed.value) void deps.reconnectVideo()
      else deps.observation.schedule()
    }
  }

  return { submitVideo, cancelJob, abortSubmit, dispose }
}
