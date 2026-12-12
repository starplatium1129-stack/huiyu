import {
  parseRuntimeResultPath, AcceptedTaskTerminalError, TaskSubmissionRejected,
} from '../application/artwork/taskResultIdentity'
export { isRuntimeResultPath } from '../application/artwork/taskResultIdentity'
import { apiClient, ApiClientError } from './client'
import { readTaskStatus } from './taskStatusRead'
import {
  desktopRuntimeFetch, getDesktopRuntime, onDesktopRuntime, hasRuntimeTasks,
  hasRuntimeTaskSession, assertRuntimeTaskSession,
} from '../platform/desktop/runtime.ts'
import type { TaskRecord, TaskSubmission, TaskSummary, TaskListScope, TaskPage } from '../../types/tasks'
import {
  runtimeTasksEnabled, runtimeTaskError, runtimeTaskActiveCount, pendingTaskRequests,
  runtimeMangaRetryKey, markTaskRequestSubmitting, releaseUnsubmittedTaskRequest, mergeTasks,
  rememberTask, forgetTaskRequest, clearRuntimeTasks, resetRuntimeTaskWorkspace, summarizeTask,
} from '../stores/runtimeTaskState'
import { downloadBlob } from '../utils/artworkDownload'
import { rememberWorkspaceMedia, workspaceMediaAuthority, assertWorkspaceMediaAuthority } from '../platform/desktop/workspaceMediaSource'
import { watch } from 'vue'
import { observeWindowVisibility } from '../platform/windowVisibility'
import type { TaskRequestDraft } from '@/storage/taskRequestDraft'
import { fetchResultImage, jobPath } from './directImageApi'
import { IMAGE_RESULT_RETRY_BYTES, readImageResultBody } from './imageResultBody'
import { createSseLineBlocks } from '@/utils/sseFrames'
import type { BatchDrawPlan } from '@/composables/generation/useBatchDraw'

export { hasRuntimeTasks, isRuntimeTaskId } from '../platform/desktop/runtime'
export type { TaskRecord, TaskSummary } from '../../types/tasks'

