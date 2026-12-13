<template>
  <section class="runtime-task-list tw:flex tw:flex-col tw:gap-s-3 tw:min-h-0" aria-label="工作区任务和结果收件箱">
    <div class="runtime-task-controls tw:flex tw:flex-wrap tw:items-center tw:gap-s-2"><div class="studio-segments studio-segments--compact" data-fluid-glass role="group" aria-label="工作区任务筛选"><AnimatedSelection /><button v-for="filter in filters" :key="filter.id" class="btn btn-ghost" :aria-pressed="selected === filter.id" @click="selected = filter.id">{{ filter.label }}</button></div><button class="btn btn-ghost" :aria-disabled="refreshing || undefined" :aria-busy="refreshing" @click="refresh">{{ refreshing ? '查询中…' : '更新状态' }}</button></div>
    <p v-if="runtimeTaskError || feedback || historyError" role="status">{{ feedback || historyError || runtimeTaskError }}</p>
    <div ref="items" v-content-motion="selected" class="runtime-task-items tw:grid tw:gap-s-3 tw:min-h-0" :data-browsing="multipleTasks || undefined" :aria-busy="historyLoading">
    <article v-for="pending in pendingRetries" :key="pending.key" class="runtime-task tw:p-s-4 tw:rounded-lg"><strong>提交结果待确认</strong><p>保留了这次操作的编号；查询不会重新生成。</p><button class="btn btn-ghost" :disabled="refreshing" :aria-busy="refreshing" @click="refresh">{{ refreshing ? '查询中…' : '查询接收状态' }}</button><button class="btn btn-ghost" :disabled="!canCancelKey(pending.key)" :aria-busy="cancellingKeys.has(pending.key)" @click="cancelKey(pending.key)">{{ cancellingKeys.has(pending.key) ? '正在取消…' : '取消这次提交' }}</button></article>
    <!-- Task summaries are immutable snapshots. Include the per-card controls
         as well so one task's progress can skip unrelated card templates. -->
    <article v-for="{ task, action, reference, stopping, busy, label, progress, message } in rows" :key="task.taskId"
      v-memo="[task, action, reference, taskFeedback.get(task.taskId), locatedId === task.taskId, locating, pendingRetry(task),
        expanded === task.taskId, active && expanded === task.taskId, discarding === task.taskId]"
      :id="cardId(task.taskId)" tabindex="-1" class="runtime-task tw:p-s-4 tw:rounded-lg" :data-state="task.status" :data-stopping="stopping || undefined" :data-attention="task.recoveryState !== 'normal' || undefined">
      <header><strong>{{ reference ? '人物参考图' : titles[task.kind] }}{{ locatedId === task.taskId ? ' · 已定位' : '' }}</strong><span>{{ label }}</span></header>
      <p>{{ message }}</p>
      <div v-if="progress !== null" class="runtime-task-progress">
        <progress :value="progress" max="100" :aria-label="titles[task.kind] + '进度'" /><span aria-hidden="true">{{ Math.round(progress) }}%</span>
      </div>
      <p v-if="taskFeedback.has(task.taskId)" class="runtime-task-error" role="status">{{ taskFeedback.get(task.taskId) }}</p>
      <div class="runtime-actions tw:mt-s-3">
        <button v-if="task.resultRefs.length && task.deliveryState !== 'discarded'" class="btn btn-primary" :aria-expanded="active && expanded === task.taskId" :aria-controls="`${resultRegionId}-${task.taskId}`" @click="expanded = expanded === task.taskId ? '' : task.taskId">{{ expanded === task.taskId ? '收起结果' : '查看结果' }}</button>
        <button v-if="!task.upstreamSettled" class="btn" :class="stopping ? 'btn-ghost' : 'btn-danger'" :aria-disabled="busy || undefined" :aria-busy="operations.get(task.taskId) === 'cancel' || undefined" @click="act(task, stopping ? 'reconcile' : 'cancel')">{{ operations.get(task.taskId) === 'cancel' ? '正在请求停止…' : stopping ? '核对停止状态' : '停止任务' }}</button>
        <button v-if="!stopping && task.deliveryState !== 'discarded' && task.errorCode !== 'WEBUI_STOP_CONFIRMED' && (task.recoveryState !== 'normal' || task.resultState === 'unavailable')" class="btn btn-ghost" :aria-disabled="busy || undefined" @click="act(task, 'reconcile')">重新核对</button>
        <button v-if="canResume(task)" class="btn btn-ghost" :disabled="busy" @click="act(task, 'resume')">{{ task.kind === 'manga' || task.kind === 'lineart' ? '继续处理' : '继续生成' }}</button>
        <button v-if="task.retryTaskId" class="btn btn-ghost" :disabled="!!locating" :aria-busy="locating === task.retryTaskId" @click="openRelated(task.retryTaskId)">{{ locating === task.retryTaskId ? '正在定位…' : '查看重试任务' }}</button>
        <button v-else-if="canRetry(task)" class="btn btn-primary" :disabled="busy || pendingRetry(task)" :aria-busy="operations.get(task.taskId) === 'retry'" @click="retry(task)">{{ operations.get(task.taskId) === 'retry' ? '正在准备重试…' : pendingRetry(task) ? '重试接收待确认' : '重试此任务' }}</button>
        <button v-if="task.errorCode === 'BATCH_AWAITING_EXPLICIT_CONTINUE'" class="btn btn-ghost" :disabled="busy" @click="act(task, 'continue')">继续剩余分镜</button>
        <button v-if="task.canConcat" class="btn btn-ghost" :disabled="busy" :aria-busy="operations.get(task.taskId) === 'concat'" @click="act(task, 'concat')">{{ operations.get(task.taskId) === 'concat' ? '拼接中…' : '拼接成片' }}</button>
        <RouterLink class="btn btn-ghost" :to="reference ? '/video-studio?mode=reference' : routeFor(task)" @click="emit('navigate')">{{ reference ? '打开视频参考图' : workspaceLabels[task.kind] }}</RouterLink>
      </div>
      <div v-if="task.resultRefs.length && task.deliveryState !== 'discarded'" :id="`${resultRegionId}-${task.taskId}`" :hidden="!active || expanded !== task.taskId">
        <RuntimeTaskPreview v-if="active && expanded === task.taskId" :task-id="task.taskId" :revision="task.revision" />
      </div>
      <details class="runtime-task-details">
        <StudioDisclosureSummary>任务详情</StudioDisclosureSummary>
        <time :datetime="new Date(task.createdAt).toISOString()">{{ taskDateFormatter.format(task.createdAt) }}</time>
        <p v-if="task.errorCode">错误编号 <code>{{ task.errorCode }}</code></p>
        <p v-if="canRetry(task) && !task.retryTaskId">重试沿用原图和参数。原记录与已保存结果会保留。</p>
        <div class="runtime-actions">
          <button v-if="task.kind === 'generation' && task.provider === 'webui' && task.recoveryState === 'unknown' && task.submissionIntentAt && !task.upstreamSettled" class="btn btn-ghost" :disabled="busy" @click="act(task, 'resolve-webui')">解除 WebUI 占用</button>
          <button v-if="task.retryOfTaskId" class="btn btn-ghost" :disabled="!!locating" :aria-busy="locating === task.retryOfTaskId" @click="openRelated(task.retryOfTaskId)">{{ locating === task.retryOfTaskId ? '正在定位…' : '查看原任务' }}</button>
          <button v-if="task.upstreamSettled && task.resultState === 'available' && task.deliveryState !== 'discarded' && discarding !== task.taskId" class="btn btn-ghost" :disabled="busy" @click="discarding = task.taskId">移出收件箱</button>
        </div>
        <div v-if="discarding === task.taskId" class="runtime-task-discard"><p>已入册作品会保留。未入册结果将从收件箱移除。</p><button class="btn btn-danger" :disabled="busy" @click="act(task, 'discard')">确认移出</button><button class="btn btn-ghost" @click="discarding = ''">保留结果</button></div>
      </details>
    </article>
    <p v-if="!visible.length && !pendingRetries.length" class="runtime-empty" role="status">
      <template v-if="historyLoading || refreshing">正在读取任务历史…</template>
      <template v-else-if="readFailed">可通过「更新状态」重新读取任务。</template>
      <template v-else>{{ emptyLabels[selected] }}</template>
    </p>
    </div>
    <nav ref="pager" class="runtime-actions" aria-label="任务分页">
      <button class="btn btn-ghost" type="button" :aria-disabled="historyLoading || !hasPrevious || undefined" :tabindex="hasPrevious ? undefined : -1" @click="previous">上一页</button>
      <span role="status">
        <template v-if="historyLoading && pageCount">正在读取任务历史…</template>
        <template v-else-if="!pageCount && (historyLoading || refreshing || readFailed)">任务数量待确认</template>
        <template v-else>第 {{ pageNumber }} 页 · 本页 {{ pageCount }} 条{{ locatedId ? ' · 已定位关联任务' : '' }}</template>
      </span>
      <button class="btn btn-ghost" type="button" :aria-disabled="historyLoading || !hasNext || undefined" :tabindex="hasNext ? undefined : -1" @click="next">下一页</button>
    </nav>
  </section>
