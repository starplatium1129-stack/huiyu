import { computed, nextTick, onScopeDispose, ref, shallowRef, toRaw, watch, type Ref } from 'vue'
import { ApiClientError } from '@/api/client'
import { getRuntimeTaskSummary, readRuntimeTaskPage, retryRuntimeMangaTask } from '@/api/runtimeTasks'
import { pendingTaskRequests, runtimeTasks } from '@/stores/runtimeTaskState'
import { getDesktopRuntime, onDesktopRuntime } from '@/platform/desktop/runtime'
import { summarizeTask } from '@/utils/runtimeTaskSummary'
import type { TaskPage, TaskSummary } from '../../../types/tasks'

const PAGE_SIZE = 30
export interface TaskBrowseVisit {
  signal: AbortSignal
  current(): boolean
  reveal(task: TaskSummary): Promise<boolean>
}
export function useRuntimeTaskBrowser(active: () => boolean) {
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
  const live = computed(() => new Map(runtimeTasks.value.map(task => [task.taskId, task])))
  const matches = (task: TaskSummary) => selected.value === 'all' || (selected.value === 'active' ? !task.upstreamSettled
    : selected.value === 'inbox' ? task.resultRefs.length && !['saved', 'discarded'].includes(task.deliveryState)
      : task.recoveryState !== 'normal' || task.status === 'failed')
  const activeItems = computed(() => runtimeTasks.value.filter(task => !task.upstreamSettled))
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
    if (!snapshot || cursors.value.length || selected.value === 'active') return ''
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
  return { selected, visible, locatedId, pageCount, loading, error, pageNumber, hasPrevious, hasNext, refresh, next, previous, beginReveal }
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
  MANGA_LINE_MODEL_MISSING: '缺少完整的线稿本地权重，请在主力机准备 manga-line-extraction/erika.pth 后重试。',
  MANGA_RUNTIME_MISSING: '漫画独立环境或随包文件不完整，请在控制室核对原生环境。',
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

export function useMangaTaskRetry(options: {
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
  const pendingRetry = (task: TaskSummary) => pendingTaskRequests.value.some(request => request.key === `manga-retry:${task.taskId}`)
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
