import type { Ref } from 'vue'
import type { ApiClient } from '@/api/client'
import { waitForDirectImageJob, fetchResultImage, acceptDirectImageRequest } from '@/api/directImageApi'
import { getRuntimeTaskByKey, submitRuntimeTask, waitForRuntimeTask, fetchRuntimeResult, runtimeResultPath, taskMessage, type TaskSummary } from '@/api/runtimeTasks'
import type { AnimaGenerationState, AnimaPublicJob, AnimaResult, AnimaResultContext, SDBackend } from '@/types/anima'
import type { TaskRecord } from '../../../types/tasks'
import { classifySDError } from '@/utils/sdError'
import { drawingPreviewUrl, drawingStageLabel, isStaleDrawingUpdate, nextDrawingProgress, nextDrawingStage } from '@/utils/drawingFeedback'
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

export function imagePollInterval(
  fast: boolean,
  progress: number | null = null,
  currentNode: string | null = null,
): number | undefined {
  if (typeof document !== 'undefined' && document.hidden) return 2000
  const tailStage = currentNode === 'decoding' || currentNode === 'saving' || currentNode === 'presenting'
  if (fast) {
    if (tailStage || (progress !== null && progress >= 0.85)) return 60
    if (progress !== null && progress >= 0.7) return 200
    return 500
  }
  if (tailStage || (progress !== null && progress >= 0.9)) return 200
  return undefined
}

/**
 * Off-DOM bitmap pre-decode so the preview-to-final swap happens in a single
 * compositor frame with zero blank flash or main-thread decode stall.
 * Bounded by a timeout + AbortSignal (liveness) and degrades cleanly when
 * Image.decode is unavailable (graceful degradation).
 */
async function predecodeImageUrl(url: string, signal: AbortSignal, timeoutMs = 1500): Promise<void> {
  if (signal.aborted || typeof Image === 'undefined') return
  const img = new Image()
  img.decoding = 'async'
  img.src = url
  if (typeof img.decode !== 'function') return
  await new Promise<void>(resolve => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, timeoutMs)
    signal.addEventListener('abort', done, { once: true })
    img.decode().then(done, done)
  })
}

export async function runDirectAnima(options: DirectOwner & { request: AnimaRequest; requestKey: string; resume: boolean; accepted?: AnimaPublicJob }): Promise<void> {
  const { client, request, family, signal, current, patch } = options
  if (!current()) return
  const accepted = options.accepted ?? await acceptDirectImageRequest(family, animaRequestPayload(request), options.requestKey, { client, signal, resume: options.resume })
  if (!current()) return
  if (options.canUpdateProgress()) patch({ phase: 'running', backendStatus: accepted.status, statusText: '生成中…', progressText: accepted.progressText || drawingStageLabel(accepted.currentNode, accepted.status), job: metadataFromJob(accepted, request, family) })
  const fast = family === 'anima' && accepted.provider === 'native'
  const job = await waitForDirectImageJob(family, accepted.id, signal, {
    client, timeoutMs: 10 * 60 * 1000, immediate: !!options.accepted,
    get intervalMs() { return imagePollInterval(fast, options.state.value.progress, options.state.value.currentNode) },
    reconnecting: () => {
      const progressText = '连接暂时中断，正在重新读取任务进度…'
      if (options.canUpdateProgress() && options.state.value.progressText !== progressText) patch({ progressText })
    },
    update: job => {
      if (!options.canUpdateProgress()) return
      const state = options.state.value
      const stale = isStaleDrawingUpdate(
        { status: state.backendStatus, currentNode: state.currentNode, progress: state.progress },
        { status: job.status, currentNode: job.currentNode, progress: job.progress },
      )
      const progress = stale ? state.progress : nextDrawingProgress(state.progress, job.progress)
      const backendStatus = stale ? state.backendStatus : job.status
      const currentNode = stale ? state.currentNode : nextDrawingStage(state.currentNode, job.currentNode)
      const previewDataUrl = stale ? state.previewDataUrl : drawingPreviewUrl(job.previewDataUrl) ?? state.previewDataUrl
      const elapsedSeconds = typeof job.elapsedSeconds === 'number' && Number.isFinite(job.elapsedSeconds) ? Math.max(state.elapsedSeconds, job.elapsedSeconds) : state.elapsedSeconds
      const progressText = stale ? state.progressText
        : job.progressText || drawingStageLabel(currentNode, backendStatus)
      const phase = backendStatus === 'cancelling' ? 'cancelling' : state.phase
      const statusText = backendStatus === 'cancelling' ? '取消中…' : state.statusText
      const metadata = job.metadata
      const provider = job.provider === 'comfy' || job.provider === 'native' ? job.provider : undefined
      const metadataChanged = metadata && !equalMetadata(state.job, { ...metadata, provider, resultUrl: job.resultUrl || metadata.resultUrl || null })
      if (!metadataChanged && state.backendStatus === backendStatus && state.progress === progress && state.elapsedSeconds === elapsedSeconds
        && state.previewDataUrl === previewDataUrl && state.progressText === progressText && state.currentNode === currentNode && state.phase === phase && state.statusText === statusText) return
      const progressPatch = { backendStatus, progress, previewDataUrl, elapsedSeconds, progressText, currentNode, phase, statusText }
      if (metadataChanged) patch({ ...progressPatch, job: metadataFromJob(job, request, family) })
      else patch(progressPatch)
    },
  })
  if (options.canUpdateProgress()) patch({ progressText: '正在呈现画面…', currentNode: 'presenting' })
  const blob = await fetchResultImage(job.resultUrl, signal)
  if (!current()) return
  const facts = metadataFromJob(job, request, family)
  const url = URL.createObjectURL(blob)
  await predecodeImageUrl(url, signal)
  if (!current()) {
    URL.revokeObjectURL(url)
    return
  }
  const result: AnimaResult = { url, blob, metadata: facts }
  if (options.state.value.result) URL.revokeObjectURL(options.state.value.result.url)
  options.discardStashed()
  patch({ result, job: facts, resultContext: options.context, phase: 'succeeded', progress: 1, previewDataUrl: null, progressText: '生成完成', currentNode: null, statusText: '生成完成', errorMsg: '', errorReport: null })
  await options.onResult(result)
}

