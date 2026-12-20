<script lang="ts">
import { taskRecoveryText as t, sourceTaskRecoveryText, type TaskRecoveryMessageKey } from '@/i18n/taskRecovery'
import { uiNumber } from '@/i18n/uiNumbers'
import { computed, onUnmounted, ref, watch, shallowRef, onMounted, type Component } from 'vue'
import {
  hydrateTasks, updateTask, useTaskCenter, type TaskRecord, type TaskSummary,
  consumeTaskReloadApproval,
} from '@/composables/useTaskCenter'
import { generationTask } from '@/utils/generationTask'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import { runtimeTasksEnabled } from '@/stores/runtimeTaskState'

type Copy = { key: TaskRecoveryMessageKey; counts?: Readonly<Record<string, number>> }
// Keep canonical text in legacy persisted records. The display-only descriptor is
// scoped to a verified update; a provider's error is never treated as a message key.
type RecoveryPatch = Partial<TaskSummary> & { copy?: Copy }
function recoveryCopy(key: TaskRecoveryMessageKey, counts?: Copy['counts']) {
  return { copy: { key, counts }, message: sourceTaskRecoveryText(key, counts) }
}
async function queryTask(task: TaskRecord, signal?: AbortSignal): Promise<RecoveryPatch> {
  const backend = task.backend
  if (!backend) return {}
  const { fetchVideoBatch, fetchVideoJob } = await import('@/api/videoApi')
  signal?.throwIfAborted()
  if (backend.kind === 'video') {
    const { job } = await fetchVideoJob(backend.id, signal)
    const taskState = generationTask(job.needsReview ? 'unknown' : job.status, job.progress)
    return {
      status: taskState.taskStatus, stage: taskState.stage,
      progress: taskState.progress,
      ...(job.error ? { message: job.error } : recoveryCopy(job.needsReview ? 'videoReview' : job.status === 'succeeded' ? 'videoFinished' : 'videoSynced')),
      resultRoute: job.resultAvailable ? task.route : undefined,
    }
  }
  const { batch } = await fetchVideoBatch(backend.id, signal)
  return {
    status: batch.needsReview ? 'interrupted' : batch.status === 'running' ? 'running' : batch.status === 'cancelled' ? 'cancelled' : batch.status === 'paused' || batch.progress.failed ? 'failed' : batch.status === 'done' ? 'succeeded' : 'interrupted',
    stage: batch.needsReview ? 'unknown' : undefined,
    progress: Math.round((batch.progress.succeeded + batch.progress.failed) / Math.max(1, batch.progress.total) * 100),
    ...(batch.needsReview ? recoveryCopy('batchReview') : recoveryCopy('batchProgress', { done: batch.progress.succeeded, total: batch.progress.total, failed: batch.progress.failed })),
    resultRoute: task.route,
  }
}

async function cancelRecoveredTask(task: TaskRecord, signal?: AbortSignal): Promise<void> {
  if (!task.backend) return
  const { cancelVideoBatch, cancelVideoJob } = await import('@/api/videoApi')
  signal?.throwIfAborted()
  if (task.backend?.kind === 'video') await cancelVideoJob(task.backend.id, signal)
  else if (task.backend?.kind === 'video-batch') await cancelVideoBatch(task.backend.id, signal)
}

