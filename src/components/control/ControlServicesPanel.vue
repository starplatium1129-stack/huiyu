<template>
<div class="control-panel-stack">
      <section id="control-service-status" class="panel-card control-overview" :aria-label="controlServicesPanelText('connection')" tabindex="-1" :aria-busy="serviceChecking || (!statusLoaded && !statusError)">
        <div class="overview-heading"><div><h2>{{ overviewFeedback.title }}</h2><p>{{ overviewFeedback.note }}</p></div><button class="btn btn-ghost btn-sm" type="button" :disabled="!canRecheckStatus" :aria-busy="serviceChecking" @click="recheckStatus"><ArchiveIcon name="refresh" />{{ serviceChecking ? controlServicesPanelText('checking') : controlServicesPanelText('recheck') }}</button></div>
        <p v-if="requestedService" class="service-context">{{ controlServicesPanelText('requiresComfy', { requestedEngineLabel }) }}</p>
        <RouterLink v-if="route.query.engine === 'video'" class="btn btn-quiet btn-sm" :to="videoReturnLocation(route.query)">{{ controlServicesPanelText('returnVideo') }}</RouterLink>
        <div class="status-wall service-bento-grid">
          <article v-for="service in serviceCards" :key="service.key" :id="`control-service-${service.key}`" class="status-tile service-row service-bento-card" tabindex="-1" :aria-labelledby="`control-service-${service.key}-heading`"
            :class="{ 'service-required': requestedService === service.key }" :data-state="!statusUsable ? 'checking' : service.online ? 'on' : 'off'">
            <div class="service-card-top">
              <span class="service-card-icon" aria-hidden="true"><ArchiveIcon :name="service.icon" /></span>
              <div class="service-row-copy">
                <h3 :id="`control-service-${service.key}-heading`" class="status-tile-head service-row-name">
                  <span>{{ service.name }}</span>
                  <span v-if="service.tech" class="service-tech-tag">{{ service.tech }}</span>
                </h3>
              </div>
              <strong class="service-state" :data-online="statusUsable && service.online">{{ serviceState(service.key, service.online) }}</strong>
            </div>
            <p class="status-tile-detail" :title="service.detail">{{ service.detail }}</p>
            <div class="service-row-actions">
              <button v-if="startingService === service.key && canCancelOperation" :key="operation?.id" class="btn btn-ghost btn-sm" type="button" :disabled="operationCancelling" @click="cancelOperation">{{ operationCancelling ? controlServicesPanelText('cancelling') : controlServicesPanelText('cancelStart') }}</button>
              <template v-if="service.key === 'llama'">
                <RouterLink :to="{ query: route.query, hash: '#setup-chat-options' }" class="btn btn-ghost btn-sm">{{ controlServicesPanelText('prepare') }}</RouterLink>
                <button v-if="llamaManaged" class="btn btn-danger btn-sm" type="button" :disabled="!canReleaseLlama" @click="releaseLlama">{{ controlServicesPanelText('freeMemory') }}</button>
              </template>
              <template v-else-if="service.key === 'voice' && (irodoriMode || virtualVoiceMode || (!['gpt-sovits-native', 'voxcpm2'].includes(ttsEngine) && !scripts.voiceStart))">
                <RouterLink to="/control?section=control-voice" class="btn btn-ghost btn-sm">{{ controlServicesPanelText('voiceSetup') }}</RouterLink>
              </template>
              <template v-else-if="service.key !== 'ollama' && startingService !== service.key">
                <RouterLink v-if="service.key === 'voice' && !service.online" to="/control?section=control-voice" class="btn btn-quiet btn-sm">{{ controlServicesPanelText('environment') }}</RouterLink>
                <StudioTooltip v-if="!service.online" anchor :content="controlServicesPanelText('startService')">
                  <button class="btn btn-sm" :class="requestedService === service.key ? 'btn-primary' : 'btn-ghost'" type="button"
                    :disabled="!canSubmitService || service.online || recovering(service.key) || confirmingStart(service.key)" @click="serviceAction(service.key, 'start')">{{ controlServicesPanelText('start') }}</button>
                </StudioTooltip>
                <StudioTooltip v-else-if="service.key !== 'comfy' || canStopComfy" anchor :content="controlServicesPanelText('stopService')">
                  <button class="btn btn-danger btn-sm" type="button" :disabled="!canSubmitService || !service.online"
                    @click="confirmServiceAction(service.key, 'stop')">{{ controlServicesPanelText('stop') }}</button>
                </StudioTooltip>
              </template>
              <button v-else-if="service.key === 'ollama' && ollamaModels.length" class="btn btn-danger btn-sm" type="button" :disabled="!canSubmitService"
                @click="serviceAction('ollama', 'unload')">{{ controlServicesPanelText('freeMemory') }}</button>
            </div>
          </article>
        </div>
      </section>

      <GpuQueueStatus v-if="desktop && active" />

      <section id="control-resources" class="panel-card resource-panel" tabindex="-1" :aria-label="controlServicesPanelText('runtimePrefs')">
        <div class="panel-kicker">{{ controlServicesPanelText('quickActions') }}</div>
        <h2 class="panel-heading">{{ controlServicesPanelText('runtimePrefs') }}</h2>
        <div class="mode-grid">
          <button class="mode-card" type="button" :disabled="!canSubmitService" @click="switchMode('draw')">
            <span class="mode-title"><ArchiveIcon name="spark" />{{ controlServicesPanelText('drawFirst') }}<ArchiveIcon class="mode-arrow" name="chevron-down" /></span>
            <span class="mode-desc" :title="imageProvider === 'remote' ? controlServicesPanelText('connectRemote') : imageProvider === 'native' ? controlServicesPanelText('freeChatVoice') : controlServicesPanelText('freeStartComfy')">{{ imageProvider === 'remote' ? controlServicesPanelText('connectRemote') : imageProvider === 'native' ? controlServicesPanelText('freeChatVoice') : controlServicesPanelText('freeStartComfy') }}</span>
          </button>
          <button class="mode-card" type="button" :disabled="!canSubmitService" @click="switchMode('chat')">
            <span class="mode-title"><ArchiveIcon name="coffee" />{{ controlServicesPanelText('chatFirst') }}<ArchiveIcon class="mode-arrow" name="chevron-down" /></span>
            <span class="mode-desc" :title="controlServicesPanelText('freeDrawing')">{{ controlServicesPanelText('freeDrawing') }}</span>
          </button>
        </div>

        <template v-if="ttsEngine === 'voxcpm2' || (localScriptVoiceMode && scripts.voiceStart)">
          <ToggleSwitch :model-value="autoStartVoice" :disabled="!canSaveAutoStartVoice" :aria-busy="savingAutoStartVoice"
            class="autostart-row" @change="saveAutoStartVoice">
            <span>{{ controlServicesPanelText('voiceAutoStart') }}<span class="autostart-hint">{{ savingAutoStartVoice ? controlServicesPanelText('saving') : controlServicesPanelText('disableIfLow') }}</span></span>
          </ToggleSwitch>
          <p v-if="autoStartVoiceIssue" class="field-help" role="alert">{{ autoStartVoiceIssue }}</p>
        </template>
        <p v-if="localScriptVoiceMode && !scripts.voiceStart" class="script-hint">{{ controlServicesPanelText('noScripts') }}<span>{{ controlServicesPanelText('startScript') }}</span>
          <span v-if="!scripts.voiceStop">{{ controlServicesPanelText('stopScript') }}</span>
        </p>
        <DownloadSourceSelector
          :mode="status.downloadSourceMode.value"
          :saving="status.savingDownloadSource.value"
          :disabled="!status.canSaveDownloadSource.value"
          :issue="status.downloadSourceIssue.value"
          @select="actions.saveDownloadSource"
        />
      </section>

      <details v-if="desktop" class="panel-card service-channels-drawer" :open="route.hash === '#control-companion-channels'">
        <StudioDisclosureSummary>
          <span>{{ controlServicesPanelText('channelsTitle') }}</span>
          <span class="voice-count">{{ controlServicesPanelText('channelsMeta') }}</span>
        </StudioDisclosureSummary>
        <div data-disclosure-content class="service-channels-stack">
          <CompanionQqPanel :active="active" />
          <CompanionWeChatPanel :active="active" />
        </div>
      </details>

      <ControlNativeUiCard v-if="desktop" />

      <details id="control-connection-settings" class="panel-card service-config-panel">
        <StudioDisclosureSummary>
          <span>{{ controlServicesPanelText('addresses') }}</span>
          <span class="voice-count">{{ activeVoiceEngine }}<template v-if="!irodoriMode">{{ controlServicesPanelText('voiceCount', { voiceConfiguredCount }) }}</template></span>
        </StudioDisclosureSummary>
        <div data-disclosure-content>
        <div class="tw:flex tw:items-center tw:justify-between tw:flex-wrap tw:gap-s-2 tw:mb-s-3">
          <span class="field-help">{{ controlServicesPanelText('voiceEngine', { activeVoiceEngine }) }}</span>
          <RouterLink class="btn btn-ghost btn-sm" to="/control?section=control-voice"><ArchiveIcon name="sound" />{{ controlServicesPanelText('voiceReading') }}</RouterLink>
        </div>
        <label class="field-label" for="comfy-host">{{ controlServicesPanelText('comfyAddress') }}</label>
        <div class="field-row tw:flex tw:gap-s-2">
          <StudioTooltip :content="comfyHost">
            <input id="comfy-host" v-model="comfyHost" class="input input-mono" type="text" placeholder="http://127.0.0.1:8188" spellcheck="false" @keydown.enter="saveConfig" />
          </StudioTooltip>
        </div>

        <template v-if="localScriptVoiceMode">
        <label class="field-label" for="tts-host">{{ controlServicesPanelText('ttsAddress') }}</label>
        <div class="field-row tw:flex tw:gap-s-2">
          <StudioTooltip :content="ttsHost">
            <input id="tts-host" v-model="ttsHost" class="input input-mono" type="text" placeholder="http://127.0.0.1:9880" spellcheck="false" @keydown.enter="saveConfig" />
          </StudioTooltip>
        </div>
        </template>

        <details v-if="!irodoriMode" class="voice-config">
          <StudioDisclosureSummary><ArchiveIcon name="sound" />{{ controlServicesPanelText('voiceProfiles') }}<span class="voice-count">{{ controlServicesPanelText('configuredCount', { voiceConfiguredCount }) }}</span></StudioDisclosureSummary>
          <div data-disclosure-content>
          <button v-if="ttsEngine === 'gpt-sovits-native' || ttsEngine === 'voxcpm2'" class="btn btn-quiet btn-sm voice-import" type="button" :disabled="readingVoices || opBusy" @click="readExistingVoices">{{ readingVoices ? controlServicesPanelText('reading') : controlServicesPanelText('readProfiles') }}</button>
          <div class="voice-grid">
            <div class="voice-card tw:grid tw:gap-s-2 tw:min-w-0" data-character="nene">
              <div class="voice-card-title"><ArchiveIcon name="nene" /><span>{{ controlServicesPanelText('nene') }}</span><small>{{ controlServicesPanelText('neneNote') }}</small></div>
              <SchemaFormRenderer v-model="voiceNeneFields" :schema="neneVoiceSchema" :context="{ engine: ttsEngine }"
                group-class="voice-weights-details" group-content-class="voice-weights-body" />
            </div>
            <div class="voice-card tw:grid tw:gap-s-2 tw:min-w-0" data-character="natsume">
              <div class="voice-card-title"><ArchiveIcon name="natsume" /><span>{{ controlServicesPanelText('natsume') }}</span><small>{{ controlServicesPanelText('natsumeNote') }}</small></div>
              <SchemaFormRenderer v-model="voiceNatsumeFields" :schema="natsumeVoiceSchema" :context="{ engine: ttsEngine }"
                group-class="voice-weights-details" group-content-class="voice-weights-body" />
            </div>
          </div>
          </div>
        </details>
        <div class="config-save-row" :aria-busy="savingConfig">
          <p v-if="configIssue" class="field-help" role="alert">{{ configIssue }}</p>
          <p v-else-if="configNotice" class="field-help" role="status">{{ configNotice }}</p>
          <StudioLiquidButton :label="irodoriMode ? controlServicesPanelText('saveConnection') : controlServicesPanelText('saveVoices')" :busy="savingConfig" :complete="configSaved" :disabled="opBusy || !statusLoaded" @click="saveConfig" />
        </div>
        </div>
      </details>
