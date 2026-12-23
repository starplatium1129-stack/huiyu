import type { TaskLiveProgress, TaskRecord, TaskSummary } from '../../types/tasks'
import { apiErrorsText } from '../i18n/apiErrors'
import { computed, ref, shallowRef, toRaw } from 'vue'

export function summarizeTask(task: TaskRecord | TaskSummary): TaskSummary {
  const { input: _input, inputMediaRefs: _media, metadata, checkpoint, requestFingerprint: _fingerprint,
    providerFingerprint: _provider, ...summary } = task as TaskRecord & TaskSummary
  const context = metadata?.context as Record<string, unknown> | undefined
  return {
    ...summary,
    retryOfTaskId: summary.retryOfTaskId ?? (typeof metadata?.retryOfTaskId === 'string' ? metadata.retryOfTaskId : null),
    retryTaskId: summary.retryTaskId ?? (typeof metadata?.retryTaskId === 'string' ? metadata.retryTaskId : null),
    sourceBatchId: summary.sourceBatchId ?? (typeof context?.retriedTaskId === 'string' && context.retriedTaskId
      && (Number.isSafeInteger(context.stepIndex) && Number(context.stepIndex) >= 0
        || Array.isArray(context.stepIndices) && context.stepIndices.length > 0 && context.stepIndices.every(index => Number.isSafeInteger(index) && Number(index) >= 0)) ? context.retriedTaskId : null),
    canConcat: summary.canConcat ?? (task.kind === 'batch' && task.status === 'succeeded' && task.resultRefs.length > 1
      && Array.isArray(checkpoint?.shots) && !task.resultRefs.some(result => result.index === (checkpoint.shots as unknown[]).length)),
  }
}

  // Revision snapshots are immutable here; merges replace the root array.
const taskRecords = shallowRef<TaskSummary[]>([])
const copyTask = <T extends TaskSummary>(task: T): T => structuredClone(toRaw(task))
const viewCopies = new WeakMap<TaskSummary, TaskSummary>()
export const runtimeTasks = computed(() => taskRecords.value.map(task => {
  let copy = viewCopies.get(task)
  if (!copy) { copy = structuredClone(toRaw(task)); viewCopies.set(task, copy) }
  return copy
}))
export const runtimeTasksEnabled = ref(false)
export const runtimeTaskError = ref('')
export const runtimeTaskActiveCount = computed(() => taskRecords.value.filter(task => !task.upstreamSettled).length)

// A parked native image is still unsettled, but cannot advance by itself.
// Never slow down an ordinary GPU queue, a pending cancellation or an unknown.
export function awaitsNativeResume(task: TaskSummary): boolean {
  return task.provider === 'native' && task.status === 'queued' && !task.upstreamSettled
    && task.kind !== 'batch' && task.kind !== 'generation' && task.kind !== 'video'
    && task.recoveryState === 'interrupted' && task.errorCode === 'TASK_AWAITING_RESUME'
    && task.submissionIntentAt == null && task.submissionObservedAt == null && task.cancelRequestedAt == null
    && task.upstreamId == null && task.resultState === 'none' && !task.resultRefs.length
}
export const runtimeTaskPollingActive = computed(() => taskRecords.value.some(task => !task.upstreamSettled && !awaitsNativeResume(task)))

const unresolvedTaskRequests = new Map<string, { key: string; kind: TaskRecord['kind']; submitting: boolean }>()
export const companionImageReceipt = shallowRef<{ key: string; kind: 'anima' | 'creative'; identity: string } | null>(null)
export const pendingRetries = ref<Array<{ key: string; kind: TaskRecord['kind'] }>>([])
export const pendingTaskRequests = computed(() => {
  const receipt = companionImageReceipt.value
  if (!receipt || taskRecords.value.some(task => task.requestKey === receipt.key && task.kind === receipt.kind)) return pendingRetries.value
  return [...pendingRetries.value, { key: receipt.key, kind: receipt.kind }]
})
const publishPendingRequests = () => {
  pendingRetries.value = [...unresolvedTaskRequests.values()].filter(request => request.submitting).map(({ key, kind }) => ({ key, kind }))
}

function needsUpdate(current: TaskSummary | undefined, task: TaskSummary): boolean {
  return !current || current.runtimeEpoch !== task.runtimeEpoch || current.revision < task.revision
}

