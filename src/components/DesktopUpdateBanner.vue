<script lang="ts">
import { computed, onScopeDispose, ref, onMounted } from 'vue'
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
function useDesktopUpdater() {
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
</script>

<script setup lang="ts">
/**
 * 全局桌面端自动更新横幅（2026-08-31 收敛自 ControlView）。
 * 挂载先接续 Rust 当前更新会话，再按需检查新版本。
 * 后台检查失败静默，不用底层网络错误打扰用户。
 * 审计 2026-09-05 P2-04：横幅只在桌面壳内渲染；普通浏览器既不检查也不显示，
 * 不会再看到与自己无关的「仅桌面端支持自动更新」报错。
 */
import { desktopShellText as t } from '@/i18n/desktopShell'
import { onDesktopShellMenuAction } from '@/platform/desktop/shell'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'

const {
  availableVersion,
  currentVersion,
  releaseNotes,
  progress,
  statusText,
  installing,
  cancelling,
  canCancel,
  starting,
  checking,
  reminderPending,
  errorText,
  latestNotice,
  dismissLatest,
  supported,
  check: checkForUpdate,
  install: installUpdate,
  cancel: cancelUpdate,
  remind,
  openReleasePage,
} = useDesktopUpdater()

const checkNow = () => { void checkForUpdate() }
let stopTray: (() => void) | undefined
onMounted(() => {
  if (!supported) return
  window.addEventListener('aics:check-desktop-updates', checkNow)
  stopTray = onDesktopShellMenuAction('check-updates', checkNow)
  void checkForUpdate(true, { skipRecent: true })
})
onScopeDispose(() => {
  window.removeEventListener('aics:check-desktop-updates', checkNow)
  stopTray?.()
})
</script>

<template>
  <section v-if="supported && (availableVersion || installing || checking || statusText || errorText || latestNotice)" class="desktop-update-banner tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-s-3 tw:rounded-md tw:text-primary tw:text-body-sm tw:leading-body" :aria-label="t('desktopUpdateAria')">
    <div class="desktop-update-text">
      <p role="status">
        <strong v-if="availableVersion">{{ installing ? t('updatingTo') : t('updateAvailableTo') }} {{ availableVersion }}</strong>
        <strong v-else-if="checking">{{ t('checkingUpdates') }}</strong>
        <strong v-else-if="latestNotice">{{ t('alreadyLatest') }}</strong>
        <strong v-else>{{ statusText || t('desktopUpdateAria') }}</strong>
        <span v-if="currentVersion"> · {{ t('currentVersion', { version: currentVersion }) }}</span>
      </p>
      <progress v-if="installing" class="desktop-update-meter" :value="progress ?? undefined" max="1" :aria-label="t('downloadProgressAria')" />
      <p v-if="statusText && (installing || availableVersion)" class="desktop-update-progress">{{ statusText }}</p>
      <p v-if="errorText" class="desktop-update-error" role="alert">{{ errorText }}</p>
      <details v-if="releaseNotes && !installing">
        <StudioDisclosureSummary>{{ t('releaseNotes') }}</StudioDisclosureSummary>
        <p class="desktop-update-notes">{{ releaseNotes }}</p>
      </details>
    </div>
    <div class="desktop-update-actions">
      <button v-if="availableVersion || installing || errorText" class="btn btn-primary btn-sm" type="button"
        :disabled="starting || cancelling || checking || reminderPending || (installing && !canCancel)"
        @click="installing ? cancelUpdate() : availableVersion ? installUpdate() : checkForUpdate()">
        {{ starting || cancelling ? t('pleaseWait') : installing ? canCancel ? t('cancelUpdate') : t('installingUpdate') : checking ? t('checkingShort') : !availableVersion ? t('recheckUpdates') : errorText ? t('retryDownloadInstall') : t('downloadAndInstall') }}
      </button>
      <template v-if="availableVersion && !installing">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="reminderPending || starting" @click="remind('later')">{{ t('remindLater') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="reminderPending || starting" @click="remind('skip')">{{ t('skipVersion') }}</button>
      </template>
      <button v-if="errorText || availableVersion && !installing" class="btn btn-ghost btn-sm" type="button" @click="openReleasePage">{{ t('openDownloadPage') }}</button>
      <button v-if="latestNotice && !availableVersion && !installing" class="btn btn-quiet btn-sm" type="button" @click="dismissLatest">{{ t('close') }}</button>
    </div>
  </section>
</template>

<style scoped>
.desktop-update-banner {
  margin: var(--s-3) var(--s-4) 0;
  padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
}
.desktop-update-text {
  flex: 1 1 240px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.desktop-update-text p { margin: var(--s-1) 0 0; }
.desktop-update-progress { color: var(--text-secondary); }
.desktop-update-error { color: var(--danger-text); }
.desktop-update-actions { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.desktop-update-meter { display: block; width: min(100%, 24rem); margin-block-start: var(--s-2); accent-color: var(--accent); }
.desktop-update-notes { white-space: pre-wrap; max-block-size: 10rem; overflow: auto; }
</style>