</div>
</template>

<script setup lang="ts">
import { controlServicesPanelText } from '@/i18n/controlServicesPanel'

import { computed, type Ref } from 'vue'
import { IRODORI_ENGINE } from '@/application/voice/enginePolicy'
import SchemaFormRenderer from '@/components/schema-ui/SchemaFormRenderer.vue'
import { voiceProfileFieldSchema } from './voiceProfileFields'
import type { UiFormValues } from '../../../types/uiSchema'
import GpuQueueStatus from './GpuQueueStatus.vue'
import DownloadSourceSelector from './DownloadSourceSelector.vue'
import CompanionQqPanel from './CompanionQqPanel.vue'
import CompanionWeChatPanel from './CompanionWeChatPanel.vue'
import ControlNativeUiCard from './ControlNativeUiCard.vue'
import { isDesktopHost } from '@/platform/initializePlatform'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
defineProps<{ active: boolean }>()
const desktop = isDesktopHost()
import { useRoute } from 'vue-router'
import { videoReturnLocation } from '@/utils/localSetupPreparation'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { useControlContext } from '@/composables/control/useControlContext'
const { status, actions } = useControlContext()
const route = useRoute()
const statusUsable = computed(() => status.statusLoaded.value && !status.statusError.value)
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioLiquidButton from '@/components/ui/StudioLiquidButton.vue'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { confirmAction } from '@/composables/useConfirm'
import type { ControlService, ControlServiceAction } from '@/api/controlApi'
const { comfyOnline, ttsOnline, ollamaOnline, comfyManaged, ollamaModels, canSubmitService,
  selfHealing, serviceChecking, statusLoaded, statusError, scripts, comfyHost, ttsHost, ttsEngine, activeVoiceEngine,
  llamaOnline, llamaManaged, llamaLabel, voiceNeneLora, voiceNatsumeLora, voiceNeneGpt, voiceNeneSovits, voiceNatsumeGpt, voiceNatsumeSovits, voiceNeneRef, voiceNenePrompt,
  voiceNatsumeRef, voiceNatsumePrompt, autoStartVoice, savingAutoStartVoice, overviewFeedback, imageProvider,
  autoStartVoiceIssue, canSaveAutoStartVoice,
  opBusy, operation, ollamaMeta, voiceConfiguredCount, canRecheckStatus, recheckStatus } = status