export function useTaskRecovery() {
  const center = useTaskCenter()
  const refreshing = ref(false)
  const errorKey = ref<TaskRecoveryMessageKey | null>(null)
  const error = computed(() => errorKey.value ? t(errorKey.value) : '')
  const displayed = new Map<string, Copy & { revision: number }>()
  function updateRecovered(id: string, { copy, ...patch }: RecoveryPatch) {
    updateTask(id, patch)
    const live = current(id)
    if (copy && live) displayed.set(id, { ...copy, revision: live.updatedAt })
    else displayed.delete(id)
  }
  function messageFor(task: TaskRecord) {
    const copy = displayed.get(task.id)
    if (!copy || copy.revision !== task.updatedAt) return task.message
    const values = Object.fromEntries(Object.entries(copy.counts ?? {}).map(([key, n]) => [key, uiNumber(n)]))
    return t(copy.key, values)
  }
  let disposed = false, refreshAgain = false, tail = Promise.resolve()
  let sweep: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined
  let reading: { id: string; controller: AbortController } | undefined
  const cancellations = new Map<string, AbortController>()
  const current = (id: string) => center.tasks.value.find(task => task.id === id)
  const enabled = () => !runtimeTasksEnabled.value && !hasRuntimeTasks()
  const targets = (includeInterrupted = true) => enabled() ? center.tasks.value.filter(task => task.backend && !center.controls(task.id)
    && (task.status === 'running' || includeInterrupted && task.status === 'interrupted')) : []
  const snapshot = (task: TaskRecord): TaskRecord => ({ ...task, backend: task.backend && { ...task.backend } })
  function unchanged(task: TaskRecord, signal: AbortSignal) {
    const value = current(task.id)
    if (!value) return false
    return !disposed && enabled() && !signal.aborted && !center.controls(task.id) && value.updatedAt === task.updatedAt
      && value.backend?.id === task.backend?.id && value.backend?.kind === task.backend?.kind
  }
  function enqueue(run: () => Promise<void>) {
    const operation = tail.then(run)
    tail = operation.catch(() => {})
    return operation
  }
  function schedule() {
    clearTimeout(timer); timer = undefined
    if (disposed || sweep || cancellations.size || !targets().some(task => task.status === 'running')) return
    timer = setTimeout(() => { void refresh(false) }, 1500)
  }
  function requestRefresh() {
    if (disposed || !enabled()) return
    if (sweep || cancellations.size) refreshAgain = true
    else void refresh()
  }
  function refresh(includeInterrupted = true): Promise<void> {
    if (disposed || !enabled()) return Promise.resolve()
    if (sweep) return sweep
    clearTimeout(timer); timer = undefined
    refreshing.value = true; errorKey.value = null
    const controller = new AbortController(), { signal } = controller
    let hydrated = false
    const operation = enqueue(async () => {
      if (disposed || !enabled() || signal.aborted) return
      reading = { id: '', controller }
      try {
        await hydrateTasks(); hydrated = true
        // One serial reader owns startup, handoff, manual refresh and polling.
        for (const candidate of targets(includeInterrupted)) {
          if (disposed || !enabled() || signal.aborted) break
          if (center.controls(candidate.id) || cancellations.has(candidate.id)) continue
          const task = snapshot(candidate)
          reading.id = task.id
          try {
            const patch = await queryTask(task, signal)
            if (unchanged(task, signal)) updateRecovered(task.id, patch)
          } catch {
            if (unchanged(task, signal)) {
              errorKey.value = 'partial'
              updateRecovered(task.id, { status: 'interrupted', stage: 'unknown', progress: null, ...recoveryCopy('partial') })
            }
          }
        }
      } catch { if (!disposed && !signal.aborted) errorKey.value = 'historyFailed' }
      finally { if (reading?.controller === controller) reading = undefined }
    }).finally(() => {
      sweep = undefined; refreshing.value = false
      if (refreshAgain) { refreshAgain = false; requestRefresh() }
      else if (hydrated) schedule()
    })
    sweep = operation
    return operation
  }
  async function cancel(id: string) {
    if (disposed || !enabled() || !current(id)?.backend || center.controls(id) || cancellations.has(id)) return
    clearTimeout(timer); timer = undefined
    reading?.controller.abort()
    const controller = new AbortController(), { signal } = controller
    cancellations.set(id, controller)
    try {
      await enqueue(async () => {
        if (disposed || !enabled() || signal.aborted || center.controls(id)) return
        const value = current(id)
        if (!value?.backend) return
        const task = snapshot(value)
        reading = { id, controller }
        try {
          // A synchronous owner-change watcher aborts this signal, including
          // while the mutation helper is waiting for its dynamic API import.
          await cancelRecoveredTask(task, signal)
          signal.throwIfAborted()
          const patch = await queryTask(task, signal)
          if (unchanged(task, signal)) updateRecovered(id, patch)
        } finally { if (reading?.controller === controller) reading = undefined }
      })
    } finally {
      cancellations.delete(id)
      if (refreshAgain) { refreshAgain = false; requestRefresh() }
      else schedule()
    }
  }
  let knownTargets = new Set<string>()
  watch(() => `${enabled()}:${center.tasks.value.map(task => `${task.id}:${task.status}:${task.backend?.kind || ''}:${task.backend?.id || ''}:${Boolean(center.controls(task.id))}`).join('|')}`, () => {
    for (const id of displayed.keys()) if (!current(id)) displayed.delete(id)
    const reclaiming = !enabled() || Boolean(reading?.id && (center.controls(reading.id) || !current(reading.id)?.backend))
    if (reclaiming) reading?.controller.abort()
    for (const [id, controller] of cancellations) if (!enabled() || center.controls(id) || !current(id)?.backend) controller.abort()
    const next = new Set(targets().map(task => task.id)), gained = [...next].some(id => !knownTargets.has(id))
    knownTargets = next
    if (reading?.id !== '' && (gained || reclaiming && next.size)) requestRefresh()
    else schedule()
  }, { flush: 'sync' })
  onUnmounted(() => {
    disposed = true; clearTimeout(timer); reading?.controller.abort()
    cancellations.forEach(controller => controller.abort())
  })
  return { refreshing, error, refresh, cancel, messageFor }
}
</script>

