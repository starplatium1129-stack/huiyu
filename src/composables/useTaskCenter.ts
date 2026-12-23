import { taskRecoveryText, type TaskRecoveryMessageKey } from '@/i18n/taskRecovery'
import { computed, getCurrentInstance, onUnmounted, ref, shallowReactive, watch } from 'vue'
import { kvGet, kvUpdate } from '@/platform/web/kvStore'
import { TASK_CENTER_KV_KEY } from '@/utils/storageKeys'
import { recordDiagnosticTask } from '../utils/localDiagnostics.ts'
import type { GenerationStage } from '@/utils/generationTask'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import { runtimeTaskActiveCount, runtimeTasksEnabled } from '@/stores/runtimeTaskState'
import { registerTaskActivity } from '@/platform/maintenanceParticipants'
import { tShellUtils } from '@/i18n/shellUtils'
export { approveTaskReload, consumeTaskReloadApproval } from '@/platform/maintenanceParticipants'

const readTaskHistory = (): Promise<unknown> => kvGet(TASK_CENTER_KV_KEY)
const updateTaskHistory = <T>(merge: (current: unknown) => T): Promise<T> => kvUpdate(TASK_CENTER_KV_KEY, merge)

export type TaskStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export interface TaskSummary {
  kind: 'image' | 'batch' | 'video' | 'interrogate'
  title: string
  status: TaskStatus
  stage?: GenerationStage
  message?: string
  progress?: number | null
  route: string
  resultRoute?: string
  directImageReceipt?: string
  backend?: { kind: 'video' | 'video-batch'; id: string }
}
export interface TaskRecord extends TaskSummary { id: string; createdAt: number; updatedAt: number }
interface TaskControls { cancel?: () => unknown; retry?: () => unknown }
const tasks = ref<TaskRecord[]>([])
const opened = ref(false)
export const runtimeTaskOpenRequest = ref(0)
const storageErrorKey = ref<TaskRecoveryMessageKey | null>(null)
const storageError = computed(() => storageErrorKey.value ? taskRecoveryText(storageErrorKey.value) : '')
const actions = shallowReactive(new Map<string, TaskControls>())
const pageActiveCount = computed(() => tasks.value.filter(task => task.status === 'running' && !task.backend && actions.has(task.id)).length)
const activeCount = computed(() => runtimeTaskActiveCount.value + (runtimeTasksEnabled.value || hasRuntimeTasks() ? 0
  : tasks.value.filter(task => task.status === 'running' && task.backend).length) + pageActiveCount.value)
registerTaskActivity(() => activeCount.value > 0)
let loading: Promise<void> | undefined
let writeTail = Promise.resolve()
const deletedTasks = new Map<string, number>()
const TASK_HISTORY_LIMIT = 60

interface StoredTaskSnapshot { version: 1; records: unknown[]; deleted: Record<string, number> }

function parseTaskRecord(item: unknown): TaskRecord | null {
  if (!item || typeof item !== 'object') return null
  const value = item as Partial<TaskRecord>
  if (typeof value.id !== 'string' || typeof value.title !== 'string' || typeof value.route !== 'string'
    || !value.route.startsWith('/') || value.route.startsWith('//')
    || !['image', 'batch', 'video', 'interrogate'].includes(String(value.kind))
    || !['idle', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(String(value.status))) return null
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : 0
  const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : createdAt
  const backend = value.backend && ['video', 'video-batch'].includes(value.backend.kind)
    && typeof value.backend.id === 'string' && /^[\w-]{1,160}$/.test(value.backend.id)
    ? { kind: value.backend.kind, id: value.backend.id } : undefined
  return {
    ...value as TaskRecord,
    createdAt,
    updatedAt,
    backend,
    resultRoute: typeof value.resultRoute === 'string' && value.resultRoute.startsWith('/') && !value.resultRoute.startsWith('//') ? value.resultRoute : undefined,
  }
}

function decodeSnapshot(value: unknown): { records: TaskRecord[]; deleted: Map<string, number> } {
  const recordsValue = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as StoredTaskSnapshot).records)
    ? (value as StoredTaskSnapshot).records : []
  const deletedValue = !Array.isArray(value) && value && typeof value === 'object' && (value as StoredTaskSnapshot).deleted
    ? (value as StoredTaskSnapshot).deleted : {}
  const records = recordsValue.map(parseTaskRecord).filter((item): item is TaskRecord => Boolean(item))
  const deleted = new Map<string, number>()
  if (deletedValue && typeof deletedValue === 'object') {
    for (const [id, timestamp] of Object.entries(deletedValue)) {
      if (/^[\w-]{1,160}$/.test(id) && typeof timestamp === 'number' && Number.isFinite(timestamp)) deleted.set(id, timestamp)
    }
  }
  return { records, deleted }
}

