<script setup lang="ts">
import { museRelayConnectionText } from '@/i18n/museRelayConnection'

import { computed, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { readMuseRelayStatus, readMuseToken, type MuseRelayStatus } from '@/api/inferenceSetupApi'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { copyText } from '@/utils/clipboard'

const props = defineProps<{ url: string }>()
const route = useRoute()
const section = ref<HTMLElement | null>(null)
const shown = ref('')
const loading = ref(false)
const error = ref('')
let request: AbortController | undefined
const relayStatus = ref<MuseRelayStatus | null>(null)
const statusChecking = ref(false)
const statusError = ref('')
let statusRequest: AbortController | undefined
let panelObserver: MutationObserver | undefined
const statusMessage = computed(() => statusError.value || (relayStatus.value
  ? relayStatus.value.laptopOnline ? museRelayConnectionText('online') : museRelayConnectionText('offline')
  : ''))
const mib = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const formatMib = (bytes: number) => mib.format(bytes / 1024 ** 2)

function clearStatus() {
  statusRequest?.abort()
  statusRequest = undefined
  panelObserver?.disconnect()
  panelObserver = undefined
  statusChecking.value = false
  statusError.value = ''
  relayStatus.value = null
}
function clear() {
  clearStatus()
  request?.abort()
  request = undefined
  shown.value = ''
  loading.value = false
  error.value = ''
}
onDeactivated(clear)
onScopeDispose(clear)
watch([() => route.fullPath, () => props.url], clear, { flush: 'sync' })

async function checkStatus() {
  if (statusChecking.value) return
  const controller = new AbortController()
  statusRequest = controller
  statusChecking.value = true
  statusError.value = ''
  relayStatus.value = null

  // The setup panel keeps the native tab mounted when ComfyUI is selected.
  const panel = section.value?.closest<HTMLElement>('.control-native-options')
  if (panel) {
    panelObserver = new MutationObserver(() => {
      if (panel.style.display === 'none') clearStatus()
    })
    panelObserver.observe(panel, { attributes: true, attributeFilter: ['style'] })
  }

  try {
    const result = await readMuseRelayStatus(controller.signal)
    if (controller.signal.aborted) return
    if (result.url !== props.url) throw new Error(museRelayConnectionText('urlChanged'))
    relayStatus.value = result
  } catch (cause) {
    if (!controller.signal.aborted) statusError.value = cause instanceof Error ? cause.message : museRelayConnectionText('checkFailed')
  } finally {
    if (statusRequest === controller) {
      statusRequest = undefined
      statusChecking.value = false
      panelObserver?.disconnect()
      panelObserver = undefined
    }
  }
}

async function read() {
  if (shown.value) return shown.value
  if (loading.value) return ''
  const controller = new AbortController()
  request = controller
  loading.value = true
  error.value = ''
  try {
    const result = await readMuseToken(controller.signal)
    if (result.url !== props.url) throw new Error(museRelayConnectionText('urlChanged'))
    return controller.signal.aborted ? '' : result.token
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : museRelayConnectionText('keyFailed')
    return ''
  } finally { if (request === controller) { request = undefined; loading.value = false } }
}
async function toggle() { shown.value = shown.value ? '' : await read() }
async function copyKey() { const key = await read(); return !!key && copyText(key) }
async function copyMcpConfig() {
  const key = await read()
  if (!key) return false
  const config = {
    mcpServers: {
      huiyu: {
        command: 'huiyu-mcp.exe',
        args: [],
        env: {
          HUIYU_CLI_URL: props.url,
          MUSE_TOKEN: key,
        },
      },
    },
  }
  return copyText(JSON.stringify(config, null, 2))
}
async function copyCliConnect() {
  const key = await read()
  if (!key) return false
  const safeUrl = props.url.replaceAll('"', '\\"')
  const safeKey = key.replaceAll('"', '\\"')
  return copyText(`huiyu-cli.exe connect --url "${safeUrl}" --token "${safeKey}"`)
}
</script>

<template>
  <section ref="section" class="inference-connection muse-connection" aria-labelledby="muse-connection-title">
    <h3 id="muse-connection-title">{{ museRelayConnectionText('title') }}</h3>
    <label for="muse-relay-url">{{ museRelayConnectionText('relay') }}</label>
    <div class="muse-row">
      <input id="muse-relay-url" class="input input-mono" type="url" :value="url" readonly />
      <StudioCopyButton class="btn btn-ghost btn-sm" :label="museRelayConnectionText('copy')" :content-key="url" :action="() => copyText(url)" />
    </div>
    <label for="muse-relay-token">X-Token</label>
    <div class="muse-row">
      <input id="muse-relay-token" class="input input-mono" :type="shown ? 'text' : 'password'" :value="shown" :placeholder="museRelayConnectionText('hidden')" autocomplete="off" spellcheck="false" readonly />
      <button type="button" class="btn btn-quiet btn-sm" :aria-label="shown ? museRelayConnectionText('hideToken') : museRelayConnectionText('showToken')" :disabled="loading" @click="toggle">{{ loading ? museRelayConnectionText('loading') : shown ? museRelayConnectionText('hide') : museRelayConnectionText('show') }}</button>
      <StudioCopyButton class="btn btn-ghost btn-sm" :label="museRelayConnectionText('copyToken')" :content-key="url" :disabled="loading" :action="copyKey" />
    </div>
    <div class="muse-row">
      <StudioCopyButton class="btn btn-ghost btn-sm" :label="museRelayConnectionText('copyMcpConfig')" :content-key="`${url}:mcp`" :disabled="loading" :action="copyMcpConfig" />
      <StudioCopyButton class="btn btn-ghost btn-sm" :label="museRelayConnectionText('copyCliConnect')" :content-key="`${url}:cli`" :disabled="loading" :action="copyCliConnect" />
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <div class="muse-status">
      <button type="button" class="btn btn-ghost btn-sm" :aria-disabled="statusChecking || undefined" @click="checkStatus">
        <ArchiveIcon name="refresh" />
        {{ statusChecking ? museRelayConnectionText('checking') : museRelayConnectionText('check') }}
      </button>
      <p class="muse-status-message" :class="{ 'muse-status-error': statusError }" role="status">{{ statusMessage }}</p>
      <dl v-if="relayStatus" class="muse-status-details">
        <dt>{{ museRelayConnectionText('capacity') }}</dt>
        <dd v-if="relayStatus.storage">{{ museRelayConnectionText('used', { value: formatMib(relayStatus.storage.usedBytes), value2: formatMib(relayStatus.storage.maxBytes) }) }}</dd>
        <dd v-else>{{ museRelayConnectionText('unreported') }}</dd>
        <template v-if="relayStatus.storage">
          <dt>{{ museRelayConnectionText('originals') }}</dt>
          <dd>{{ museRelayConnectionText('files', { readyFiles: relayStatus.storage.readyFiles, transferringFiles: relayStatus.storage.transferringFiles }) }}</dd>
        </template>
        <dt>{{ museRelayConnectionText('capabilities') }}</dt>
        <dd v-if="relayStatus.capabilities">{{ museRelayConnectionText('capabilityStatus', { value: relayStatus.capabilities.voice ? museRelayConnectionText('supported') : museRelayConnectionText('notReported'), value2: relayStatus.capabilities.modelRead ? museRelayConnectionText('supported') : museRelayConnectionText('notReported') }) }}
        </dd>
        <dd v-else>{{ museRelayConnectionText('unreported') }}</dd>
      </dl>
    </div>
  </section>
</template>

<style scoped>
.muse-connection { display: grid; gap: var(--s-2); }
.muse-connection h3 { margin: 0; }
.muse-row { display: flex; flex-wrap: wrap; gap: var(--s-2); align-items: center; }
.muse-row input { flex: 1 1 18rem; min-width: 0; }
.muse-connection label { color: var(--text-secondary); }
.muse-status { display: grid; justify-items: start; gap: var(--s-2); margin-block-start: var(--s-2); }
.muse-status-message { margin: 0; color: var(--text-primary); }
.muse-status-message.muse-status-error { color: var(--danger-text); }
.muse-status-details {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--s-1) var(--s-3);
  margin: 0;
}
.muse-status-details dt { color: var(--text-secondary); }
.muse-status-details dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
</style>
