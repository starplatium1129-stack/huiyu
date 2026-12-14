import { computed, ref } from 'vue'
import { mediaPacksApi, type MediaPackId, type MediaPackItem, type MediaPacksStatus } from '@/api/resourceApi'
import { setDownloadedPortraitIdentity } from '@/platform/mediaPackPortraits'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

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
    error.value = pauseIssue?.message ?? ''
    return next
  } catch (err) {
    if (isCurrent() && owner === runtimeResourceIdentity() && !(err instanceof DOMException && err.name === 'AbortError')) {
      statusOwner.value = null
      error.value = err instanceof Error ? err.message : '无法读取在线资源包状态'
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

export async function checkMediaPacksOnboarding(): Promise<void> {
  const owner = runtimeResourceIdentity()
  if (checkedOwner === owner || !isLocalStudioHost()) return
  const current = await refreshMediaPacks(false)
  if (!current || owner !== runtimeResourceIdentity()) return
  checkedOwner = owner
  if (current.onboarding.shouldPrompt) {
    onboardingVisible.value = true
  }
}

export const onboardingVisibleState = onboardingVisible

function openMediaPacksOnboarding(): void {
  onboardingVisible.value = true
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('huiyu:media-packs-onboarding'))
  void refreshMediaPacks(false)
}

function closeMediaPacksOnboarding(): void {
  onboardingVisible.value = false
}

export function useMediaPacks() {
  const isLocal = isLocalStudioHost()
  const busy = computed(() => submitting.value || status.value?.busy === true)
  const portraitsPack = computed(() => status.value?.packs.find(p => p.id === 'portraits') ?? null)
  const showcasePack = computed(() => status.value?.packs.find(p => p.id === 'showcase') ?? null)
  const task = computed(() => status.value?.task ?? null)

  const canInstall = computed(() => !busy.value && !loading.value && statusOwner.value === runtimeResourceIdentity())

  const pauseAction = computed(() => {
    if (task.value?.state === 'cancelling') return { disabled: true, label: '正在暂停…' }
    if (submitting.value) return { disabled: true, label: '正在请求暂停…' }
    if (statusOwner.value !== runtimeResourceIdentity() || !task.value?.id || task.value.state !== 'running') {
      return { disabled: true, label: '等待确认当前任务…' }
    }
    return { disabled: false, label: '暂停下载' }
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
    beginMutation()
    error.value = ''
    try {
      const result = await mediaPacksApi.install(packs)
      if (status.value) {
        status.value = { ...status.value, busy: true, task: result.task }
      }
      void readMediaPacksStatus(false)
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : '启动资源包下载失败'
      return false
    } finally {
      endMutation()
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
        pauseIssue = { owner, id, message: '无法核对当前任务，本次暂停请求未发出。请确认进度后重试。' }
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
      pauseIssue = { owner, id, message: '暂停尚未确认，下载可能仍在继续。请查看进度，必要时重试暂停。' }
      error.value = pauseIssue.message
    } finally {
      endMutation()
      if (owner !== runtimeResourceIdentity()) void refreshMediaPacks(false)
    }
  }

  async function uninstall(packId: MediaPackId) {
    if (!isLocal || submitting.value) return false
    beginMutation()
    error.value = ''
    try {
      await mediaPacksApi.uninstall(packId)
      await readMediaPacksStatus(false)
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : '卸载资源包失败'
      return false
    } finally {
      endMutation()
    }
  }

  async function dismissOnboarding() {
    onboardingVisible.value = false
    if (!isLocal) return
    try {
      await mediaPacksApi.updateSettings({ onboardingDismissed: true })
      await refreshMediaPacks(false)
    } catch { /* non-blocking */ }
  }

  async function saveSettings(patch: { mirrorOrigin?: string; manifestUrl?: string }) {
    if (!isLocal || submitting.value) return false
    beginMutation()
    error.value = ''
    try {
      await mediaPacksApi.updateSettings(patch)
      await readMediaPacksStatus(true)
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : '保存下载源设置失败'
      return false
    } finally {
      endMutation()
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
    uninstall,
    dismissOnboarding,
    saveSettings,
    openOnboarding: openMediaPacksOnboarding,
    closeOnboarding: closeMediaPacksOnboarding,
  }
}
