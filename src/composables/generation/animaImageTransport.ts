import type { Ref } from 'vue'
import type { ApiClient } from '@/api/client'
import { waitForDirectImageJob, fetchResultImage, acceptDirectImageRequest } from '@/api/directImageApi'
import { getRuntimeTaskByKey, submitRuntimeTask, waitForRuntimeTask, fetchRuntimeResult, runtimeResultPath, taskMessage, type TaskSummary } from '@/api/runtimeTasks'
import type { AnimaGenerationState, AnimaPublicJob, AnimaResult, AnimaResultContext, SDBackend } from '@/types/anima'
import type { TaskRecord } from '../../../types/tasks'
import { classifySDError } from '@/utils/sdError'
import { drawingPreviewUrl, nextDrawingProgress } from '@/utils/drawingFeedback'
import { metadataFromJob, animaRequestPayload, type AnimaRequest } from './animaSessionContract'

export function imageFailurePatch(error: unknown, statusText: string, provider: SDBackend) {
  const report = classifySDError(error, provider)
  return { phase: 'failed' as const, statusText,
    errorMsg: report.kind === 'cancelled' ? report.message : `${report.title}：${report.message}`, errorReport: report }
}

/** Direct transport loads before POST; the session retains request and result ownership. */
interface DirectOwner {
  client: ApiClient; family: 'anima' | 'krea2'; signal: AbortSignal
  current(): boolean; canUpdateProgress(): boolean; state: Readonly<Ref<AnimaGenerationState>>; context: AnimaResultContext | null
  patch(patch: Partial<AnimaGenerationState>): void
  discardStashed(): void; onResult(result: AnimaResult): Promise<void>
}

function equalMetadata(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false
  const before = left as Record<string, unknown>, after = right as Record<string, unknown>
  const keys = Object.keys(before)
  return keys.length === Object.keys(after).length && keys.every(key =>
    Object.hasOwn(after, key) && equalMetadata(before[key], after[key]))
}

function imagePollInterval(fast: boolean): number | undefined {
  return typeof document !== 'undefined' && document.hidden ? 2000 : fast ? 500 : undefined
}

export async function runDirectAnima(options: DirectOwner & { request: AnimaRequest; requestKey: string; resume: boolean; accepted?: AnimaPublicJob }): Promise<void> {
  const { client, request, family, signal, current, patch } = options
  if (!current()) return
  const accepted = options.accepted ?? await acceptDirectImageRequest(family, animaRequestPayload(request), options.requestKey, { client, signal, resume: options.resume })
  if (!current()) return
  if (options.canUpdateProgress()) patch({ phase: 'running', backendStatus: accepted.status, statusText: '生成中…', progressText: accepted.progressText || (accepted.status === 'queued' ? '正在排队…' : '正在绘制…'), job: metadataFromJob(accepted, request, family) })
  const fast = family === 'anima' && accepted.provider === 'native'
  const job = await waitForDirectImageJob(family, accepted.id, signal, {
    client, timeoutMs: 10 * 60 * 1000, immediate: !!options.accepted,
    get intervalMs() { return imagePollInterval(fast) },
    reconnecting: () => {
      const progressText = '连接暂时中断，正在重新读取任务进度…'
      if (options.canUpdateProgress() && options.state.value.progressText !== progressText) patch({ progressText })
    },
    update: job => {
      if (!options.canUpdateProgress()) return
      const state = options.state.value
      const progress = nextDrawingProgress(state.progress, job.progress)
      const currentNode = typeof job.currentNode === 'string' ? job.currentNode : state.currentNode
      const backwards = typeof job.progress === 'number' && progress !== null && job.progress < progress && currentNode === state.currentNode
      const previewDataUrl = backwards ? state.previewDataUrl : drawingPreviewUrl(job.previewDataUrl) ?? state.previewDataUrl
      const elapsedSeconds = typeof job.elapsedSeconds === 'number' && Number.isFinite(job.elapsedSeconds) ? Math.max(state.elapsedSeconds, job.elapsedSeconds) : state.elapsedSeconds
      const progressText = backwards ? state.progressText
        : job.progressText || (job.status === 'queued' ? '正在排队…' : '正在绘制…')
      const phase = job.status === 'cancelling' ? 'cancelling' : state.phase
      const statusText = job.status === 'cancelling' ? '取消中…' : state.statusText
      const metadata = job.metadata
      const provider = job.provider === 'comfy' || job.provider === 'native' ? job.provider : undefined
      const metadataChanged = metadata && !equalMetadata(state.job, { ...metadata, provider, resultUrl: job.resultUrl || metadata.resultUrl || null })
      if (!metadataChanged && state.backendStatus === job.status && state.progress === progress && state.elapsedSeconds === elapsedSeconds
        && state.previewDataUrl === previewDataUrl && state.progressText === progressText && state.currentNode === currentNode && state.phase === phase && state.statusText === statusText) return
      const progressPatch = { backendStatus: job.status, progress, previewDataUrl, elapsedSeconds, progressText, currentNode, phase, statusText }
      if (metadataChanged) patch({ ...progressPatch, job: metadataFromJob(job, request, family) })
      else patch(progressPatch)
    },
  })
  const blob = await fetchResultImage(job.resultUrl, signal)
  if (!current()) return
  const facts = metadataFromJob(job, request, family)
  const result: AnimaResult = { url: URL.createObjectURL(blob), blob, metadata: facts }
  if (options.state.value.result) URL.revokeObjectURL(options.state.value.result.url)
  options.discardStashed()
  patch({ result, job: facts, resultContext: options.context, phase: 'succeeded', progress: 1, previewDataUrl: null, progressText: '生成完成', currentNode: null, statusText: '生成完成', errorMsg: '', errorReport: null })
  await options.onResult(result)
}

