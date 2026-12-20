<template>
  <section class="panel-card wechat-settings" aria-labelledby="wechat-settings-title">
    <header class="wechat-header">
      <div class="wechat-title-row">
        <h2 id="wechat-settings-title" class="panel-heading"><ArchiveIcon name="chat" />{{ companionWeChatPanelText('title') }}</h2>
        <span v-if="status" class="wechat-status-pill" :data-paired="status.paired" role="status">
          {{ !status.enabled ? companionWeChatPanelText('disabled') : status.paired ? companionWeChatPanelText('paired') : status.keyCreated ? companionWeChatPanelText('unpaired') : companionWeChatPanelText('noKey') }}
        </span>
      </div>
      <button v-if="available" class="btn btn-quiet btn-sm" type="button" :disabled="busy" @click="refresh">
        <ArchiveIcon name="refresh" />{{ companionWeChatPanelText('refresh') }}</button>
    </header>

    <p v-if="!available" class="field-help">{{ companionWeChatPanelText('workspace') }}</p>
    <template v-else>
      <div class="wechat-controls-grid">
        <fieldset class="wechat-group" :disabled="busy">
          <legend class="wechat-legend">{{ companionWeChatPanelText('character') }}</legend>
          <div class="studio-segments studio-segments--compact wechat-char-segments" role="radiogroup" :aria-label="companionWeChatPanelText('wechatCharacter')">
            <AnimatedSelection target="[aria-checked='true']" />
            <button
              v-for="item in characters"
              :key="item.value"
              type="button"
              role="radio"
              :tabindex="character === item.value ? 0 : -1"
              :aria-checked="character === item.value"
              :disabled="busy"
              @click="character = item.value"
            >{{ item.label }}</button>
          </div>
        </fieldset>

        <div class="wechat-toggle-card">
          <ToggleSwitch v-model="enabled" :label="companionWeChatPanelText('enable')">{{ companionWeChatPanelText('enable') }}</ToggleSwitch>
          <ToggleSwitch v-model="drawing" :label="companionWeChatPanelText('allowDrawing')">
            <span>{{ companionWeChatPanelText('drawing') }}<code v-if="drawing" class="wechat-cmd-tag">{{ companionChatCommands.requestImage }}</code></span>
          </ToggleSwitch>
        </div>
      </div>

      <div class="wechat-actions">
        <button class="btn btn-primary btn-sm" type="button" :disabled="busy || !status" @click="save">{{ companionWeChatPanelText('save') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="busy || !status?.enabled" @click="createKey">
          {{ status?.keyCreated ? companionWeChatPanelText('reset') : companionWeChatPanelText('generate') }}
        </button>
      </div>

      <p v-if="feedback" class="wechat-error field-help" role="alert">{{ feedback }}</p>

      <div v-if="credentials" class="wechat-credentials">
        <p class="field-help">{{ companionWeChatPanelText('instructions') }}</p>
        <div class="wechat-actions">
          <StudioCopyButton class="btn btn-ghost btn-sm" :label="companionWeChatPanelText('copyConfig')" content-key="wechat-bridge" :action="() => showCopyResult(copyText(bridgeConfig))" />
          <StudioCopyButton class="btn btn-ghost btn-sm" :label="companionWeChatPanelText('copyCommand')" content-key="wechat-pair" :action="() => showCopyResult(copyText(pairCommand))" />
        </div>
      </div>

      <details class="wechat-guide" :open="status ? !status.paired : undefined">
        <StudioDisclosureSummary>
          <span>{{ companionWeChatPanelText('setup') }}</span>
          <span class="wechat-guide-meta">{{ companionWeChatPanelText('bridge') }}</span>
        </StudioDisclosureSummary>
        <p class="field-help wechat-guide-body" data-disclosure-content>{{ companionWeChatPanelText('guide') }}</p>
      </details>
    </template>
  </section>
</template>

<script setup lang="ts">
import { companionWeChatPanelText } from '@/i18n/companionWeChatPanel'

import { companionChatCommands } from '@/api/companionChatCommands'

import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { copyText } from '@/utils/clipboard'
import { showCopyResult } from '@/composables/useToast'
import { companionWeChatApi, type ChannelCharacter, type WeChatChannelStatus } from '@/api/chatApi'
import { desktopRuntimeIdentity, onDesktopRuntime } from '@/platform/desktop/runtime'

const props = defineProps<{ active: boolean }>()
const characters = computed<readonly { value: ChannelCharacter; label: string }[]>(() => [
  { value: 'nene', label: companionWeChatPanelText('nene') },
  { value: 'natsume', label: companionWeChatPanelText('natsume') },
])
const available = ref(false), enabled = ref(false), drawing = ref(false), busy = ref(false), feedback = ref('')
const character = ref<ChannelCharacter>('nene')
const status = shallowRef<WeChatChannelStatus | null>(null)
const credentials = shallowRef<WeChatChannelStatus['credentials']>(null)
const bridgeConfig = computed(() => JSON.stringify({ origin: status.value?.origin, token: credentials.value?.token, accountId: companionWeChatPanelText('accountHint') }, null, 2))
const pairCommand = computed(() => credentials.value ? `${companionChatCommands.pairOwner} ${credentials.value.pairCode}` : '')
let controller = new AbortController()
let identity = ''
let unsubscribe = () => {}

async function request(action: (signal: AbortSignal) => Promise<WeChatChannelStatus>, restore = false) {
  if (!available.value || !props.active || busy.value) return
  const { signal } = controller
  busy.value = true
  feedback.value = ''
  try {
    const value = await action(signal)
    if (signal.aborted) return
    if (restore || !status.value) {
      character.value = value.character
      enabled.value = value.enabled
      drawing.value = value.drawing
    }
    if (value.credentials || value.paired || !value.enabled) credentials.value = value.credentials
    status.value = { ...value, credentials: null }
  } catch (error) {
    if (!signal.aborted) feedback.value = error instanceof Error ? error.message : companionWeChatPanelText('readFailed')
  } finally {
    if (!signal.aborted) busy.value = false
  }
}
const refresh = () => request(companionWeChatApi.status)
const save = () => request(signal => companionWeChatApi.save({ enabled: enabled.value, drawing: drawing.value, character: character.value }, signal), true)
const createKey = () => request(companionWeChatApi.key)
watch(() => props.active, active => { if (active) void refresh() })
onMounted(() => {
  unsubscribe = onDesktopRuntime(runtime => {
    const next = desktopRuntimeIdentity(runtime.bootstrap)
    const ready = runtime.connection === 'ready' && Boolean(runtime.bootstrap?.runtime?.workspace)
    if (ready === available.value && next === identity) return
    controller.abort()
    controller = new AbortController()
    available.value = ready
    identity = next
    status.value = null
    credentials.value = null
    busy.value = false
    void refresh()
  })
})
onUnmounted(() => { unsubscribe(); controller.abort() })
</script>

<style scoped>
.wechat-settings, .wechat-credentials { display: grid; gap: var(--s-3); min-inline-size: 0; }
.wechat-settings { container-type: inline-size; }
.wechat-header, .wechat-title-row, .wechat-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.wechat-header { justify-content: space-between; }
.wechat-header h2 { display: flex; align-items: center; gap: var(--s-2); margin: 0; }
.wechat-header .archive-icon { inline-size: 1em; block-size: 1em; }
.wechat-status-pill {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}
.wechat-status-pill[data-paired='true'] { color: var(--success-text); border-color: var(--border-strong); }
.wechat-controls-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-3); align-items: stretch; }
.wechat-group, .wechat-toggle-card {
  margin: 0;
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-elevated);
  display: grid;
  align-content: center;
  gap: var(--s-2);
  min-inline-size: 0;
}
.wechat-legend { padding: 0; font-size: var(--fs-label-xs); font-weight: 600; color: var(--text-secondary); }
.wechat-settings .wechat-char-segments.studio-segments[role] { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.wechat-cmd-tag {
  margin-inline-start: var(--s-2);
  padding: 1px var(--s-1);
  border-radius: var(--r-sm);
  background: var(--bg-surface);
  font-family: var(--font-mono);
  font-size: var(--fs-label-xs);
  color: var(--text-secondary);
}
.wechat-settings .field-help { margin: 0; overflow-wrap: anywhere; }
.wechat-settings .wechat-error { color: var(--danger-text); }
.wechat-credentials { padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-elevated); }
.wechat-guide { border-top: 1px solid var(--border-soft); padding-top: var(--s-1); }
.wechat-guide-meta { margin-inline-start: auto; font-size: var(--fs-label-xs); color: var(--text-secondary); }
.wechat-guide-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: 0; }
.wechat-guide-body { padding-top: var(--s-2); }
@container (max-width: 560px) {
  .wechat-controls-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
