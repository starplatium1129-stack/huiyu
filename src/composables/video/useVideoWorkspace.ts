import { computed, onBeforeUnmount, onMounted, onScopeDispose, ref, watch, onActivated, onDeactivated, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { canExecuteVideo, generationTask } from '@/utils/generationTask'
import { useTrackedTask } from '@/composables/useTaskCenter'
import {
  fetchVideoJob, fetchVideoStatus, uploadVideoDriver, REFERENCE_VIDEO_MODEL, WAN_720_MAX_SECONDS, WAN_720_DURATION_LIMIT,
  type DrivingInput, type VideoAttention, type VideoDefaults, type VideoDriver, type VideoJob, type VideoStatusResponse, type WanResolution,
} from '@/api/videoApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { classifySDError } from '@/utils/sdError'
import { useVideoStore, type VideoReferenceImage } from '@/stores/videoStore'
import { VIDEO_REQUEST_DRAFT_KEY } from '@/utils/storageKeys'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { useVideoFrames } from '@/components/video/useVideoFrames'
import { useVideoReferences } from '@/components/video/useVideoReferences'
import { useVideoStudioDraft } from '@/components/video/useVideoStudioDraft'
import { hasVideoPromptContent } from '@/components/video/videoPromptPresets'
import type { VideoPromptDrafts, VideoPromptMode, VideoPromptPreviewRequest, VideoPromptRecipe, VideoPromptSource } from '../../../types/videoPrompt'
import { useNativeH3Recipe, useVideoModeOptions, useVideoRequest, type StudioMode } from './useVideoRequest'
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
  const h3 = useNativeH3Recipe(activeModel, videoAttention)
  const { choice: nativeH3Steps, lightVae: h3LightVae } = h3
  const { modes, modeBadge, unsupportedMode, aspectOptions, aspectSize, motionOptions, durationOptions, qualities, wan } =
    useVideoModeOptions(status, statusLoading, statusReadError, selectedMode, quality, activeModel, wanResolution)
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
  const supportsGeneratedAudio = computed(() => activeModel.value?.supportsGeneratedAudio
    ?? ['minimax-h3', REFERENCE_VIDEO_MODEL, 'ltx-2.3', 'ltx-2.5-distilled', 'kandinsky-6-lite-distill'].includes(selectedModelId.value))
  const supportsDialogueAndMusic = computed(() => supportsGeneratedAudio.value && selectedModelId.value !== 'kandinsky-6-lite-distill')
  const supportsNegative = computed(() => activeModel.value?.supportsNegative
    ?? !['minimax-h3', REFERENCE_VIDEO_MODEL].includes(selectedModelId.value))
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

  watch([activeModel, videoAttention], ([model, attention]) => {
    if (!model || model.id === 'minimax-h3') return
    if ((model.attentionModes && !model.attentionModes.includes(attention))
      || (attention.startsWith('h3-') && !model.attentionModes?.includes(attention))) videoAttention.value = 'auto'
  })
  watch(aspectOptions, options => {
    if (options[0] && !options.some(option => option.id === aspectRatio.value)) aspectRatio.value = options[0].id
  })
  /** Readiness belongs to the selected video engine, independently of image services. */
  const nativeVideo = computed(() => status.value?.provider === 'native' && selectedModelId.value !== REFERENCE_VIDEO_MODEL)
  const environmentState = computed(() => {
    if (statusLoading.value) return 'checking'
    if (statusReadError.value) return 'unconfirmed'
    if (!nativeVideo.value && !status.value?.online) return 'offline'
    if (activeModel.value && !activeModel.value.executable) return 'planned'
    if (activeModel.value?.available) return 'ready'
    return 'missing'
  })
  const environmentLabel = computed(() => ({
    checking: '检测中', unconfirmed: '状态待确认', offline: 'ComfyUI 离线',
    ready: '可以生成', missing: nativeVideo.value ? '模型与环境待准备' : '权重待安装',
    planned: '配方待适配',
  })[environmentState.value])
  const archiveStatus = computed(() => {
    if (job.value?.status === 'running') return '生成中'
    if (job.value?.status === 'succeeded') return '成片已就绪'
    return environmentLabel.value
  })
  const archiveState = computed<'idle' | 'active' | 'success' | 'warning'>(() => {
    if (job.value?.status === 'running' || statusLoading.value) return 'active'
    if (job.value?.status === 'succeeded' || environmentState.value === 'ready') return 'success'
    return environmentState.value === 'offline' || environmentState.value === 'missing' ? 'warning' : 'idle'
  })
  const h3Issue = computed(() => nativeVideo.value ? h3.issue.value : '')
  watch([durationOptions, duration], ([options, value]) => {
    if (activeModel.value && options[0] && !options.includes(value)) {
      duration.value = wan.value && wanResolution.value === 720 ? WAN_720_MAX_SECONDS : options[0]
    }
  })
  watch([qualities, quality], ([options, value]) => {
    if (options[0] && !options.some(option => option.id === value)) quality.value = options[0].id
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

  const jobStatusLabel = computed(() => job.value?.needsReview ? '状态待核对' : ({
    queued: '排队中',
    running: '生成中',
    cancelling: '取消中',
    succeeded: '已完成',
    failed: '生成失败',
    cancelled: '已取消',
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
    consumeVideoCtx, restorePreviews, clearFirstFrame, clearLastFrame, handleFrameFile, resolveSubmitFrames,
  } = useVideoFrames({
    selectedMode, aspectRatio, selectedModelId, prompt,
    videoImageId, lastFrameImageId, status, statusError,
    available: () => !disposed && pageActive,
    persistImportedCtx: imageId => videoDraftTools.persistImportedCtx(imageId),
  })

  const videoDraftTools = useVideoStudioDraft({
    selectedMode, prompt, promptRecipes, negative, selectedModelId, aspectRatio, quality, wanResolution,
    steps, nativeH3Steps, videoAttention, h3LightVae, driver: driverSource, duration, camera, motion, seedText,
    videoImageId, lastFrameImageId, referenceImages,
    onPersistError: (message) => { statusError.value = message },
  })
  const stopDraftWatch = videoDraftTools.startDraftWatch()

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

  // 首尾帧模式素材就绪：首帧（绘图页带入 或 本地上传）与尾帧（本地上传）齐备。
  const firstFrameReady = computed(() => hasFirstFrame.value && hasLastFrame.value)
  const jobNeedsReview = computed(() => Boolean(job.value?.needsReview))

  const canGenerate = computed(() => {
    const mode = selectedMode.value
    // 分镜模式走 ShotListEditor 自己的提交链路，不进单任务生成。
    if (mode === 'shots') return false
    if (mode === 'image' && !hasFirstFrame.value) return false
    if (mode === 'first-last-frame' && !firstFrameReady.value) return false
    if (mode === 'reference' && (references.busy.value || !referenceImages.value.length)) return false
    return promptContent.value
      && prompt.value.length <= 4000
      && parsedSeed.value !== null
      && canExecuteVideo(activeModel.value, mode, status.value?.online === true)
      && !h3Issue.value
      && !statusLoading.value && !statusReadError.value
      && !submitting.value && !requestPending.value && !videoStore.videoTaskIssue
      && !uploadingImage.value
      && !driverBusy.value && (!driverKind.value || !!driver.value)
      && !jobActive.value
      && !jobNeedsReview.value
      && reconnectState.value === 'idle'
      && !jobSelectionPending.value && !selectedJobReading.value
  })

  const submitTitle = computed(() => {
    if (jobSelectionPending.value || selectedJobReading.value) return selectedJobError.value ? '请先重新读取所选视频任务' : '正在读取所选视频任务'
    if (reconnectState.value !== 'idle') return reconnectState.value === 'reading' ? '正在读取上次视频任务' : '请先重新读取上次任务或到任务中心核对'
    if (jobNeedsReview.value) return '请先核对当前视频任务'
    if (jobActive.value) return '已有视频正在生成'
    if (statusLoading.value) return '正在检测视频环境'
    if (statusReadError.value) return '请重新检测视频环境'
    if (unsupportedMode.value) return '当前引擎没有支持此模式的模型'
    if (activeModel.value && !activeModel.value.executable) return '当前模型暂不支持生成'
    if (selectedMode.value === 'reference' && !activeModel.value?.available) return activeModel.value?.reason || '请准备参考图视频模型'
    if (!status.value?.online) return nativeVideo.value ? '先准备视频模型与运行环境' : '先启动 ComfyUI'
    if (!activeModel.value?.available) return '先安装本地视频权重'
    if (h3Issue.value) return h3Issue.value
    if (selectedMode.value !== 'shots' && !activeModel.value.modes.includes(selectedMode.value)) return '当前模型不支持该创作方式'
    if (selectedMode.value === 'first-last-frame' && !firstFrameReady.value) {
      return hasFirstFrame.value ? '先上传一张尾帧图' : '先准备首帧与尾帧图'
    }
    if (selectedMode.value === 'image' && !hasFirstFrame.value) return '先带入一张首帧图'
    if (selectedMode.value === 'reference') {
      if (references.busy.value) return '正在保存参考图'
      if (!referenceImages.value.length) return '先添加至少一张参考图'
    }
    if (driverBusy.value) return '正在准备驱动素材'
    if (driverKind.value && !driver.value) return driverKind.value === 'audio' ? '请选择角色配音 WAV' : '请选择动作参考视频'
    if (uploadingImage.value) return '正在准备帧图'
    if (!promptContent.value) return '选择场景预设、积木或填写镜头描述'
    if (prompt.value.length > 4000) return '请将镜头描述缩短到 4000 字符以内'
    if (parsedSeed.value === null) return 'Seed 格式不正确'
    return `${duration.value} 秒 · ${activeModel.value.label} · 本地生成`
  })

  const submitDescription = computed(() => {
    if (jobNeedsReview.value) return '原任务与输入已保留，可重新读取状态或到任务中心核对。'
    if (jobActive.value) return '请等待当前任务完成，或取消任务。'
    if (statusLoading.value) return '正在确认本机连接与可用模型，镜头内容可以继续编辑。'
    if (statusReadError.value) return '请重新检测服务状态。'
    if (unsupportedMode.value) return '可以先编辑草稿，再到视频引擎设置切换执行路线。'
    if (activeModel.value && !activeModel.value.executable) return '请在下方更换已支持的模型，当前镜头描述会保留。'
    if (!status.value?.online) return nativeVideo.value ? activeModel.value?.reason || '在控制面板准备原生运行环境后重新检测。' : '在控制面板启动 ComfyUI 后重新检测。'
    if (!activeModel.value?.available) return '请补齐右侧列出的模型文件。'
    return wan.value && wanResolution.value === 720 ? WAN_720_DURATION_LIMIT : ''
  })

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
      if (newNativeDraft) selectedModelId.value = next.models.find(model => model.available)?.id ?? next.defaults.modelId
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
    selectedModelId.value = id
    if (selectedMode.value !== 'shots' && activeModel.value?.executable && activeModel.value.modes[0]
      && !activeModel.value.modes.includes(selectedMode.value)) selectedMode.value = activeModel.value.modes[0]
  }

  function selectModelForMode() {
    const mode = selectedMode.value
    if (mode === 'shots' || !status.value || activeModel.value?.modes.includes(mode) && activeModel.value.executable) return
    const candidates = status.value.models.filter(model => model.executable && model.modes.includes(mode))
    const model = candidates.find(item => item.available) ?? candidates[0]
    if (model) selectedModelId.value = model.id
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

  // 离开图生视频/首尾帧模式时把「跟随原图」复位，避免文字成片带着 original 画幅被后端 400。
  watch(selectedMode, (mode) => {
    if (mode !== 'image' && mode !== 'first-last-frame' && aspectRatio.value === 'original') aspectRatio.value = 'landscape'
    selectModelForMode()
  })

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
  watch(() => route.query.mode, mode => { if (route.path === '/video-studio' && mode === 'shots') selectedMode.value = 'shots' })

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
    if (route.query.mode === 'shots') selectedMode.value = 'shots'
    void (async () => { if (route.query.mode !== 'shots') await consumeVideoCtx(); await restorePreviews() })()
    void loadStatus()
    if (!initialRestorePending && !selectedTaskId.value) void reconnectVideo()
  })

  onMounted(() => {
    // 绘图页「去分镜短片」深链：进入分镜模式并清掉 query（一次性消费）。
    if (route.query.mode === 'shots') {
      selectedMode.value = 'shots'
      void router.replace({ query: { ...route.query, mode: undefined }, hash: route.hash })
    }
    void loadStatus()
    void (async () => {
      const shotsEntry = selectedMode.value === 'shots'
      videoDraftTools.restoreDraft()
      // The shared watcher also saves in shots mode; hydrate single-video fields before it can persist them.
      if (shotsEntry) selectedMode.value = 'shots'
      else await consumeVideoCtx()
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
    chooseModel, driverKind, driver, driverBusy, chooseDriver, clearDriver: () => { driverSource.value = null },
    archiveStatus, archiveState, statusLoading, loadStatus, modes, selectedMode, nativeVideo,
    modeBadge, unsupportedMode, t8State, status, videoImageUrl, clearFirstFrame, hasFirstFrame, hasLastFrame,
    uploadingImage, handleFrameFile, lastFrameUrl, clearLastFrame, prompt, promptMode, promptRecipe, promptPreviewRequest,
    referenceImages, references,
    supportsGeneratedAudio, supportsDialogueAndMusic, supportsNegative, aspectOptions,
    aspectRatio, aspectSize, motion, motionOptions,
    quality, qualities, durationOptions, duration, wan, wanResolution, activeModel, steps, nativeH3Steps, h3Steps: h3.steps,
    h3DefaultSteps: h3.defaultSteps, h3Issue, videoAttention, h3LightVae, negative,
    seedText, canGenerate, submitTitle, submitDescription, submitVideo, submitting,
    environmentState, environmentLabel, statusError: statusFeedback, selectedModelId, job, jobStatusLabel,
    formatTime, progressPercent, formatSeconds, progressWarning, jobErrorReport, cancelling,
    cancelJob: () => cancelJob(), cancelOriginalRequest: () => cancelJob(true),
    reconnectState, reconnectVideo, requestPending: requestUnconfirmed,
    jobReading, refreshJob: () => observation.poll(true), jobSelectionPending, selectedJobReading, selectedJobError, retrySelectedJob,
  }
}