</template>
<script lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, toRaw, watch, type Ref, useId } from 'vue'
import { ApiClientError } from '@/api/client'
import {
  getRuntimeTaskSummary, readRuntimeTaskPage, retryRuntimeMangaTask, refreshRuntimeTasks,
  getRuntimeTaskByKey, taskMessage, cancelRuntimeTask, cancelRuntimeTaskKey, actOnRuntimeTask,
  confirmWebuiTaskStopped, markRuntimeTask,
} from '@/api/runtimeTasks'
import { awaitsNativeResume, pendingRetries, runtimeTasks, summarizeTask, runtimeTaskError } from '@/stores/runtimeTaskState'
import { assertRuntimeTaskSession, getDesktopRuntime, onDesktopRuntime } from '@/platform/desktop/runtime'
import type { TaskPage, TaskSummary } from '../../../types/tasks'

const PAGE_SIZE = 30
interface TaskBrowseVisit {
  signal: AbortSignal
  current(): boolean
  reveal(task: TaskSummary): Promise<boolean>
}
function useRuntimeTaskBrowser(active: () => boolean) {
  const filter = ref<'all' | 'active' | 'attention' | 'inbox'>('all')
  const page = shallowRef<TaskPage | null>(null), cursors = ref<number[]>([]), activePage = ref(0)
  const loading = ref(false), error = ref('')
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
      if (!request.signal.aborted) error.value = reason instanceof Error ? reason.message : '任务历史读取失败，请重试'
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

const retryErrors: Record<string, string> = {
  TASK_ACTION_BUSY: '这条任务正在核对或准备重试，请稍后查询原操作。',
  TASK_RETRY_UNSAFE: '原任务尚未确认结束、已取消或状态有变化，请先重新核对。',
  TASK_RETRY_PROVIDER_CHANGED: '原生运行配置已改变，请恢复原配置，或回漫画化入口创建新任务。',
  TASK_RESUME_UNSAFE: '原图、外部线稿或冻结配方不能原样恢复，请核对素材和版本，或回漫画化入口新建任务。',
  TASK_INPUT_MISSING: '原图或外部线稿尚未完整持久化，不能一键重试；请回漫画化入口重新导入。',
  TASK_INPUT_INVALID: '已保存的原图或外部线稿无效，请核对工作区素材。',
  TASK_INPUT_CHANGED: '已保存的任务素材发生变化，已停止重试，请核对原图。',
  TASK_INPUT_FORBIDDEN: '无权读取原任务素材，请切回原私人工作区。',
  TASK_RETRY_PREPARE_TIMEOUT: '读取原任务素材超时，尚未接收重试；请核对工作区磁盘后再试。',
  TASK_PROVIDER_BUSY: '工作区还有未结束或待核对的任务，请先处理它，再重试。',
  ANIMA_QUEUE_FULL: '原生图像队列已满或正在交接显存，请稍后重试。',
  TASK_KEY_CONFLICT: '重试编号与已有记录不符，请更新任务状态后核对。',
  TASK_NOT_FOUND: '原任务或关联任务不存在，请确认当前私人工作区。',
  MANGA_LINE_MODEL_MISSING: '请在控制室的「辅助模型与 LoRA」准备 MangaLine ONNX 线稿和运行库。',
  MANGA_REWRITE_MODEL_MISSING: '请在控制室的「绘图与模型」准备 QWEN-Manga Turbo INT8 和原生核心。',
  MANGA_REWRITE_MODEL_UNSUPPORTED: '此配方使用旧版 BF16 模型，请改选 QWEN-Manga Turbo INT8 后重新提交。',
  NATIVE_ADAPTER_RUNTIME_MISSING: 'Qwen 独立环境尚未准备好，请在控制室核对配置。',
  NATIVE_MODEL_UNAVAILABLE: 'Qwen 本地模型目录缺失、不完整或尚未核验，请在主力机准备对应权重后重试。',
  NATIVE_RUNTIME_UNAVAILABLE: '原生 Python 或处理脚本不可用，请在控制室核对配置。',
  NATIVE_CONFIG_INVALID: '原生配置无效，请在控制室修正后重试。',
  STORAGE_UNAVAILABLE: '无法读取已保存素材，请检查私人工作区磁盘和访问权限。',
}

function retryMessage(error: unknown): string {
  if (error instanceof ApiClientError && error.kind === 'http' && error.code) return retryErrors[error.code]
    ?? `重试未完成（${error.code}），请核对原生环境及任务状态。`
  return error instanceof Error ? error.message : '重试尚未确认，请查询原操作。'
}

function useMangaTaskRetry(options: {
  operations: Ref<Map<string, string>>; feedback: Ref<string>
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
      if (visit.current()) feedback.value = '已找到这条记录对应的重试任务，沿用已保存的原图和参数。原记录及结果保留。'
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
const expanded = ref(''), feedback = ref(''), discarding = ref('')
const refreshing = ref(false), operations = ref(new Map<string, string>())
const taskFeedback = ref(new Map<string, string>())
const cancellingKeys = ref(new Set<string>())
const canCancelKey = (key: string) => !cancellingKeys.value.has(key)
const { selected, visible, locatedId, pageCount, multipleTasks, loading: historyLoading, error: historyError, pageNumber, hasPrevious, hasNext,
  refresh: refreshHistory, next, previous, beginReveal } = useRuntimeTaskBrowser(() => props.active)
const items = ref<HTMLElement | null>(null), pager = ref<HTMLElement | null>(null)
const readFailed = computed(() => Boolean(historyError.value || runtimeTaskError.value))
const emptyLabels = { all: '还没有已接收的任务。', active: '当前没有进行中的任务。', attention: '当前没有待处理的任务。', inbox: '暂时没有未入册结果。' }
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
const operationLabels: Record<string, string> = { cancel: '请求停止中', reconcile: '正在核对', resume: '正在恢复任务', continue: '正在继续剩余分镜', concat: '拼接中', discard: '正在移出收件箱', 'confirm-webui': '等待确认 WebUI 已停止', 'resolve-webui': '正在解除 WebUI 占用', retry: '正在准备重试' }
let openedRequest = 0
watch([() => props.active, runtimeTaskOpenRequest], ([active, request]) => {
  if (!active || request === openedRequest) return
  openedRequest = request
  // Entry actions reveal the newest tasks even if the inbox kept an older page.
  if (selected.value !== 'all') selected.value = 'all'
  else void refreshHistory()
}, {immediate:true})
const filters = [{ id: 'all', label: '全部任务' }, { id: 'active', label: '进行中' }, { id: 'attention', label: '待处理' }, { id: 'inbox', label: '结果收件箱' }] as const
const titles = { generation: 'WAI 绘图', anima: 'Anima 绘图', creative: 'Krea 2 绘图', qwen: 'Qwen 图像创作', keyframe: '关键帧编辑', moss: 'MOSS 图像创作', manga: '漫画化', lineart: '独立线稿', video: '视频创作', batch: '分镜短片' }
const workspaceLabels: Record<TaskSummary['kind'], string> = { generation: '去绘图', anima: '去绘图', creative: '去绘图', qwen: '打开 Qwen 工作台', keyframe: '打开项目工作台', moss: '打开 MOSS 工作台', manga: '前往我的作品', lineart: '前往我的作品', video: '打开视频工作台', batch: '打开分镜工作台' }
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
  const label = action && !(action === 'cancel' && task.upstreamSettled) ? operationLabels[action]
    : awaitsNativeResume(task) ? '等待继续' : task.recoveryState !== 'normal' ? '待核对' : stopping ? '等待停止确认' : stage.label
  const message = stopping && task.recoveryState === 'normal' ? '已收到停止请求，正在等待任务结束。' : live?.message.trim() || taskMessage(task)
  return { task, action, reference: referenceTask.value === task.taskId, stopping, busy: Boolean(action), label, message, progress: stage.progress }
}))
watch(runtimeResourceIdentity, () => { refreshLinearizer.invalidate(); refreshing.value = false; taskFeedback.value.clear(); expanded.value = ''; discarding.value = '' })
onScopeDispose(() => { refreshLinearizer.invalidate(); refreshing.value = false })
const TASK_REFRESH_TIMEOUT_MS = 12_000
const refreshLinearizer = createLinearizer()
const refreshQueue = createDeadlockFreeQueue()
const taskDateFormatter = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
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
    if (failed) token.commit(() => { feedback.value = failed.reason instanceof Error ? failed.reason.message : '部分任务状态暂时无法读取。' })
  } catch (error) {
    token.commit(() => { feedback.value = error instanceof Error ? error.message : '任务状态暂时无法读取。' })
  }
  finally { token.commit(() => { refreshing.value = false }) }
}
async function cancelKey(key: string) {
  if (!canCancelKey(key)) return
  // Cancel intent can be recorded while retry input restoration is still busy.
  cancellingKeys.value.add(key); feedback.value = ''
  try { await cancelRuntimeTaskKey(key); feedback.value = '取消意图已记录。' }
  catch { feedback.value = '取消尚未确认，请保持原操作并重试查询。' }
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
    if (action === 'resolve-webui' && !await confirmAction({ title: '确认 WebUI 已停止', message: '请先在 WebUI 中停止该任务，或完成 WebUI 服务重启。确认后将解除这条未知任务的占用，保留原任务和已保存结果；未取回的结果仍未确认。应用不会代你停止 WebUI。', confirmLabel: '我已停止或重启 WebUI', cancelLabel: '暂不解除' })) return
    if (action === 'resolve-webui') {
      assertRuntimeTaskSession(task)
      operations.value.set(task.taskId, action)
      await confirmWebuiTaskStopped(task.taskId, task.revision)
      if (current()) feedback.value = '已按你的确认解除占用，可以发起新任务。'
    } else if (action === 'cancel') await cancelRuntimeTask(task.taskId)
    else if (action === 'discard') {
      await markRuntimeTask(task.taskId, 'discarded')
      if (current() && expanded.value === task.taskId) expanded.value = ''
      if (current() && discarding.value === task.taskId) discarding.value = ''
    }
    else await actOnRuntimeTask(task.taskId, action)
  }
  catch (error) {
    if (current()) taskFeedback.value.set(task.taskId, action === 'cancel' ? '停止尚未确认。可更新状态或再次请求停止。'
      : error instanceof Error ? error.message : '操作尚未完成，请重新核对。')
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