function mergeSnapshot(remote: { records: TaskRecord[]; deleted: Map<string, number> }) {
  const byId = new Map<string, TaskRecord>()
  const localIds = new Set(tasks.value.map(task => task.id))
  for (const record of remote.records) {
    byId.set(record.id, !localIds.has(record.id) && record.status === 'running'
      ? { ...record, status: 'interrupted', message: tShellUtils('tcOtherSessionRecord') }
      : record)
  }
  for (const record of tasks.value) {
    const existing = byId.get(record.id)
    if (!existing || record.updatedAt >= existing.updatedAt) byId.set(record.id, record)
  }
  const deleted = new Map(remote.deleted)
  for (const [id, timestamp] of deletedTasks) deleted.set(id, Math.max(timestamp, deleted.get(id) || 0))
  for (const id of byId.keys()) {
    const deletedAt = deleted.get(id)
    if (deletedAt !== undefined) byId.delete(id)
  }
  const records = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt)
  let completed = 0
  const retained = records.filter(record => {
    if (record.status === 'running' || ++completed <= TASK_HISTORY_LIMIT) return true
    deleted.set(record.id, Math.max(Date.now(), record.updatedAt))
    return false
  })
  return { records: retained, deleted }
}

function encodeSnapshot(snapshot: { records: TaskRecord[]; deleted: Map<string, number> }): StoredTaskSnapshot {
  return { version: 1, records: snapshot.records, deleted: Object.fromEntries(snapshot.deleted) }
}

