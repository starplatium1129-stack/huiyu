import { computed, onScopeDispose, ref } from 'vue'
import { getDesktopUpdater, type DesktopUpdateState } from '@/platform/desktop/updater'

const AUTO_CHECK_STORAGE_KEY = 'aics:desktop-update-auto-checked-at'
const AUTO_CHECK_COOLDOWN_MS = 10 * 60 * 1000

function wasRecentlyCheckedClean(): boolean {
  try {
    const raw = window.sessionStorage.getItem(AUTO_CHECK_STORAGE_KEY)
    const timestamp = raw ? Number(raw) : Number.NaN
    return Number.isFinite(timestamp) && Date.now() - timestamp < AUTO_CHECK_COOLDOWN_MS
  } catch { return false }
}

function setAutoCheckClean(clean: boolean) {
  try {
    if (clean) window.sessionStorage.setItem(AUTO_CHECK_STORAGE_KEY, String(Date.now()))
    else window.sessionStorage.removeItem(AUTO_CHECK_STORAGE_KEY)
  } catch { /* Ignore storage restrictions. */ }
}

/** The Rust process owns update progress; each banner only subscribes to it. */
export function useDesktopUpdater() {
  const availableVersion = ref('')
  const currentVersion = ref('')
  const releaseNotes = ref('')
  const progress = ref<number | null>(null)
  const statusText = ref('')
  const phase = ref<DesktopUpdateState['phase']>('idle')
  const canCancel = ref(false)
  const starting = ref(false), cancelPending = ref(false)
  const checkKind = ref<'idle' | 'silent' | 'manual'>('idle')
  // Silent background checks must not pop a visible banner and shift the layout.
  const checking = computed(() => checkKind.value === 'manual')
  const reminderPending = ref(false)
  const errorText = ref('')
  const latestNotice = ref(false)
  const installing = computed(() => ['checking', 'downloading', 'verifying', 'cancelling', 'installing'].includes(phase.value))
  const cancelling = computed(() => cancelPending.value || phase.value === 'cancelling')
  let disposed = false, checkRevision = 0, checkRequest = 0, installCallPending = false
  let latestTimer: number | undefined

  function dismissLatest() {
    window.clearTimeout(latestTimer)
    latestTimer = undefined
    latestNotice.value = false
  }

  const api = getDesktopUpdater()
  // Browsers lack this optional capability; automatic checks remain silent.
  const supported = api !== null
  const foundSubscription = api?.onFound(version => {
    if (!disposed && !installing.value && !starting.value && !reminderPending.value) {
      dismissLatest()
      setAutoCheckClean(false)
      if (version !== availableVersion.value) releaseNotes.value = ''
      availableVersion.value = version
      void check(true)
    }
  })
  const observation = api?.observe(state => {
    checkRevision++
    phase.value = state.phase
    currentVersion.value = state.currentVersion || currentVersion.value
    progress.value = state.progress
    if (state.version || state.phase === 'idle') availableVersion.value = state.version
    statusText.value = state.statusText
    errorText.value = state.errorText
    canCancel.value = state.canCancel
    starting.value = false
  })
  const ready = observation?.ready ?? Promise.resolve()
  // Mounting is optional background work. Explicit actions report IPC failures.
  void ready.catch(() => {})

  async function check(silent = false, options?: { skipRecent?: boolean }): Promise<void> {
    if (!api || disposed) return
    if (silent && options?.skipRecent && wasRecentlyCheckedClean()) return
    try {
      await ready
      const preserveTerminal = silent && (phase.value === 'cancelled' || phase.value === 'failed')
      if (disposed || installing.value || starting.value || reminderPending.value
        || (silent ? checkKind.value !== 'idle' : checkKind.value === 'manual')
        || (silent && phase.value !== 'idle' && !(preserveTerminal && !availableVersion.value))) return
      const revision = ++checkRevision
      const request = ++checkRequest
      if (!silent) dismissLatest()
      checkKind.value = silent ? 'silent' : 'manual'
      const current = () => !disposed && !installing.value && !starting.value && revision === checkRevision
      try {
        const result = await api.check(!silent)
        if (!current()) return
        currentVersion.value = result.currentVersion || currentVersion.value
        availableVersion.value = result.available?.version ?? ''
        releaseNotes.value = result.available?.notes ?? ''
        setAutoCheckClean(!result.available)
        if (!preserveTerminal) {
          statusText.value = ''
          errorText.value = ''
          if (!silent && !result.available) {
            latestNotice.value = true
            latestTimer = window.setTimeout(dismissLatest, 6500)
          }
        }
      } catch (error) {
        if (current() && !preserveTerminal) errorText.value = silent ? '' : message(error)
      } finally {
        if (!disposed && request === checkRequest) checkKind.value = 'idle'
      }
    } catch (error) {
      if (!disposed && !silent) errorText.value = message(error)
    }
  }

  function message(error: unknown) { return error instanceof Error ? error.message : String(error) }
  async function reconcile(error?: unknown) {
    try { await observation?.refresh() } catch { /* Preserve the last known native phase if IPC fails. */ }
    if (!disposed && error !== undefined && !installing.value && !errorText.value) errorText.value = message(error)
  }

  async function install(): Promise<void> {
    if (!api || disposed || installing.value || installCallPending) return
    installCallPending = true
    try {
      await ready
      if (disposed || installing.value) return
      checkRevision++
      starting.value = true
      errorText.value = ''
      await api.install()
      if (!disposed) await reconcile()
    } catch (error) {
      if (!disposed) await reconcile(error)
    } finally {
      installCallPending = false
      if (!disposed) starting.value = false
    }
  }

  async function cancel(): Promise<void> {
    if (!api || disposed || !canCancel.value || cancelling.value) return
    cancelPending.value = true
    try {
      await api.cancel()
      if (!disposed) await reconcile()
    } catch (error) {
      if (!disposed) await reconcile(error)
    } finally {
      if (!disposed) cancelPending.value = false
    }
  }

  async function remind(choice: 'later' | 'skip') {
    const version = availableVersion.value
    if (!api || !version || reminderPending.value || installing.value) return
    reminderPending.value = true
    ++checkRevision
    try {
      await api.reminder(version, choice)
      if (!disposed && version === availableVersion.value) {
        availableVersion.value = ''
        releaseNotes.value = ''
        statusText.value = ''
        errorText.value = ''
      }
    } catch (error) {
      if (!disposed) errorText.value = message(error)
    } finally {
      if (!disposed) reminderPending.value = false
    }
  }

  async function openReleasePage() {
    try { await api?.openReleasePage() }
    catch (error) { if (!disposed) errorText.value = message(error) }
  }

  onScopeDispose(() => {
    disposed = true
    dismissLatest()
    checkRevision++
    observation?.dispose()
    if (foundSubscription !== undefined) api?.off(foundSubscription)
  })

  return { availableVersion, currentVersion, releaseNotes, progress, statusText, installing, cancelling, canCancel,
    starting, checking, reminderPending, errorText, latestNotice, supported, check, install, cancel, remind, openReleasePage, dismissLatest }
}