async function runRuntimeImage(kind: 'anima' | 'creative', input: Record<string, unknown>, key: string,
  signal: AbortSignal, update: (task: TaskSummary) => void, context: Record<string, unknown> | undefined,
  onSubmitting: () => void, resume: boolean, receipt?: TaskRecord) {
  signal.throwIfAborted()
  const accepted = receipt ?? (resume ? await getRuntimeTaskByKey(key, signal) : await submitRuntimeTask(kind, input, key, context, { signal, onSubmitting }))
  if (!accepted) throw new Error('原请求接收状态尚未确认，已保留身份；不会重复生成')
  signal.throwIfAborted()
  const fast = kind === 'anima' && accepted.provider === 'native'
  const task = await waitForRuntimeTask(accepted.taskId, signal, update, {
    timeoutMs: 10 * 60 * 1000,
    get runningIntervalMs() { return imagePollInterval(fast) },
  })
  const blob = await fetchRuntimeResult(runtimeResultPath(task), signal, task)
  signal.throwIfAborted()
  return { task, blob }
}

export async function runRuntimeAnima(options: {
  input: Record<string, unknown>; key: string; resume: boolean; signal: AbortSignal; family: 'anima' | 'krea2'
  accepted?: TaskRecord
  context: AnimaResultContext | null; state: Ref<AnimaGenerationState>; isCurrent(): boolean
  canUpdateProgress(): boolean
  onSubmitting(): void
  discardStashed(): void; onResult(result: AnimaResult): Promise<void>
}) {
  const { task, blob } = await runRuntimeImage(options.family === 'krea2' ? 'creative' : 'anima', options.input, options.key, options.signal, value => {
    if (!options.isCurrent() || !options.canUpdateProgress()) return
    const live = value.status === 'running' && value.recoveryState === 'normal' ? value.liveProgress : null
    const state = options.state.value
    const progress = nextDrawingProgress(state.progress, live?.value)
    const currentNode = typeof live?.currentNode === 'string' ? live.currentNode : null
    const backwards = typeof live?.value === 'number' && progress !== null && live.value < progress && currentNode === state.currentNode
    const previewDataUrl = backwards ? state.previewDataUrl : drawingPreviewUrl(live?.previewDataUrl) ?? state.previewDataUrl
    const message = backwards ? state.progressText
      : typeof live?.message === 'string' && live.message.trim() ? live.message : taskMessage(value)
    const phase = value.status === 'cancelling' ? 'cancelling' : 'running'
    const backendStatus = value.recoveryState === 'normal' ? value.status : value.recoveryState
    const elapsedSeconds = typeof live?.elapsedSeconds === 'number' && Number.isFinite(live.elapsedSeconds) ? Math.max(state.elapsedSeconds, live.elapsedSeconds) : state.elapsedSeconds
    if (state.phase === phase && state.backendStatus === backendStatus && state.progress === progress
      && state.previewDataUrl === previewDataUrl && state.progressText === message && state.statusText === message && state.currentNode === currentNode && state.elapsedSeconds === elapsedSeconds) return
    options.state.value = { ...state, phase, backendStatus, progress, previewDataUrl, progressText: message, statusText: message, currentNode, elapsedSeconds }
  }, options.context as Record<string, unknown> | undefined, options.onSubmitting, options.resume, options.accepted)
  const { runtimeImageMetadata, runtimeTaskResultContext } = await import('@/utils/runtimeTaskResult')
  if (!options.isCurrent()) return
  const metadata = runtimeImageMetadata(task)
  const context = runtimeTaskResultContext(task)
  const result = { url: URL.createObjectURL(blob), blob, metadata }
  if (options.state.value.result) URL.revokeObjectURL(options.state.value.result.url)
  options.discardStashed()
  options.state.value = { ...options.state.value, result, job: metadata, resultContext: context, phase: 'succeeded', progress: 1, previewDataUrl: null,
    statusText: '生成完成 · 已保存在收件箱', progressText: '生成完成', errorMsg: '', errorReport: null }
  await options.onResult(result)
}
