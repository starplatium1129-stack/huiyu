import { localModelIssue } from '@/application/engines/localModelIssue'
import { bestVideoModel, videoPromptCapabilities } from '../../application/studio/videoModels'
import { computed, shallowRef, onBeforeUnmount, onMounted, onScopeDispose, ref, watch, onActivated, onDeactivated, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useStudioDockReceiver } from '@/components/workspace/useStudioDock'
import { resolveStudioDockVideoRecipe } from '@/components/workspace/studioDockVideoRecipe'
import { generationTask } from '@/utils/generationTask'
import { useTrackedTask } from '@/composables/useTaskCenter'
import {
  fetchVideoJob, fetchVideoStatus, uploadVideoDriver, WAN_720_DURATION_LIMIT,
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
import { hasVideoPromptContent } from '@/components/video/videoPromptPresets'
import type { VideoPromptDrafts, VideoPromptMode, VideoPromptPreviewRequest, VideoPromptRecipe, VideoPromptSource } from '../../../types/videoPrompt'
import { useNativeH3Recipe, useVideoModeOptions, useVideoRequest, watchVideoDiscard, type StudioMode } from './useVideoRequest'
import { useVideoJobCommands, useVideoJobObservation } from './useVideoJobCommands'

export function formatSeconds(total: number) {
  const safe = Math.max(0, Math.round(total))
  const minutes = Math.floor(safe / 60)
  const seconds = safe % 60
  return minutes ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`
}

export function formatTime(timestamp: number) {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(timestamp)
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
      if (!file.size || file.size > 20 * 1024 * 1024) throw new Error('请选择 20 MiB 以内的素材')
      const result = await uploadVideoDriver(file, inputKind, controller.signal)
      controller.signal.throwIfAborted()
      checkOwner()
      source.value = { kind: inputKind, name: result.name, label: file.name }
    } catch (cause) {
      if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '素材上传失败'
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
  const checkOwner = () => { submission.check(); if (!sameTempResultOwner(pageOwner)) throw new Error('视频所属工作区已变化，请回到原连接核对') }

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
  const modelNotice = ref('')
  const settingNotice = ref('')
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
    checking: '检测中', unconfirmed: '状态待确认', offline: 'ComfyUI 离线',
    ready: '模型就绪', missing: nativeVideo.value ? localModelIssue(displayedModel.value?.reason) : '权重待安装',
    planned: '配方待适配',
  })[environmentState.value])
  const h3Issue = computed(() => nativeVideo.value ? h3.issue.value : '')
  watch([aspectOptions, durationOptions, qualities, aspectRatio, duration, quality], ([aspects, durations, levels]) => {
    if (!activeModel.value) return
    const changes: string[] = []
    if (aspects[0] && !aspects.some(option => option.id === aspectRatio.value)) {
      aspectRatio.value = aspects[0].id
      changes.push(`画幅调为${aspects[0].label}`)
    }
    if (durations[0] && !durations.includes(duration.value)) {
      const previous = duration.value
      duration.value = durations.reduce((nearest, candidate) =>
        Math.abs(candidate - previous) < Math.abs(nearest - previous) ? candidate : nearest)
      changes.push(`时长调为 ${duration.value} 秒`)
    }
    if (levels[0] && !levels.some(option => option.id === quality.value)) {
      const next = levels.find(option => option.id === 'standard') ?? levels[0]
      quality.value = next.id
      changes.push(`画质调为${next.label}`)
    }
    if (changes.length) settingNotice.value = `${changes.join('，')}。`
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
        text: `运行时间异常：已运行 ${formatSeconds(current.elapsedSeconds)}，超过预估 ${formatSeconds(current.estimatedSeconds)} 的 2.5 倍。请查看任务日志，必要时取消任务。`,
      }
    }
    if (ratio >= 1.5) {
      return {
        level: 'warn',
        text: `运行时间异常：已 ${formatSeconds(current.elapsedSeconds)}，预估 ${formatSeconds(current.estimatedSeconds)}。可查看任务日志确认进度。`,
      }
    }
    return null
  })

  const jobStatusLabel = computed(() => job.value?.needsReview ? '状态待核对' : job.value?.resultDiscarded ? '已移出收件箱' : cancelling.value ? '请求停止中' : ({
    queued: '排队中',
    running: '生成中',
    cancelling: '等待停止确认',
    succeeded: '已完成',
    failed: '生成失败',
    cancelled: '已停止',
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
    consumeVideoCtx, applyVideoContext, restorePreviews, clearFirstFrame, clearLastFrame, handleFrameFile, resolveSubmitFrames,
  } = useVideoFrames({
    selectedMode, aspectRatio, selectedModelId, prompt,
    videoImageId, lastFrameImageId, status, statusError,
    available: () => !disposed && pageActive,
    persistImportedCtx: imageId => videoDraftTools.persistAndConfirm(imageId),
  })

  const videoDraftTools = useVideoStudioDraft({
    selectedMode, prompt, promptRecipes, negative, selectedModelId, aspectRatio, quality, wanResolution,
    steps, nativeH3Steps, videoAttention, h3LightVae, driver: driverSource, duration, camera, motion, seedText,
    videoImageId, lastFrameImageId, referenceImages,
    onPersistError: (message) => { statusError.value = message },
  })
  const stopDraftWatch = videoDraftTools.startDraftWatch()
  // The newly mounted preview borrows the decoded original only for this render, never in the persisted draft.
  const referencePreview = shallowRef<{ imageId: string; blob: Blob }>()
  async function appendReference(expected: VideoReferenceImage[], entry: VideoReferenceImage, validated: Blob) {
    checkOwner()
    if (disposed || !pageActive || selectedMode.value !== 'reference' || submitting.value || references.busy.value
      || expected !== referenceImages.value) throw new Error('视频草稿已变化，请从历史重新添加参考图。')
    if (expected.some(item => item.imageId === entry.imageId)) throw new Error('参考图已在列表中。')
    if (expected.length >= MAX_VIDEO_REFERENCES) throw new Error('已满 9 张，请先移除一张再从历史添加。')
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
      if (value && 'shots' in value) throw new Error('视频请求返回了错误的任务类型')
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
    if (mode === 'shots') return { text: '请在分镜工作台生成' }
    if (submitting.value) return { text: '正在提交视频' }
    if (jobSelectionPending.value || selectedJobReading.value) return selectedJobError.value
      ? { text: '所选视频任务暂未读取', action: 'selected-task' } : { text: '正在读取所选视频任务' }
    if (videoStore.videoTaskIssue) return { text: videoStore.videoTaskIssue, action: 'task-center' }
    if (reconnectState.value === 'reading') return { text: '正在读取上次视频任务' }
    if (jobNeedsReview.value || requestPending.value && !jobActive.value || reconnectState.value === 'failed')
      return { text: '上次视频请求待核对', action: 'original' }
    if (jobActive.value) return { text: '已有视频正在生成', action: 'monitor' }
    if (statusLoading.value) return { text: '正在检测视频环境' }
    if (statusReadError.value || !status.value) return { text: '视频环境状态待确认', action: 'detect' }
    if (!nativeVideo.value && !status.value.online) return { text: '请在控制室启动 ComfyUI', action: 'environment' }
    if (!activeModel.value?.executable || !activeModel.value.modes.includes(mode))
      return { text: '当前模型不支持此创作方式', action: readyAlternative.value ? 'model' : 'environment' }
    if (!activeModel.value.available)
      return { text: activeModel.value.reason || '当前模型缺少运行环境或权重', action: readyAlternative.value ? 'model' : 'environment' }
    if (h3Issue.value) return { text: h3Issue.value, action: 'recipe' }
    if (uploadingImage.value) return { text: '正在准备帧图' }
    if ((mode === 'image' || mode === 'first-last-frame') && !hasFirstFrame.value)
      return { text: mode === 'first-last-frame' && !hasLastFrame.value ? '还需要首帧和尾帧' : '还需要首帧', action: 'first' }
    if (mode === 'first-last-frame' && !hasLastFrame.value) return { text: '还需要尾帧', action: 'last' }
    if (mode === 'reference') {
      if (references.busy.value) return { text: '正在保存参考图' }
      if (!referenceImages.value.length) return { text: '至少添加一张参考图', action: 'reference' }
      const missingTag = [...prompt.value.matchAll(/<Picture (\d+)>/gi)].find(([, number]) => {
        const index = Number(number)
        return index < 1 || index > referenceImages.value.length
      })
      if (missingTag) return { text: `${missingTag[0]} 没有对应的参考图`, action: 'prompt' }
    }
    if (driverBusy.value) return { text: '正在准备驱动素材' }
    if (driverKind.value && !driver.value)
      return { text: driverKind.value === 'audio' ? '还需要角色配音 WAV' : '还需要动作参考视频', action: 'driver' }
    if (!promptContent.value) return { text: '填写镜头描述，或选择场景预设、积木', action: 'prompt' }
    if (prompt.value.length > 4000) return { text: '镜头描述最多 4000 字符', action: 'prompt' }
    if (parsedSeed.value === null) return { text: 'Seed 需为 0 到 2147483647 的整数', action: 'seed' }
    return null
  })
  const canGenerate = computed(() => !blocker.value)
  const submitTitle = computed(() => blocker.value?.text ?? `${duration.value} 秒 · ${activeModel.value?.label ?? ''}`)
  const submitDescription = computed(() => wan.value && wanResolution.value === 720 ? WAN_720_DURATION_LIMIT : '')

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
      statusReadError.value = error instanceof Error ? error.message : '视频环境检测失败'
    } finally {
      if (statusRequest === controller) { statusRequest = null; statusLoading.value = false }
    }
  }

  function chooseModel(id: string) {
    if (submitting.value || selectedMode.value === 'shots') return
    const model = status.value?.models.find(item => item.id === id && item.executable)
    if (!model) return
    modelNotice.value = ''
    selectedModelId.value = id
    if (!model.modes.includes(selectedMode.value) && model.modes[0]) {
      selectedMode.value = model.modes[0]
      modelNotice.value = `已切换为${modes.find(mode => mode.id === selectedMode.value)?.label ?? '适用的创作方式'}。`
    }
  }

  function selectModelForMode() {
    const mode = selectedMode.value
    if (mode === 'shots' || activeModel.value?.modes.includes(mode) && activeModel.value.executable) return
    const model = bestVideoModel(status.value?.models ?? [], mode)
    if (model) {
      selectedModelId.value = model.id
      modelNotice.value = `已切换到 ${model.label}。`
    }
  }

  function hasBatchLink() {
    const { batch, job } = route.query
    return job === undefined && typeof batch === 'string' && !!batch.trim()
  }

  function changeMode(mode: StudioMode) {
    if (selectedMode.value === mode) return
    modelNotice.value = ''
    selectedMode.value = mode
    // An explicit tab choice wins over the retained batch ID on refresh.
    if (hasBatchLink()) void router.replace({ query: { ...route.query, mode: mode === 'shots' ? undefined : mode }, hash: route.hash })
    if (mode === 'shots' && selectedModelId.value !== 'minimax-h3' && displayedModel.value)
      modelNotice.value = `分镜使用 ${displayedModel.value.label}。`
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
  const dockHydrated = ref(false)
  const dockReady = () => dockHydrated.value && pageActive && !disposed && selectedMode.value !== 'shots'
    && !submitting.value && !cancelling.value && !uploadingImage.value && !requestUnconfirmed.value
  useStudioDockReceiver('/video-studio', {
    ready: dockReady,
    async apply(recipe, admission) {
      checkOwner()
      const snapshot = JSON.stringify([selectedMode.value, prompt.value, promptRecipes.value, videoImageId.value, lastFrameImageId.value])
      const resolved = await resolveStudioDockVideoRecipe(recipe, admission.signal)
      if (!admission.current() || !dockReady()) return false
      if (snapshot !== JSON.stringify([selectedMode.value, prompt.value, promptRecipes.value, videoImageId.value, lastFrameImageId.value]))
        throw new Error('读取期间视频草稿已编辑，请核对后重试。')
      checkOwner()
      if (resolved.imageId) {
        const applied = await applyVideoContext(resolved, admission.current)
        if (applied) void restorePreviews()
        return applied
      }
      prompt.value = resolved.prompt
      return true
    },
  })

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
      initialRestorePending = false; dockHydrated.value = true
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
      kind: 'video', title: '视频创作', backend: current ? { kind: 'video', id: current.id } : undefined,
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
    uploadingImage, handleFrameFile, lastFrameUrl, clearLastFrame, prompt, promptMode, promptRecipe, promptPreviewRequest,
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
