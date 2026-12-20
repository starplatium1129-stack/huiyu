<template>
  <section class="runtime-task-list tw:flex tw:flex-col tw:gap-s-3 tw:min-h-0" :aria-label="t('workspaceInbox')">
    <div class="runtime-task-controls tw:flex tw:flex-wrap tw:items-center tw:gap-s-2"><div class="studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="t('workspaceFilters')"><AnimatedSelection /><button v-for="filter in filters" :key="filter.id" class="btn btn-ghost" :aria-pressed="selected === filter.id" @click="selected = filter.id">{{ t(filter.label) }}</button></div><button class="btn btn-ghost" :aria-disabled="refreshing || undefined" :aria-busy="refreshing" @click="refresh">{{ refreshing ? t('checking') : t('refresh') }}</button></div>
    <p v-if="runtimeTaskError || feedback || historyError" role="status">{{ toValue(feedback) || toValue(historyError) || runtimeTaskError }}</p>
    <div ref="items" v-content-motion="selected" class="runtime-task-items tw:grid tw:gap-s-3 tw:min-h-0" :data-browsing="multipleTasks || undefined" :aria-busy="historyLoading">
    <article v-for="pending in pendingRetries" :key="pending.key" class="runtime-task tw:p-s-4 tw:rounded-lg"><strong>{{ t('submissionPending') }}</strong><p>{{ t('submissionHelp') }}</p><button class="btn btn-ghost" :disabled="refreshing" :aria-busy="refreshing" @click="refresh">{{ refreshing ? t('checking') : t('checkReceipt') }}</button><button class="btn btn-ghost" :disabled="!canCancelKey(pending.key)" :aria-busy="cancellingKeys.has(pending.key)" @click="cancelKey(pending.key)">{{ cancellingKeys.has(pending.key) ? t('cancelling') : t('cancelSubmission') }}</button></article>
    <!-- Task summaries are immutable snapshots. Include the per-card controls
         as well so one task's progress can skip unrelated card templates. -->
    <article v-for="{ task, action, reference, stopping, busy, label, progress, message } in rows" :key="task.taskId"
      v-memo="[rowLocale, label, message, task, action, reference, taskFeedback.get(task.taskId), locatedId === task.taskId, locating, pendingRetry(task),
        expanded === task.taskId, active && expanded === task.taskId, discarding === task.taskId]"
      :id="cardId(task.taskId)" tabindex="-1" class="runtime-task tw:p-s-4 tw:rounded-lg" :data-state="task.status" :data-stopping="stopping || undefined" :data-attention="task.recoveryState !== 'normal' || undefined">
      <header><strong>{{ reference ? t('referenceTitle') : t(titles[task.kind]) }}{{ locatedId === task.taskId ? t('locatedSuffix') : '' }}</strong><span>{{ label }}</span></header>
      <p>{{ message }}</p>
      <div v-if="progress !== null" class="runtime-task-progress">
        <progress :value="progress" max="100" :aria-label="t('progress', { name: t(titles[task.kind]) })" /><span aria-hidden="true">{{ percent.format(progress / 100) }}</span>
      </div>
      <p v-if="taskFeedback.has(task.taskId)" class="runtime-task-error" role="status">{{ toValue(taskFeedback.get(task.taskId)) }}</p>
      <div class="runtime-actions tw:mt-s-3">
        <button v-if="task.resultRefs.length && task.deliveryState !== 'discarded'" class="btn btn-primary" :aria-expanded="active && expanded === task.taskId" :aria-controls="`${resultRegionId}-${task.taskId}`" @click="expanded = expanded === task.taskId ? '' : task.taskId">{{ expanded === task.taskId ? t('hideResults') : t('viewResults') }}</button>
        <button v-if="!task.upstreamSettled" class="btn" :class="stopping ? 'btn-ghost' : 'btn-danger'" :aria-disabled="busy || undefined" :aria-busy="operations.get(task.taskId) === 'cancel' || undefined" @click="act(task, stopping ? 'reconcile' : 'cancel')">{{ operations.get(task.taskId) === 'cancel' ? t('requestStop') : stopping ? t('checkStop') : t('stopTask') }}</button>
        <button v-if="!stopping && task.deliveryState !== 'discarded' && task.errorCode !== 'WEBUI_STOP_CONFIRMED' && (task.recoveryState !== 'normal' || task.resultState === 'unavailable')" class="btn btn-ghost" :aria-disabled="busy || undefined" @click="act(task, 'reconcile')">{{ t('recheck') }}</button>
        <button v-if="canResume(task)" class="btn btn-ghost" :disabled="busy" @click="act(task, 'resume')">{{ task.kind === 'manga' || task.kind === 'lineart' ? t('resumeProcessing') : t('resumeGeneration') }}</button>
        <button v-if="task.retryTaskId" class="btn btn-ghost" :disabled="!!locating" :aria-busy="locating === task.retryTaskId" @click="openRelated(task.retryTaskId)">{{ locating === task.retryTaskId ? t('locating') : t('viewRetry') }}</button>
        <button v-else-if="canRetry(task)" class="btn btn-primary" :disabled="busy || pendingRetry(task)" :aria-busy="operations.get(task.taskId) === 'retry'" @click="retry(task)">{{ operations.get(task.taskId) === 'retry' ? t('preparingRetry') : pendingRetry(task) ? t('retryPending') : t('retryTask') }}</button>
        <button v-if="task.errorCode === 'BATCH_AWAITING_EXPLICIT_CONTINUE'" class="btn btn-ghost" :disabled="busy" @click="act(task, 'continue')">{{ t('continueShots') }}</button>
        <button v-if="task.canConcat" class="btn btn-ghost" :disabled="busy" :aria-busy="operations.get(task.taskId) === 'concat'" @click="act(task, 'concat')">{{ operations.get(task.taskId) === 'concat' ? t('joining') : t('joinVideo') }}</button>
        <RouterLink class="btn btn-ghost" :to="reference ? '/video-studio?mode=reference' : routeFor(task)" @click="emit('navigate')">{{ reference ? t('openReference') : t(workspaceLabels[task.kind]) }}</RouterLink>
      </div>
      <div v-if="task.resultRefs.length && task.deliveryState !== 'discarded'" :id="`${resultRegionId}-${task.taskId}`" :hidden="!active || expanded !== task.taskId">
        <RuntimeTaskPreview v-if="active && expanded === task.taskId" :task-id="task.taskId" :revision="task.revision" />
      </div>
      <details class="runtime-task-details">
        <StudioDisclosureSummary>{{ t('details') }}</StudioDisclosureSummary>
        <time :datetime="new Date(task.createdAt).toISOString()">{{ taskDateFormatter.format(task.createdAt) }}</time>
        <p v-if="task.errorCode">{{ t('errorCode') }} <code>{{ task.errorCode }}</code></p>
        <p v-if="canRetry(task) && !task.retryTaskId">{{ t('retryHelp') }}</p>
        <div class="runtime-actions">
          <button v-if="task.kind === 'generation' && task.provider === 'webui' && task.recoveryState === 'unknown' && task.submissionIntentAt && !task.upstreamSettled" class="btn btn-ghost" :disabled="busy" @click="act(task, 'resolve-webui')">{{ t('releaseWebui') }}</button>
          <button v-if="task.retryOfTaskId" class="btn btn-ghost" :disabled="!!locating" :aria-busy="locating === task.retryOfTaskId" @click="openRelated(task.retryOfTaskId)">{{ locating === task.retryOfTaskId ? t('locating') : t('viewOriginal') }}</button>
          <button v-if="task.upstreamSettled && task.resultState === 'available' && task.deliveryState !== 'discarded' && discarding !== task.taskId" class="btn btn-ghost" :disabled="busy" @click="discarding = task.taskId">{{ t('removeInbox') }}</button>
        </div>
        <div v-if="discarding === task.taskId" class="runtime-task-discard"><p>{{ t('removeHelp') }}</p><button class="btn btn-danger" :disabled="busy" @click="act(task, 'discard')">{{ t('confirmRemove') }}</button><button class="btn btn-ghost" @click="discarding = ''">{{ t('keepResult') }}</button></div>
      </details>
    </article>
    <p v-if="!visible.length && !pendingRetries.length" class="runtime-empty" role="status">
      <template v-if="historyLoading || refreshing">{{ t('loadingHistory') }}</template>
      <template v-else-if="readFailed">{{ t('retryHistory') }}</template>
      <template v-else>{{ t(emptyLabels[selected]) }}</template>
    </p>
    </div>
    <nav ref="pager" class="runtime-actions" :aria-label="t('pagination')">
      <button class="btn btn-ghost" type="button" :aria-disabled="historyLoading || !hasPrevious || undefined" :tabindex="hasPrevious ? undefined : -1" @click="previous">{{ t('previous') }}</button>
      <span role="status">
        <template v-if="historyLoading && pageCount">{{ t('loadingHistory') }}</template>
        <template v-else-if="!pageCount && (historyLoading || refreshing || readFailed)">{{ t('countPending') }}</template>
        <template v-else>{{ t('pageSummary', { page: uiNumber(pageNumber), count: uiNumber(pageCount) }) }}{{ locatedId ? t('relatedLocated') : '' }}</template>
      </span>
      <button class="btn btn-ghost" type="button" :aria-disabled="historyLoading || !hasNext || undefined" :tabindex="hasNext ? undefined : -1" @click="next">{{ t('next') }}</button>
    </nav>
  </section>
