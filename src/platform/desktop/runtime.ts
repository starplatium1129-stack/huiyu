import { configureApiTransport, configureCatalogSliceReader, type FetchImplementation } from '../../api/client.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'
import {
  dropShmPreviewToken,
  isLiveShmPreviewToken,
  isWebViewShmSupported,
  readDesktopCatalogSlice,
  readDesktopPreviewFrame,
  releaseShmChannel,
} from './webviewShmLazy.ts'
import { configureSamplerPreviewShmPort, type SamplerPreviewShmPort } from '../../utils/samplerPreview.ts'

const desktopPreviewShmPort: SamplerPreviewShmPort = {
  isSupported: () => getDesktopRuntime().bootstrap?.windowRole === 'atelier' && isWebViewShmSupported(),
  readFrame: readDesktopPreviewFrame,
  isLiveToken: isLiveShmPreviewToken,
  dropToken: dropShmPreviewToken,
  releaseChannel: () => releaseShmChannel('preview'),
}
import { setRuntimeOrigin, setRuntimeFetch, resolveRuntimeUrl } from '../runtimeUrl.ts'
import { reloadPendingDataDisplay } from '../../i18n/dataDisplay.ts'
import { readDesktopBootstrap } from './bootstrap.ts'
import { hostApi, waitForStartupListeners } from './hostApi.ts'
import { observeWindowVisibility } from '../windowVisibility'
import { COMPANION_TASK_DRAFT_PREFIX } from '../../utils/storageKeys.ts'
import type { TaskSummary } from '../../../types/tasks'

import { state, clearRuntimeListeners, publish, desktopRuntimeIdentity, getDesktopRuntime, onDesktopRuntime } from './connection.ts'
export { desktopRuntimeIdentity, getDesktopRuntime, onDesktopRuntime, type DesktopConnectionState } from './connection.ts'
let refreshPending: Promise<void> | null = null
let refreshSequence = 0
let epochController = new AbortController()
let runtimeSetup: { stop: () => void; ready: Promise<void> } | undefined
export function getDesktopWindowRole() {
  const label = state.bootstrap?.windowRole ?? hostApi()?.window.getCurrentWindow().label
  if (label === 'atelier' || label === 'companion' || label === 'companion-chat') return label
}
export const desktopRuntimeFetch: FetchImplementation = async (input, init = {}) => {
  const bootstrap = state.bootstrap
  if (!bootstrap?.runtime || state.connection !== 'ready') throw new Error(tPlatformCore('runtimeNotConnected'))
  const rawUrl = input instanceof Request ? input.url : String(input)
  const url = resolveRuntimeUrl(rawUrl)
  if (!url) throw new Error(tPlatformCore('runtimeUrlUnverified'))
  const headers = new Headers(init.headers)
  const { pathname, origin } = new URL(url)
  const privateRequest = pathname.startsWith('/api/workspace/') || pathname === '/api/tasks/v1' || pathname.startsWith('/api/tasks/v1/')
  if (privateRequest) {
    const session = bootstrap.runtime.workspace
    if (!session || session.expiresAt <= Date.now()) { void refreshDesktopRuntime(); throw new Error(tPlatformCore('workspaceSessionExpired')) }
    headers.set('x-aics-workspace-session', session.token)
  }
  const signal = AbortSignal.any([epochController.signal, ...(init.signal ? [init.signal] : [])])
  // Same-origin GET/HEAD omit Origin. The private session authority also needs
  // browser provenance; send only the origin while retaining the document's
  // no-referrer policy for unrelated requests and never emitting a private URL.
  const referrerPolicy = privateRequest && origin === window.location.origin ? 'origin' : init.referrerPolicy
  let response: Response
  try { response = await fetch(url, { ...init, headers, signal, referrerPolicy }) }
  catch (error) {
    if (!signal.aborted) void refreshDesktopRuntime()
    throw error
  }
  if (response.status === 401) void refreshDesktopRuntime()
  return response
}

export function refreshDesktopRuntime(force = false): Promise<void> {
  if (refreshPending && !force) return refreshPending
  const sequence = ++refreshSequence
  refreshPending = (async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const bootstrap = await Promise.race([readDesktopBootstrap(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(tPlatformCore('desktopHandshakeTimeout'))), 4000)
      })])
      if (sequence !== refreshSequence) return refreshPending ?? undefined
      const next = { connection: bootstrap.connection, bootstrap }
      const changed = state.connection !== next.connection || desktopRuntimeIdentity() !== desktopRuntimeIdentity(bootstrap)
      setRuntimeOrigin(bootstrap.runtime?.origin ?? null, true, bootstrap.runtime?.runtimeEpoch)
      if (changed) { epochController.abort(); epochController = new AbortController(); configureApiTransport(desktopRuntimeFetch) }
      configureCatalogSliceReader(next.connection === 'ready' ? readDesktopCatalogSlice : null)
      configureSamplerPreviewShmPort(next.connection === 'ready' ? desktopPreviewShmPort : null)
      publish(next)
      if (next.connection === 'ready') reloadPendingDataDisplay()
    } catch {
      if (sequence !== refreshSequence) return refreshPending ?? undefined
      setRuntimeOrigin(null, true)
      epochController.abort(); epochController = new AbortController()
      configureApiTransport(desktopRuntimeFetch)
      configureCatalogSliceReader(null)
      configureSamplerPreviewShmPort(null)
      publish({ connection: 'unavailable', bootstrap: state.bootstrap })
    } finally { if (timer) clearTimeout(timer); if (sequence === refreshSequence) refreshPending = null }
  })()
  return refreshPending
}

