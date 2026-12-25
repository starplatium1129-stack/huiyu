<template>
  <section v-if="visible" class="runtime-notice tw:flex tw:items-center tw:justify-between tw:flex-wrap tw:gap-s-3 tw:text-primary" :aria-label="t('localService')">
    <p role="status">{{ settingErrorText || gatewayMessage }}</p>
    <button v-if="settingWriteState.error || desktop && !hostRecovery && connection === 'unavailable'" class="btn btn-ghost btn-sm" type="button" :disabled="retrying" @click="retry">{{ retrying ? t('working') : settingWriteState.error ? t('retrySave') : t('reconnect') }}</button>
    <button v-if="hostRecovery && (connection === 'unavailable' || gateway?.phase === 'failed')" class="btn btn-ghost btn-sm" type="button"
      :disabled="restarting || gateway?.phase === 'reconnecting'" @click="restartGateway">{{ t('restart') }}</button>
    <button v-if="hostRecovery && gateway?.phase === 'failed'" class="btn btn-ghost btn-sm" type="button" :disabled="exporting" @click="exportDiagnostics">{{ t('diagnostics') }}</button>
  </section>
</template>
<script setup lang="ts">
import { runtimeConnectionText as t } from '@/i18n/runtimeConnection'
import { computed, onUnmounted, ref } from 'vue'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { getDesktopRuntime, onDesktopRuntime, refreshDesktopRuntime } from '@/platform/desktop/runtime'
import { settingWriteState, retrySettingWrites } from '@/storage/settingWrites'
import { getDesktopRecovery, type GatewayRecovery } from '@/platform/desktop/hostApi'
import { useDesktopDiagnostics } from '@/composables/useDesktopDiagnostics'

const settingErrorText = computed(() => {
  const { error, notice } = settingWriteState.value
  if (!notice) return error
  if (typeof notice === 'string') return t(notice)
  return t(notice.key, { name: notice.appearance ? t('appearanceLabel') : notice.label })
})
const desktop = Boolean(getDesktopCapabilities())
const hostRecovery = getDesktopRecovery()
const gateway = ref<GatewayRecovery>()
const restarting = ref(false)
const restartFailed = ref(false)
const retrying = ref(false)
const { exporting, exportDiagnostics } = useDesktopDiagnostics()
const gatewayObservation = hostRecovery?.observeGateway(status => {
  gateway.value = status
  restartFailed.value = false
})
void gatewayObservation?.ready.catch(() => {})

const connection = ref(getDesktopRuntime().connection)
const stop = desktop ? onDesktopRuntime(state => { connection.value = state.connection }) : () => {}

const visible = computed(() => Boolean(
  settingWriteState.value.error
  || (desktop && (connection.value === 'unavailable' || gateway.value?.phase === 'reconnecting' || gateway.value?.phase === 'failed')),
))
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

async function retry() {
  if (retrying.value) return
  retrying.value = true
  try {
    if (desktop) await refreshDesktopRuntime()
    if (settingWriteState.value.error) await retrySettingWrites()
  } finally {
    retrying.value = false
  }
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
  stop()
  gatewayObservation?.dispose()
})
</script>
<style scoped>
@reference "../assets/css/tailwind.css";
.runtime-notice { padding: var(--s-3) var(--s-4); border-bottom: 1px solid var(--border-strong); background: var(--bg-surface); }
.runtime-notice p { @apply tw:m-0 tw:text-label tw:leading-body; }
</style>