const base = '/api/tasks/v1'
const TASK_SSE_SNAPSHOT_TIMEOUT_MS = 35_000
const MAX_CONSECUTIVE_STATUS_FAILURES = 3
let activeEpoch = '', activeWorkspace = '', activeRead = 0
let readEpoch = '', readRevision = 0
function epoch() { return getDesktopRuntime().bootstrap?.runtime?.workspace?.runtimeEpoch || '' }
function assertTaskEpoch(expected: string) {
  if (expected !== epoch()) throw new ApiClientError('运行时连接已更换', { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
}
function ensureAuthority() {
  if (getDesktopRuntime().connection !== 'ready') throw new Error('本地运行时已断开，任务记录已保留，请恢复连接后重试。')
  if (!hasRuntimeTaskSession()) throw new Error('本机任务队列暂未连接，请重启绘遇后重试。')
}
export const runtimeResultPath = (task: Pick<TaskRecord, 'taskId'>, index = 0) => `${base}/${encodeURIComponent(task.taskId)}/results/${index}`

function remember(task: TaskRecord): TaskRecord { return rememberTask(task, epoch()) }
async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, onSubmitting?: () => void, priority?: 'high' | 'low' | 'auto'): Promise<T> {
  ensureAuthority()
  signal?.throwIfAborted()
  const expected = epoch()
  onSubmitting?.()
  const response = await apiClient.request<{ result: T; runtimeEpoch: string }>(base + path, {
    method, body, signal, priority, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: method === 'POST' && (path === '' || path.endsWith('/retry')) ? 150_000 : method === 'POST' && path.endsWith('/concat') ? 120_000 : 30_000,
  })
  if (expected !== epoch() || response.runtimeEpoch !== expected) throw new ApiClientError('运行时连接已更换', { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
  return response.result
}
export async function refreshRuntimeTasks(signal?: AbortSignal): Promise<void> {
  if (!hasRuntimeTasks()) return
  const read = ++activeRead
  const expected = epoch()
  try {
    const after = readEpoch === expected ? readRevision : 0
    const items: TaskSummary[] = []
    let before: number | undefined, through: number | undefined
    do {
      const page = await requestTaskPage(after ? 'all' : 'overview', { after, before, through, limit: 100, signal, priority: 'low' })
      if (read !== activeRead || expected !== epoch()) return
      items.push(...page.items)
      through = page.throughRevision
      before = page.nextCursor ?? undefined
    } while (before !== undefined)
    signal?.throwIfAborted()
    mergeTasks(items, expected, readEpoch !== expected)
    readEpoch = expected; readRevision = through
    runtimeTaskError.value = ''
  } catch (error) {
    if (read === activeRead && expected === epoch() && !signal?.aborted) {
      runtimeTaskError.value = error instanceof Error ? error.message : '任务暂时无法读取'
    }
    throw error
  }
}
interface TaskPageOptions { after?: number; before?: number; through?: number; limit?: number; signal?: AbortSignal; priority?: 'high' | 'low' | 'auto' }
async function requestTaskPage(scope: TaskListScope, options: TaskPageOptions): Promise<TaskPage> {
  const params = new URLSearchParams({ scope, summary: 'true', limit: String(options.limit ?? 30) })
  if (options.before !== undefined) params.set('before', String(options.before))
  if (options.after !== undefined) params.set('afterRevision', String(options.after))
  if (options.through !== undefined) params.set('throughRevision', String(options.through))
  const expected = epoch()
  const page = await readTaskStatus(() => request<TaskPage>('?' + params, 'GET', undefined, options.signal, undefined, options.priority), options.signal, () => assertTaskEpoch(expected))
  assertTaskEpoch(expected)
  if (!page || !Array.isArray(page.items) || !Number.isSafeInteger(page.throughRevision) || page.throughRevision < (options.after ?? 0)
    || (options.through !== undefined && page.throughRevision !== options.through)
    || (page.nextCursor !== null && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= (options.after ?? 0) || (options.before !== undefined && page.nextCursor >= options.before)))) throw new Error('任务分页响应无效')
  return page
}
/** A bounded history page is separate from the active-task subscription and its delta cursor. */
export async function readRuntimeTaskPage(scope: TaskListScope, options: TaskPageOptions = {}): Promise<TaskPage> {
  const page = await requestTaskPage(scope, options)
  const expected = epoch()
  if (page.items.some(task => task?.runtimeEpoch !== expected)) throw new Error('运行时已更换，请重新读取任务')
  return { ...page, items: page.items.map(summarizeTask) }
}
interface TaskObservation { signal?: AbortSignal; onSubmitting?: () => void }
/** Acceptance is one POST followed only by lookups in the same runtime session. */
async function acceptedTaskRequest(path: string, body: unknown, key: string, observation: TaskObservation,
  validate: (task: TaskRecord) => void): Promise<TaskRecord> {
  let submitting = false
  const expected = epoch()
  const received = (task: TaskRecord) => {
    if (task.requestKey !== key) throw new Error('接收记录与原操作编号不符，请到任务中心核对')
    validate(task)
    return remember(task)
  }
  try { return received(await request<TaskRecord>(path, 'POST', body, observation.signal, () => {
    observation.onSubmitting?.()
    markTaskRequestSubmitting(key); submitting = true
  })) }
  catch (error) {
    if (!submitting) { releaseUnsubmittedTaskRequest(key); throw new TaskSubmissionRejected(key, error instanceof Error ? error.message : String(error)) }
    if (expected === epoch() && error instanceof ApiClientError && error.kind === 'http' && error.responseBody?.submissionNotAccepted === true) {
      forgetTaskRequest(key)
      throw new TaskSubmissionRejected(key, error.message, error.code)
    }
    if (observation.signal?.aborted || expected !== epoch()) throw error
    // Losing the acceptance response only permits lookup by the original key.
    // It never causes a second POST or a replacement key.
    const found = await request<TaskRecord | null>('/by-key/' + encodeURIComponent(key), 'GET', undefined, observation.signal).catch(() => null)
    if (observation.signal?.aborted || expected !== epoch()) throw error
    if (found) return received(found)
    throw new ApiClientError('接收结果尚未确认。请在任务中心查询，避免重复生成。', { kind: 'network', code: 'TASK_ACCEPTANCE_UNKNOWN' })
  }
}
export function submitRuntimeTask(kind: TaskRecord['kind'], input: Record<string, unknown>, key: string, context?: Record<string, unknown>,
  observation: TaskObservation = {}): Promise<TaskRecord> {
  return acceptedTaskRequest('', { kind, input, requestKey: key, context } satisfies TaskSubmission, key, observation,
    task => { if (task.kind !== kind) throw new Error('接收记录与任务类型不符，请到任务中心核对') })
}
async function readTask<T extends TaskSummary>(id: string, query: string, signal?: AbortSignal) {
  const expected = epoch()
  const task = await readTaskStatus(() => request<T>('/' + encodeURIComponent(id) + query, 'GET', undefined, signal), signal, () => assertTaskEpoch(expected))
  assertTaskEpoch(expected)
  if (task?.taskId !== id) throw new ApiClientError('任务编号与原记录不符', { kind: 'invalid-response' })
  assertRuntimeTaskSession(task)
  return task
}
export async function getRuntimeTask(id: string, signal?: AbortSignal) { return remember(await readTask<TaskRecord>(id, '', signal)) }
export async function retryRuntimeMangaTask(source: TaskSummary, signal?: AbortSignal): Promise<TaskRecord> {
  assertRuntimeTaskSession(source)
  const key = runtimeMangaRetryKey(source)
  return acceptedTaskRequest(`/${encodeURIComponent(source.taskId)}/retry`, {}, key, { signal }, task => {
    if (task.kind !== source.kind || task.metadata.retryOfTaskId !== source.taskId) throw new Error('重试记录与原任务不符，请重新核对')
  })
}
export async function getRuntimeTaskSummary(id: string, signal?: AbortSignal): Promise<TaskSummary> {
  const task = await readTask<TaskSummary>(id, '?summary=true', signal)
  mergeTasks([task], epoch())
  return task
}
async function requestTaskByKey(key: string, method: 'GET' | 'DELETE', signal?: AbortSignal): Promise<TaskRecord | null> {
  const task = await request<TaskRecord | null>('/by-key/' + encodeURIComponent(key), method, undefined, signal)
  if (task === null) return null
  if (task?.requestKey !== key) throw new Error('请求编号回执无效，原请求状态仍待核对')
  return remember(task)
}
export function getRuntimeTaskByKey(key: string, signal?: AbortSignal): Promise<TaskRecord | null> {
  return requestTaskByKey(key, 'GET', signal)
}
export async function readRuntimeTaskHistory(): Promise<unknown> {
  const { snapshots } = await request<{ snapshots: unknown[] }>('/legacy-history')
  const records: unknown[] = []; const deleted: Record<string, number> = {}
  for (const snapshot of snapshots) {
    if (Array.isArray(snapshot)) records.push(...snapshot)
    else if (snapshot && typeof snapshot === 'object') {
      const value = snapshot as { records?: unknown[]; deleted?: Record<string, number> }
      if (Array.isArray(value.records)) records.push(...value.records)
      for (const [id, timestamp] of Object.entries(value.deleted || {})) if (typeof timestamp === 'number') deleted[id] = Math.max(timestamp, deleted[id] || 0)
    }
  }
  return { version: 1, records, deleted }
}
export async function cancelRuntimeTaskKey(key: string, signal?: AbortSignal) {
  const task = await requestTaskByKey(key, 'DELETE', signal)
  if (task === null) forgetTaskRequest(key)
  return task
}
/** Missing reads prove nothing. A committed cancel intent fences late acceptance. */
export async function recoverRuntimeTaskRequest(key: string, signal?: AbortSignal): Promise<TaskRecord> {
  const expected = epoch()
  const existing = await getRuntimeTaskByKey(key, signal)
  if (existing !== null) return existing
  if (expected !== epoch()) throw new Error('原请求状态仍待核对，请恢复原连接后重试')
  const cancelled = await cancelRuntimeTaskKey(key, signal)
  if (cancelled) return cancelled
  throw new TaskSubmissionRejected(key, '原请求已保存取消意图并安全结算，可重试或重置。', 'TASK_REQUEST_CANCELLED')
}
export async function cancelRuntimeTask(id: string, signal?: AbortSignal) {
  const task = await getRuntimeTask(id, signal)
  assertRuntimeTaskSession(task)
  return cancelRuntimeTaskKey(task.requestKey, signal)
}
export async function actOnRuntimeTask(id: string, action: 'reconcile' | 'resume' | 'continue' | 'concat', signal?: AbortSignal) {
  return remember(await request<TaskRecord>(`/${encodeURIComponent(id)}/${action}`, 'POST', {}, signal))
}
export async function confirmWebuiTaskStopped(id: string, expectedRevision: number) {
  try { return remember(await request<TaskRecord>(`/${encodeURIComponent(id)}/confirm-webui-stopped`, 'POST', { expectedRevision, upstreamStopped: true })) }
  catch (error) {
    if (error instanceof ApiClientError && error.code === 'REVISION_CONFLICT') {
      await getRuntimeTask(id).catch(() => {})
      throw new Error('任务状态已经变化，请重新核对后再确认解除占用。')
    }
    throw error
  }
}
export async function markRuntimeTask(id: string, state: TaskRecord['deliveryState']) {
  return remember(await request<TaskRecord>(`/${encodeURIComponent(id)}/delivery`, 'PATCH', { state }))
}
export function taskMessage(task: TaskSummary): string {
  if (task.deliveryState === 'discarded') return '结果已移出收件箱，已入册作品保留。'
  if (task.errorCode === 'NATIVE_RESTART_INTERRUPTED') return task.kind === 'manga' || task.kind === 'lineart'
    ? '原生处理因重启中断，未自动重跑。核对结束后可用已保存的原图和参数重试。待主力机验证。'
    : '原生处理因重启中断，未自动重跑。请返回入口重新发起；适配待主力机验证。'
  if (task.errorCode === 'MANGA_RESULT_INCOMPLETE') return '重启前仅保存了部分结果；已保存图片仍可查看、导出或入册，其余未恢复。待主力机验证。'
  if (task.errorCode === 'TASK_RESUME_UNSAFE') return '恢复条件不足，原输入或运行环境不可用。请返回入口重新发起，或取消原任务。'
  if (task.errorCode === 'RESULT_COLLECTION_PENDING') return '处理已结束，结果保存等待重试；会继续收取同一结果，不会重新运行模型。'
  if ((task.kind === 'manga' || task.kind === 'lineart') && task.status === 'failed') {
    if (task.errorCode === 'MANGA_LINE_MODEL_MISSING') return '请在控制室准备 MangaLine ONNX 线稿与运行库。'
    if (task.errorCode === 'MANGA_REWRITE_MODEL_MISSING') return '请在控制室准备 QWEN-Manga Turbo INT8 和 sd.cpp 原生核心。'
    if (task.errorCode === 'MANGA_REWRITE_MODEL_UNSUPPORTED') return '请在漫画编辑器改选 QWEN-Manga Turbo INT8 后重新提交。'
    return `漫画或线稿任务未完成${task.errorCode ? `（${task.errorCode}）` : ''}，请核对任务详情后重试。`
  }
  if (task.errorCode === 'WEBUI_STOP_CONFIRMED') return task.resultState === 'available'
    ? '你已确认 WebUI 已停止或重启，任务占用已解除。已保存结果仍可查看和入册。'
    : '你已确认 WebUI 已停止或重启，任务占用已解除。原任务已保留，未取回的结果仍未确认。'
  if (task.recoveryState === 'unknown') return task.errorCode === 'BATCH_AWAITING_EXPLICIT_CONTINUE' ? '已发镜头已核对，等待你继续剩余分镜。' : '状态尚未确认，已保留任务和输出。可重新核对，不会自动重发。'
  if (task.recoveryState === 'interrupted') return '尚未提交，等待你确认继续。'
  if (task.status === 'cancelling') return '取消意图已记录，正在等待上游结束。'
  if (task.resultState === 'available') return task.deliveryState === 'saved' ? '结果已入册。' : '结果已保存在收件箱，尚未入册。'
  if (task.resultState === 'unavailable') return '生成已经结束，结果暂时无法取回，可重新核对。'
  if (task.status === 'failed') return '任务未完成，请检查生成环境后重新发起。'
  return ({ queued: '任务已接收。', submitting: '正在提交生成。', running: '正在生成，可切换页面。', succeeded: '正在收取结果。', cancelled: '任务已取消。' } as Record<string, string>)[task.status] || ''
}
type RuntimeTaskStreamResult = { kind: 'detail'; task: TaskRecord } | { kind: 'summary-complete' }

async function tryWaitViaSse(
  id: string,
  signal: AbortSignal,
  update: (task: TaskSummary) => void,
  options: { onDetail?: (task: TaskRecord) => void },
): Promise<RuntimeTaskStreamResult | null> {
  ensureAuthority()
  signal.throwIfAborted()
  const expected = epoch()
  const streamController = new AbortController()
  const onAbort = () => streamController.abort(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined
  const expectSnapshot = () => {
    clearTimeout(snapshotTimer)
    // The desktop stream normally sends a task snapshot every 15 s. A
    // keepalive alone confirms the socket, not that the task is observable.
    snapshotTimer = setTimeout(() => streamController.abort(), TASK_SSE_SNAPSHOT_TIMEOUT_MS)
  }
  expectSnapshot()
  let response: Response | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    // Older runtimes ignore the query and keep sending complete records.
    const progress = options.onDetail ? '' : '?summary=true'
    response = await desktopRuntimeFetch(`${base}/${encodeURIComponent(id)}/events${progress}`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      cache: 'no-store',
      signal: streamController.signal,
    })
    const contentType = response.headers?.get('content-type') || ''
    if (!response.ok || !response.body || !contentType.includes('text/event-stream')) {
      return null
    }
    reader = response.body.getReader()
    const decoder = new TextDecoder()
    const readBlocks = createSseLineBlocks()
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (expected !== epoch()) {
        throw new ApiClientError('运行时连接已更换', { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
      }
      const text = value ? decoder.decode(value, { stream: !done }) : done ? decoder.decode() : ''
      const blocks = readBlocks(text)
      for (const block of blocks) {
        let eventName = 'message'
        const dataLines: string[] = []
        for (const line of block) {
          if (!line || line.startsWith(':')) continue
          if (line.startsWith('event:')) eventName = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        }
        if (eventName !== 'task' || dataLines.length === 0) continue
        const frame = JSON.parse(dataLines.join('\n')) as { result?: TaskSummary | TaskRecord; runtimeEpoch?: string }
        if (expected !== epoch() || frame.runtimeEpoch !== expected) {
          throw new ApiClientError('运行时连接已更换', { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
        }
        const task = frame.result
        if (!task || task.taskId !== id) {
          throw new ApiClientError('任务编号与原记录不符', { kind: 'invalid-response' })
        }
        assertRuntimeTaskSession(task)
        // This parsed frame already belongs to the observer. Publish the
        // summary without creating a detached copy of the entire recipe.
        mergeTasks([task], expected)
        signal.throwIfAborted()
        const detail = 'input' in task && 'metadata' in task ? task : undefined
        if (options.onDetail && !detail) return null
        if (detail) options.onDetail?.(detail)
        update(task)
        if (task.upstreamSettled && (task.status === 'failed' || task.status === 'cancelled')) {
          throw new AcceptedTaskTerminalError(task.taskId, task.status, taskMessage(task))
        }
        if (task.recoveryState === 'unknown' || task.recoveryState === 'interrupted') {
          throw new Error(taskMessage(task))
        }
        if (task.upstreamSettled) {
          if (task.status === 'succeeded' && task.resultState === 'available') {
            return detail ? { kind: 'detail', task: detail } : { kind: 'summary-complete' }
          }
          throw new Error(taskMessage(task))
        }
        expectSnapshot()
      }
      if (done) return null
    }
  } catch (error) {
    if (signal.aborted) throw error
    assertTaskEpoch(expected)
    if (error instanceof AcceptedTaskTerminalError) throw error
    if (error instanceof ApiClientError && (error.code === 'RUNTIME_EPOCH_CHANGED' || error.kind === 'invalid-response')) throw error
    return null
  } finally {
    clearTimeout(snapshotTimer)
    signal.removeEventListener('abort', onAbort)
    await reader?.cancel().catch(() => {})
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {})
  }
}

interface RuntimeTaskWaitOptions { timeoutMs?: number; runningIntervalMs?: number; onDetail?: (task: TaskRecord) => void }
export async function waitForRuntimeTask(id: string, signal: AbortSignal, update: (task: TaskSummary) => void,
  options: RuntimeTaskWaitOptions = {}): Promise<TaskRecord> {
  signal.throwIfAborted()
  if (options.timeoutMs === undefined || !Number.isFinite(options.timeoutMs)) return observeRuntimeTask(id, signal, update, options)
  // One observation budget covers both transports and all retry delays.
  // Expiry stops reading only; it never sends a cancellation for the task.
  const timeout = new Error('本次查看已超时，任务仍保留在任务中心，可重新连接')
  if (options.timeoutMs <= 0) throw timeout
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(timeout), options.timeoutMs)
  const observation = AbortSignal.any([signal, controller.signal])
  try {
    return await observeRuntimeTask(id, observation, update, options)
  } catch (error) {
    observation.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function observeRuntimeTask(id: string, signal: AbortSignal, update: (task: TaskSummary) => void,
  options: RuntimeTaskWaitOptions): Promise<TaskRecord> {
  const expected = epoch()
  const streamed = await tryWaitViaSse(id, signal, update, options)
  if (streamed?.kind === 'detail') return streamed.task
  let needsFinalDetail = streamed?.kind === 'summary-complete'
  let consecutiveFailures = 0
  for (;;) {
    signal.throwIfAborted()
    assertTaskEpoch(expected)
    let detail: TaskRecord | undefined
    let task: TaskSummary
    try {
      // A terminal SSE summary already establishes which task needs its recipe.
      // Fetch that record directly, while still rechecking its current state.
      detail = options.onDetail || needsFinalDetail ? await getRuntimeTask(id, signal) : undefined
      needsFinalDetail = false
      task = detail ?? await getRuntimeTaskSummary(id, signal)
      if (!detail && task.upstreamSettled && task.status === 'succeeded' && task.resultState === 'available'
        && task.recoveryState !== 'unknown' && task.recoveryState !== 'interrupted') {
        // Only successful delivery needs the full recipe/checkpoint. Recheck the
        // newer detail below so a concurrent discard cannot return stale success.
        detail = await getRuntimeTask(id, signal)
        if (detail.runtimeEpoch !== task.runtimeEpoch) throw new ApiClientError('运行时连接已更换', { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
        task = detail
      }
    } catch (error) {
      signal.throwIfAborted()
      assertTaskEpoch(expected)
      const transient = error instanceof ApiClientError
        && (error.kind === 'network' || error.kind === 'timeout' || (error.kind === 'http' && error.status >= 500))
      if (!transient) throw error
      if (++consecutiveFailures >= MAX_CONSECUTIVE_STATUS_FAILURES) {
        // Stop observing, not the already accepted job. Its original key remains
        // the only identity used when the user reconnects.
        throw new Error('暂时无法读取任务进度。原任务已保留，连接恢复后可继续查看，不会重复提交。', { cause: error })
      }
      await new Promise<void>((resolve, reject) => {
        const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(new DOMException('停止查看', 'AbortError')) }
        const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, 1000)
        signal.addEventListener('abort', stop, { once: true })
      })
      continue
    }
    signal.throwIfAborted()
    assertTaskEpoch(expected)
    consecutiveFailures = 0
    if (detail) options.onDetail?.(detail)
    update(task)
    if (task.upstreamSettled && (task.status === 'failed' || task.status === 'cancelled')) throw new AcceptedTaskTerminalError(task.taskId, task.status, taskMessage(task))
    if (task.recoveryState === 'unknown' || task.recoveryState === 'interrupted') throw new Error(taskMessage(task))
    if (task.upstreamSettled) {
      if (task.status === 'succeeded' && task.resultState === 'available' && detail) return detail
      throw new Error(taskMessage(task))
    }
    await new Promise<void>((resolve, reject) => {
      const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(new DOMException('停止查看', 'AbortError')) }
      const interval = task.status === 'running' && task.recoveryState === 'normal' ? options.runningIntervalMs ?? 1000 : 1000
      const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, interval)
      signal.addEventListener('abort', stop, { once: true })
    })
  }
}
/** Known records avoid another GET, never the output and session checks. */
export async function resolveRuntimeResult(url: string, signal?: AbortSignal, knownTask?: TaskRecord) {
  ensureAuthority(); signal?.throwIfAborted()
  const result = parseRuntimeResultPath(url)
  if (!result) throw new Error('结果地址无效')
  const authority = workspaceMediaAuthority()
  // Result references and session identity are in the summary; media readers
  // do not need to reload private input recipes or checkpoint trees.
  const task = knownTask ?? await getRuntimeTaskSummary(result.taskId, signal)
  signal?.throwIfAborted(); assertWorkspaceMediaAuthority(authority); assertRuntimeTaskSession(task)
  if (task.taskId !== result.taskId) throw new Error('任务结果来源与原地址不符')
  const media = task.resultRefs.find(value => value.index === result.index)
  if (!media || typeof media.alias !== 'string' || !media.alias || typeof media.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(media.sha256)
    || !Number.isSafeInteger(media.bytes) || media.bytes <= 0 || typeof media.mime !== 'string' || !/^(image|video)\//.test(media.mime))
    throw new Error('任务结果来源信息不完整，请重新读取')
  return Object.freeze({ path: url, authority, media: Object.freeze({ ...media }) })
}
async function readRuntimeResult(source: Awaited<ReturnType<typeof resolveRuntimeResult>>, signal?: AbortSignal): Promise<Blob> {
  const media = source.media
  const videoTransfer = media.mime.startsWith('video/') ? new AbortController() : undefined
  const deadline = videoTransfer?.signal ?? AbortSignal.timeout(120_000)
  const requestSignal = AbortSignal.any([deadline, ...(signal ? [signal] : [])])
  let stalled: ReturnType<typeof setTimeout> | undefined
  const refreshVideoDeadline = () => {
    if (!videoTransfer) return
    clearTimeout(stalled)
    stalled = setTimeout(() => videoTransfer.abort(new DOMException('视频下载已连续两分钟没有收到数据，请重试。', 'TimeoutError')), 120_000)
  }
  refreshVideoDeadline()
  let response: Response | undefined
  const read = async () => {
    requestSignal.throwIfAborted()
    assertWorkspaceMediaAuthority(source.authority)
    const result = await desktopRuntimeFetch(source.path, { cache: 'no-store', signal: requestSignal })
    response = result
    if (!result.ok) throw new Error('任务结果暂时无法读取')
    if (result.headers.get('X-Workspace-Media-Sha256') !== media.sha256
      || Number(result.headers.get('X-Workspace-Media-Total-Bytes')) !== media.bytes
      || result.headers.get('X-Workspace-Media-Mime') !== media.mime
      || result.headers.get('X-Workspace-Media-Offset') !== '0') throw new Error('任务结果来源信息不一致，请重新读取')
    return result
  }
  try {
    const initial = await read()
    // Do not bring videos or oversized results into the in-memory retry path.
    let blob: Blob
    if (videoTransfer) {
      if (!initial.body) throw new Error('视频结果没有可读取的数据')
      let received = 0
      const stream = initial.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          if (!chunk.byteLength) return
          received += chunk.byteLength
          if (received > media.bytes) throw new Error('视频结果大小与原记录不一致')
          refreshVideoDeadline()
          output.enqueue(chunk)
        },
        flush() {
          if (received !== media.bytes) throw new Error('视频结果未完整收到，请重试下载')
        },
      }), { signal: requestSignal })
      blob = await new Response(stream, { headers: { 'Content-Type': initial.headers.get('Content-Type') ?? media.mime } }).blob()
    } else {
      blob = media.mime.startsWith('image/') && media.bytes <= IMAGE_RESULT_RETRY_BYTES
        ? await readImageResultBody(initial, requestSignal, read)
        : await initial.blob()
    }
    requestSignal.throwIfAborted(); assertWorkspaceMediaAuthority(source.authority)
    rememberWorkspaceMedia(blob, media, source.authority)
    return blob
  } finally {
    clearTimeout(stalled)
    if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {})
  }
}
export async function fetchRuntimeResult(url: string, signal?: AbortSignal, knownTask?: TaskRecord): Promise<Blob> {
  return readRuntimeResult(await resolveRuntimeResult(url, signal, knownTask), signal)
}
/** Name the proven result format without converting its original bytes. */
export function runtimeResultFilename(filename: string, mime: string): string {
  const extensions: Record<string, string> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  }
  const extension = extensions[mime]
  if (!extension) throw new Error(`暂不支持下载此任务结果格式（${mime || '未知'}）`)
  return `${filename.replace(/\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|webm|mov)$/i, '')}.${extension}`
}
export async function downloadTaskMedia(url: string, filename = '绘遇结果', signal?: AbortSignal) {
  const source = await resolveRuntimeResult(url, signal)
  const name = runtimeResultFilename(filename, source.media.mime)
  const blob = await readRuntimeResult(source, signal)
  signal?.throwIfAborted(); assertWorkspaceMediaAuthority(source.authority)
  downloadBlob(blob, name)
}
/** One application subscription; page controllers own only their cancellable reads. */
export function startRuntimeTaskPolling(): () => void {
  let timer: number | undefined
  let interval = 0
  let visible = !document.hidden
  let pending: AbortController | undefined
  const working = () => !!(runtimeTaskActiveCount.value || pendingTaskRequests.value.length)
  function stopReading() {
    window.clearInterval(timer)
    timer = undefined
    pending?.abort()
    pending = undefined
  }
  async function refresh() {
    if (pending) return
    const current = new AbortController()
    pending = current
    try { await refreshRuntimeTasks(current.signal) }
    catch { /* refreshRuntimeTasks publishes the current failure to the inbox. */ }
    finally {
      if (pending === current) {
        pending = undefined
        if (!visible && !working()) stopReading()
      }
    }
  }
  function reconcile(immediate = false) {
    if ((!visible && !working()) || !runtimeTasksEnabled.value || getDesktopRuntime().connection !== 'ready') {
      stopReading()
      return
    }
    const nextInterval = !visible ? 8000 : working() ? 2500 : 20000
    if (timer === undefined || interval !== nextInterval) {
      window.clearInterval(timer)
      timer = window.setInterval(refresh, nextInterval)
      interval = nextInterval
    }
    if (immediate) void refresh()
  }
  const unsubscribe = onDesktopRuntime(state => {
    runtimeTasksEnabled.value = hasRuntimeTasks()
    const next = epoch()
    const workspace = state.bootstrap?.runtime?.workspace?.workspaceId || ''
    const changedWorkspace = Boolean(workspace && activeWorkspace && workspace !== activeWorkspace)
    if (changedWorkspace) { resetRuntimeTaskWorkspace(); readEpoch = ''; readRevision = 0 }
    if (workspace) activeWorkspace = workspace
    const changed = activeEpoch !== next || changedWorkspace
    if (changed) {
      activeEpoch = next
      activeRead++
      stopReading()
      if (!runtimeTasksEnabled.value) clearRuntimeTasks()
    }
    reconcile(changed || timer === undefined)
  })
  const stopVisibility = observeWindowVisibility(value => { visible = value; reconcile(value) })
  const stopActivity = watch(working, active => reconcile(active))
  const stopSubmissions = watch(() => pendingTaskRequests.value.length, (count, previous) => {
    if (count > previous) reconcile(true)
  })
  const onFocus = () => { if (visible) reconcile(true) }
  window.addEventListener('focus', onFocus)
  return () => {
    unsubscribe(); stopVisibility(); stopActivity(); stopSubmissions()
    window.removeEventListener('focus', onFocus)
    stopReading()
  }
}