<script setup lang="ts">
import { useRoute, useRouter } from 'vue-router'
import { startRuntimeTaskPolling } from '@/api/runtimeTasks'
import { beginDialogOpening } from '@/composables/pendingDialog'
import { useToast } from '@/composables/useToast'

const TaskCenterDialog = shallowRef<Component>()
const toast = useToast()
const recovery = useTaskRecovery()
const { opened, openRuntimeTasks, pageActiveCount } = useTaskCenter()
const route = useRoute(), router = useRouter()
const selected = ref('all')

// Retain the mounted panel between visits, but don't latch a failed import.
// Inbox navigation removes its own query parameter, so only a path change cancels.
watch(opened, async (active, _previous, onCleanup) => {
  if (!active || TaskCenterDialog.value) return
  const request = beginDialogOpening(() => route.path, () => { opened.value = false })
  onCleanup(request.finish)
  try {
    const component = await import('./TaskCenterDialog.vue')
    if (!request.signal.aborted) TaskCenterDialog.value = component.default
  } catch {
    if (request.signal.aborted) return
    opened.value = false
    toast.warning(() => t('openFailed'))
  } finally { request.finish() }
}, { immediate: true, flush: 'sync' })

watch(() => route.query.tasks, async intent => {
  if (intent !== 'inbox') return
  selected.value = 'succeeded'
  openRuntimeTasks()
  await router.replace({ path: route.path, query: { ...route.query, tasks: undefined }, hash: route.hash })
}, { immediate: true, flush: 'post' })
const beforeUnload = (event: BeforeUnloadEvent) => { if (pageActiveCount.value && !consumeTaskReloadApproval(event)) { event.preventDefault(); event.returnValue = '' } }
let stopRuntime = () => {}
watch(() => pageActiveCount.value > 0, (busy, _previous, onCleanup) => {
  if (!busy) return
  window.addEventListener('beforeunload', beforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', beforeUnload))
}, { immediate: true, flush: 'sync' })
onMounted(() => { stopRuntime = startRuntimeTaskPolling(); if (runtimeTasksEnabled.value) void hydrateTasks().catch(() => {}); else void recovery.refresh() })
onUnmounted(() => stopRuntime())
</script>

<template>
  <component :is="TaskCenterDialog" v-if="TaskCenterDialog" v-model:selected="selected" :recovery="recovery" />
</template>
