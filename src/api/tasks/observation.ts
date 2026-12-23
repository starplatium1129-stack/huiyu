import { AcceptedTaskTerminalError } from '../../application/artwork/taskResultIdentity'
import { tApiTasks } from '../../i18n/apiTasks'
import { ApiClientError } from '../client'
import { desktopRuntimeFetch, assertRuntimeTaskSession, getDesktopRuntime } from '../../platform/desktop/runtime.ts'
import type { TaskRecord, TaskSummary } from '../../../types/tasks'
import { mergeTasks } from '../../stores/runtimeTaskState'
import { samplerPreview, supportsBinarySamplerPolling } from '@/utils/samplerPreview'
import { createPreviewReader, createSseLineBlocks } from '@/utils/sseFrames'
import { epoch, assertTaskEpoch, ensureAuthority, base } from './transport'
import { getRuntimeTask, getRuntimeTaskSummary } from './commands'
import { taskMessage } from './messages'

const TASK_SSE_SNAPSHOT_TIMEOUT_MS = 35_000
const MAX_CONSECUTIVE_STATUS_FAILURES = 3
type RuntimeTaskStreamResult = { kind: 'detail'; task: TaskRecord } | { kind: 'summary-complete' }

// A stream and a poll must agree on whether to deliver, stop, or keep observing.
function isComplete(task: TaskSummary): boolean {
  if (task.upstreamSettled && (task.status === 'failed' || task.status === 'cancelled')) {
    throw new AcceptedTaskTerminalError(task.taskId, task.status, taskMessage(task))
  }
  if (task.recoveryState === 'unknown' || task.recoveryState === 'interrupted') throw new Error(taskMessage(task))
  if (!task.upstreamSettled) return false
  if (task.status === 'succeeded' && task.resultState === 'available') return true
  throw new Error(taskMessage(task))
}

function waitForPoll(signal: AbortSignal, interval = 1000) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(new DOMException(tApiTasks('stopObserving'), 'AbortError')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, interval)
    signal.addEventListener('abort', stop, { once: true })
  })
}

function taskPreview(id: string) {
  return samplerPreview(
    `${base}/${encodeURIComponent(id)}`,
    (url, init) => desktopRuntimeFetch(url + '&summary=true', init),
    { sessionToken: () => getDesktopRuntime().bootstrap?.runtime?.workspace?.token },
  )
}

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
  const preview = taskPreview(id)
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    // Older runtimes ignore the query and keep sending complete records.
    const progress = options.onDetail ? '' : '&summary=true'
    response = await desktopRuntimeFetch(`${base}/${encodeURIComponent(id)}/events?preview=delta&binary=1${progress}`, {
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
    const readPreview = createPreviewReader()
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (expected !== epoch()) {
        throw new ApiClientError(tApiTasks('runtimeChanged'), { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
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
        const frame = JSON.parse(dataLines.join('\n')) as { result?: TaskSummary | TaskRecord; runtimeEpoch?: string; reusePreview?: boolean }
        if (expected !== epoch() || frame.runtimeEpoch !== expected) {
          throw new ApiClientError(tApiTasks('runtimeChanged'), { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
        }
        const task = frame.result
        if (!task || task.taskId !== id) {
          throw new ApiClientError(tApiTasks('taskIdMismatch'), { kind: 'invalid-response' })
        }
        assertRuntimeTaskSession(task)
        readPreview(task.liveProgress, frame.reusePreview)
        if (task.liveProgress?.previewVersion) {
          await preview.read(task.liveProgress, streamController.signal)
          streamController.signal.throwIfAborted()
          assertTaskEpoch(expected)
        }
        // This parsed frame already belongs to the observer. Publish the
        // summary without creating a detached copy of the entire recipe.
        mergeTasks([task], expected)
        signal.throwIfAborted()
        const detail = 'input' in task && 'metadata' in task ? task : undefined
        if (options.onDetail && !detail) return null
        if (detail) options.onDetail?.(detail)
        update(task)
        if (isComplete(task)) return detail ? { kind: 'detail', task: detail } : { kind: 'summary-complete' }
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
    preview.close()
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
  const timeout = new Error(tApiTasks('observeTimeout'))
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
  const preview = taskPreview(id)
  try { return await pollRuntimeTask(id, signal, update, options, expected, streamed?.kind === 'summary-complete', preview) }
  finally { preview.close() }
}

async function pollRuntimeTask(id: string, signal: AbortSignal, update: (task: TaskSummary) => void,
  options: RuntimeTaskWaitOptions, expected: string, needsFinalDetail: boolean, preview: ReturnType<typeof taskPreview>): Promise<TaskRecord> {
  let consecutiveFailures = 0
  for (;;) {
    signal.throwIfAborted()
    assertTaskEpoch(expected)
    let detail: TaskRecord | undefined
    let task: TaskSummary
    try {
      // A terminal SSE summary already establishes which task needs its recipe.
      // Fetch that record directly, while still rechecking its current state.
      const binary = supportsBinarySamplerPolling()
      detail = options.onDetail || needsFinalDetail ? await getRuntimeTask(id, signal, binary) : undefined
      needsFinalDetail = false
      task = detail ?? await getRuntimeTaskSummary(id, signal, binary)
      if (!detail && task.upstreamSettled && task.status === 'succeeded' && task.resultState === 'available'
        && task.recoveryState !== 'unknown' && task.recoveryState !== 'interrupted') {
        // Only successful delivery needs the full recipe/checkpoint. Recheck the
        // newer detail below so a concurrent discard cannot return stale success.
        detail = await getRuntimeTask(id, signal)
        if (detail.runtimeEpoch !== task.runtimeEpoch) throw new ApiClientError(tApiTasks('runtimeChanged'), { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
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
        throw new Error(tApiTasks('progressUnreachable'), { cause: error })
      }
      await waitForPoll(signal)
      continue
    }
    signal.throwIfAborted()
    assertTaskEpoch(expected)
    if (task.liveProgress?.previewVersion) {
      await preview.read(task.liveProgress, signal)
      signal.throwIfAborted()
      assertTaskEpoch(expected)
    }
    consecutiveFailures = 0
    if (detail) options.onDetail?.(detail)
    update(task)
    if (isComplete(task)) {
      if (detail) return detail
      throw new Error(taskMessage(task))
    }
    await waitForPoll(signal, task.status === 'running' && task.recoveryState === 'normal' ? options.runningIntervalMs : undefined)
  }
}
