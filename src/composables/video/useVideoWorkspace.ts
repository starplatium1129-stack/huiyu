import { videoText as t } from '@/i18n/video'
import { uiLocale } from '@/i18n/runtime'
import { localModelIssue } from '@/application/engines/localModelIssue'
import { bestVideoModel, videoPromptCapabilities } from '../../application/studio/videoModels'
import { computed, shallowRef, onBeforeUnmount, onMounted, onScopeDispose, ref, watch, onActivated, onDeactivated, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { generationTask } from '@/utils/generationTask'
import { useTrackedTask } from '@/composables/useTaskCenter'
import {
  fetchVideoJob, fetchVideoStatus, uploadVideoDriver,
  type DrivingInput, type VideoAttention, type VideoDefaults, type VideoDriver, type VideoJob, type VideoStatusResponse, type WanResolution,
} from '@/api/videoApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { classifySDError } from '@/utils/sdError'
import { useVideoStore, type VideoReferenceImage } from '@/stores/videoStore'
import { VIDEO_REQUEST_DRAFT_KEY } from '@/utils/storageKeys'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { useVideoFrames } from '@/components/video/useVideoFrames'
import { MAX_VIDEO_REFERENCES, useVideoReferences } from '@/components/video/useVideoReferences'
import { useVideoStudioDraft } from '@/components/video/useVideoStudioDraft'
import { hasVideoPromptContent } from '@/components/video/videoPromptReadiness'
import type { VideoPromptDrafts, VideoPromptMode, VideoPromptPreviewRequest, VideoPromptRecipe, VideoPromptSource } from '../../../types/videoPrompt'
import { useNativeH3Recipe, useVideoModeOptions, useVideoRequest, watchVideoDiscard, type StudioMode } from './useVideoRequest'
import { useVideoJobCommands, useVideoJobObservation } from './useVideoJobCommands'
import { tComposablesMedia } from '@/i18n/composablesMedia'

export function formatSeconds(total: number) {
  const safe = Math.max(0, Math.round(total))
  const minutes = Math.floor(safe / 60)
  const seconds = safe % 60
  return minutes ? t('minutesSeconds', { minutes, seconds }) : t('seconds', { seconds })
}

export function formatTime(timestamp: number) {
  return new Intl.DateTimeFormat(uiLocale.value, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(timestamp)
}

function useVideoDriver(kind: Readonly<Ref<DrivingInput | undefined>>, checkOwner: () => void, error: Ref<string>) {
  const source = ref<VideoDriver | null>(null)
  const selected = computed(() => source.value?.kind === kind.value ? source.value : null)
  const busy = ref(false)
  let pending: AbortController | undefined
  function stop() {
    pending?.abort()
    pending = undefined
    busy.value = false
  }
  watch([kind, runtimeResourceIdentity], stop, { flush: 'sync' })
  onDeactivated(stop)
  onScopeDispose(stop)
  async function choose(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0], inputKind = kind.value
    input.value = ''
    if (!file || !inputKind) return
    stop()
    const controller = new AbortController()
    pending = controller
    busy.value = true
    error.value = ''
    try {
      checkOwner()
      if (!file.size || file.size > 20 * 1024 * 1024) throw new Error(tComposablesMedia('videoDriverSizeLimit'))
      const result = await uploadVideoDriver(file, inputKind, controller.signal)
      controller.signal.throwIfAborted()
      checkOwner()
      source.value = { kind: inputKind, name: result.name, label: file.name }
    } catch (cause) {
      if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : tComposablesMedia('videoDriverUploadFailed')
    } finally {
      if (pending === controller) stop()
    }
  }
  return { source, selected, busy, choose }
}

/** Owns workspace state and lifecycle; the view only binds presentation. */
export function useVideoWorkspace() {
  const selectedMode = ref<StudioMode>('text')
  const route = useRoute()
  const router = useRouter()
  const prompt = ref('')
  const promptRecipes = ref<VideoPromptDrafts>({})
  const negative = ref('')
  // 默认选中 H3：主力模型（T8 双时钟加速 / 对白 / 长镜都靠它），Wan 仅作备选。
  // 此前默认 wan2.2 导致用户忘记切换就出片（2026-08-17 用户反馈）。
  const selectedModelId = ref('minimax-h3')
  const aspectRatio = ref<VideoDefaults['aspectRatio']>('landscape')
  const quality = ref<VideoDefaults['quality']>('standard')
  const wanResolution = ref<WanResolution>(480)
  const steps = ref<4 | 8>(8)
  const videoAttention = ref<VideoAttention>('auto')
  const duration = ref<VideoDefaults['duration']>(3)
  const camera = ref<VideoDefaults['camera']>('still')
  const motion = ref<VideoDefaults['motion']>('subtle')
  const seedText = ref('')
  const status = ref<VideoStatusResponse | null>(null)
  const statusLoading = ref(false)
  const statusError = ref('')
  const statusReadError = ref('')
  const submitting = ref(false)
  const cancelling = ref(false)
  const job = ref<VideoJob | null>(null)
  const ownsTrackedTask = ref(false)
  const unboundTaskStatus = ref<'interrupted' | 'failed' | 'cancelled'>('interrupted')
  let detachTrackedBinding: (() => void) | undefined
  const videoStore = useVideoStore()
  const submission = useVideoRequest('video', VIDEO_REQUEST_DRAFT_KEY)
  const pageOwner = tempResultOwner()
  const requestPending = submission.pending
  const requestUnconfirmed = submission.unconfirmed
  const checkOwner = () => { submission.check(); if (!sameTempResultOwner(pageOwner)) throw new Error(tComposablesMedia('videoWorkspaceChanged')) }

  // Route selections and local submissions share ownership; clearing a consumed
  // deep link must not count as a newer selection than the submission itself.
  const selectedTaskId = ref('')
  let selectionVersion = 0
  let disposed = false
  let pageActive = true
  let statusRequest: AbortController | null = null

  /**
   * 视频任务失败的分类报告（2026-08-30 UX 审计）。
   *
   * 按原任务的执行引擎给出恢复建议，原始错误留在技术细节。
   */
  const jobErrorReport = computed(() => {
    const raw = job.value?.error
    if (!raw || job.value?.needsReview) return null
    return classifySDError({ message: raw }, job.value?.provider || 'comfy')
  })

  // ── 图片动起来（I2VA）状态：首帧来自绘图页「出视频」的跨页上下文 ────────────
  const videoImageId = ref('')
  // ── 首尾帧过渡（FL2VA）状态：首帧可来自绘图页或本地上传，尾帧仅本地上传 ────
  const lastFrameImageId = ref('')
  const referenceImages = ref<VideoReferenceImage[]>([])
  const references = useVideoReferences(referenceImages)

  const activeModel = computed(() => status.value?.models.find(model => model.id === selectedModelId.value) || null)
  const displayedModel = computed(() => selectedMode.value === 'shots'
    ? status.value?.models.find(model => model.id === 'minimax-h3') ?? null
    : activeModel.value)
  type ModelNotice = { kind: 'mode'; mode: StudioMode } | { kind: 'model' | 'storyboard'; label: string }
  const modelNoticeSource = shallowRef<ModelNotice>()
  const modelNotice = computed(() => {
    const notice = modelNoticeSource.value
    if (!notice) return ''
    if (notice.kind === 'mode') return t('modeChanged', {
      mode: modes.some(mode => mode.id === notice.mode) ? t(`mode-${notice.mode}`) : t('suitableMode'),
    })
    return t(notice.kind === 'model' ? 'modelChanged' : 'storyboardModelNotice', { model: notice.label })
  })
  type SettingAdjustment = { kind: 'aspect'; aspect: VideoDefaults['aspectRatio'] }
    | { kind: 'duration'; seconds: number } | { kind: 'quality'; label: string }
  const adjustments = shallowRef<SettingAdjustment[]>([])
  const settingNotice = computed(() => adjustments.value.length ? adjustments.value.map(change => {
    if (change.kind === 'aspect') return t('aspectAdjusted', { aspect: t(`aspect-${change.aspect}`) })
    if (change.kind === 'duration') return t('durationAdjusted', { duration: t('seconds', { seconds: change.seconds }) })
    return t('qualityAdjusted', { quality: change.label })
  }).join(t('adjustmentSeparator')) + t('sentenceEnd') : '')
  const readyAlternative = computed(() => {
    const model = bestVideoModel(status.value?.models ?? [], selectedMode.value, displayedModel.value?.id)
    return model?.available ? model : undefined
  })
  const h3 = useNativeH3Recipe(activeModel, videoAttention, quality)
  // Default to HD on entering reference mode. Keep restored drafts and explicit choices on refresh.
  let previousQuality: VideoDefaults['quality'] = 'standard'
  let referenceQuality: VideoDefaults['quality'] | undefined
  watch(activeModel, (current, previous) => {
    if (!current || !previous || current.id === previous.id) return
    if (current.h3HdCanvases) {
      previousQuality = quality.value
      quality.value = referenceQuality ?? 'fine'
    } else if (previous.h3HdCanvases) {
      referenceQuality = quality.value
      quality.value = previousQuality
    }
  })
  const { choice: nativeH3Steps, lightVae: h3LightVae } = h3
  const { modes, aspectOptions, aspectSize, motionOptions, durationOptions, qualities, wan } =
    useVideoModeOptions(status, selectedMode, quality, activeModel, wanResolution)
  const driverKind = computed(() => selectedMode.value === 'image' ? activeModel.value?.drivingInput : undefined)
  const promptMode = computed<VideoPromptMode>(() => {
    if (driverKind.value === 'video') return 'motion-driver'
    if (driverKind.value === 'audio') return 'voice-driver'
    const mode = selectedMode.value
    return mode === 'shots' || mode === 'reference' ? 'text' : mode
  })
  const emptyRecipe: VideoPromptRecipe = {}
  const recipeMode = computed(() => selectedMode.value === 'reference' ? 'reference' : promptMode.value)
  const promptRecipe = computed<VideoPromptRecipe>({
    get: () => promptRecipes.value[recipeMode.value] ?? emptyRecipe,
    set: value => { promptRecipes.value = { ...promptRecipes.value, [recipeMode.value]: value } },
  })
  const capabilities = computed(() => videoPromptCapabilities(selectedModelId.value, activeModel.value))
  const supportsGeneratedAudio = computed(() => capabilities.value.audio)
  const supportsDialogueAndMusic = computed(() => capabilities.value.dialogueAndMusic)
  const supportsNegative = computed(() => capabilities.value.negative)
  const promptContent = computed(() => hasVideoPromptContent(promptMode.value, promptRecipe.value, prompt.value))
  const promptSource = computed<VideoPromptSource>(() => ({
    prompt: prompt.value.trim(),
    promptRecipe: promptRecipe.value,
    ...(supportsNegative.value && negative.value.trim() ? { negative: negative.value.trim() } : {}),
    modelId: selectedModelId.value,
    duration: duration.value,
    camera: camera.value,
    motion: motion.value,
  }))
  const promptPreviewRequest = computed<VideoPromptPreviewRequest | null>(() =>
    selectedMode.value !== 'shots' && promptContent.value && prompt.value.length <= 4000
      ? { ...promptSource.value, mode: selectedMode.value } : null)
  const { source: driverSource, selected: driver, choose: chooseDriver, busy: driverBusy } = useVideoDriver(driverKind, checkOwner, statusError)

  /** Readiness belongs to the selected video engine, independently of image services. */
  const nativeVideo = computed(() => status.value?.provider === 'native')
  const environmentState = computed(() => {
    if (statusLoading.value) return 'checking'
    if (!status.value || statusReadError.value) return 'unconfirmed'
    if (!nativeVideo.value && !status.value.online) return 'offline'
    if (displayedModel.value && !displayedModel.value.executable) return 'planned'
    if (displayedModel.value?.available && (selectedMode.value !== 'shots' || !nativeVideo.value || displayedModel.value.h3Dwd !== undefined)) return 'ready'
    return 'missing'
  })
  const environmentLabel = computed(() => ({
    checking: t('checkingShort'), unconfirmed: t('stateUnconfirmed'), offline: t('comfyOffline'),
    ready: t('modelReady'), missing: nativeVideo.value ? localModelIssue(displayedModel.value?.reason) : t('weightsMissing'),
    planned: t('recipePending'),
  })[environmentState.value])
  const h3Issue = computed(() => nativeVideo.value ? h3.issue.value : '')
  watch([aspectOptions, durationOptions, qualities, aspectRatio, duration, quality], ([aspects, durations, levels]) => {
    if (!activeModel.value) return
    const changes: SettingAdjustment[] = []
    if (aspects[0] && !aspects.some(option => option.id === aspectRatio.value)) {
      aspectRatio.value = aspects[0].id
      changes.push({ kind: 'aspect', aspect: aspects[0].id })
    }
    if (durations[0] && !durations.includes(duration.value)) {
      const previous = duration.value
      duration.value = durations.reduce((nearest, candidate) =>
        Math.abs(candidate - previous) < Math.abs(nearest - previous) ? candidate : nearest)
      changes.push({ kind: 'duration', seconds: duration.value })
    }
    if (levels[0] && !levels.some(option => option.id === quality.value)) {
      const next = levels.find(option => option.id === 'standard') ?? levels[0]
      quality.value = next.id
      changes.push({ kind: 'quality', label: next.label })
    }
    if (changes.length) adjustments.value = changes
  })

  const parsedSeed = computed(() => {
    if (!seedText.value.trim()) return undefined
    const value = Number(seedText.value)
    return Number.isSafeInteger(value) && value >= 0 && value <= 0x7fffffff ? value : null
  })

  const progressPercent = computed(() => {
    const current = job.value
    if (current?.status === 'succeeded') return 100
    if (!current || current.needsReview || current.status !== 'running' || typeof current.progress !== 'number') return null
    return Math.max(0, Math.min(100, Math.round(current.progress * 100)))
  })

  /** 运行时间异常预警：超过预估 1.5× 提示、2.5× 判疑似卡死。 */
  const progressWarning = computed<{ level: 'warn' | 'danger'; text: string } | null>(() => {
    const current = job.value
    if (!current || current.needsReview || current.status !== 'running' || !current.estimatedSeconds) return null
    const ratio = current.elapsedSeconds / current.estimatedSeconds
    if (ratio >= 2.5) {
      return {
        level: 'danger',
        text: t('longRuntimeDanger', { elapsed: formatSeconds(current.elapsedSeconds), estimated: formatSeconds(current.estimatedSeconds) }),
      }
    }
    if (ratio >= 1.5) {
      return {
        level: 'warn',
        text: t('longRuntimeWarning', { elapsed: formatSeconds(current.elapsedSeconds), estimated: formatSeconds(current.estimatedSeconds) }),
      }
    }
    return null
  })

  const jobStatusLabel = computed(() => job.value?.needsReview ? t('jobReview') : job.value?.resultDiscarded ? t('jobDiscarded') : cancelling.value ? t('stopRequested') : ({
    queued: t('jobQueued'),
    running: t('jobRunning'),
    cancelling: t('jobCancelling'),
    succeeded: t('jobDone'),
    failed: t('jobFailed'),
    cancelled: t('jobCancelled'),
  })[job.value?.status || 'queued'])

  /** T8 双时钟是 H3 专属路径：仅选中 minimax-h3 时展示徽章（Wan 走原生工作流，与 T8 无关）。 */
  const t8State = computed(() => {
    if (nativeVideo.value || selectedModelId.value !== 'minimax-h3') return null
    return status.value?.t8 ?? null
  })

  // ── 绘图页「出视频」跨页上下文与首帧/尾帧素材（已下沉 useVideoFrames）──────
  // 编辑草稿归 useVideoStudioDraft；接收身份与恢复归 useVideoRequest。
  const {
    videoImageUrl, lastFrameUrl, uploadingImage, hasFirstFrame, hasLastFrame,
    consumeVideoCtx, restoreFrameSources, restorePreviews, clearFirstFrame, clearLastFrame, handleFrameFile, resolveSubmitFrames,
  } = useVideoFrames({
    selectedMode, aspectRatio, selectedModelId, prompt,
    videoImageId, lastFrameImageId, status, statusError,
    available: () => !disposed && pageActive,
    persistImportedCtx: imageId => videoDraftTools.persistAndConfirm(imageId),
  })

  const videoDraftTools = useVideoStudioDraft({
    selectedMode, prompt, promptRecipes, negative, selectedModelId, aspectRatio, quality, wanResolution,
    steps, nativeH3Steps, videoAttention, h3LightVae, driver: driverSource, duration, camera, motion, seedText,
    videoImageId, lastFrameImageId, referenceImages, restoreFrameSources,
    onPersistError: (message) => { statusError.value = message },
  })
  const stopDraftWatch = videoDraftTools.startDraftWatch()
  // The newly mounted preview borrows the decoded original only for this render, never in the persisted draft.
  const referencePreview = shallowRef<{ imageId: string; blob: Blob }>()
  async function appendReference(expected: VideoReferenceImage[], entry: VideoReferenceImage, validated: Blob) {
    checkOwner()
    if (disposed || !pageActive || selectedMode.value !== 'reference' || submitting.value || references.busy.value
      || expected !== referenceImages.value) throw new Error(tComposablesMedia('videoDraftChangedRef'))
    if (expected.some(item => item.imageId === entry.imageId)) throw new Error(tComposablesMedia('videoRefAlreadyAdded'))
    if (expected.length >= MAX_VIDEO_REFERENCES) throw new Error(tComposablesMedia('videoRefLimitReached'))
    const preview = referencePreview.value = { imageId: entry.imageId, blob: validated }
    referenceImages.value = [...expected, { imageId: entry.imageId, name: entry.name }]
    try { await videoDraftTools.persistAndConfirm() }
    finally { if (referencePreview.value === preview) referencePreview.value = undefined }
  }

  watchVideoDiscard(job, checkOwner)
  const observation = useVideoJobObservation({
    job, selectedId: () => selectedTaskId.value,
    available: () => !disposed && pageActive && !submitting.value && !cancelling.value,
    hasRecovery: () => Boolean(submission.request.value || submission.issue.value || videoStore.videoTask || videoStore.videoTaskIssue),
    check: checkOwner,
    async recover(signal) {
      if (videoStore.videoTaskIssue) throw new Error(videoStore.videoTaskIssue)
      const value = submission.request.value ? await submission.observe(signal)
        : videoStore.videoTask ? (await fetchVideoJob(videoStore.videoTask.jobId, signal)).job : null
      if (value && 'shots' in value) throw new Error(tComposablesMedia('videoWrongTaskType'))
      return value
    },
    update: value => submission.update(value),
    displayed: () => { ownsTrackedTask.value = true },
    selected: () => { statusError.value = '' },
  })
  const { reconnectState, recoveryError, pollError, jobReading, jobActive, jobSelectionPending, selectedJobReading, selectedJobError } = observation
  const statusFeedback = computed(() => statusError.value || statusReadError.value || recoveryError.value || pollError.value)

  const jobNeedsReview = computed(() => Boolean(job.value?.needsReview))
  type Recovery = 'environment' | 'detect' | 'model' | 'first' | 'last' | 'reference' | 'driver'
    | 'prompt' | 'seed' | 'task-center' | 'monitor' | 'selected-task' | 'original' | 'recipe'
  const blocker = computed<{ text: string; action?: Recovery } | null>(() => {
    const mode = selectedMode.value
    if (mode === 'shots') return { text: t('atStoryboard') }
    if (submitting.value) return { text: t('submittingVideo') }
    if (jobSelectionPending.value || selectedJobReading.value) return selectedJobError.value
      ? { text: t('selectedVideoUnread'), action: 'selected-task' } : { text: t('selectedVideoReading') }
    if (videoStore.videoTaskIssue) return { text: videoStore.videoTaskIssue, action: 'task-center' }
    if (reconnectState.value === 'reading') return { text: t('previousVideoReading') }
    if (jobNeedsReview.value || requestPending.value && !jobActive.value || reconnectState.value === 'failed')
      return { text: t('previousRequestReview'), action: 'original' }
    if (jobActive.value) return { text: t('existingVideoActive'), action: 'monitor' }
    if (statusLoading.value) return { text: t('checkingEnvironment') }
    if (statusReadError.value || !status.value) return { text: t('environmentUnconfirmed'), action: 'detect' }
    if (!nativeVideo.value && !status.value.online) return { text: t('startComfy'), action: 'environment' }
    if (!activeModel.value?.executable || !activeModel.value.modes.includes(mode))
      return { text: t('unsupportedMode'), action: readyAlternative.value ? 'model' : 'environment' }
    if (!activeModel.value.available)
      return { text: activeModel.value.reason || t('missingRuntimeWeights'), action: readyAlternative.value ? 'model' : 'environment' }
    if (h3Issue.value) return { text: h3Issue.value, action: 'recipe' }
    if (uploadingImage.value) return { text: t('preparingFrames') }
    if ((mode === 'image' || mode === 'first-last-frame') && !hasFirstFrame.value)
      return { text: mode === 'first-last-frame' && !hasLastFrame.value ? t('needsFrames') : t('needsFirst'), action: 'first' }
    if (mode === 'first-last-frame' && !hasLastFrame.value) return { text: t('needsLast'), action: 'last' }
    if (mode === 'reference') {
      if (references.busy.value) return { text: t('referenceSaving') }
      if (!referenceImages.value.length) return { text: t('needsReference'), action: 'reference' }
      const missingTag = [...prompt.value.matchAll(/<Picture (\d+)>/gi)].find(([, number]) => {
        const index = Number(number)
        return index < 1 || index > referenceImages.value.length
      })
      if (missingTag) return { text: t('missingReferenceTag', { tag: missingTag[0] }), action: 'prompt' }
    }
    if (driverBusy.value) return { text: t('preparingDriver') }
    if (driverKind.value && !driver.value)
      return { text: driverKind.value === 'audio' ? t('needsAudio') : t('needsMotion'), action: 'driver' }
    if (!promptContent.value) return { text: t('needsPrompt'), action: 'prompt' }
    if (prompt.value.length > 4000) return { text: t('promptTooLong'), action: 'prompt' }
    if (parsedSeed.value === null) return { text: t('invalidSeed'), action: 'seed' }
    return null
  })
  const canGenerate = computed(() => !blocker.value)
  const submitTitle = computed(() => blocker.value?.text ?? `${t('seconds', { seconds: duration.value })} · ${activeModel.value?.label ?? ''}`)
  const submitDescription = computed(() => wan.value && wanResolution.value === 720 ? t('wanDuration') : '')

  async function reconnectVideo() {
    const previousError = reconnectState.value === 'failed' ? statusError.value : ''
    if (await observation.recover() && previousError && statusError.value === previousError) statusError.value = ''
  }

  function retrySelectedJob() { return observation.select(true) }

  async function loadStatus() {
    if (disposed || !pageActive) return
    statusRequest?.abort()
    const controller = new AbortController()
    statusRequest = controller
    void retrySelectedJob()
    statusLoading.value = true
    try {
      const next = await fetchVideoStatus(controller.signal)
      if (statusRequest !== controller || controller.signal.aborted || disposed) return
      const newNativeDraft = !status.value && next.provider === 'native' && !videoStore.videoDraft
        && !submission.request.value && !videoStore.videoTask && !route.query.job
      status.value = next
      statusReadError.value = ''
      if (newNativeDraft) selectedModelId.value = next.defaults.modelId
      else if (!next.models.some(model => model.id === selectedModelId.value)) selectedModelId.value = next.defaults.modelId
      const prepared = route.query.preparedModel
      if (typeof prepared === 'string') {
        const mode = selectedMode.value
        if (next.provider === 'native' && !route.query.job && mode !== 'shots' && !submission.request.value && !videoStore.videoTask
          && next.models.some(model => model.id === prepared)) chooseModel(prepared)
        void router.replace({ query: { ...route.query, preparedModel: undefined }, hash: route.hash })
      }
      selectModelForMode()
    } catch (error) {
      if (statusRequest !== controller || controller.signal.aborted || disposed) return
      statusReadError.value = error instanceof Error ? error.message : tComposablesMedia('videoEnvCheckFailed')
    } finally {
      if (statusRequest === controller) { statusRequest = null; statusLoading.value = false }
    }
  }

  function chooseModel(id: string) {
    if (submitting.value || selectedMode.value === 'shots') return
    const model = status.value?.models.find(item => item.id === id && item.executable)
    if (!model) return
    modelNoticeSource.value = undefined
    selectedModelId.value = id
    if (!model.modes.includes(selectedMode.value) && model.modes[0]) {
      selectedMode.value = model.modes[0]
      modelNoticeSource.value = { kind: 'mode', mode: selectedMode.value }
    }
  }

  function selectModelForMode() {
    const mode = selectedMode.value
    if (mode === 'shots' || activeModel.value?.modes.includes(mode) && activeModel.value.executable) return
    const model = bestVideoModel(status.value?.models ?? [], mode)
    if (model) {
      selectedModelId.value = model.id
      modelNoticeSource.value = { kind: 'model', label: model.label }
    }
  }

  function hasBatchLink() {
    const { batch, job } = route.query
    return job === undefined && typeof batch === 'string' && !!batch.trim()
  }

  function changeMode(mode: StudioMode) {
    if (selectedMode.value === mode) return
    modelNoticeSource.value = undefined
    selectedMode.value = mode
    // An explicit tab choice wins over the retained batch ID on refresh.
    if (hasBatchLink()) void router.replace({ query: { ...route.query, mode: mode === 'shots' ? undefined : mode }, hash: route.hash })
    if (mode === 'shots' && selectedModelId.value !== 'minimax-h3' && displayedModel.value)
      modelNoticeSource.value = { kind: 'storyboard', label: displayedModel.value.label }
  }

  const commands = useVideoJobCommands({
    route, router, videoStore, submission, observation,
    job, submitting, cancelling, ownsTrackedTask, unboundTaskStatus, statusError, selectedTaskId,
    selectedMode, selectedModelId, aspectRatio, quality, wanResolution, steps, videoAttention, nativeVideo,
    promptSource, parsedSeed, driver, h3Input: h3.input, canGenerate,
    isDisposed: () => disposed,
    isPageActive: () => pageActive,
    getSelectionVersion: () => selectionVersion,
    bumpSelectionVersion: () => ++selectionVersion,
    checkOwner, resolveSubmitFrames: (mode, signal) => mode === 'reference' ? references.resolve(signal) : resolveSubmitFrames(mode, signal),
    loadStatus, reconnectVideo, retrySelectedJob,
  })
  const { submitVideo, cancelJob } = commands

  watch(selectedMode, selectModelForMode)

  let activatedOnce = false
  let initialRestorePending = true

  watch(() => route.path === '/video-studio' && typeof route.query.job === 'string' ? route.query.job : '', id => {
    if (id === selectedTaskId.value) return
    commands.abortSubmit()
    if (id && id !== job.value?.id && id !== submission.request.value?.taskId) detachTrackedBinding?.()
    ownsTrackedTask.value = false
    selectionVersion++
    selectedTaskId.value = id
    reconnectState.value = 'idle'
    selectedJobError.value = ''
    observation.stop()
    if (id) void observation.select()
    else observation.schedule()
  }, { immediate: true, flush: 'sync' })

  // The one-shot handoff consumes mode=shots, but the retained batch still
  // identifies the view on reload, history navigation and KeepAlive re-entry.
  function selectRouteMode() {
    if (route.path !== '/video-studio') return
    const { mode, job } = route.query
    if (job !== undefined) {
      if (selectedMode.value === 'shots') selectedMode.value = 'text'
      return
    }
    if (mode === 'reference' && !hasBatchLink()) {
      if (submitting.value) return mode
      selectedMode.value = mode
      void router.replace({ query: { ...route.query, mode: undefined }, hash: route.hash })
      return mode
    }
    if (mode !== 'shots' && !hasBatchLink()) return
    const target = mode === undefined ? 'shots' : modes.find(option => option.id === mode)?.id
    if (target) selectedMode.value = target
    return target
  }
  watch([() => route.query.mode, () => route.query.batch, () => route.query.job], selectRouteMode)

  function stopPageReads() {
    commands.abortSubmit(true)
    statusRequest?.abort()
    statusRequest = null
    statusLoading.value = false
    observation.stop()
  }
  onDeactivated(() => { pageActive = false; ownsTrackedTask.value = false; selectionVersion++; stopPageReads() })
  onActivated(() => {
    pageActive = true
    if (!activatedOnce) { activatedOnce = true; return }
    const mode = selectRouteMode()
    void (async () => { if (mode !== 'shots' && mode !== 'reference') await consumeVideoCtx(); await restorePreviews() })()
    void loadStatus()
    if (!initialRestorePending && !selectedTaskId.value) void reconnectVideo()
  })

  onMounted(() => {
    void loadStatus()
    void (async () => {
      // Hydrate the single-video fields before a mode change can persist them.
      videoDraftTools.restoreDraft()
      const mode = selectRouteMode()
      if (route.query.mode === 'shots') void router.replace({ query: { ...route.query, mode: undefined }, hash: route.hash })
      if (mode !== 'shots' && mode !== 'reference') await consumeVideoCtx()
      void restorePreviews()
      initialRestorePending = false
      if (disposed || !pageActive) return
      // 新任务按原请求键恢复；旧 ID 仅沿原任务读取。
      if (typeof route.query.job === 'string') return
      await reconnectVideo()
    })()
  })

  const trackedTask = useTrackedTask(() => {
    const current = submitting.value ? null : job.value
    const unconfirmed = requestUnconfirmed.value && (!current || submission.request.value?.taskId === current.id)
    const unknown = unconfirmed || current?.needsReview
    const state = generationTask(submitting.value ? 'submitting' : current?.status || 'idle')
    return {
      kind: 'video', title: tComposablesMedia('videoTaskTitle'), backend: current ? { kind: 'video', id: current.id } : undefined,
      route: current ? '/video-studio?job=' + encodeURIComponent(current.id) : '/video-studio',
      resultRoute: current?.resultAvailable ? '/video-studio?job=' + encodeURIComponent(current.id) : undefined,
      status: submitting.value ? 'running' : !current ? unboundTaskStatus.value : unknown ? 'interrupted' : state.taskStatus,
      stage: submitting.value ? 'submitting' : !current || unknown ? 'unknown' : state.stage,
      progress: submitting.value || !current || unknown ? null : progressPercent.value,
      message: current ? current.error || '' : statusFeedback.value,
    }
  }, { cancel: cancelJob }, () => ownsTrackedTask.value)
  detachTrackedBinding = trackedTask?.detachBinding

  onBeforeUnmount(() => {
    disposed = true
    pageActive = false
    ownsTrackedTask.value = false
    commands.dispose()
    stopPageReads()
    stopDraftWatch()
  })

  return {
    chooseModel, changeMode, displayedModel, modelNotice, settingNotice, readyAlternative, blocker,
    driverKind, driver, driverBusy, chooseDriver, clearDriver: () => { driverSource.value = null },
    statusLoading, loadStatus, modes, selectedMode, nativeVideo,
    t8State, status, videoImageUrl, clearFirstFrame, hasFirstFrame, hasLastFrame,
    uploadingImage, handleFrameFile, lastFrameUrl, clearLastFrame, prompt, promptMode, recipeMode, promptRecipe, promptPreviewRequest,
    referenceImages, references, appendReference, referencePreview,
    supportsGeneratedAudio, supportsDialogueAndMusic, supportsNegative, aspectOptions,
    aspectRatio, aspectSize, motion, motionOptions,
    quality, qualities, durationOptions, duration, wan, wanResolution, activeModel, steps, nativeH3Steps, h3Steps: h3.steps,
    h3DefaultSteps: h3.defaultSteps, h3Summary: h3.summary, h3Issue, videoAttention, chooseAttention: h3.chooseAttention, h3Notice: h3.notice, h3LightVae, negative,
    seedText, canGenerate, submitTitle, submitDescription, submitVideo, submitting,
    environmentState, environmentLabel, statusError: statusFeedback, selectedModelId, job, jobStatusLabel,
    formatTime, progressPercent, formatSeconds, progressWarning, jobErrorReport, cancelling,
    cancelJob: () => cancelJob(), cancelOriginalRequest: () => cancelJob(true),
    reconnectState, reconnectVideo, requestPending: requestUnconfirmed,
    jobReading, refreshJob: () => observation.poll(true), jobSelectionPending, selectedJobReading, selectedJobError, retrySelectedJob,
  }
}