</template>
<script lang="ts">
import { tasksText as t, type TasksMessageKey } from '@/i18n/tasks'
import { taskMessagesText } from '@/i18n/taskMessages'
import { taskStageLabel } from '@/i18n/taskStageLabel'
import { uiLocale } from '@/i18n/runtime'
import { uiNumber } from '@/i18n/uiNumbers'
import { computed, nextTick, toValue, onScopeDispose, ref, shallowRef, toRaw, watch, type Ref, useId } from 'vue'
import { ApiClientError } from '@/api/client'
import {
  getRuntimeTaskSummary, readRuntimeTaskPage, retryRuntimeMangaTask, refreshRuntimeTasks,
  getRuntimeTaskByKey, taskMessage, cancelRuntimeTask, cancelRuntimeTaskKey, actOnRuntimeTask,
  confirmWebuiTaskStopped, markRuntimeTask,
} from '@/api/runtimeTasks'
import { awaitsNativeResume, pendingRetries, runtimeTasks, summarizeTask, runtimeTaskError } from '@/stores/runtimeTaskState'
import { assertRuntimeTaskSession, getDesktopRuntime, onDesktopRuntime } from '@/platform/desktop/runtime'
import type { TaskPage, TaskSummary } from '../../../types/tasks'

type Notice = string | (() => string)
const PAGE_SIZE = 30
interface TaskBrowseVisit {
  signal: AbortSignal
  current(): boolean
  reveal(task: TaskSummary): Promise<boolean>
}
function useRuntimeTaskBrowser(active: () => boolean) {
  const filter = ref<'all' | 'active' | 'attention' | 'inbox'>('all')
  const page = shallowRef<TaskPage | null>(null), cursors = ref<number[]>([]), activePage = ref(0)
  const loading = ref(false), error = ref<Notice>('')
  const located = shallowRef<TaskSummary | null>(null)
  let controller: AbortController | undefined
  let visit = new AbortController()
  function leaveVisit() { visit.abort(); visit = new AbortController() }
  const selected = computed({ get: () => filter.value, set(value) { leaveVisit(); filter.value = value } })
  // Presentation ownership is separate from accepted task commands. Only
  // explicit browsing changes supersede a pending reveal, not live page data.
  watch(active, leaveVisit, { flush: 'sync' })
  // Keep disclosure/scroll state through the closing animation without tracking
  // the live feed in a closed dialog. The store and its polling stay active.
  const presented = computed<{ owner: string; tasks: TaskSummary[] }>(previous => {
    const owner = runtimeResourceIdentity()
    if (!active() && previous?.owner === owner) return previous
    return { owner, tasks: active() ? runtimeTasks.value : [] }
  })
  const multipleTasks = computed(() => presented.value.tasks.length > 1)
  const live = computed(() => new Map(presented.value.tasks.map(task => [task.taskId, task])))
  const matches = (task: TaskSummary) => selected.value === 'all' || (selected.value === 'active' ? !task.upstreamSettled
    : selected.value === 'inbox' ? task.resultRefs.length && !['saved', 'discarded'].includes(task.deliveryState)
      : task.recoveryState !== 'normal' || task.status === 'failed')
  const activeItems = computed(() => presented.value.tasks.filter(task => !task.upstreamSettled))
  const pageItems = computed(() => selected.value === 'active'
    ? activeItems.value.slice(activePage.value * PAGE_SIZE, (activePage.value + 1) * PAGE_SIZE)
    : (page.value?.items ?? []).map(task => {
      const current = live.value.get(task.taskId)
      return current && current.revision >= task.revision ? current : task
    }).filter(matches))
  const visible = computed(() => {
    if (!located.value) return pageItems.value
    const current = live.value.get(located.value.taskId)
    const task = current && current.revision >= located.value.revision ? current : located.value
    return [task, ...pageItems.value.filter(item => item.taskId !== task.taskId)]
  })
  const locatedId = computed(() => located.value?.taskId || '')
  const pageCount = computed(() => pageItems.value.length)
  const pageNumber = computed(() => (selected.value === 'active' ? activePage.value : cursors.value.length) + 1)
  const hasPrevious = computed(() => pageNumber.value > 1)
  const hasNext = computed(() => selected.value === 'active'
    ? activeItems.value.length > (activePage.value + 1) * PAGE_SIZE : page.value?.nextCursor != null)
  async function load(nextCursors = cursors.value, reset = false, keepOrder = false) {
    controller?.abort()
    if (!active() || selected.value === 'active') { loading.value = false; return }
    const request = new AbortController(); controller = request
    loading.value = true; error.value = ''
    try {
      const result = await readRuntimeTaskPage(selected.value, { before: nextCursors.at(-1),
        through: reset ? undefined : page.value?.throughRevision, limit: PAGE_SIZE, signal: request.signal })
      if (request.signal.aborted) return
      if (keepOrder) {
        // Keep surviving keyed cards in reading order; the server still owns
        // the bounded membership and cursor, so no displaced rows get skipped.
        const order = new Map(page.value?.items.map((task, index) => [task.taskId, index]))
        result.items.sort((a, b) => (order.get(a.taskId) ?? -1) - (order.get(b.taskId) ?? -1))
      }
      page.value = result; cursors.value = [...nextCursors]
    } catch (reason) {
      if (!request.signal.aborted) error.value = reason instanceof Error ? reason.message : () => t('historyFailed')
    } finally { if (controller === request) loading.value = false }
  }
  const membershipChange = computed(() => {
    const snapshot = page.value
    if (!active() || !snapshot || cursors.value.length || selected.value === 'active') return ''
    const ids = new Set(snapshot.items.map(task => task.taskId))
    const revision = runtimeTasks.value.reduce((latest, task) => task.revision > snapshot.throughRevision
      && (ids.has(task.taskId) ? !matches(task) : matches(task)) ? Math.max(latest, task.revision) : latest, 0)
    return revision ? `${selected.value}:${snapshot.throughRevision}:${revision}` : ''
  })
  let attemptedMembership = ''
  watch([membershipChange, loading, active], ([change, busy, opened]) => {
    if (!opened || busy || !change || change === attemptedMembership) return
    // One bounded read per membership change. Do not reset a history page or
    // repeatedly retry a failed read; the existing refresh action can retry it.
    attemptedMembership = change
    void load([], true, true)
  })
  function refresh() { leaveVisit(); located.value = null; return load([], true) }
  function beginReveal(): TaskBrowseVisit {
    leaveVisit()
    const owned = visit, expected = identity()
    const current = () => active() && !owned.signal.aborted && identity() === expected
    return { signal: owned.signal, current, async reveal(task) {
      if (!current() || task.runtimeEpoch !== expected) return false
      // The reveal's own filter transition belongs to this intent; a later
      // close, page, filter or refresh still invalidates it before publication.
      filter.value = 'all'
      await nextTick()
      if (!current()) return false
      // Related tasks can be older than the current bounded history page.
      located.value = structuredClone(toRaw(task))
      return true
    } }
  }
  function next() {
    if (loading.value || !hasNext.value) return
    leaveVisit()
    located.value = null
    if (selected.value === 'active') activePage.value++
    else if (page.value?.nextCursor != null) void load([...cursors.value, page.value.nextCursor])
  }
  function previous() {
    if (loading.value || !hasPrevious.value) return
    leaveVisit()
    located.value = null
    if (selected.value === 'active') activePage.value--
    else void load(cursors.value.slice(0, -1))
  }
  watch([active, selected], ([opened, filter], previous) => {
    controller?.abort(); loading.value = false
    if (filter !== previous?.[1]) { attemptedMembership = ''; located.value = null; page.value = null; cursors.value = []; activePage.value = 0; error.value = '' }
    if (opened) void load()
  }, { immediate: true })
  watch(() => activeItems.value.length, count => { activePage.value = Math.min(activePage.value, Math.max(0, Math.ceil(count / PAGE_SIZE) - 1)) })
  const identity = () => getDesktopRuntime().bootstrap?.runtime?.workspace?.runtimeEpoch || ''
  let currentEpoch = identity()
  const stopRuntime = onDesktopRuntime(() => {
    const nextEpoch = identity()
    if (!nextEpoch || nextEpoch === currentEpoch) return
    currentEpoch = nextEpoch; leaveVisit(); attemptedMembership = ''; controller?.abort(); located.value = null; page.value = null; cursors.value = []; activePage.value = 0
    if (active()) void refresh()
  })
  onScopeDispose(() => { controller?.abort(); visit.abort(); stopRuntime() })
  return { selected, visible, locatedId, pageCount, multipleTasks, loading, error, pageNumber, hasPrevious, hasNext, refresh, next, previous, beginReveal }
}