export function mergeTasks(incoming: readonly (TaskRecord | TaskSummary)[], expected: string, replace = false, through?: number): void {
  if (incoming.length === 0 && !replace) return
  // Validate the whole response before publishing any partial state. Revisions
  // identify immutable runtime snapshots; unchanged polling must not clone and
  // re-sort every task or invalidate all derived UI snapshots every 2.5 seconds.
  if (incoming.some(task => task.runtimeEpoch !== expected)) throw new Error(apiErrorsText('runtimeEpochChanged'))
  let next: TaskSummary[] | undefined
  if (!replace && incoming.length === 1) {
    // A live progress update normally carries the same durable revision.
    // Still resolve its request key below, even if the list stays untouched.
    const task = incoming[0]!
    const index = taskRecords.value.findIndex(item => item.taskId === task.taskId)
    if (needsUpdate(taskRecords.value[index], task)) {
      next = taskRecords.value.slice()
      next[index < 0 ? next.length : index] = structuredClone(summarizeTask(task))
    }
  } else {
    // A detail/action can publish a *newer* revision while the overview's fixed
    // pages are in flight. Do not roll it back when replacing older membership.
    const base = replace ? (through === undefined ? [] : taskRecords.value.filter(task => task.runtimeEpoch === expected && task.revision > through)) : taskRecords.value
    const records = new Map(base.map(task => [task.taskId, task] as const))
    let changed = replace
    for (const task of incoming) {
      if (needsUpdate(records.get(task.taskId), task)) {
        records.set(task.taskId, structuredClone(summarizeTask(task))); changed = true
      }
    }
    if (changed) next = [...records.values()]
  }
  if (next) {
    let recent = 0
    taskRecords.value = next.sort((a, b) => b.revision - a.revision)
      .filter(task => !task.upstreamSettled || task.recoveryState !== 'normal' || recent++ < 60)
      .sort((a, b) => b.createdAt - a.createdAt)
  }
  if (!unresolvedTaskRequests.size) return
  const received = new Set(incoming.map(task => task.requestKey))
  let resolved = false
  for (const [input, pending] of unresolvedTaskRequests) if (received.has(pending.key)) { unresolvedTaskRequests.delete(input); resolved = true }
  if (resolved) publishPendingRequests()
}
// Transient provider feedback is intentionally not used as a SQLite cursor.
// Keep unrelated row references and ordering; do not copy recipes or pixels.
export function mergeTaskProgress(incoming: readonly { taskId: string; revision: number; liveProgress: TaskLiveProgress | null }[], expected: string): void {
  if (!incoming.length) return
  const hints = new Map(incoming.map(hint => [hint.taskId, hint]))
  let next: TaskSummary[] | undefined
  taskRecords.value.forEach((task, index) => {
    const hint = hints.get(task.taskId)
    if (!hint || task.runtimeEpoch !== expected || task.revision !== hint.revision || task.status !== 'running' || task.upstreamSettled) return
    const live = hint.liveProgress, old = task.liveProgress
    if (!old && !live || old && live && old.value === live.value && old.message === live.message && old.currentNode === live.currentNode
      && old.previewVersion === live.previewVersion && old.elapsedSeconds === live.elapsedSeconds) return
    next ??= taskRecords.value.slice()
    next[index] = { ...task, liveProgress: live && { ...live } }
  })
  if (next) taskRecords.value = next
}
export function rememberTask(task: TaskRecord, expected: string): TaskRecord {
  mergeTasks([task], expected)
  // Callers still own a detached result, never the stored record or a mutable
  // cross-layer shared reference. List refresh has no unused return copies.
  return copyTask(task)
}

export function markTaskRequestSubmitting(key: string): void {
  for (const request of unresolvedTaskRequests.values()) if (request.key === key) request.submitting = true
  publishPendingRequests()
}
/** The runtime assigns exactly one retry identity to each failed source. */
export function runtimeMangaRetryKey(task: TaskSummary): string {
  const key = `manga-retry:${task.taskId}`
  if (!unresolvedTaskRequests.has(key)) unresolvedTaskRequests.set(key, { key, kind: task.kind, submitting: false })
  return key
}
export function releaseUnsubmittedTaskRequest(key: string): void {
  // A retry may reuse an earlier unknown submission. Never erase that identity.
  for (const [input, request] of unresolvedTaskRequests) if (request.key === key && !request.submitting) unresolvedTaskRequests.delete(input)
}
export function forgetTaskRequest(key: string): void {
  for (const [input, pending] of unresolvedTaskRequests) if (pending.key === key) unresolvedTaskRequests.delete(input)
  publishPendingRequests()
}
export function clearRuntimeTasks(): void { taskRecords.value = [] }
export function resetRuntimeTaskWorkspace(): void {
  clearRuntimeTasks()
  unresolvedTaskRequests.clear()
  pendingRetries.value = []
  companionImageReceipt.value = null
}