const canReleaseLlama = computed(() => canSubmitService.value && llamaManaged.value)
const neneVoiceSchema = computed(() => voiceProfileFieldSchema('nene'))
const natsumeVoiceSchema = computed(() => voiceProfileFieldSchema('natsume'))
function voiceFields(fields: Record<'reference' | 'prompt' | 'lora' | 'gpt' | 'sovits', Ref<string>>) {
  const bindings = Object.entries(fields)
  return computed<UiFormValues>({
    get: () => Object.fromEntries(bindings.map(([key, field]) => [key, field.value])),
    set: values => {
      for (const [key, field] of bindings) {
        const value = values[key]
        if (typeof value === 'string' && value !== field.value) field.value = value
      }
    },
  })
}
const voiceNeneFields = voiceFields({ reference: voiceNeneRef, prompt: voiceNenePrompt,
  lora: voiceNeneLora, gpt: voiceNeneGpt, sovits: voiceNeneSovits })
const voiceNatsumeFields = voiceFields({ reference: voiceNatsumeRef, prompt: voiceNatsumePrompt,
  lora: voiceNatsumeLora, gpt: voiceNatsumeGpt, sovits: voiceNatsumeSovits })
const irodoriMode = computed(() => ttsEngine.value === IRODORI_ENGINE)
const virtualVoiceMode = computed(() => ['system', 'openai-tts', 'off'].includes(ttsEngine.value))
const localScriptVoiceMode = computed(() => ttsEngine.value === 'gpt-sovits')
const { serviceAction, switchMode, saveAutoStartVoice, saveConfig, savingConfig, configSaved, configIssue, configNotice, canCancelOperation, operationCancelling, cancelOperation, readExistingVoices, readingVoices } = actions
const startingService = computed(() => operation.value?.status === 'running' && operation.value.kind.endsWith('-start') ? operation.value.kind.slice(0, -6) : '')
function releaseLlama() {
  if (canReleaseLlama.value) void serviceAction('llama', 'stop')
}
function recovering(key: ControlService) {
  const service = selfHealing.value?.services?.[key === 'voice' ? 'tts' : key]
  return Boolean(service?.managed && service.restarting)
}

