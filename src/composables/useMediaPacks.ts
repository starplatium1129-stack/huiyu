import { computed, ref } from 'vue'
import { ApiClientError } from '@/api/client'
import { mediaPacksApi, type MediaPackId, type MediaPackItem, type MediaPacksStatus, type MediaPacksTask } from '@/api/resourceApi'
import { setDownloadedPortraitIdentity } from '@/platform/mediaPackPortraits'
import { hostApi, isLocalStudioHost } from '@/platform/desktop/hostApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { tComposablesRoot } from '@/i18n/composablesRoot'

type MediaPackPreset = 'full' | 'lite' | 'missing'

const status = ref<MediaPacksStatus | null>(null)
const statusOwner = ref<string | null>(null)
const loading = ref(false)
const submitting = ref(false)
const error = ref('')
const onboardingVisible = ref(false)
let pollTimer: ReturnType<typeof setTimeout> | undefined
let activeRequest: {
  controller: AbortController
  owner: string
  result: Promise<MediaPacksStatus | null>
} | null = null
let statusRevision = 0
let consumers = 0
let checkedOwner: string | null = null
interface InstallRequest {
  owner: string
  packs: MediaPackId[]
  previousId?: string
  id?: string
  rejection?: string
}
let installRequest: InstallRequest | null = null
let pauseIssue: { owner: string; id: string; message: string } | null = null

export function formatPackBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function formatPackSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return ''
  return `${formatPackBytes(bps)}/s`
}

function stopPolling() {
  clearTimeout(pollTimer)
  pollTimer = undefined
}

function canPoll() {
  return consumers > 0 && typeof document !== 'undefined' && !document.hidden && isLocalStudioHost()
    && !submitting.value && !activeRequest && status.value?.busy === true
}

function schedulePoll() {
  stopPolling()
  if (!canPoll()) return
  pollTimer = setTimeout(() => {
    pollTimer = undefined
    if (canPoll()) void refreshMediaPacks(false)
  }, 700)
}

function onVisibilityChange() {
  if (document.hidden) stopPolling()
  else if (consumers > 0) void refreshMediaPacks(false)
}

function rejectedByService(cause: unknown): cause is ApiClientError {
  return cause instanceof ApiClientError && cause.kind === 'http' && cause.status >= 400 && cause.status < 500 && cause.status !== 408
}

function beginMutation() {
  submitting.value = true
  statusRevision++
  activeRequest?.controller.abort()
  activeRequest = null
  loading.value = false
  stopPolling()
}

function endMutation() {
  submitting.value = false
  schedulePoll()
}

async function refreshMediaPacks(refreshRemote = false): Promise<MediaPacksStatus | null> {
  if (!isLocalStudioHost() || submitting.value) return null
  return readMediaPacksStatus(refreshRemote)
}

function readMediaPacksStatus(refreshRemote: boolean): Promise<MediaPacksStatus | null> {
  const owner = runtimeResourceIdentity()
  if (!refreshRemote && activeRequest?.owner === owner) return activeRequest.result
  stopPolling()
  activeRequest?.controller.abort()
  const controller = new AbortController()
  const result = loadMediaPacksStatus(refreshRemote, owner, controller)
  activeRequest = { controller, owner, result }
  return result
}

// The runtime keeps its last completed task even after uninstall. Only the
// current inventory can confirm the files are still there, including when a
// bundled fallback or an external directory is also available.
function completedPackNames(snapshot: MediaPacksStatus): string {
  const { task, packs } = snapshot
  if (task?.state !== 'completed' || !task.id || !Array.isArray(task.queue) || !Array.isArray(task.completedPacks)) return ''
  const names: string[] = []
  for (const id of task.queue) {
    const item = packs.find(pack => pack.id === id)
    if (!item?.installed || !item.canUninstall || !task.completedPacks.includes(id)) return ''
    names.push(item.label)
  }
  return names.join('、')
}

function matchesInstall(request: InstallRequest, task: MediaPacksTask | null): task is MediaPacksTask {
  return !!task?.id && task.id !== request.previousId && (!request.id || task.id === request.id)
    && Array.isArray(task.queue) && task.queue.length === request.packs.length
    && request.packs.every((id, index) => task.queue[index] === id)
}

