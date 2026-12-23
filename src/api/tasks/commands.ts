import { TaskSubmissionRejected } from '../../application/artwork/taskResultIdentity'
import { tApiTasks } from '../../i18n/apiTasks'
import { ApiClientError } from '../client'
import { readTaskStatus } from '../taskStatusRead'
import { assertRuntimeTaskSession } from '../../platform/desktop/runtime.ts'
import type { TaskRecord, TaskSubmission, TaskSummary } from '../../../types/tasks'
import { runtimeMangaRetryKey, markTaskRequestSubmitting, releaseUnsubmittedTaskRequest, mergeTasks, rememberTask, forgetTaskRequest } from '../../stores/runtimeTaskState'
import { epoch, assertTaskEpoch, request } from './transport'

function remember(task: TaskRecord): TaskRecord {
  assertRuntimeTaskSession(task)
  return rememberTask(task, epoch())
}
interface TaskObservation { signal?: AbortSignal; onSubmitting?: () => void }
/** Acceptance is one POST followed only by lookups in the same runtime session. */
async function acceptedTaskRequest(path: string, body: unknown, key: string, observation: TaskObservation,
  validate: (task: TaskRecord) => void): Promise<TaskRecord> {
  let submitting = false
  const expected = epoch()
  const received = (task: TaskRecord) => {
    if (task.requestKey !== key) throw new Error(tApiTasks('receiptMismatch'))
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
    throw new ApiClientError(tApiTasks('acceptanceUnconfirmed'), { kind: 'network', code: 'TASK_ACCEPTANCE_UNKNOWN' })
  }
}
export function submitRuntimeTask(kind: TaskRecord['kind'], input: Record<string, unknown>, key: string, context?: Record<string, unknown>,
  observation: TaskObservation = {}): Promise<TaskRecord> {
  return acceptedTaskRequest('', { kind, input, requestKey: key, context } satisfies TaskSubmission, key, observation,
    task => { if (task.kind !== kind) throw new Error(tApiTasks('receiptKindMismatch')) })
}
async function readTask<T extends TaskSummary>(id: string, query: string, signal?: AbortSignal) {
  const expected = epoch()
  const task = await readTaskStatus(() => request<T>('/' + encodeURIComponent(id) + query, 'GET', undefined, signal), signal, () => assertTaskEpoch(expected))
  assertTaskEpoch(expected)
  if (task?.taskId !== id) throw new ApiClientError(tApiTasks('taskIdMismatch'), { kind: 'invalid-response' })
  assertRuntimeTaskSession(task)
  return task
}
export async function getRuntimeTask(id: string, signal?: AbortSignal, binary = false) { return remember(await readTask<TaskRecord>(id, binary ? '?binary=1' : '', signal)) }
export async function retryRuntimeMangaTask(source: TaskSummary, signal?: AbortSignal): Promise<TaskRecord> {
  assertRuntimeTaskSession(source)
  const key = runtimeMangaRetryKey(source)
  return acceptedTaskRequest(`/${encodeURIComponent(source.taskId)}/retry`, {}, key, { signal }, task => {
    if (task.kind !== source.kind || task.metadata.retryOfTaskId !== source.taskId) throw new Error(tApiTasks('retryMismatch'))
  })
}
export async function getRuntimeTaskSummary(id: string, signal?: AbortSignal, binary = false): Promise<TaskSummary> {
  const task = await readTask<TaskSummary>(id, binary ? '?summary=true&binary=1' : '?summary=true', signal)
  mergeTasks([task], epoch())
  return task
}
async function requestTaskByKey(key: string, method: 'GET' | 'DELETE', signal?: AbortSignal): Promise<TaskRecord | null> {
  const task = await request<TaskRecord | null>('/by-key/' + encodeURIComponent(key), method, undefined, signal)
  if (task === null) return null
  if (task?.requestKey !== key) throw new Error(tApiTasks('keyReceiptInvalid'))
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
  if (expected !== epoch()) throw new Error(tApiTasks('requestPendingReconnect'))
  const cancelled = await cancelRuntimeTaskKey(key, signal)
  if (cancelled) return cancelled
  throw new TaskSubmissionRejected(key, tApiTasks('requestCancelledSettled'), 'TASK_REQUEST_CANCELLED')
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
      throw new Error(tApiTasks('taskStateChanged'))
    }
    throw error
  }
}
export async function markRuntimeTask(id: string, state: TaskRecord['deliveryState']) {
  return remember(await request<TaskRecord>(`/${encodeURIComponent(id)}/delivery`, 'PATCH', { state }))
}
