import { computed, shallowRef, ref, onActivated, onDeactivated, onScopeDispose, type Ref } from 'vue'
import { acceptVideoRequest, cancelVideoRequest } from '@/api/videoRequests'
import { WAN_720_MAX_SECONDS, WAN_A14B_VIDEO_MODEL, type WanResolution } from '@/api/videoApi'
import { DirectRequestRejected } from '@/api/directImageApi'
import { TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import { hasRuntimeTasks } from '@/api/runtimeTasks'
import type {
  H3Decoder, H3StepChoice, H3Steps, VideoAttention, VideoBatch, VideoDefaults,
  VideoJob, VideoMode, VideoModelStatus, VideoStatusResponse,
} from '@/api/videoApi'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { assertRequestOwner, clearRequestDraft, writeRequestDraft } from '@/storage/requestDraft'
import { newTaskRequestDraft, readTaskRequestDraft, type TaskRequestDraft } from '@/storage/taskRequestDraft'

export type StudioMode = VideoMode | 'shots'

/** Keep the user's choice separate from the default resolved for this machine. */
export function useNativeH3Recipe(model: Readonly<Ref<VideoModelStatus | null>>, attention?: Ref<VideoAttention>) {
  const choice = ref<H3StepChoice>('auto')
  const lightVae = ref(true)
  const fourOnly = computed(() => attention?.value === 'h3-sla' || attention?.value === 'h3-fused')
  const defaultSteps = computed<H3Steps>(() => model.value?.h3Dwd && !fourOnly.value ? 2 : model.value?.turboSteps?.[0] ?? 4)
  const steps = computed(() => choice.value === 'auto' ? defaultSteps.value : choice.value)
  const issue = computed(() => {
    if (model.value?.id !== 'minimax-h3') return ''
    if (steps.value === 2 && !model.value.h3Dwd) return '2 步 pi-H3 DWD 权重尚未就绪，请导入权重或选择 Turbo 配方。'
    if (fourOnly.value && steps.value !== 4) return '当前稀疏注意力需要 4 步 Turbo，请切换采样配方或注意力。'
    if (attention?.value.startsWith('h3-') && !model.value.attentionModes?.includes(attention.value))
      return '草稿所选的 H3 注意力尚未就绪，请重新选择注意力。'
    if (steps.value !== 2 && model.value.turboSteps && !model.value.turboSteps.includes(steps.value))
      return `${steps.value} 步 Turbo 权重尚未就绪，请选择已安装的配方。`
    return ''
  })
  const input = computed<{ steps?: H3Steps; h3Decoder?: H3Decoder }>(() => {
    if (model.value?.id !== 'minimax-h3') return {}
    if (choice.value === 'auto' && !fourOnly.value) return {}
    if (steps.value === 2) return { steps: 2, h3Decoder: 'dwd' }
    if (!model.value.turboSteps) return {}
    return { steps: steps.value, h3Decoder: lightVae.value && model.value.h3LightVae ? 'lightvae' : 'original' }
  })
  return { choice, lightVae, steps, defaultSteps, issue, input }
}

export function useVideoModeOptions(
  status: Ref<VideoStatusResponse | null>, statusLoading: Ref<boolean>, statusReadError: Ref<string>,
  selectedMode: Ref<StudioMode>, quality: Ref<VideoDefaults['quality']>, activeModel: Readonly<Ref<VideoModelStatus | null>>,
  wanResolution: Ref<WanResolution>,
) {
  const wan = computed(() => activeModel.value?.id === WAN_A14B_VIDEO_MODEL)
  const modes: Array<{ id: StudioMode; label: string; icon: ArchiveIconName }> = [
    { id: 'text', label: '文字成片', icon: 'play' },
    { id: 'image', label: '图片动起来', icon: 'image' },
    { id: 'first-last-frame', label: '首尾帧过渡', icon: 'gallery' },
    { id: 'reference', label: '参考图生视频', icon: 'image' },
    { id: 'shots', label: '分镜短片', icon: 'gallery' },
  ]

  const motionOptions: Array<{ id: VideoDefaults['motion']; label: string }> = [
    { id: 'subtle', label: '细微运动 · 最稳' },
    { id: 'natural', label: '自然动作' },
    { id: 'expressive', label: '表现动作' },
  ]

  // H3 readiness controls generation, never access to draft editing or recovery.
  const shotsModeReady = computed(() =>
    status.value?.models.some(model => model.id === 'minimax-h3' && model.available
      && (status.value?.provider !== 'native' || model.h3Dwd !== undefined)) === true)

  const unsupportedMode = computed(() => {
    const mode = selectedMode.value
    return mode !== 'shots' && !!status.value && !status.value.models.some(model => model.executable && model.modes.includes(mode))
  })

  const modeBadge = computed(() => {
    const mode = selectedMode.value
    if (statusLoading.value) return '检测中 · 可编辑'
    if (statusReadError.value) return '待重新检测 · 可编辑'
    if (!status.value) return '待检测'
    if (unsupportedMode.value) return '当前引擎暂不支持 · 可编辑'
    const modelReady = mode === 'shots' ? shotsModeReady.value
      : status.value.models.some(model => model.executable && model.available && model.modes.includes(mode))
    if (!modelReady) return '待装权重 · 可编辑'
    return status.value.online ? '可生成' : '离线 · 可编辑'
  })

  const aspectOptions = computed(() => {
    const base: Array<{ id: VideoDefaults['aspectRatio']; label: string }> = [
      { id: 'landscape', label: '横屏' },
      { id: 'portrait', label: '竖屏' },
      { id: 'square', label: '方形' },
    ]
    if (activeModel.value?.canvases) return base.filter(option => activeModel.value?.canvases?.[option.id])
    if (selectedMode.value === 'image' || selectedMode.value === 'first-last-frame') {
      base.push({ id: 'original', label: '跟随原图' })
    }
    return base
  })

  const qualities = computed(() => (status.value?.qualities ?? []).filter(item =>
    (!activeModel.value?.qualities || activeModel.value.qualities.includes(item.id)) && (!wan.value || item.id !== 'fast')))
  const activeQuality = computed(() => qualities.value.find(item => item.id === quality.value))

  const aspectSize = computed(() => (id: string) => {
    if (id === 'original') return '自动匹配'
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
    const options = activeModel.value?.durations ?? (activeModel.value?.id === 'minimax-h3' ? [3, 5, 10, 15] : [3, 5])
    return wan.value && wanResolution.value === 720 ? options.filter(seconds => seconds <= WAN_720_MAX_SECONDS) : options
  })
  return { modes, modeBadge, unsupportedMode, aspectOptions, aspectSize, motionOptions, durationOptions, qualities, wan }
}

type Result = VideoJob | VideoBatch
export const videoRequestSettled = (value: Result | null) => Boolean(value && value.upstreamSettled && !value.unknown
  && ('shots' in value ? value.status !== 'running' && !value.needsReview : ['succeeded', 'failed', 'cancelled'].includes(value.status)))

/** The submission journal owns admission; route selections only own presentation. */
export function useVideoRequest(kind: 'video' | 'batch', slot: string, onRetired?: (draft: TaskRequestDraft) => Promise<void>) {
  let lifetime = new AbortController()
  let commandVersion = 0
  onDeactivated(() => lifetime.abort())
  onActivated(() => { if (lifetime.signal.aborted) lifetime = new AbortController() })
  onScopeDispose(() => lifetime.abort())
  const observeSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  const request = shallowRef<TaskRequestDraft | null>(null), verified = shallowRef<Result | null>(null), issue = ref('')
  try {
    request.value = readTaskRequestDraft(slot)
    if (request.value && request.value.kind !== kind) throw new Error('原视频请求类型不符，已保留记录')
    const draft = request.value, tokens = draft?.details?.tokens
    if (draft?.kind === 'batch' && !draft.details?.retrySource && (!Array.isArray(tokens) || !tokens.length
      || !Array.isArray(draft.input.shots) || tokens.length !== draft.input.shots.length
      || tokens.some(token => typeof token !== 'string' || !token) || new Set(tokens).size !== tokens.length))
      throw new Error('原镜头来源凭据无效，已保留请求；请在任务中心核对')
  } catch (error) { issue.value = error instanceof Error ? error.message : '原视频请求无法读取' }
  const adopting = computed(() => Boolean(request.value && Array.isArray(request.value.details?.tokens) && request.value.details?.adopted !== true))
  const unconfirmed = computed(() => Boolean(issue.value || adopting.value || request.value && (!verified.value || verified.value.unknown || verified.value.needsReview)))
  const pending = computed(() => Boolean(unconfirmed.value || request.value && !videoRequestSettled(verified.value)))
  function check() {
    if (issue.value) throw new Error(issue.value)
    if (request.value) assertRequestOwner(request.value, hasRuntimeTasks())
  }
  function guard(owned: TaskRequestDraft, signal: AbortSignal, version: number) {
    signal.throwIfAborted()
    if (version !== commandVersion || request.value?.key !== owned.key) throw new DOMException('原视频读取已由新操作接管', 'AbortError')
    check(); assertRequestOwner(owned, hasRuntimeTasks())
  }
  async function accepted(value: Result, current: () => void) {
    current()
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
    if (request.value?.taskId === value.id) verified.value = value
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
    const observation = observeSignal(signal), version = commandVersion
    const current = () => guard(owned, observation, version)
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
    if (pending.value) throw new Error('请先核对原视频请求，不能重复提交')
    const version = ++commandVersion
    if (request.value) {
      const previous = request.value
      await clearRequestDraft(slot, previous)
      guard(previous, observation, version); request.value = null
    }
    const owned = { ...newTaskRequestDraft(kind, input, hasRuntimeTasks(), context, details), submitted: true }
    const current = () => guard(owned, observation, version)
    request.value = owned; verified.value = null
    await writeRequestDraft(slot, owned)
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