const retryErrors: Partial<Record<string, TasksMessageKey>> = {
  TASK_ACTION_BUSY: 'retryErrorBusy',
  TASK_RETRY_UNSAFE: 'retryErrorUnsafe',
  TASK_RETRY_PROVIDER_CHANGED: 'retryErrorProvider',
  TASK_RESUME_UNSAFE: 'resumeErrorUnsafe',
  TASK_INPUT_MISSING: 'retryErrorMissing',
  TASK_INPUT_INVALID: 'retryErrorInvalid',
  TASK_INPUT_CHANGED: 'retryErrorChanged',
  TASK_INPUT_FORBIDDEN: 'retryErrorForbidden',
  TASK_RETRY_PREPARE_TIMEOUT: 'retryErrorTimeout',
  TASK_PROVIDER_BUSY: 'retryErrorWorkspaceBusy',
  ANIMA_QUEUE_FULL: 'retryErrorQueue',
  TASK_KEY_CONFLICT: 'retryErrorKey',
  TASK_NOT_FOUND: 'retryErrorNotFound',
  MANGA_LINE_MODEL_MISSING: 'retryErrorLineModel',
  MANGA_REWRITE_MODEL_MISSING: 'retryErrorMangaModel',
  MANGA_REWRITE_MODEL_UNSUPPORTED: 'retryErrorOldModel',
  NATIVE_ADAPTER_RUNTIME_MISSING: 'retryErrorAdapter',
  NATIVE_MODEL_UNAVAILABLE: 'retryErrorWeights',
  NATIVE_RUNTIME_UNAVAILABLE: 'retryErrorRuntime',
  NATIVE_CONFIG_INVALID: 'retryErrorConfig',
  STORAGE_UNAVAILABLE: 'retryErrorStorage',
}