function confirmingStart(key: ControlService) {
  return key === 'comfy' && operation.value?.kind === 'comfy-start' && operation.value.status === 'completed'
    && !comfyOnline.value && !status.opDisconnected.value
}

function serviceState(key: ControlService, online: boolean) {
  if (startingService.value === key) return operationCancelling.value ? controlServicesPanelText('cancelPending') : controlServicesPanelText('starting')
  if (!statusUsable.value) return statusError.value ? controlServicesPanelText('unconfirmed') : controlServicesPanelText('checking')
  if (confirmingStart(key)) return controlServicesPanelText('confirming')
  if (key === 'voice' && virtualVoiceMode.value) {
    if (ttsEngine.value === 'off') return controlServicesPanelText('off')
    if (ttsEngine.value === 'openai-tts') return online ? controlServicesPanelText('configured') : controlServicesPanelText('needsConfig')
    return online ? controlServicesPanelText('available') : controlServicesPanelText('needsCheck')
  }
  if (online) return controlServicesPanelText('connected')
  if (recovering(key)) return controlServicesPanelText('recovering')
  if (key === 'llama') return llamaManaged.value ? controlServicesPanelText('unavailable') : controlServicesPanelText('onDemand')
  if (key === 'comfy') return controlServicesPanelText('disconnected')
  if (key === 'voice' && localScriptVoiceMode.value && !scripts.value.voiceStart) return controlServicesPanelText('needsConfig')
  return key === 'ollama' ? controlServicesPanelText('disconnected') : controlServicesPanelText('inactive')
}
// The runtime launches ComfyUI directly and can only stop its own process.
const canStopComfy = computed(() => statusUsable.value && comfyOnline.value && comfyManaged.value)
const comfyDetail = computed(() => {
  const usage = imageProvider.value === 'comfy' ? controlServicesPanelText('comfyUsage') : controlServicesPanelText('compatibility')
  if (!statusUsable.value || !comfyOnline.value) return usage
  return usage + (comfyManaged.value ? controlServicesPanelText('managed') : controlServicesPanelText('manual'))
})
const serviceStopLabels = computed<Record<string, string>>(() => ({
  comfy: controlServicesPanelText('comfyService'),
  voice: controlServicesPanelText('voiceService'),
}))

