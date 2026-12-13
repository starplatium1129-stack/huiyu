import { readTaskStatus } from '../taskStatusRead'
import { getDesktopRuntime, onDesktopRuntime, hasRuntimeTasks, hasRuntimeTaskSession, assertRuntimeTaskSession } from '../../platform/desktop/runtime.ts'
import type { TaskSummary, TaskListScope, TaskPage } from '../../../types/tasks'
import { runtimeTasksEnabled, runtimeTaskError, runtimeTaskPollingActive, pendingTaskRequests, mergeTasks, clearRuntimeTasks, resetRuntimeTaskWorkspace, summarizeTask } from '../../stores/runtimeTaskState'
import { ref, watch } from 'vue'
import { observeWindowVisibility } from '../../platform/windowVisibility'
import { epoch, assertTaskEpoch, request } from './transport'

// A desktop room can submit tasks before the legacy artwork store migrates.
// Reading that inbox does not transfer ownership of the direct workbench.
export const runtimeTaskSessionReady = ref(false)
let activeEpoch = '', activeWorkspace = '', activeRead = 0
let readEpoch = '', readRevision = 0
export async function refreshRuntimeTasks(signal?: AbortSignal): Promise<void> {
  if (!hasRuntimeTaskSession()) return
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
  for (const task of page.items) assertRuntimeTaskSession(task)
  return page
}
/** A bounded history page is separate from the active-task subscription and its delta cursor. */
export async function readRuntimeTaskPage(scope: TaskListScope, options: TaskPageOptions = {}): Promise<TaskPage> {
  const page = await requestTaskPage(scope, options)
  const expected = epoch()
  if (page.items.some(task => task?.runtimeEpoch !== expected)) throw new Error('运行时已更换，请重新读取任务')
  return { ...page, items: page.items.map(summarizeTask) }
}
/** One application subscription; page controllers own only their cancellable reads. */
export function startRuntimeTaskPolling(): () => void {
  let timer: number | undefined
  let interval = 0
  let visible = !document.hidden
  let pending: AbortController | undefined
  const working = () => !!(runtimeTaskPollingActive.value || pendingTaskRequests.value.length)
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
    if ((!visible && !working()) || !runtimeTaskSessionReady.value || getDesktopRuntime().connection !== 'ready') {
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
    runtimeTaskSessionReady.value = hasRuntimeTaskSession()
    const next = epoch()
    const session = state.bootstrap?.runtime?.workspace
    const workspace = session ? JSON.stringify([session.workspaceId, session.principalId]) : ''
    const changedWorkspace = Boolean(workspace && activeWorkspace && workspace !== activeWorkspace)
    if (changedWorkspace) { resetRuntimeTaskWorkspace(); readEpoch = ''; readRevision = 0 }
    if (workspace) activeWorkspace = workspace
    const changed = activeEpoch !== next || changedWorkspace
    if (changed) {
      activeEpoch = next
      activeRead++
      stopReading()
      if (!runtimeTaskSessionReady.value) clearRuntimeTasks()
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
