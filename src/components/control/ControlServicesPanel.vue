<template>
<div class="control-panel-stack">
      <section id="control-service-status" class="control-overview" :aria-label="controlServicesPanelText('connection')" tabindex="-1" :aria-busy="serviceChecking || (!statusLoaded && !statusError)">
        <div class="overview-heading"><div><h2>{{ overviewFeedback.title }}</h2><p>{{ overviewFeedback.note }}</p></div><button class="btn btn-ghost btn-sm" type="button" :disabled="!canRecheckStatus" :aria-busy="serviceChecking" @click="recheckStatus"><ArchiveIcon name="refresh" />{{ serviceChecking ? controlServicesPanelText('checking') : controlServicesPanelText('recheck') }}</button></div>
        <p v-if="requestedService" class="service-context">{{ controlServicesPanelText('requiresComfy', { requestedEngineLabel }) }}</p>
        <RouterLink v-if="route.query.engine === 'video'" class="btn btn-quiet btn-sm" :to="videoReturnLocation(route.query)">{{ controlServicesPanelText('returnVideo') }}</RouterLink>
        <div class="status-wall service-rows">
          <article v-for="service in serviceCards" :key="service.key" :id="`control-service-${service.key}`" class="status-tile service-row" tabindex="-1" :aria-labelledby="`control-service-${service.key}-heading`"
            :class="{ 'service-required': requestedService === service.key }" :data-state="!statusUsable ? 'checking' : service.online ? 'on' : 'off'">
            <div class="service-row-copy"><h3 :id="`control-service-${service.key}-heading`" class="status-tile-head service-row-name"><ArchiveIcon :name="service.icon" />{{ service.name }}</h3><p class="status-tile-detail" :title="service.detail">{{ service.detail }}</p></div>
            <strong class="service-state" :data-online="statusUsable && service.online">{{ serviceState(service.key, service.online) }}</strong>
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
      <CompanionQqPanel v-if="desktop" :active="active" />
      <CompanionWeChatPanel v-if="desktop" :active="active" />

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
          <p v-else-if="pendingAutoStartVoice !== null" class="field-help" role="status">
            {{ serviceChecking ? controlServicesPanelText('verifying') : controlServicesPanelText('saveUnknown') }}
          </p>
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
  pendingAutoStartVoice, autoStartVoiceIssue, canSaveAutoStartVoice,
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
const serviceCards = computed<Array<{ key: ControlService; name: string; icon: ArchiveIconName; online: boolean; detail: string }>>(() => [
  { key: 'llama', name: controlServicesPanelText('llama'), icon: 'chat', online: llamaOnline.value, detail: llamaLabel.value || controlServicesPanelText('onDemand') },
  { key: 'comfy', name: 'ComfyUI', icon: 'model', online: comfyOnline.value, detail: comfyDetail.value },
  {
    key: 'voice',
    name: controlServicesPanelText('voiceName', { activeVoiceEngine: activeVoiceEngine.value }),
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
  { key: 'ollama', name: controlServicesPanelText('ollama'), icon: 'chat', online: ollamaOnline.value, detail: ollamaOnline.value ? ollamaMeta.value : controlServicesPanelText('onDemand') },
])
</script>

<style scoped>
/* Keep status tiles scannable; full detail remains available on hover/focus. */
.status-tile-detail,
.mode-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}
.service-state {
  flex-shrink: 0;
  white-space: nowrap;
  padding: 0.2rem var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
}
.service-state[data-online='true'] {
  color: var(--success-text);
  border-color: var(--border-strong);
}
</style>