async function confirmServiceAction(service: ControlService, action: ControlServiceAction): Promise<void> {
  if (action !== 'stop') { serviceAction(service, action); return }
  const owner = runtimeResourceIdentity()
  const label = serviceStopLabels.value[service] || service
  const confirmed = await confirmAction({
    title: controlServicesPanelText('confirmStop', { label }),
    message: controlServicesPanelText('interrupt'),
    confirmLabel: controlServicesPanelText('stopService'),
    danger: true,
  })
  if (!confirmed) return
  if (service === 'comfy' && (!canStopComfy.value || owner !== runtimeResourceIdentity())) {
    recheckStatus()
    return
  }
  serviceAction(service, action)
}

const requestedService = computed(() => route.query.engine === 'video' || imageProvider.value === 'comfy' && ['anima', 'krea2'].includes(String(route.query.engine)) ? 'comfy' : '')
const requestedEngineLabel = computed(() => ({ anima: controlServicesPanelText('anima'), krea2: controlServicesPanelText('krea'), video: controlServicesPanelText('video') } as Record<string, string>)[String(route.query.engine)] || controlServicesPanelText('current'))
const serviceCards = computed<Array<{ key: ControlService; name: string; tech?: string; icon: ArchiveIconName; online: boolean; detail: string }>>(() => [
  { key: 'llama', name: controlServicesPanelText('llama'), tech: 'llama.cpp', icon: 'chat', online: llamaOnline.value, detail: llamaLabel.value || controlServicesPanelText('onDemand') },
  { key: 'comfy', name: controlServicesPanelText('comfyService'), tech: 'ComfyUI', icon: 'model', online: comfyOnline.value, detail: comfyDetail.value },
  {
    key: 'voice',
    name: controlServicesPanelText('voiceName'),
    tech: activeVoiceEngine.value,
    icon: 'sound',
    online: ttsOnline.value,
    detail: ttsEngine.value === 'system'
      ? controlServicesPanelText('noLocalService')
      : ttsEngine.value === 'openai-tts'
        ? (ttsOnline.value ? controlServicesPanelText('cloudReady') : controlServicesPanelText('cloudNeedsConfig'))
        : ttsEngine.value === 'off'
          ? controlServicesPanelText('voiceOff')
          : irodoriMode.value ? (ttsOnline.value ? controlServicesPanelText('irodoriConnected') : controlServicesPanelText('irodoriUnknown'))
            : controlServicesPanelText('configuredRatio', { voiceConfiguredCount: voiceConfiguredCount.value }),
  },
  { key: 'ollama', name: controlServicesPanelText('ollama'), tech: 'Ollama', icon: 'chat', online: ollamaOnline.value, detail: ollamaOnline.value ? ollamaMeta.value : controlServicesPanelText('onDemand') },
])
</script>

