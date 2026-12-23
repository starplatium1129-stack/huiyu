import { ApiClientError } from '../client'
import { tApiTasks } from '../../i18n/apiTasks'
import { consumeTaskListEvents, ListEventsUnsupported, type TaskProgressHint } from './taskListEvents'
import { readTaskStatus } from '../taskStatusRead'
import { desktopRuntimeIdentity, onDesktopRuntime, hasRuntimeTasks, hasRuntimeTaskSession, assertRuntimeTaskSession } from '../../platform/desktop/runtime.ts'
import type { TaskSummary, TaskListScope, TaskPage } from '../../../types/tasks'
import { runtimeTasksEnabled, runtimeTaskError, runtimeTaskPollingActive, pendingTaskRequests, mergeTaskProgress, mergeTasks, clearRuntimeTasks, resetRuntimeTaskWorkspace, summarizeTask } from '../../stores/runtimeTaskState'
import { ref, watch } from 'vue'
import { observeWindowVisibility } from '../../platform/windowVisibility'
import { epoch, assertTaskEpoch, request } from './transport'

// A desktop room can submit tasks before the legacy artwork store migrates.
// Reading that inbox does not transfer ownership of the direct workbench.
export const runtimeTaskSessionReady = ref(false)
let activeWorkspace = '', activeRead = 0, liveVersions = false
let readOwner = '', readRevision = 0
class InvalidTaskPage extends Error {}
export async function refreshRuntimeTasks(signal?: AbortSignal, snapshot = false): Promise<void> {
  if (!hasRuntimeTaskSession()) return
  const read = ++activeRead, expected = epoch(), owner = desktopRuntimeIdentity()
  const current = () => read === activeRead && owner === desktopRuntimeIdentity() && hasRuntimeTaskSession()
  try {
    let replace = snapshot || owner !== readOwner
    for (;;) {
      const after = replace ? 0 : readRevision
      const items: TaskSummary[] = []
      let before: number | undefined, through: number | undefined
      try {
        do {
          const page = await requestTaskPage(replace ? 'overview' : 'all', { after, before, through, limit: 100, signal, priority: 'low', live: liveVersions })
          if (!current()) return
          items.push(...page.items)
          through = page.throughRevision
          before = page.nextCursor ?? undefined
        } while (before !== undefined)
      } catch (error) {
        signal?.throwIfAborted()
        if (!current()) return
        if (!replace && (error instanceof InvalidTaskPage || error instanceof ApiClientError && error.status === 400)) {
          // Never publish a partial page or rewind the last good cursor on a failed snapshot.
          replace = true
          continue
        }
        throw error
      }
      signal?.throwIfAborted()
      if (!current()) return
      mergeTasks(items, expected, replace, owner === readOwner ? through : undefined)
      readOwner = owner; readRevision = through
      runtimeTaskError.value = ''
      break
    }
  } catch (error) {
    if (current() && !signal?.aborted) runtimeTaskError.value = error instanceof Error ? error.message : tApiTasks('listReadFailed')
    throw error
  }
}
interface TaskPageOptions { live?: boolean; after?: number; before?: number; through?: number; limit?: number; signal?: AbortSignal; priority?: 'high' | 'low' | 'auto' }
async function requestTaskPage(scope: TaskListScope, options: TaskPageOptions): Promise<TaskPage> {
  const params = new URLSearchParams({ scope, summary: 'true', limit: String(options.limit ?? 30) })
  if (options.live) params.set('live', 'versions')
  if (options.before !== undefined) params.set('before', String(options.before))
  if (options.after !== undefined) params.set('afterRevision', String(options.after))
  if (options.through !== undefined) params.set('throughRevision', String(options.through))
  const expected = epoch(), owner = desktopRuntimeIdentity()
  const page = await readTaskStatus(() => request<TaskPage>('?' + params, 'GET', undefined, options.signal, undefined, options.priority), options.signal, () => assertTaskEpoch(expected))
  assertTaskEpoch(expected)
  if (owner !== desktopRuntimeIdentity() || !hasRuntimeTaskSession()) throw new Error(tApiTasks('listWorkspaceChanged'))
  if (!page || !Array.isArray(page.items) || !Number.isSafeInteger(page.throughRevision) || page.throughRevision < (options.after ?? 0)
    || (options.through !== undefined && page.throughRevision !== options.through)
    || (page.nextCursor !== null && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= (options.after ?? 0) || (options.before !== undefined && page.nextCursor >= options.before)))) throw new InvalidTaskPage(tApiTasks('listPageInvalid'))
  for (const task of page.items) assertRuntimeTaskSession(task)
  return page
}
/** A bounded history page is separate from the active-task subscription and its delta cursor. */
export async function readRuntimeTaskPage(scope: TaskListScope, options: TaskPageOptions = {}): Promise<TaskPage> {
  const page = await requestTaskPage(scope, options)
  const expected = epoch()
  if (page.items.some(task => task?.runtimeEpoch !== expected)) throw new Error(tApiTasks('listRuntimeChanged'))
  return { ...page, items: page.items.map(summarizeTask) }
}
/** One feed per window. Other windows receive hints only from the same
 * authenticated workspace/runtime/principal. No tokens or rows are broadcast. */