function persist() {
  if (hasRuntimeTasks()) return
  writeTail = writeTail.catch(() => {}).then(async () => {
    const saved = await updateTaskHistory(value => encodeSnapshot(mergeSnapshot(decodeSnapshot(value))))
    // Local progress may have changed while the transaction committed.
    const merged = mergeSnapshot(decodeSnapshot(saved))
    tasks.value = merged.records
    deletedTasks.clear()
    for (const [id, timestamp] of merged.deleted) deletedTasks.set(id, timestamp)
  }).then(() => { storageErrorKey.value = null }).catch(() => { storageErrorKey.value = 'storeFailed' })
}
function createTask(summary: TaskSummary, controls: TaskControls = {}): string {
  const id = `task-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  tasks.value.unshift({ ...summary, id, createdAt: Date.now(), updatedAt: Date.now() })
  recordDiagnosticTask(id, summary.kind, summary.status)
  actions.set(id, controls)
  // Running work is never removed to make room for historical summaries.
  let completed = 0
  tasks.value = tasks.value.filter(task => task.status === 'running' || ++completed <= TASK_HISTORY_LIMIT)
  const retained = new Set(tasks.value.map(task => task.id))
  for (const key of actions.keys()) if (!retained.has(key)) actions.delete(key)
  persist()
  return id
}
export function updateTask(id: string, patch: Partial<TaskSummary>) {
  const task = tasks.value.find(item => item.id === id)
  if (!task) return
  if (patch.status && patch.status !== task.status) recordDiagnosticTask(id, task.kind, patch.status)
  Object.assign(task, patch, { updatedAt: Math.max(Date.now(), task.updatedAt + 1) })
  persist()
}
function forgetTaskControls(id: string, owner: TaskControls) { if (actions.get(id) === owner) actions.delete(id) }
export function hydrateTasks(): Promise<void> {
  const read = () => hasRuntimeTasks() ? import('@/api/runtimeTasks').then(api => api.readRuntimeTaskHistory()) : readTaskHistory()
  return loading ??= read().then(value => {
    const snapshot = decodeSnapshot(value)
    // A user may clear tasks while the initial read is pending. Hydration must
    // merge those local tombstones instead of restoring an older snapshot.
    for (const [id, timestamp] of snapshot.deleted) deletedTasks.set(id, Math.max(timestamp, deletedTasks.get(id) || 0))
    const existing = new Set(tasks.value.map(task => task.id))
    for (const item of snapshot.records.slice(0, 100)) {
      if (existing.has(item.id) || tasks.value.some(task => task.backend?.kind === item.backend?.kind && task.backend?.id === item.backend?.id && item.backend)) continue
      existing.add(item.id)
      tasks.value.push({ ...item, status: item.status === 'running' ? 'interrupted' : item.status,
        message: item.status === 'running' ? tShellUtils('tcOtherSessionRecord') : item.message })
    }
    tasks.value = mergeSnapshot({ records: tasks.value, deleted: snapshot.deleted }).records
    storageErrorKey.value = null
  }).catch(error => { loading = undefined; storageErrorKey.value = 'readFailed'; throw error })
}

/** Detached, validated browser receipts; reading them never alters another view's tasks. */
export async function readBrowserTaskRecords(): Promise<TaskRecord[]> {
  const snapshot = decodeSnapshot(await readTaskHistory())
  return snapshot.records.filter(task => !snapshot.deleted.has(task.id))
}

/** Reattach an owner to its persisted backend identity instead of creating a duplicate. */
function findBackendTask(summary: TaskSummary) {
  if (summary.kind === 'image' && summary.directImageReceipt) {
    return tasks.value.find(task => task.kind === 'image' && !task.backend && !actions.has(task.id)
      && task.directImageReceipt === summary.directImageReceipt && task.route === summary.route)
  }
  return summary.backend && tasks.value.find(task => task.backend?.kind === summary.backend?.kind && task.backend?.id === summary.backend?.id)
}
export function useTaskCenter() {
  // Runtime tasks survive page disposal; image interrogation is still page-owned.
  return { tasks, opened, storageError, pageActiveCount, activeCount,
    openRuntimeTasks() { runtimeTaskOpenRequest.value++; opened.value = true },
    controls: (id: string) => actions.get(id),
    clearCompleted() {
      const keep = tasks.value.filter(task => task.status === 'running' || task.status === 'failed' || task.status === 'interrupted')
      const retained = new Set(keep.map(task => task.id))
      const deletedAt = Date.now()
      for (const task of tasks.value) if (!retained.has(task.id)) deletedTasks.set(task.id, deletedAt)
      for (const id of actions.keys()) if (!retained.has(id)) actions.delete(id)
      tasks.value = keep
      persist()
    },
  }
}

/** Work owners persist; backend views explicitly yield both summaries and controls. */
export function useTrackedTask(source: () => TaskSummary, controls: TaskControls = {}, ownsTask?: () => boolean) {
  if (!getCurrentInstance()) return
  let id = ''
  let previous: TaskStatus = 'idle'
  function release() {
    const task = tasks.value.find(task => task.id === id)
    if (actions.get(id) === controls && task?.status === 'running' && !task.backend)
      updateTask(id, { status: 'interrupted', message: tShellUtils('tcWorkbenchClosed') })
    forgetTaskControls(id, controls)
  }
  watch(() => {
    const summary = ownsTask && !ownsTask() ? null : source()
    return summary && (runtimeTasksEnabled.value || hasRuntimeTasks()) && summary.kind !== 'interrogate' ? null : summary
  }, summary => {
    if (!summary) { release(); return }
    const prior = tasks.value.find(task => task.id === id)
    if (prior?.directImageReceipt && prior.directImageReceipt !== summary.directImageReceipt) {
      release(); id = ''; previous = 'idle'
    }
    if (prior?.backend && (!summary.backend || summary.backend.id !== prior.backend.id || summary.backend.kind !== prior.backend.kind)) {
      forgetTaskControls(id, controls); id = ''; previous = 'idle'
    }
    if (summary.status === 'idle') { if (id && previous === 'running' && !prior?.backend) updateTask(id, { status: 'interrupted', message: summary.message || tShellUtils('tcIncompleteStatus') }); if (id) forgetTaskControls(id, controls); id = ''; previous = 'idle'; return }
    const restored = findBackendTask(summary)
    if (restored && restored.id !== id) {
      // Admission can have a temporary page summary before its backend ID is
      // known. A retry of the same backend rejoins its one existing record.
      if (id && !prior?.backend) {
        deletedTasks.set(id, Date.now()); tasks.value = tasks.value.filter(task => task.id !== id)
      }
      forgetTaskControls(id, controls); id = restored.id; previous = restored.status
    }
    if (!id && summary.status !== 'running') { previous = summary.status; return }
    if (!id || !tasks.value.some(task => task.id === id) || (!restored && !summary.backend && summary.status === 'running' && previous !== 'running' && previous !== 'idle')) {
      if (id) { const old = tasks.value.find(task => task.id === id); if (old?.resultRoute && !old.resultRoute.startsWith('/gallery')) updateTask(id, { resultRoute: undefined }); forgetTaskControls(id, controls) }
      id = createTask(summary, controls)
    } else updateTask(id, summary)
    actions.set(id, controls)
    previous = summary.status
  }, { immediate: true, flush: ownsTask ? 'sync' : 'pre' })
  onUnmounted(release)
  return { detachBinding() { release(); id = ''; previous = 'idle' } }
}