async function runRuntimeImage(kind: 'anima' | 'creative', input: Record<string, unknown>, key: string,
  signal: AbortSignal, update: (task: TaskSummary) => void, context: Record<string, unknown> | undefined,
  onSubmitting: () => void, resume: boolean, receipt?: TaskRecord,
  getState?: () => { progress: number | null; currentNode: string | null }) {
  signal.throwIfAborted()
  const accepted = receipt ?? (resume ? await getRuntimeTaskByKey(key, signal) : await submitRuntimeTask(kind, input, key, context, { signal, onSubmitting }))
  if (!accepted) throw new Error('原请求接收状态尚未确认，已保留身份；不会重复生成')
  signal.throwIfAborted()
  const fast = kind === 'anima' && accepted.provider === 'native'
  const task = await waitForRuntimeTask(accepted.taskId, signal, update, {
    timeoutMs: 10 * 60 * 1000,
    get runningIntervalMs() {
      const s = getState?.()
      return imagePollInterval(fast, s?.progress ?? null, s?.currentNode ?? null)
    },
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
    const normal = value.recoveryState === 'normal'
    const stale = normal && isStaleDrawingUpdate(
      { status: state.backendStatus, currentNode: state.currentNode, progress: state.progress },
      { status: value.status, currentNode: live?.currentNode, progress: live?.value },
    )
    const progress = stale ? state.progress : nextDrawingProgress(state.progress, live?.value)
    const currentNode = stale ? state.currentNode
      : (typeof live?.currentNode === 'string' ? nextDrawingStage(state.currentNode, live.currentNode) : (normal ? state.currentNode : null))
    const previewDataUrl = stale ? state.previewDataUrl : drawingPreviewUrl(live?.previewDataUrl) ?? state.previewDataUrl
    const backendStatus = stale ? state.backendStatus : (normal ? value.status : value.recoveryState)
    const phase = backendStatus === 'cancelling' ? 'cancelling' : (stale ? state.phase : 'running')
    const message = stale ? state.progressText
      : typeof live?.message === 'string' && live.message.trim() ? live.message
        : (typeof live?.currentNode === 'string' ? drawingStageLabel(currentNode, value.status) : taskMessage(value))
    const elapsedSeconds = typeof live?.elapsedSeconds === 'number' && Number.isFinite(live.elapsedSeconds) ? Math.max(state.elapsedSeconds, live.elapsedSeconds) : state.elapsedSeconds
    if (state.phase === phase && state.backendStatus === backendStatus && state.progress === progress
      && state.previewDataUrl === previewDataUrl && state.progressText === message && state.statusText === message && state.currentNode === currentNode && state.elapsedSeconds === elapsedSeconds) return
    options.state.value = { ...state, phase, backendStatus, progress, previewDataUrl, progressText: message, statusText: message, currentNode, elapsedSeconds }
  }, options.context as Record<string, unknown> | undefined, options.onSubmitting, options.resume, options.accepted, () => options.state.value)
  const { runtimeImageMetadata, runtimeTaskResultContext } = await import('@/utils/runtimeTaskResult')
  if (!options.isCurrent()) return
  const metadata = runtimeImageMetadata(task)
  const context = runtimeTaskResultContext(task)
  const url = URL.createObjectURL(blob)
  await predecodeImageUrl(url, options.signal)
  if (!options.isCurrent()) {
    URL.revokeObjectURL(url)
    return
  }
  const result = { url, blob, metadata }
  if (options.state.value.result) URL.revokeObjectURL(options.state.value.result.url)
  options.discardStashed()
  options.state.value = { ...options.state.value, result, job: metadata, resultContext: context, phase: 'succeeded', progress: 1, previewDataUrl: null,
    statusText: '生成完成 · 已保存在收件箱', progressText: '生成完成', errorMsg: '', errorReport: null }
  await options.onResult(result)
}