export interface ImageTask {
  taskId: string; kind: TaskRequestDraft['kind']; provider: string; input: Record<string, unknown>; metadata: Record<string, unknown>
  status: string; upstreamSettled: boolean; recoveryState: string; resultAvailable: boolean; outputs: number[]
  requestKey: string; createdAt: number; runtimeTask?: TaskRecord; directPreviewUrl?: string
}

export const imageTaskSettled = (task: ImageTask | null) => !!task && task.upstreamSettled && task.recoveryState === 'normal'
  && ['succeeded', 'failed', 'cancelled'].includes(task.status)
export function imageTaskProgress(task: ImageTask | null): number | null {
  const value = task?.runtimeTask?.liveProgress?.value ?? task?.metadata.progress
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null
}
export const imageTaskMessage = (task: ImageTask) => task.runtimeTask ? task.runtimeTask.liveProgress?.message || taskMessage(task.runtimeTask)
  : String(task.metadata.progressText || task.metadata.error || ({ succeeded: '处理完成', failed: '处理失败', cancelled: '已取消', queued: '正在排队' }[task.status] || '正在处理…'))

export async function fetchImageTaskResult(task: ImageTask, signal: AbortSignal, index = 0): Promise<Blob> {
  if (!task.outputs.includes(index)) throw new Error('任务尚无这张图片')
  if (task.runtimeTask) return fetchRuntimeResult(runtimeResultPath(task.runtimeTask, index), signal, task.runtimeTask)
  return fetchResultImage(`${jobPath(task.kind === 'lineart' ? 'manga' : task.kind as 'qwen' | 'moss' | 'manga', task.taskId)}/${index === 1 ? 'lineart' : 'result'}`, signal)
}