function retryMessage(error: unknown): Notice {
  if (error instanceof ApiClientError && error.kind === 'http' && error.code) {
    const code = error.code, key = retryErrors[code]
    return () => key ? t(key) : t('retryErrorCode', { code })
  }
  return error instanceof Error ? error.message : () => t('retryUnconfirmed')
}

function useMangaTaskRetry(options: {
  operations: Ref<Map<string, string>>; feedback: Ref<Notice>
  beginReveal(): TaskBrowseVisit; cardId: (id: string) => string
}) {
  const { operations, feedback } = options
  const locating = ref('')
  const epoch = () => getDesktopRuntime().bootstrap?.runtime?.workspace?.runtimeEpoch || ''
  let disposed = false
  const lifetime = new AbortController()
  onScopeDispose(() => { disposed = true; lifetime.abort() })
  const canRetry = (task: TaskSummary) => (task.kind === 'manga' || task.kind === 'lineart')
    && task.provider === 'native' && task.status === 'failed' && task.upstreamSettled
    && task.recoveryState === 'normal' && !task.cancelRequestedAt
  const pendingRetry = (task: TaskSummary) => pendingRetries.value.some(request => request.key === `manga-retry:${task.taskId}`)
  async function locate(task: TaskSummary, visit: TaskBrowseVisit) {
    if (!await visit.reveal(task)) return
    await nextTick()
    if (!disposed && visit.current()) document.getElementById(options.cardId(task.taskId))?.focus()
  }
  async function retry(task: TaskSummary) {
    if (operations.value.has(task.taskId) || pendingRetry(task) || !canRetry(task)) return
    const expected = epoch(), visit = options.beginReveal()
    operations.value.set(task.taskId, 'retry'); feedback.value = ''
    try {
      const child = await retryRuntimeMangaTask(task, lifetime.signal)
      if (disposed || epoch() !== expected) return
      if (visit.current()) feedback.value = () => t('retryFound')
      await locate(summarizeTask(child), visit)
      if (!disposed && epoch() === expected) void getRuntimeTaskSummary(task.taskId, lifetime.signal).catch(() => {})
    } catch (error) {
      if (!disposed && visit.current()) feedback.value = retryMessage(error)
    } finally { operations.value.delete(task.taskId) }
  }
  async function openRelated(id: string) {
    if (locating.value) return
    const visit = options.beginReveal()
    locating.value = id; feedback.value = ''
    try {
      const task = await getRuntimeTaskSummary(id, AbortSignal.any([lifetime.signal, visit.signal]))
      if (disposed || !visit.current()) return
      await locate(task, visit)
    } catch (error) {
      if (!disposed && visit.current()) feedback.value = retryMessage(error)
    } finally { locating.value = '' }
  }
  return { canRetry, pendingRetry, retry, openRelated, locating }
}
</script>