<style scoped>
.service-bento-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-3);
}
.service-bento-card {
  display: grid;
  grid-template-rows: auto 1fr auto;
  gap: var(--s-3);
  padding: var(--s-4);
  background: var(--bg-base);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.service-bento-card:hover {
  border-color: var(--border-strong);
}
.service-card-top {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  min-width: 0;
}
.service-card-icon {
  display: inline-grid;
  place-items: center;
  flex: none;
  inline-size: 34px;
  block-size: 34px;
  border-radius: var(--r-md);
  border: 1px solid color-mix(in srgb, var(--accent) 24%, var(--border-soft));
  background: var(--accent-soft);
  color: var(--accent);
}
.service-card-icon .archive-icon {
  width: 17px;
  height: 17px;
}
.service-bento-card .service-row-copy {
  flex: 1;
  min-width: 0;
}
.service-bento-card .service-row-name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
  margin: 0;
  font-size: var(--fs-label);
  font-weight: 600;
}
.service-bento-card .service-row-actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--s-2);
  padding-top: var(--s-3);
  border-top: 1px solid var(--border-soft);
}
.service-bento-card .service-row-actions:empty {
  display: none;
}
.service-channels-stack {
  display: grid;
  gap: var(--s-4);
  padding-top: var(--s-3);
}
.service-channels-stack :deep(.panel-card) {
  padding: var(--s-4) 0 0;
  border: 0;
  border-top: 1px solid var(--border-soft);
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
.service-channels-stack :deep(.panel-card:first-child) {
  padding-top: 0;
  border-top: 0;
}
@media (max-width: 768px) {
  .service-bento-grid {
    grid-template-columns: 1fr;
  }
}
/* Keep status tiles scannable; full detail remains available on hover/focus. */
.status-tile-detail,
.mode-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}
.service-tech-tag {
  padding: 1px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: var(--fs-mono-xs);
  font-weight: 400;
}
.service-state {
  flex-shrink: 0;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  padding: 0.2rem var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 500;
}
.service-state::before {
  content: "";
  inline-size: 6px;
  block-size: 6px;
  border-radius: var(--r-pill);
  border: 1.5px solid currentColor;
  flex: none;
}
.service-state[data-online="true"] {
  border-color: color-mix(in srgb, var(--success) 38%, transparent);
  background: color-mix(in srgb, var(--success) 12%, var(--bg-surface));
  color: var(--success-text);
  font-weight: 600;
}
.service-state[data-online="true"]::before {
  border: 0;
  background: currentColor;
}
</style>