export type RuntimeImageBatch = BatchDrawPlan & { id: string; state: 'running' | 'paused' | 'failed' | 'succeeded'; revision: number; error?: string }
export type RuntimeImageBatchInput = BatchDrawPlan & { jobs: Array<BatchDrawPlan['jobs'][number] & { taskInput: Record<string, unknown> }> }
export async function imageBatchRequest(id: string, action?: 'create' | 'pause' | 'resume' | 'retry', plan?: RuntimeImageBatchInput, signal?: AbortSignal): Promise<RuntimeImageBatch | null> {
  const epoch = getDesktopRuntime().bootstrap?.runtime?.workspace?.runtimeEpoch
  if (!epoch) throw new Error('私人工作区尚未连接')
  const body = action === 'create' ? plan : undefined
  const reply = await apiClient.request<{ result: RuntimeImageBatch | null; runtimeEpoch: string }>(
    `/api/tasks/v1/image-batches/${encodeURIComponent(id)}${action && action !== 'create' ? `/${action}` : ''}`,
    { method: action ? 'POST' : 'GET', body, signal, timeoutMs: 30_000, cachePolicy: 'bypass' })
  if (epoch !== reply.runtimeEpoch || epoch !== getDesktopRuntime().bootstrap?.runtime?.workspace?.runtimeEpoch) throw new Error('批次工作区已变化，请回到原连接')
  if (reply.result && (reply.result.id !== id || !Array.isArray(reply.result.jobs) || !['running','paused','failed','succeeded'].includes(reply.result.state))) throw new Error('批次回执无效，请核对原批次')
  return reply.result
}
