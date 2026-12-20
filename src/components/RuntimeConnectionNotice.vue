<template>
  <section v-if="settingWriteState.error || desktop && (showConnectionNotice || saveFailed || recoveryAvailable || legacyImportNotice || gateway?.phase === 'reconnecting' || gateway?.phase === 'failed')" class="runtime-notice tw:flex tw:items-center tw:justify-between tw:flex-wrap tw:gap-s-3 tw:text-primary" :aria-label="t('localService')">
    <p role="status">{{ settingErrorText || (saveFailed ? t('savePending') : recoveryMessage || legacyImportNotice || gatewayMessage) }}</p>
    <p v-if="recoveryAvailable && (settingWriteState.error || saveFailed)">{{ recoveryMessage }}</p>
    <button v-if="recoveryAvailable" class="btn btn-ghost btn-sm" type="button" @click="downloadRecovery">{{ t('exportDraft') }}</button>
    <button v-if="settingWriteState.error || saveFailed || desktop && !hostRecovery && connection !== 'ready'" class="btn btn-ghost btn-sm" type="button" :disabled="retrying" @click="retry">{{ retrying ? t('working') : settingWriteState.error || saveFailed ? t('retrySave') : t('reconnect') }}</button>
    <button v-if="hostRecovery && (connection === 'unavailable' || gateway?.phase === 'failed')" class="btn btn-ghost btn-sm" type="button"
      :disabled="restarting || gateway?.phase === 'reconnecting'" @click="restartGateway">{{ t('restart') }}</button>
    <button v-if="hostRecovery && gateway?.phase === 'failed'" class="btn btn-ghost btn-sm" type="button" :disabled="exporting" @click="exportDiagnostics">{{ t('diagnostics') }}</button>
  </section>
</template>
<script setup lang="ts">
import { runtimeConnectionText as t } from '@/i18n/runtimeConnection'
import { computed, onUnmounted, ref, watch } from 'vue'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { getDesktopRuntime, onDesktopRuntime, refreshDesktopRuntime } from '@/platform/desktop/runtime'
import { flushProfileWrites, profileWriteStatus, profileRecoveryReason, profileLegacyImportNotice, exportProfileRecovery } from '@/platform/web/profileStorage'
import { downloadBlob } from '@/utils/artworkDownload'
import { settingWriteState, retrySettingWrites } from '@/storage/settingWrites'
import { getDesktopRecovery, type GatewayRecovery } from '@/platform/desktop/hostApi'
import { useDesktopDiagnostics } from '@/composables/useDesktopDiagnostics'
const settingErrorText = computed(() => {
  const { error, notice } = settingWriteState.value
  if (!notice) return error // A backend error is the owner's diagnostic data, not UI copy.
  if (typeof notice === 'string') return t(notice)
  return t(notice.key, { name: notice.appearance ? t('appearanceLabel') : notice.label })
})
const desktop = Boolean(getDesktopCapabilities())
const hostRecovery = getDesktopRecovery()
const gateway = ref<GatewayRecovery>()
const restarting = ref(false)
const restartFailed = ref(false)
const { exporting, exportDiagnostics } = useDesktopDiagnostics()
const gatewayObservation = hostRecovery?.observeGateway(status => {
  gateway.value = status
  restartFailed.value = false
})
void gatewayObservation?.ready.catch(() => {})
const gatewayMessage = computed(() => {
  if (restartFailed.value) return t('restartFailed')
  if (gateway.value?.phase === 'reconnecting') return t('reconnecting')
  if (gateway.value?.phase === 'failed') {
    const reason = gateway.value.reason === 'childExited' ? t('processExited')
      : gateway.value.reason === 'authorization' ? t('authFailed') : t('startupFailed')
    return t('recoveryFailed', { reason })
  }
  return t('notConnected')
})
const STARTING_GRACE_MS = 600
const connection = ref(getDesktopRuntime().connection)
const startingNoticeReady = ref(false)
let startingGraceTimer: number | undefined
function syncStartingGrace(next: ReturnType<typeof getDesktopRuntime>['connection']) {
  window.clearTimeout(startingGraceTimer)
  startingGraceTimer = undefined
  if (next !== 'starting') { startingNoticeReady.value = false; return }
  startingGraceTimer = window.setTimeout(() => {
    startingGraceTimer = undefined
    if (connection.value === 'starting') startingNoticeReady.value = true
  }, STARTING_GRACE_MS)
}
const showConnectionNotice = computed(() => connection.value === 'unavailable' || (connection.value === 'starting' && startingNoticeReady.value))
const saveFailed = ref(Boolean(profileWriteStatus().error) || (profileWriteStatus().blocked && connection.value === 'ready')), retrying = ref(false)
const recoveryReason = ref(profileRecoveryReason())
const recoveryMessage = computed(() => recoveryReason.value ? t(recoveryReason.value) : '')
const legacyIncomplete = ref(Boolean(profileLegacyImportNotice()))
const legacyImportNotice = computed(() => legacyIncomplete.value ? t('legacyIncomplete') : '')
const recoveryAvailable = computed(() => Boolean(recoveryMessage.value))
const stop = desktop ? onDesktopRuntime(state => {
  connection.value = state.connection
  syncStartingGrace(state.connection)
  if (state.connection === 'ready') synced()
}) : () => {}
const failed = () => { saveFailed.value = Boolean(profileWriteStatus().error); recoveryReason.value = profileRecoveryReason() }
function downloadRecovery() { downloadBlob(exportProfileRecovery(), t('draftFilename')) }
function synced() {
  const status = profileWriteStatus()
  saveFailed.value = Boolean(status.error) || (status.blocked && connection.value === 'ready')
  recoveryReason.value = profileRecoveryReason()
  legacyIncomplete.value = Boolean(profileLegacyImportNotice())
}
if (desktop) {
  // An inline preference retry or discard can also resolve the recovery notice.
  watch(settingWriteState, () => { if (recoveryMessage.value || saveFailed.value) synced() })
  window.addEventListener('huiyu:profile-write-error', failed)
  window.addEventListener('huiyu:profile-sync-complete', synced)
}
async function retry() {
  if (retrying.value) return
  retrying.value = true
  try {
    if (desktop) await refreshDesktopRuntime()
    await retrySettingWrites()
    // A setting with an uncertain receipt just resumed the outbox. Avoid a
    // second replay on the same click, without blocking unrelated recoveries.
    if (!settingWriteState.value.profileUnconfirmed) await flushProfileWrites()
    synced()
  } catch { saveFailed.value = true }
  finally { retrying.value = false }
}
async function restartGateway() {
  if (!hostRecovery || restarting.value) return
  restarting.value = true
  restartFailed.value = false
  try { await hostRecovery.retryGateway() }
  catch { restartFailed.value = true }
  finally { restarting.value = false }
}
onUnmounted(() => {
  window.clearTimeout(startingGraceTimer)
  stop()
  gatewayObservation?.dispose()
  window.removeEventListener('huiyu:profile-write-error', failed)
  window.removeEventListener('huiyu:profile-sync-complete', synced)
})
</script>
<style scoped>
@reference "../assets/css/tailwind.css";
.runtime-notice { padding: var(--s-3) var(--s-4); border-bottom: 1px solid var(--border-strong); background: var(--bg-surface); }
.runtime-notice p { @apply tw:m-0 tw:text-label tw:leading-body; }
</style>