// Bind the first matching read after a lost receipt, then require that exact
// task until it settles. A different window may have started its own queue.
function reconcileInstall(owner: string, next: MediaPacksStatus) {
  const request = installRequest
  if (!request) return ''
  if (owner !== request.owner || !next.busy) installRequest = null
  if (owner !== request.owner) return ''
  if (request.rejection) return request.rejection
  if (!matchesInstall(request, next.task) || (next.task.state === 'completed' && !completedPackNames(next))) {
    if (!next.busy) statusOwner.value = null
    return tComposablesRoot('mpDownloadUnconfirmed')
  }
  request.id = next.task.id
  return ''
}

async function loadMediaPacksStatus(refreshRemote: boolean, owner: string, controller: AbortController) {
  const revision = ++statusRevision
  const isCurrent = () => revision === statusRevision && !controller.signal.aborted
  loading.value = true
  try {
    const next = await mediaPacksApi.status(refreshRemote, controller.signal)
    if (!isCurrent() || owner !== runtimeResourceIdentity()) return null
    const portraits = next.packs.find(pack => pack.id === 'portraits' && pack.canUninstall)
    const completed = next.task?.state === 'completed' && next.task.completedPacks.includes('portraits')
    setDownloadedPortraitIdentity(portraits ? `${portraits.installedVersion}:${completed ? next.task?.id : ''}` : '')
    status.value = next
    statusOwner.value = owner
    if (pauseIssue && (pauseIssue.owner !== owner || next.task?.id !== pauseIssue.id || next.task.state !== 'running')) {
      pauseIssue = null
    }
    const installIssue = reconcileInstall(owner, next)
    error.value = pauseIssue?.message ?? installIssue
    return next
  } catch (err) {
    if (isCurrent() && owner === runtimeResourceIdentity() && !(err instanceof DOMException && err.name === 'AbortError')) {
      statusOwner.value = null
      error.value = err instanceof Error ? err.message : tComposablesRoot('mpReadStatusFailed')
    }
    return null
  } finally {
    if (isCurrent()) {
      activeRequest = null
      loading.value = false
      schedulePoll()
    }
  }
}

function enteredStudio() {
  // Local admission only: an old profile with no explicit queue never fetches an external resource.
  if (hostApi()?.window.getCurrentWindow().label !== 'atelier') return
  void import('@/api/firstRunApi').then(({ commandFirstRun }) => commandFirstRun({ action: 'enter' })).catch(() => {})
}

export async function checkMediaPacksOnboarding(): Promise<void> {
  const owner = runtimeResourceIdentity()
  if (checkedOwner === owner || !isLocalStudioHost()) return
  const current = await refreshMediaPacks(false)
  if (!current || owner !== runtimeResourceIdentity()) return
  checkedOwner = owner
  let prompt = current.onboarding.shouldPrompt
  if (!prompt && !current.onboarding.dismissed && hostApi()?.window.getCurrentWindow().label === 'atelier') {
    // Offline/full installers can supply both galleries without supplying either engine.
    // Check only the local inventory; old gateways and previously dismissed profiles keep their behavior.
    try {
      const { firstRunPlan } = await import('@/api/firstRunApi')
      prompt = !(await firstRunPlan()).ready
    } catch { /* older runtime: use the original onboarding decision */ }
    if (owner !== runtimeResourceIdentity()) return
  }
  if (prompt) onboardingVisible.value = true
  else enteredStudio()
}

export const onboardingVisibleState = onboardingVisible

function openMediaPacksOnboarding(): void {
  onboardingVisible.value = true
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('huiyu:media-packs-onboarding'))
  void refreshMediaPacks(false)
}

function closeMediaPacksOnboarding(): void {
  onboardingVisible.value = false
  enteredStudio()
}