<script setup lang="ts">
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import RuntimeTaskPreview from './RuntimeTaskPreview.vue'
import { confirmAction } from '@/composables/useConfirm'
import { runtimeTaskOpenRequest } from '@/composables/useTaskCenter'
import { generationTask } from '@/utils/generationTask'
import { readTaskRequestDraft } from '@/storage/taskRequestDraft'
import { VIDEO_REFERENCE_IMAGE_REQUEST_KEY } from '@/utils/storageKeys'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { createDeadlockFreeQueue, createLinearizer } from '@/utils/concurrencyContract'
const props = defineProps<{ active: boolean }>()
const emit = defineEmits<{ navigate: [] }>()
const resultRegionId = useId()
const cardId = (id: string) => `${resultRegionId}-${id}-card`
const expanded = ref(''), feedback = ref<Notice>(''), discarding = ref('')
const refreshing = ref(false), operations = ref(new Map<string, string>())
const taskFeedback = ref(new Map<string, Notice>())
const cancellingKeys = ref(new Set<string>())
const canCancelKey = (key: string) => !cancellingKeys.value.has(key)
const { selected, visible, locatedId, pageCount, multipleTasks, loading: historyLoading, error: historyError, pageNumber, hasPrevious, hasNext,
  refresh: refreshHistory, next, previous, beginReveal } = useRuntimeTaskBrowser(() => props.active)
