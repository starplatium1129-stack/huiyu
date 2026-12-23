import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { tApiRuntime } from '@/i18n/apiRuntime'
import { WorkspaceRequestError } from './workspace'

export interface WorkspaceJobProgress { phase: string; completed: number; total: number }
interface WorkspaceJob<T> { operationId: string; kind: string; state: 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled'; progress: WorkspaceJobProgress; result?: T; error?: string; code?: string }

const POLL_MS = 250
const MAX_STATUS_RETRIES = 3
const STALL_MS = 5 * 60_000
const CANCEL_STALL_MS = 2 * 60_000

function waitForPoll(delay: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delay)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

function isTransientStatusError(error: unknown) {
  return error instanceof TypeError
    || (error instanceof DOMException && error.name === 'TimeoutError')
    || (error instanceof WorkspaceRequestError && [408, 502, 503, 504].includes(error.status))
}

/** Only explicit backup/restore/migration work loads this polling lifecycle. */
export async function runWorkspaceJob<T>(request: <R>(command: Record<string, unknown>, signal?: AbortSignal) => Promise<R>,
  command: Record<string, unknown>, signal?: AbortSignal, onProgress?: (value: WorkspaceJobProgress) => void): Promise<T> {
  signal?.throwIfAborted()
  const session = getDesktopRuntime().bootstrap?.runtime?.workspace
  const current = () => {
    const next = getDesktopRuntime().bootstrap?.runtime?.workspace
    if (!session || next?.workspaceId !== session.workspaceId || next.runtimeEpoch !== session.runtimeEpoch || next.principalId !== session.principalId) throw new Error(tApiRuntime('workspaceJobConnChanged'))
  }
  let job: WorkspaceJob<T>
  let cancelRequested = false
  const cancelJob = () => {
    current()
    cancelRequested = true
    return request<WorkspaceJob<T>>({ kind: 'jobCancel', operationId: command.operationId })
  }
  try { job = await request<WorkspaceJob<T>>(command, signal) }
  catch (error) {
    if (!signal?.aborted) throw error
    job = await cancelJob()
  }
  let lastState: WorkspaceJob<T>['state'] | undefined
  let lastProgress: WorkspaceJobProgress | undefined
  let lastChange = Date.now()
  for (;;) {
    current()
    if (!job || job.operationId !== command.operationId || job.kind !== command.kind
      || !['running', 'cancelling', 'succeeded', 'failed', 'cancelled'].includes(job.state)
      || !job.progress || typeof job.progress.phase !== 'string' || !Number.isSafeInteger(job.progress.completed) || job.progress.completed < 0
      || !Number.isSafeInteger(job.progress.total) || job.progress.total < 0) throw new Error(tApiRuntime('workspaceJobReceiptInvalid'))
    const { state, progress } = job
    if (state !== lastState || !lastProgress || progress.phase !== lastProgress.phase
      || progress.completed !== lastProgress.completed || progress.total !== lastProgress.total) {
      lastChange = Date.now()
      lastState = state
      lastProgress = { ...progress }
    }
    onProgress?.(progress)
    if (job.state === 'succeeded') return job.result as T
    if (job.state === 'failed' || job.state === 'cancelled') {
      if (signal?.aborted) throw signal.reason
      throw Object.assign(new Error(job.error || tApiRuntime('workspaceJobIncomplete')), { code: job.code, operationId: command.operationId })
    }
    const cancelling = cancelRequested || state === 'cancelling'
    const stallDeadline = lastChange + (cancelling ? CANCEL_STALL_MS : STALL_MS)
    const pollSignal = cancelRequested ? undefined : signal
    const stalled = () => Object.assign(new Error(cancelling
      ? tApiRuntime('workspaceJobCancelStalled')
      : tApiRuntime('workspaceJobStalled')), { code: 'workspace_job_stalled', operationId: command.operationId })
    for (let failures = 0; ; failures++) {
      await waitForPoll(Math.min(POLL_MS * 2 ** failures, Math.max(0, stallDeadline - Date.now())), pollSignal)
      if (pollSignal?.aborted) {
        job = await cancelJob()
        lastState = undefined
        break
      }
      current()
      const remaining = stallDeadline - Date.now()
      if (remaining <= 0) throw stalled()
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), remaining)
      try {
        job = await request<WorkspaceJob<T>>({ kind: 'jobStatus', operationId: command.operationId },
          pollSignal ? AbortSignal.any([pollSignal, deadline.signal]) : deadline.signal)
        break
      } catch (error) {
        if (pollSignal?.aborted) {
          job = await cancelJob()
          lastState = undefined
          break
        }
        current()
        if (deadline.signal.aborted || Date.now() >= stallDeadline) throw stalled()
        if (!isTransientStatusError(error) || failures >= MAX_STATUS_RETRIES) throw error
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