export function useMediaPacks() {
  const isLocal = isLocalStudioHost()
  const busy = computed(() => submitting.value || status.value?.busy === true)
  const portraitsPack = computed(() => status.value?.packs.find(p => p.id === 'portraits') ?? null)
  const showcasePack = computed(() => status.value?.packs.find(p => p.id === 'showcase') ?? null)
  const task = computed(() => status.value?.task ?? null)

  const completedDownload = computed(() => status.value && statusOwner.value === runtimeResourceIdentity()
    && !loading.value && !submitting.value && !error.value ? completedPackNames(status.value) : '')
  const canInstall = computed(() => !busy.value && !loading.value && statusOwner.value === runtimeResourceIdentity())

  const pauseAction = computed(() => {
    if (task.value?.state === 'cancelling') return { disabled: true, label: tComposablesRoot('mpPausing'), phase: 'pausing' as const }
    if (submitting.value) return { disabled: true, label: tComposablesRoot('mpRequestingPause'), phase: 'requestingPause' as const }
    if (statusOwner.value !== runtimeResourceIdentity() || !task.value?.id || task.value.state !== 'running') {
      return { disabled: true, label: tComposablesRoot('mpConfirmingTask'), phase: 'checkingTask' as const }
    }
    return { disabled: false, label: tComposablesRoot('mpPauseDownload'), phase: 'pause' as const }
  })

  function retain({ onboarding = false } = {}) {
    if (!isLocal) return
    consumers++
    if (typeof document === 'undefined') return
    if (consumers === 1) document.addEventListener('visibilitychange', onVisibilityChange)
    // The modal already requested status before mounting and stays mounted after closing.
    // A later visit to the library still needs its own current inventory.
    if (!onboarding && !document.hidden) void refreshMediaPacks(false)
    else if (consumers === 1) schedulePoll()
  }

  function release() {
    if (!isLocal) return
    consumers = Math.max(0, consumers - 1)
    if (consumers === 0) {
      stopPolling()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }

  async function startInstall(packs: MediaPackId[]) {
    if (!isLocal || !canInstall.value || !packs.length) return false
    const owner = runtimeResourceIdentity()
    const request: InstallRequest = { owner, packs, previousId: task.value?.id }
    installRequest = request
    beginMutation()
    error.value = ''
    try {
      const result = await mediaPacksApi.install(packs)
      if (owner !== runtimeResourceIdentity()) return false
      if (!result.ok || !matchesInstall(request, result.task)) throw new Error(tComposablesRoot('mpNoMatchingTask'))
      request.id = result.task.id
      if (status.value) status.value = { ...status.value, busy: true, task: result.task }
      void readMediaPacksStatus(false)
      return true
    } catch (err) {
      if (owner !== runtimeResourceIdentity()) return false
      const rejected = rejectedByService(err)
      if (rejected && err.status !== 409) {
        installRequest = null
        error.value = err.message
        return false
      }
      if (rejected) request.rejection = err.message
      statusOwner.value = null
      error.value = request.rejection ?? tComposablesRoot('mpDownloadChecking')
      const latest = await readMediaPacksStatus(false)
      if (!latest && owner === runtimeResourceIdentity()) {
        installRequest = null
        error.value = request.rejection ?? tComposablesRoot('mpDownloadRequestUnconfirmed')
      }
      return false
    } finally {
      endMutation()
      if (owner !== runtimeResourceIdentity()) void refreshMediaPacks(false)
    }
  }

  // A missing status is not a missing pack. Only the explicit per-pack action can reinstall.
  function presetPlan(mode: MediaPackPreset): MediaPackItem[] | null {
    if (statusOwner.value !== runtimeResourceIdentity()) return null
    const selected = mode === 'lite' ? [portraitsPack.value] : [portraitsPack.value, showcasePack.value]
    const plan: MediaPackItem[] = []
    for (const pack of selected) {
      if (!pack || !pack.remote || pack.installed !== (pack.source !== 'none')) return null
      if (!pack.installed || (mode !== 'missing' && pack.source === 'downloaded' && pack.remote.updateAvailable)) {
        plan.push(pack)
      }
    }
    return plan
  }

  async function installPreset(mode: MediaPackPreset) {
    const plan = presetPlan(mode)
    if (!plan?.length) return false
    return startInstall(plan.map(pack => pack.id))
  }

  async function cancel() {
    const owner = runtimeResourceIdentity()
    const id = task.value?.id
    if (!isLocal || !id || pauseAction.value.disabled) return
    beginMutation()
    try {
      // The endpoint pauses the current download, not a supplied id. Recheck before sending.
      const latest = await readMediaPacksStatus(false)
      if (owner !== runtimeResourceIdentity()) return
      if (!latest) {
        pauseIssue = { owner, id, message: tComposablesRoot('mpCannotVerifyPause') }
        error.value = pauseIssue.message
        return
      }
      if (latest.task?.id !== id || latest.task.state !== 'running') return
      error.value = ''
      const result = await mediaPacksApi.cancel()
      if (owner !== runtimeResourceIdentity()) return
      pauseIssue = null
      if (status.value && result.task?.id === id) status.value = { ...status.value, task: result.task }
      void readMediaPacksStatus(false)
    } catch {
      if (owner !== runtimeResourceIdentity()) return
      pauseIssue = { owner, id, message: tComposablesRoot('mpPauseUnconfirmed') }
      error.value = pauseIssue.message
    } finally {
      endMutation()
      if (owner !== runtimeResourceIdentity()) void refreshMediaPacks(false)
    }
  }

  function canUninstall(packId: MediaPackId) {
    return canInstall.value && status.value?.packs.some(pack => pack.id === packId && pack.canUninstall) === true
  }

  async function uninstall(packId: MediaPackId) {
    if (!isLocal || !canUninstall(packId)) return false
    const owner = runtimeResourceIdentity()
    beginMutation()
    error.value = ''
    try {
      const result = await mediaPacksApi.uninstall(packId)
      if (owner !== runtimeResourceIdentity()) return false
      if (!result.ok) throw new Error(tComposablesRoot('mpNoUninstallReceipt'))
      await readMediaPacksStatus(false)
      return true
    } catch (err) {
      if (owner !== runtimeResourceIdentity()) return false
      const latest = await readMediaPacksStatus(false)
      if (owner !== runtimeResourceIdentity()) return false
      if (rejectedByService(err)) error.value = err.message
      else if (latest?.packs.find(pack => pack.id === packId)?.canUninstall !== false) {
        statusOwner.value = null
        error.value = tComposablesRoot('mpUninstallUnconfirmed')
      }
      return false
    } finally {
      endMutation()
      if (owner !== runtimeResourceIdentity()) void refreshMediaPacks(false)
    }
  }

  async function dismissOnboarding() {
    closeMediaPacksOnboarding()
    if (!isLocal) return
    try {
      await mediaPacksApi.updateSettings({ onboardingDismissed: true })
      await refreshMediaPacks(false)
    } catch { /* non-blocking */ }
  }

  async function saveSettings(patch: { mirrorOrigin?: string; manifestUrl?: string; autoUpdate?: boolean }) {
    if (!isLocal || busy.value) return
    const owner = runtimeResourceIdentity()
    beginMutation()
    error.value = ''
    try {
      const result = await mediaPacksApi.updateSettings(patch)
      if (owner !== runtimeResourceIdentity()) return
      if (!result.ok || typeof result.settings?.mirrorOrigin !== 'string') throw new Error(tComposablesRoot('mpNoSourceReceipt'))
      // Saving and checking the remote index are separate outcomes.
      const latest = await readMediaPacksStatus(true)
      if (owner !== runtimeResourceIdentity()) return
      return { saved: true as const, mirrorOrigin: result.settings.mirrorOrigin, autoUpdate: result.settings.autoUpdate, checked: !!latest?.remoteReady && !latest.remoteError, matchedOnRead: false }
    } catch (err) {
      if (owner !== runtimeResourceIdentity()) return
      if (rejectedByService(err)) return { saved: false as const, message: err.message }
      // A gateway timeout may follow a successful write. Verify the same
      // normalized values as the runtime; matching state is not a POST receipt.
      const latest = await readMediaPacksStatus(true)
      if (owner !== runtimeResourceIdentity()) return
      const mirrorMatches = patch.mirrorOrigin === undefined
        || latest?.settings?.mirrorOrigin === patch.mirrorOrigin.trim().replace(/\/+$/, '')
      const manifestMatches = patch.manifestUrl === undefined
        || patch.manifestUrl.trim() === latest?.settings?.manifestUrl
      const autoMatches = patch.autoUpdate === undefined
        || patch.autoUpdate === latest?.settings?.autoUpdate
      if (latest && mirrorMatches && manifestMatches && autoMatches) {
        return { saved: true as const, mirrorOrigin: latest.settings.mirrorOrigin, autoUpdate: latest.settings.autoUpdate, checked: latest.remoteReady && !latest.remoteError, matchedOnRead: true }
      }
      return { saved: false as const, message: tComposablesRoot('mpSourceSaveUnconfirmed') }
    } finally {
      endMutation()
      if (owner !== runtimeResourceIdentity()) void refreshMediaPacks(false)
    }
  }

  return {
    isLocal,
    status,
    loading,
    submitting,
    error,
    busy,
    task,
    completedDownload,
    portraitsPack,
    showcasePack,
    onboardingVisible,
    retain,
    release,
    refresh: refreshMediaPacks,
    canInstall,
    startInstall,
    presetPlan,
    installPreset,
    pauseAction,
    cancel,
    canUninstall,
    uninstall,
    dismissOnboarding,
    saveSettings,
    openOnboarding: openMediaPacksOnboarding,
    closeOnboarding: closeMediaPacksOnboarding,
  }
}