let shared: { users: number; stop: () => void } | undefined
export function startRuntimeTaskPolling(): () => void {
  const own = shared ??= { users: 0, stop: subscribe() }
  own.users++
  let released = false
  return () => {
    if (!released && --own.users === 0) { own.stop(); shared = undefined }
    released = true
  }
}
function subscribe() {
  let timer: number | undefined, retry: number | undefined, readRetry: number | undefined, interval = 0, failures = 0, readFailures = 0
  let visible = !document.hidden, disposed = false, healthy = false
  let stream: AbortController | undefined, pending: AbortController | undefined
  let again = false, full = false, owner = '', token = ''
  const buffered = new Map<string, TaskProgressHint>()
  const working = () => !!(runtimeTaskPollingActive.value || pendingTaskRequests.value.length)
  const eligible = () => !disposed && (visible || working()) && hasRuntimeTaskSession()
  function stopReading() {
    window.clearInterval(timer); window.clearTimeout(retry); window.clearTimeout(readRetry)
    timer = retry = readRetry = undefined; readFailures = 0
    stream?.abort(); stream = undefined
    pending?.abort(); pending = undefined
    healthy = again = full = false; buffered.clear()
  }
  async function refresh(snapshot = false) {
    if (!eligible()) return
    full ||= snapshot
    if (pending) { again = true; return }
    const current = new AbortController()
    pending = current
    try {
      do {
        const replace = full
        again = full = false
        try { await refreshRuntimeTasks(current.signal, replace) }
        catch (error) { full ||= replace; throw error }
        window.clearTimeout(readRetry); readRetry = undefined; readFailures = 0
        if (pending !== current || !eligible()) return
        mergeTaskProgress([...buffered.values()], epoch()); buffered.clear()
      } while (again)
    } catch {
      if (pending === current && eligible() && healthy && readRetry === undefined) {
        // A lost page must not wait for the next write (or the one-minute audit).
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(readFailures++, 5))
        readRetry = window.setTimeout(() => { readRetry = undefined; void refresh() }, delay)
      }
    }
    finally {
      if (pending === current) {
        pending = undefined; buffered.clear()
        if (!eligible()) stopReading()
      }
    }
  }
  function tick() {
    // A healthy stream needs only an occasional independent membership audit.
    void refresh(healthy || liveVersions && working())
  }
  function cadence() {
    const next = healthy ? 60_000 : !visible ? 8000 : working() ? 2500 : 20000
    if (timer === undefined || next !== interval) {
      window.clearInterval(timer); interval = next; timer = window.setInterval(tick, next)
    }
  }
  function connect() {
    if (stream || retry !== undefined || !eligible()) return
    const current = new AbortController(); stream = current
    let unsupported = false
    void consumeTaskListEvents(current.signal, frame => {
      if (stream !== current || !eligible()) return
      if (frame.kind === 'ready') { healthy = liveVersions = true; cadence() }
      if (frame.kind === 'heartbeat') failures = 0
      if (frame.reset || frame.kind === 'ready' || frame.revision > readRevision) {
        // While disconnected transient updates have no history. Only an active
        // window with outstanding work needs a fresh overview for those rows.
        void refresh(frame.reset || (frame.kind === 'ready' && working()))
      }
      if (frame.progress.length) {
        mergeTaskProgress(frame.progress, epoch())
        if (pending) {
          for (const hint of frame.progress) buffered.set(hint.taskId, hint)
          if (buffered.size > 64) { buffered.clear(); full = again = true }
        }
      }
    }).catch(error => { unsupported = error instanceof ListEventsUnsupported }).finally(() => {
      if (stream !== current) return
      stream = undefined; healthy = false
      if (!eligible()) { stopReading(); return }
      if (unsupported) liveVersions = false
      cadence(); void refresh()
      const delay = unsupported ? 300_000 : Math.min(60_000, 1000 * 2 ** Math.min(failures++, 6))
      retry = window.setTimeout(() => { retry = undefined; connect() }, delay)
    })
  }
  function reconcile(immediate = false) {
    if (!eligible()) { stopReading(); return }
    cadence(); connect()
    // The first read waits for subscription (or a bounded handshake failure).
    if (immediate && (healthy || retry !== undefined)) void refresh()
  }
  const unsubscribe = onDesktopRuntime(state => {
    runtimeTasksEnabled.value = hasRuntimeTasks()
    runtimeTaskSessionReady.value = hasRuntimeTaskSession()
    const session = state.bootstrap?.runtime?.workspace, next = desktopRuntimeIdentity()
    const workspace = session ? JSON.stringify([state.bootstrap?.sourceProfileId, session.workspaceId, session.principalId]) : ''
    if (workspace && activeWorkspace && workspace !== activeWorkspace) {
      resetRuntimeTaskWorkspace(); readOwner = ''; readRevision = 0
    }
    if (workspace) activeWorkspace = workspace
    if (owner !== next || !runtimeTaskSessionReady.value || token !== (session?.token ?? '')) {
      activeRead++; stopReading(); failures = 0
      if (owner !== next) { liveVersions = false; readOwner = ''; readRevision = 0; clearRuntimeTasks() }
      owner = next; token = session?.token ?? ''
    }
    reconcile()
  })
  const stopVisibility = observeWindowVisibility(value => { visible = value; reconcile(value) })
  const stopActivity = watch(working, () => reconcile())
  const stopSubmissions = watch(() => pendingTaskRequests.value.length, (count, previous) => {
    if (count > previous) reconcile(true)
  })
  const onFocus = () => { if (visible) reconcile(true) }
  window.addEventListener('focus', onFocus)
  return () => {
    disposed = true
    unsubscribe(); stopVisibility(); stopActivity(); stopSubmissions()
    window.removeEventListener('focus', onFocus)
    stopReading()
  }
}
