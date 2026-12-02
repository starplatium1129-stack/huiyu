import type { Ref } from 'vue'
import type { ApiClient } from '@/api/client'
import { waitForDirectImageJob, fetchResultImage } from '@/api/directImageJobs'
import { acceptDirectImageRequest } from '@/api/directImageRequests'
import { getRuntimeTaskByKey, submitRuntimeTask, waitForRuntimeTask, fetchRuntimeResult, runtimeResultPath, taskMessage, type TaskSummary } from '@/api/runtimeTasks'
import type { AnimaGenerationState, AnimaResult, AnimaResultContext } from '@/types/anima'
import { classifySDError, type SDBackend } from '@/utils/sdError'
import { metadataFromJob } from './animaJobMetadata'
import { animaRequestPayload, type AnimaRequest } from './animaSessionContract'

export function imageFailurePatch(error: unknown, statusText: string, provider: SDBackend) {
  const report = classifySDError(error, provider)
  return { phase: 'failed' as const, statusText,
    errorMsg: report.kind === 'cancelled' ? report.message : `${report.title}：${report.message}`, errorReport: report }
}

/** Direct transport loads before POST; the session retains request and result ownership. */
interface DirectOwner {
  client: ApiClient; family: 'anima' | 'krea2'; signal: AbortSignal
  current(): boolean; state: Readonly<Ref<AnimaGenerationState>>; context: AnimaResultContext | null
  patch(patch: Partial<AnimaGenerationState>): void
  discardStashed(): void; onResult(result: AnimaResult): Promise<void>
}

export async function runDirectAnima(options: DirectOwner & { request: AnimaRequest; requestKey: string; resume: boolean }): Promise<void> {
  const { client, request, family, signal, current, patch } = options
  if (!current()) return
  const accepted = await acceptDirectImageRequest(family, animaRequestPayload(request), options.requestKey, { client, signal, resume: options.resume })
  if (!current()) return
  patch({ phase: 'running', backendStatus: accepted.status, statusText: '生成中…', progressText: accepted.progressText || (accepted.status === 'queued' ? '正在排队…' : '正在绘制…'), job: metadataFromJob(accepted, request, family) })
  const job = await waitForDirectImageJob(family, accepted.id, signal, {
    client, timeoutMs: 10 * 60 * 1000, intervalMs: family === 'anima' && accepted.provider === 'native' ? 350 : undefined,
    reconnecting: () => { if (current()) patch({ progressText: '连接暂时中断，正在重新读取任务进度…' }) },
    update: job => {
      if (!current()) return
      if (job.metadata) patch({ job: metadataFromJob(job, request, family) })
      patch({ backendStatus: job.status,
        progress: typeof job.progress === 'number' && Number.isFinite(job.progress) ? Math.max(0, Math.min(1, job.progress)) : null,
        elapsedSeconds: typeof job.elapsedSeconds === 'number' ? Math.max(0, job.elapsedSeconds) : options.state.value.elapsedSeconds,
        progressText: job.progressText || (job.status === 'queued' ? '正在排队…' : '正在绘制…'),
        currentNode: typeof job.currentNode === 'string' ? job.currentNode : options.state.value.currentNode,
        ...(job.status === 'cancelling' ? { phase: 'cancelling', statusText: '取消中…' } : {}) })
    },
  })
  const blob = await fetchResultImage(job.resultUrl, signal)
  if (!current()) return
  const facts = metadataFromJob(job, request, family)
  const result: AnimaResult = { url: URL.createObjectURL(blob), blob, metadata: facts }
  if (options.state.value.result) URL.revokeObjectURL(options.state.value.result.url)
  options.discardStashed()
  patch({ result, job: facts, resultContext: options.context, phase: 'succeeded', progress: 1, progressText: '生成完成', currentNode: null, statusText: '生成完成', errorMsg: '', errorReport: null })
  await options.onResult(result)
}

async function runRuntimeImage(kind: 'anima' | 'creative', input: Record<string, unknown>, key: string,
  signal: AbortSignal, update: (task: TaskSummary) => void, context: Record<string, unknown> | undefined,
  onSubmitting: () => void, resume = false) {
  signal.throwIfAborted()
  const accepted = resume ? await getRuntimeTaskByKey(key, signal) : await submitRuntimeTask(kind, input, key, context, { signal, onSubmitting })
  if (!accepted) throw new Error('原请求接收状态尚未确认，已保留身份；不会重复生成')
  signal.throwIfAborted()
  const task = await waitForRuntimeTask(accepted.taskId, signal, update, {
    runningIntervalMs: kind === 'anima' && accepted.provider === 'native' ? 350 : undefined,
  })
  const blob = await fetchRuntimeResult(runtimeResultPath(task), signal, task)
  signal.throwIfAborted()
  return { task, blob }
}

export async function runRuntimeAnima(options: {
  input: Record<string, unknown>; key: string; resume: boolean; signal: AbortSignal; family: 'anima' | 'krea2'
  context: AnimaResultContext | null; state: Ref<AnimaGenerationState>; isCurrent(): boolean
  onSubmitting(): void
  discardStashed(): void; onResult(result: AnimaResult): Promise<void>
}) {
  const { task, blob } = await runRuntimeImage(options.family === 'krea2' ? 'creative' : 'anima', options.input, options.key, options.signal, value => {
    if (!options.isCurrent()) return
    const live = value.status === 'running' && value.recoveryState === 'normal' ? value.liveProgress : null
    const progress = typeof live?.value === 'number' && Number.isFinite(live.value) ? Math.max(0, Math.min(1, live.value)) : null
    const message = typeof live?.message === 'string' && live.message.trim() ? live.message : taskMessage(value)
    options.state.value = { ...options.state.value, phase: value.status === 'cancelling' ? 'cancelling' : 'running', backendStatus: value.recoveryState === 'normal' ? value.status : value.recoveryState,
      progress, progressText: message, statusText: message,
      currentNode: typeof live?.currentNode === 'string' ? live.currentNode : null,
      elapsedSeconds: typeof live?.elapsedSeconds === 'number' && Number.isFinite(live.elapsedSeconds) ? Math.max(0, live.elapsedSeconds) : options.state.value.elapsedSeconds }
  }, options.context as Record<string, unknown> | undefined, options.onSubmitting, options.resume)
  const { runtimeImageMetadata, runtimeTaskResultContext } = await import('@/utils/runtimeTaskResult')
  if (!options.isCurrent()) return
  const metadata = runtimeImageMetadata(task)
  const context = runtimeTaskResultContext(task)
  const result = { url: URL.createObjectURL(blob), blob, metadata }
  if (options.state.value.result) URL.revokeObjectURL(options.state.value.result.url)
  options.discardStashed()
  options.state.value = { ...options.state.value, result, job: metadata, resultContext: context, phase: 'succeeded', progress: 1,
    statusText: '生成完成 · 已保存在收件箱', progressText: '生成完成', errorMsg: '', errorReport: null }
  await options.onResult(result)
}