const items = ref<HTMLElement | null>(null), pager = ref<HTMLElement | null>(null)
const readFailed = computed(() => Boolean(historyError.value || runtimeTaskError.value))
const emptyLabels = { all: 'emptyAll', active: 'emptyActive', attention: 'emptyAttention', inbox: 'emptyInbox' } as const
// A page turn starts a new reading position. Failed reads, progress ticks and
// same-page refreshes leave the current cards and scroll position untouched.
watch([selected, pageNumber], () => {
  const list = items.value
  if (!props.active || !list) return
  list.scrollTop = 0
  const focus = document.activeElement
  if (pager.value?.contains(focus) && focus?.matches(':focus-visible'))
    list.querySelector<HTMLElement>('article[data-state]')?.focus({ preventScroll: true })
}, { flush: 'post' })
const { canRetry, pendingRetry, retry, openRelated, locating } = useMangaTaskRetry({ operations, feedback, beginReveal, cardId })
const operationLabels: Record<string, TasksMessageKey> = { cancel: 'requestingStop', reconcile: 'rechecking', resume: 'resuming', continue: 'continuing', concat: 'joiningShort', discard: 'removing', 'confirm-webui': 'confirmingWebui', 'resolve-webui': 'releasingWebui', retry: 'preparing' }
let openedRequest = 0
watch([() => props.active, runtimeTaskOpenRequest], ([active, request]) => {
  if (!active || request === openedRequest) return
  openedRequest = request
  // Entry actions reveal the newest tasks even if the inbox kept an older page.
  if (selected.value !== 'all') selected.value = 'all'
  else void refreshHistory()
}, {immediate:true})
const filters = [{ id: 'all', label: 'allTasks' }, { id: 'active', label: 'running' }, { id: 'attention', label: 'attention' }, { id: 'inbox', label: 'inbox' }] as const
const titles = { generation: 'kindWai', anima: 'kindAnima', creative: 'kindKrea', qwen: 'kindQwen', keyframe: 'kindKeyframe', moss: 'kindMoss', manga: 'kindManga', lineart: 'kindLine', video: 'kindVideo', batch: 'kindBatch' } as const
const workspaceLabels: Record<TaskSummary['kind'], TasksMessageKey> = { generation: 'goDraw', anima: 'goDraw', creative: 'goDraw', qwen: 'goQwen', keyframe: 'goProject', moss: 'goMoss', manga: 'goWorks', lineart: 'goWorks', video: 'goVideo', batch: 'goStoryboard' }
// Non-batch native jobs include remote images and work still waiting for a GPU.
// Their resume action requires an explicit interrupted receipt from the runtime.
const canResume = (task: TaskSummary) => task.provider === 'native' && task.kind !== 'batch'
  ? awaitsNativeResume(task)
  : task.status === 'queued' && !task.upstreamSettled
    && task.submissionIntentAt == null && task.submissionObservedAt == null && task.cancelRequestedAt == null