/** Establish the fail-closed transport before the first request can start. */
export function initializeDesktopRuntime() {
  if (runtimeSetup) return runtimeSetup
  epochController = new AbortController()
  setRuntimeFetch(desktopRuntimeFetch)
  setRuntimeOrigin(null, true)
  configureApiTransport(desktopRuntimeFetch)
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let visible = !document.hidden
  function scheduleRenewal() {
    clearTimeout(timer)
    if (disposed || !visible) return
    const session = state.bootstrap?.runtime?.workspace
    if (state.connection === 'ready' && !session) return
    const delay = state.connection === 'ready' && session ? session.expiresAt - Date.now() - 30_000 : 10_000
    // A visible disconnected window gets a fallback retry. A connected one
    // sleeps until renewal instead of waking every ten seconds.
    timer = setTimeout(() => { void refreshDesktopRuntime() }, Math.max(10_000, delay))
  }
  const stopRenewal = onDesktopRuntime(scheduleRenewal)
  const stopVisibility = observeWindowVisibility(value => {
    const resumed = !visible && value
    visible = value
    scheduleRenewal()
    const expiresAt = state.bootstrap?.runtime?.workspace?.expiresAt
    if (resumed && (state.connection !== 'ready' || expiresAt !== undefined && expiresAt <= Date.now() + 30_000)) {
      void refreshDesktopRuntime()
    }
  })
  const unlisten: (() => void)[] = []
  const events = hostApi()?.event
  // Subscribe before taking the first snapshot. A later ready event supersedes
  // a stale in-flight snapshot instead of waiting for the periodic renewal.
  const ready = (async () => {
    let delayed: Promise<unknown> | undefined
    if (events) {
      const add = async (name: string, listener: () => void) => {
        try {
          const remove = await events.listen(name, listener)
          if (disposed) remove()
          else unlisten.push(remove)
        } catch (error) { console.warn('网关就绪通知暂不可用', error) }
      }
      const subscriptions = Promise.all([
        add('aics:gateway-ready', () => { if (!disposed) void refreshDesktopRuntime(true) }),
        add('aics:gateway-unavailable', () => {
          if (disposed) return
          refreshSequence++
          refreshPending = null
          setRuntimeOrigin(null, true)
          epochController.abort()
          epochController = new AbortController()
          configureApiTransport(desktopRuntimeFetch)
          configureCatalogSliceReader(null)
          configureSamplerPreviewShmPort(null)
          void releaseShmChannel()
          publish({ connection: 'unavailable', bootstrap: state.bootstrap })
        }),
      ])
      if (!await waitForStartupListeners(subscriptions)) delayed = subscriptions
    }
    if (disposed) return
    const handshake = refreshDesktopRuntime()
    if (delayed) {
      // A change could have fallen in the subscription gap. A newer event,
      // handshake or disposal already supersedes this startup snapshot.
      const sequence = refreshSequence
      void delayed.then(() => {
        if (!disposed && sequence === refreshSequence) void refreshDesktopRuntime(true)
      })
    }
    await handshake
  })()
  const stop = () => {
    if (disposed) return
    disposed = true; runtimeSetup = undefined
    // A pending host handshake belongs to this lifetime, not a later initialization.
    refreshSequence++; refreshPending = null
    clearTimeout(timer); stopVisibility(); stopRenewal()
    unlisten.splice(0).forEach(remove => remove()); epochController.abort(); clearRuntimeListeners()
    configureCatalogSliceReader(null)
    configureSamplerPreviewShmPort(null)
    void releaseShmChannel()
  }
  runtimeSetup = { stop, ready }
  return runtimeSetup
}

/** Confirmed ownership survives a temporary disconnect; transport admission is separate. */
let confirmed = false
export function hasRuntimeTasks(): boolean {
  const state = getDesktopRuntime()
  if (state.connection === 'ready') confirmed = Boolean(state.bootstrap?.runtime?.workspace?.domains.includes('artwork'))
  return confirmed
}
export function hasRuntimeTaskSession(): boolean {
  const state = getDesktopRuntime()
  return state.connection === 'ready' && Boolean(state.bootstrap?.runtime?.workspace)
}
export function runtimeTaskDraftSlot(slot: string): string {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!workspace || !hasRuntimeTaskSession()) throw new Error(tPlatformCore('queueNotConnected'))
  return workspace.domains.includes('artwork') ? slot : `${COMPANION_TASK_DRAFT_PREFIX}${workspace.workspaceId}:${slot}`
}
export const isRuntimeTaskId = (id: string) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id)
/** Commands derived from a read must still belong to that same task session. */
export function assertRuntimeTaskSession(task: TaskSummary): void {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!workspace || task.runtimeEpoch !== workspace.runtimeEpoch || task.workspaceId !== workspace.workspaceId
    || task.principalId !== workspace.principalId) throw new Error(tPlatformCore('taskWorkspaceChanged'))
}