// Task summaries deliberately omit prompts and context. Only link the exact
// pending receipt for this window; a regular Anima job still opens drawing.
const referenceTask = ref('')
watch(() => props.active && visible.value.filter(t => t.kind === 'anima').map(t => t.taskId).join(','), ids => {
  referenceTask.value = ''
  if (!ids) return
  try {
    const saved = readTaskRequestDraft(VIDEO_REFERENCE_IMAGE_REQUEST_KEY)
    if (saved?.transport !== 'runtime' || saved.kind !== 'anima' || saved.owner.kind !== 'workspace') return
    const owner = saved.owner
    referenceTask.value = visible.value.find(task => task.kind === 'anima' && saved.key === task.requestKey
      && (!saved.taskId || saved.taskId === task.taskId) && task.workspaceId === owner.workspaceId
      && task.principalId === owner.principalId)?.taskId || ''
  } catch { /* The video workbench owns malformed draft recovery. */ }
}, { immediate: true })
const rows = computed(() => visible.value.map(task => {
  const action = operations.value.get(task.taskId)
  const stopping = !task.upstreamSettled && (task.status === 'cancelling' || task.cancelRequestedAt != null)
  const live = !task.upstreamSettled && !stopping && action !== 'cancel' && task.recoveryState === 'normal' && task.status === 'running' ? task.liveProgress : null
  const stage = generationTask(stopping ? 'cancelling' : task.status, live?.value)
  const label = action && !(action === 'cancel' && task.upstreamSettled) ? t(operationLabels[action])
    : awaitsNativeResume(task) ? t('awaitResume') : task.recoveryState !== 'normal' ? t('awaitCheck') : stopping ? t('awaitStop') : taskStageLabel(stage.stage)
  const message = stopping && task.recoveryState === 'normal' ? t('stopWaiting') : live?.message.trim() || taskMessage(task, taskMessagesText)
  return { task, action, reference: referenceTask.value === task.taskId, stopping, busy: Boolean(action), label, message, progress: stage.progress }
}))
watch(runtimeResourceIdentity, () => { refreshLinearizer.invalidate(); refreshing.value = false; taskFeedback.value.clear(); expanded.value = ''; discarding.value = '' })
onScopeDispose(() => { refreshLinearizer.invalidate(); refreshing.value = false })
const TASK_REFRESH_TIMEOUT_MS = 12_000
const refreshLinearizer = createLinearizer()
const refreshQueue = createDeadlockFreeQueue()
// Memoized cards must update both on selection and when a lazy dictionary arrives.
const rowLocale = computed(() => [uiLocale.value, t('stopTask')])
const percent = computed(() => new Intl.NumberFormat(uiLocale.value, { style: 'percent' }))
const taskDateFormatter = computed(() => new Intl.DateTimeFormat(uiLocale.value, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }))
const routeFor = (task: TaskSummary) => task.kind === 'keyframe' ? '/studio-projects' : task.kind === 'moss' ? `/prompt-builder?engine=moss&job=${encodeURIComponent(task.taskId)}` : task.kind === 'qwen' ? `/prompt-builder?editor=qwen&job=${encodeURIComponent(task.taskId)}` : task.kind === 'manga' || task.kind === 'lineart' ? '/gallery' : task.kind === 'video' ? `/video-studio?job=${task.taskId}` : task.kind === 'batch' ? `/video-studio?mode=shots&batch=${encodeURIComponent(task.sourceBatchId || task.taskId)}` : '/prompt-builder'
async function refresh() {
  if (refreshing.value) return
  const token = refreshLinearizer.begin()
  refreshing.value = true; feedback.value = ''
  try {
    // Explicit queries also find accepted retries outside the overview window.
    const settled = await refreshQueue.enqueue(() => {
      const history = refreshHistory()
      return Promise.allSettled([...pendingRetries.value.map(request => getRuntimeTaskByKey(request.key)), refreshRuntimeTasks(), history])
    }, { timeoutMs: TASK_REFRESH_TIMEOUT_MS })
    const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
    if (failed) token.commit(() => { feedback.value = failed.reason instanceof Error ? failed.reason.message : () => t('someUnreadable') })
  } catch (error) {
    token.commit(() => { feedback.value = error instanceof Error ? error.message : () => t('statusUnreadable') })
  }
  finally { token.commit(() => { refreshing.value = false }) }
}
async function cancelKey(key: string) {
  if (!canCancelKey(key)) return
  // Cancel intent can be recorded while retry input restoration is still busy.
  cancellingKeys.value.add(key); feedback.value = ''
  try { await cancelRuntimeTaskKey(key); feedback.value = () => t('cancelRecorded') }
  catch { feedback.value = () => t('cancelUnconfirmed') }
  finally { cancellingKeys.value.delete(key) }
}
async function act(task: TaskSummary, action: 'cancel' | 'reconcile' | 'resume' | 'continue' | 'concat' | 'discard' | 'resolve-webui') {
  // Reserve only this task's button until the API's own readback deadline.
  // A slow concat must not delay stopping a different task, and a local
  // queue timeout would not stop the already-issued mutation.
  if (operations.value.has(task.taskId) || action === 'resume' && !canResume(task)) return
  const identity = runtimeResourceIdentity()
  const current = () => runtimeResourceIdentity() === identity
  operations.value.set(task.taskId, action === 'resolve-webui' ? 'confirm-webui' : action)
  taskFeedback.value.delete(task.taskId)
  try {
    assertRuntimeTaskSession(task)
    if (action === 'resolve-webui' && !await confirmAction({ title: () => t('webuiTitle'), message: () => t('webuiMessage'), confirmLabel: () => t('webuiOk'), cancelLabel: () => t('webuiKeep') })) return
    if (action === 'resolve-webui') {
      assertRuntimeTaskSession(task)
      operations.value.set(task.taskId, action)
      await confirmWebuiTaskStopped(task.taskId, task.revision)
      if (current()) feedback.value = () => t('webuiReleased')
    } else if (action === 'cancel') await cancelRuntimeTask(task.taskId)
    else if (action === 'discard') {
      await markRuntimeTask(task.taskId, 'discarded')
      if (current() && expanded.value === task.taskId) expanded.value = ''
      if (current() && discarding.value === task.taskId) discarding.value = ''
    }
    else await actOnRuntimeTask(task.taskId, action)
  }
  catch (error) {
    if (current()) taskFeedback.value.set(task.taskId, action === 'cancel' ? () => t('stopUnconfirmed')
      : error instanceof Error ? error.message : () => t('actionUnconfirmed'))
  }
  finally { operations.value.delete(task.taskId) }
}
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.runtime-actions { @apply tw:flex tw:flex-wrap tw:gap-s-2; }
.runtime-task-list { flex:1; overflow:hidden; }
.runtime-task-list .runtime-task-controls,.runtime-task-list > p { flex-shrink:0; }
/* Reserve the list while filtering a populated queue, not an empty first visit. */
.runtime-task-items[data-browsing] { flex-basis:100dvh; }
.runtime-task-list > nav { display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center; }
.runtime-task-list > nav span { text-align:center; font-size:var(--fs-label); overflow-wrap:anywhere; }
.runtime-task-controls .studio-segments[role] { max-width:100%; flex-wrap:wrap; }
@media (max-width:440px) {
  .runtime-task-controls .studio-segments[role] > button { padding-inline:var(--s-1); }
}
.runtime-task-items { flex:1; align-content:start; overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; padding-right:var(--s-1); }
.runtime-task { border:0; background:var(--bg-base); }
.runtime-task header { @apply tw:flex tw:justify-between tw:gap-s-3; }
.runtime-task p, .runtime-task time, .runtime-task span, .runtime-empty { @apply tw:text-secondary tw:text-label tw:leading-body; }
.runtime-task p { margin: var(--s-2) 0; overflow-wrap:anywhere; }
.runtime-task header strong { font-size:var(--fs-body-sm); font-weight:600; }
.runtime-task header span { padding:var(--s-1) var(--s-2); border-radius:var(--r-pill); background:var(--bg-elevated); white-space:nowrap; }
.runtime-task[data-attention] header span,.runtime-task[data-state='failed'] header span { color:var(--warning-text); }
.runtime-task[data-stopping]:not([data-attention]) header span,.runtime-task .runtime-task-error { color:var(--danger-text); }
.runtime-task[data-state='succeeded']:not([data-attention]) header span { color:var(--success-text); }
.runtime-task-progress { display:flex; align-items:center; gap:var(--s-2); font-variant-numeric:tabular-nums; }
.runtime-task-progress progress { flex:1; height:5px; min-width:0; accent-color:var(--archive-blue); }
.runtime-task-details { margin-top:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label-xs); }
.runtime-task-details summary { min-height:var(--control-height-sm); cursor:pointer; }
.runtime-task-details time { display:block; font-size:inherit; }
.runtime-task-discard .btn + .btn { margin-inline-start:var(--s-2); }
.runtime-task .runtime-actions { gap:var(--s-2); padding-top:var(--s-3); border-top:1px solid var(--border-soft); }
.runtime-task-details .runtime-actions { border:0; padding-top:var(--s-2); }
.runtime-task-details .runtime-actions:empty { display:none; }
.runtime-task-list :disabled, .runtime-task-list > nav [aria-disabled='true'] { @apply tw:text-disabled; }
</style>
