<template>
  <section class="rcs-panel room-tool-panel" aria-labelledby="roomChatSettingsTitle">
    <header class="room-tool-heading rcs-head">
      <div class="rcs-head-title">
        <h2 id="roomChatSettingsTitle">{{ c('settings') }}</h2>
        <span class="rcs-live-status" :data-ready="chatReady || undefined">
          <i class="rcs-live-dot" aria-hidden="true" />
          <span class="rcs-live-text">{{ activeModelSummary }}</span>
        </span>
      </div>
      <button class="btn btn-quiet btn-icon" type="button" :aria-label="c('closeSettings')" @click="emit('close')">
        <ArchiveIcon name="close" />
      </button>
    </header>

    <div class="rcs-shell">
      <nav class="rcs-nav" role="tablist" :aria-label="m('navAria')">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          :id="`rcs-tab-${tab.id}`"
          type="button"
          role="tab"
          class="rcs-nav-item"
          :aria-selected="activeTab === tab.id"
          :aria-controls="`rcs-pane-${tab.id}`"
          @click="activeTab = tab.id"
        >
          <span class="rcs-nav-label">{{ tab.label }}</span>
          <span class="rcs-nav-summary">{{ tab.summary }}</span>
        </button>
      </nav>

      <div class="rcs-body room-tool-body">
        <!-- 1. 模型与连接 -->
        <div
          v-show="activeTab === 'connection'"
          id="rcs-pane-connection"
          role="tabpanel"
          aria-labelledby="rcs-tab-connection"
          class="rcs-pane"
        >
          <div class="rcs-section">
            <div class="rcs-section-head">
              <h3>{{ m('source') }}</h3>
              <span class="rcs-state-caption" :data-ready="chatReady || undefined">
                {{ chatReady ? m('statusReady') : m('statusPending') }}
              </span>
            </div>

            <div class="rcs-provider-switch studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="m('source')">
              <AnimatedSelection />
              <button
                type="button"
                :class="{ active: chatProvider === 'api' }"
                :aria-pressed="chatProvider === 'api'"
                :disabled="busy"
                @click="emit('set-provider', 'api')"
              >{{ m('api') }}</button>
              <button
                v-if="isLocalHost"
                type="button"
                :class="{ active: chatProvider === 'chatgpt' }"
                :aria-pressed="chatProvider === 'chatgpt'"
                :disabled="busy"
                @click="emit('set-provider', 'chatgpt')"
              >ChatGPT</button>
              <button
                type="button"
                :class="{ active: chatProvider === 'local' }"
                :aria-pressed="chatProvider === 'local'"
                :disabled="busy"
                @click="emit('set-provider', 'local')"
              >{{ m('ollama') }}</button>
              <button
                v-if="isLocalHost"
                type="button"
                :class="{ active: chatProvider === 'muse' }"
                :aria-pressed="chatProvider === 'muse'"
                :disabled="busy"
                @click="emit('set-provider', 'muse')"
              >Muse</button>
            </div>
          </div>

          <div v-if="chatProvider === 'api'" v-content-motion:right="chatProvider" class="rcs-channel-stage">
            <div v-if="hasActiveApiConfig" class="rcs-connection-summary">
              <div class="rcs-connection-copy">
                <strong class="rcs-connection-model">{{ activeApiDisplayModel }}</strong>
                <span class="rcs-connection-meta">{{ activeApiSubline }}</span>
              </div>
              <StudioTooltip :content="busy ? m('busy') : undefined">
                <button
                  class="btn btn-ghost btn-sm"
                  type="button"
                  :aria-expanded="showApiEditor"
                  :disabled="busy"
                  @click="emit('toggle-api-settings')"
                >{{ showApiEditor ? m('collapseEditor') : m('editConfig') }}</button>
              </StudioTooltip>
            </div>

            <div v-if="showApiEditor" class="rcs-editor-slot">
              <AsyncPanel :loader="loadChatApiSettings" :label="c('apiModelSettings')" v-slot="{ component: apiComponent }">
                <component
                  :is="apiComponent"
                  :vendor="apiVendor"
                  :base-url="apiBaseUrl"
                  :model="apiModel"
                  :api-key="apiKey"
                  :credentials-loading="credentialsLoading"
                  :busy="busy"
                  :hint="apiConfigHint"
                  :is-local-host="isLocalHost"
                  :host-configured="hostApiConfigured"
                  :host-model="hostApiModel"
                  @update:vendor="emit('update:apiVendor', $event)"
                  @update:base-url="emit('update:apiBaseUrl', $event)"
                  @update:model="emit('update:apiModel', $event)"
                  @update:api-key="emit('update:apiKey', $event)"
                  @save="emit('save-api')"
                  @clear-key="emit('clear-api-key')"
                  @save-host="emit('save-host')"
                  @clear-host="emit('clear-host')"
                />
              </AsyncPanel>
            </div>
          </div>

          <div v-else-if="chatProvider === 'chatgpt'" v-content-motion:right="chatProvider" class="rcs-channel-stage">
            <p v-if="!isLocalHost" class="rcs-hint" role="status">{{ m('hostOnly') }}</p>
            <AsyncPanel v-else-if="chatGpt" class="rcs-async-block" :loader="loadChatGptPlanSettings" :label="m('planSettings')" v-slot="{ component }">
              <component :is="component" :auth="chatGpt" :busy="busy" @switch-api="emit('set-provider', 'api')" />
            </AsyncPanel>
          </div>

          <div v-else-if="chatProvider === 'local'" v-content-motion:right="chatProvider" class="rcs-channel-stage">
            <p class="rcs-hint">{{ m('localSectionHint') }}</p>
            <div class="rcs-inline-bar">
              <AsyncPanel class="rcs-model-picker" :loader="loadChatModelPicker" :label="m('localPicker')" v-slot="{ component }">
                <component
                  :is="component"
                  :model-value="currentModel"
                  :disabled="busy || !ollamaOnline || !models.length"
                  :label="m('chooseLocal')"
                  :placeholder="ollamaOnline ? (models.length ? m('search') : m('noModels')) : m('offline')"
                  :options="models.map(item => ({ value: item.name, label: item.name + (item.parameters ? ' · ' + item.parameters : '') }))"
                  @update:model-value="emit('update:currentModel', String($event))"
                />
              </AsyncPanel>
              <button class="btn btn-ghost btn-sm" type="button" :disabled="busy || checkingLocal" @click="emit('refresh-local')">
                {{ checkingLocal ? m('checking') : m('redetect') }}
              </button>
            </div>
            <p v-if="localStatusText" class="rcs-status-note" role="status">{{ localStatusText }}</p>
          </div>

          <div v-else v-content-motion:right="chatProvider" class="rcs-channel-stage">
            <p class="rcs-hint">{{ m('museSectionHint') }}</p>
            <p class="rcs-status-note" role="status">{{ museStatusText }}</p>
            <div class="rcs-action-row">
              <button type="button" class="btn btn-ghost btn-sm" :disabled="busy || checkingMuse" @click="emit('refresh-muse')">
                {{ m('checkMuse') }}
              </button>
              <StudioTooltip v-if="museStatus?.transport" :content="m('museHelp')">
                <StudioCopyButton
                  class="btn btn-ghost btn-sm"
                  :label="m('copyInstructions')"
                  :content-key="museInstructions"
                  :action="() => copyText(museInstructions)"
                />
              </StudioTooltip>
              <RouterLink v-if="isLocalHost && !museStatus?.available" class="btn btn-ghost btn-sm" to="/control#control-inference" @click="emit('close')">
                {{ m('remoteSettings') }}
              </RouterLink>
            </div>
          </div>
        </div>

        <!-- 2. 对话能力 -->
        <div
          v-show="activeTab === 'capabilities'"
          id="rcs-pane-capabilities"
          role="tabpanel"
          aria-labelledby="rcs-tab-capabilities"
          class="rcs-pane"
        >
          <template v-if="supportsTools || chatProvider === 'muse'">
            <div v-if="supportsTools" class="rcs-row rcs-row--stack-narrow">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ m('reasoning') }}</strong>
                <p v-if="reasoningHint" class="rcs-row-desc">{{ reasoningHint }}</p>
              </div>
              <div class="rcs-row-control">
                <div class="studio-segments studio-segments--compact" role="radiogroup" :aria-label="m('effort')">
                  <AnimatedSelection />
                  <button
                    v-for="opt in reasoningOptions"
                    :key="opt.value"
                    type="button"
                    role="radio"
                    :aria-checked="reasoning === opt.value"
                    :class="{ active: reasoning === opt.value }"
                    :disabled="busy"
                    @click="emit('reasoning-change', opt.value)"
                  >{{ opt.label }}</button>
                </div>
              </div>
            </div>

            <div v-if="supportsTools && isLocalHost" class="rcs-row">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ c('webSearch') }}</strong>
                <p class="rcs-row-desc">
                  {{ c('thirdPartySearch') }}
                  <a href="https://github.com/starplatium1129-stack/huiyu" target="_blank" rel="noopener noreferrer" :aria-label="c('sourceAndLicenseLink')">{{ c('sourceAndLicense') }}</a>
                </p>
              </div>
              <div class="rcs-row-control">
                <ToggleSwitch
                  :model-value="webSearchEnabled"
                  :label="c('webSearch')"
                  @update:model-value="emit('update:webSearchEnabled', $event)"
                />
              </div>
            </div>

            <div class="rcs-row">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ m('roomToolsTitle') }}</strong>
                <p class="rcs-row-desc">{{ chatProvider === 'muse' ? m('drawingHelp') : m('shared') }}</p>
              </div>
              <div class="rcs-row-control">
                <ToggleSwitch
                  :model-value="companionTools"
                  :disabled="toolsSaving"
                  :label="m('roomToolsTitle')"
                  @update:model-value="emit('update:companionTools', $event)"
                />
              </div>
            </div>

            <div v-if="supportsTools" class="rcs-subsection">
              <ChatToolPermissions />
            </div>
          </template>

          <p v-else class="rcs-empty-note">{{ m('capabilitiesUnsupported') }}</p>
        </div>

        <!-- 3. 声音与房间 -->
        <div
          v-show="activeTab === 'room'"
          id="rcs-pane-room"
          role="tabpanel"
          aria-labelledby="rcs-tab-room"
          class="rcs-pane"
        >
          <section class="rcs-group" :aria-label="m('groupVoiceOutput')">
            <h3 class="rcs-group-title">{{ m('groupVoiceOutput') }}</h3>

            <div class="rcs-row">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ c(hasCharacterVoice ? 'autoVoice' : 'autoVoiceUnavailable') }}</strong>
              </div>
              <div class="rcs-row-control">
                <ToggleSwitch
                  :model-value="autoVoice"
                  :disabled="!hasCharacterVoice"
                  :label="c('autoVoice')"
                  @update:model-value="emit('update:autoVoice', $event)"
                />
              </div>
            </div>

            <div class="rcs-row rcs-row--slider">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ c('voiceVolume') }}</strong>
                <span class="rcs-tabular-value">{{ volume }}%</span>
              </div>
              <div class="rcs-row-control rcs-slider-control">
                <StudioSlider
                  compact
                  :show-value="false"
                  :model-value="volume"
                  :min="0"
                  :max="100"
                  :step="1"
                  :aria-label="c('voiceVolume')"
                  :value-text="`${volume}%`"
                  @update:model-value="emit('update:volume', $event)"
                />
              </div>
            </div>

            <div class="rcs-row rcs-row--stack-narrow">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ m('voiceEngineTitle') }}</strong>
                <p class="rcs-row-desc">{{ voiceEngineSummary }} · {{ voiceCapabilityLabel }}</p>
              </div>
              <div v-if="isLocalHost" class="rcs-row-control rcs-action-row">
                <button class="btn btn-ghost btn-sm" type="button" @click="emit('open-voice')">{{ c('setupVoice') }}</button>
                <RouterLink class="btn btn-quiet btn-sm" to="/control?section=control-voice" @click="emit('close')">
                  {{ c('advancedVoiceControl') }}
                </RouterLink>
              </div>
            </div>
          </section>

          <section class="rcs-group room-settings-voice" :aria-label="m('groupVoiceInput')">
            <h3 class="rcs-group-title">{{ m('groupVoiceInput') }}</h3>
            <div class="rcs-row">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ m('micTitle') }}</strong>
                <p class="rcs-row-desc">{{ m('micHint') }}</p>
              </div>
              <div class="rcs-row-control">
                <AsyncPanel class="room-speech-popover-loader" :loader="loadSpeechPopover" :label="c('micSettings')" v-slot="{ component: popoverComponent }">
                  <component
                    :is="popoverComponent"
                    :open="speechSettingsOpen"
                    :label="c('micSettings')"
                    side="top"
                    prioritize-position
                    content-class="chat-speech-settings speech-settings-popover"
                    @update:open="emit('update:speechSettingsOpen', $event)"
                    @open-auto-focus="emit('focus-speech-popover', $event)"
                    @close-auto-focus="emit('return-speech-focus', $event)"
                  >
                    <template #trigger>
                      <button class="btn btn-ghost btn-sm" type="button">{{ c('microphone') }}</button>
                    </template>
                    <AsyncPanel v-if="speechSettingsOpen" :loader="loadSpeechInputSettings" :label="c('micSettings')" v-slot="{ component: speechComponent }">
                      <component
                        :is="speechComponent"
                        :data-character="activeChar"
                        @vue:mounted="emit('focus-speech-settings')"
                        @save="emit('speech-settings-saved')"
                        @close="emit('update:speechSettingsOpen', false)"
                      />
                    </AsyncPanel>
                  </component>
                </AsyncPanel>
              </div>
            </div>
          </section>

          <section v-if="roomBackgroundEntry || isLocalHost" class="rcs-group" :aria-label="m('groupRoomAssets')">
            <h3 class="rcs-group-title">{{ m('groupRoomAssets') }}</h3>

            <div v-if="roomBackgroundEntry" class="rcs-row rcs-row--stack-narrow">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ c('background') }}</strong>
                <p class="rcs-row-desc rcs-bg-name">{{ roomBackgroundEntry.image.name }}</p>
                <p v-if="roomBackgroundMissing" class="rcs-row-error" role="status">{{ c('backgroundMissing') }}</p>
              </div>
              <div class="rcs-row-control rcs-action-row">
                <ToggleSwitch
                  :model-value="roomBackgroundEntry.enabled"
                  :label="c('showBackground')"
                  @update:model-value="emit('toggle-background', $event)"
                />
                <button class="btn btn-quiet btn-sm" type="button" @click="emit('clear-background')">{{ c('resetBackground') }}</button>
              </div>
            </div>

            <div v-if="isLocalHost" class="rcs-row">
              <div class="rcs-row-copy">
                <strong class="rcs-row-title">{{ m('importCardTitle') }}</strong>
                <p class="rcs-row-desc">{{ m('importCardHint') }}</p>
              </div>
              <div class="rcs-row-control">
                <button
                  class="btn btn-ghost btn-sm"
                  type="button"
                  :disabled="cardImportLocked"
                  @click="emit('import-card')"
                  @dragover="emit('card-dragover', $event)"
                  @drop="emit('card-drop', $event)"
                >
                  <ArchiveIcon name="character" />{{ m('importCardBtn') }}
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import { chatRoomText as c } from '@/i18n/chatRoom'
import { chatRoomModelsText as m } from '@/i18n/chatRoomModels'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ChatToolPermissions from '@/components/ChatToolPermissions.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import { StudioSlider, ToggleSwitch } from '@/components/chatSettingsControls'
import { useCompanionToolPermissions } from '@/composables/chat/executeCompanionTool'
import { chatApiPreset, chatApiVendorFor, supportsRoomTools, type ApiVendor } from '@/config/chatApi'
import { museInboxInstructions } from '@/utils/museInboxInstructions'
import { copyText } from '@/utils/clipboard'
import type { ChatProvider } from '@/composables/chat/chatStorageState'
import type { ChatGptAuthController } from '@/composables/chat/useChatGptAuth'
import type { ChatRoomBackgroundEntry } from '@/storage/chatPreferences'
import type { MuseChatStatus } from '@/types/companion'

type SettingsTab = 'connection' | 'capabilities' | 'room'

const loadChatModelPicker = () => import('@/components/ChatModelPicker.vue')
const loadChatApiSettings = () => import('@/components/ChatApiSettings.vue')
const loadChatGptPlanSettings = () => import('@/components/ChatGptPlanSettings.vue')
const loadSpeechPopover = () => import('@/components/ui/StudioPopover.vue')
const loadSpeechInputSettings = () => import('@/components/SpeechInputSettings.vue')

const { saving: toolsSaving } = useCompanionToolPermissions()

const props = defineProps<{
  activeChar: string
  chatProvider: ChatProvider
  chatReady: boolean
  busy: boolean
  isLocalHost: boolean
  museStatus: MuseChatStatus | null
  museStatusText: string
  checkingMuse: boolean
  chatGpt?: ChatGptAuthController
  ollamaOnline: boolean
  localStatusText?: string
  checkingLocal?: boolean
  models: Array<{ name: string; parameters?: string }>
  currentModel: string
  reasoning: string
  companionTools: boolean
  webSearchEnabled: boolean
  apiSettingsOpen: boolean
  apiVendor: ApiVendor
  apiBaseUrl: string
  apiModel: string
  apiKey: string
  credentialsLoading: boolean
  apiConfigHint?: string
  useHostConfig: boolean
  hostApiConfigured: boolean
  hostApiModel: string
  hostApiBaseUrl?: string
  apiConfigured: boolean
  hasCharacterVoice: boolean
  autoVoice: boolean
  volume: number
  voiceEngineSummary: string
  voiceCapabilityLabel: string
  speechSettingsOpen: boolean
  roomBackgroundEntry: ChatRoomBackgroundEntry | null
  roomBackgroundMissing: boolean
  cardImportLocked: boolean
}>()

const emit = defineEmits<{
  close: []
  'set-provider': [provider: ChatProvider]
  'update:currentModel': [model: string]
  'refresh-local': []
  'refresh-muse': []
  'toggle-api-settings': []
  'update:apiVendor': [value: ApiVendor]
  'update:apiBaseUrl': [value: string]
  'update:apiModel': [value: string]
  'update:apiKey': [value: string]
  'save-api': []
  'clear-api-key': []
  'save-host': []
  'clear-host': []
  'reasoning-change': [level: 'off' | 'low' | 'medium' | 'high']
  'update:webSearchEnabled': [enabled: boolean]
  'update:companionTools': [enabled: boolean]
  'update:autoVoice': [enabled: boolean]
  'update:volume': [value: number]
  'open-voice': []
  'update:speechSettingsOpen': [open: boolean]
  'focus-speech-popover': [event: Event]
  'return-speech-focus': [event: Event]
  'focus-speech-settings': []
  'speech-settings-saved': []
  'toggle-background': [enabled: boolean]
  'clear-background': []
  'import-card': []
  'card-dragover': [event: DragEvent]
  'card-drop': [event: DragEvent]
}>()

const activeTab = ref<SettingsTab>(props.speechSettingsOpen ? 'room' : 'connection')

watch(() => props.speechSettingsOpen, open => {
  if (open) activeTab.value = 'room'
})
watch(() => props.apiSettingsOpen, open => {
  if (open) activeTab.value = 'connection'
})

const supportsTools = computed(() => supportsRoomTools(props.chatProvider))
const hasActiveApiConfig = computed(() => props.apiConfigured || props.useHostConfig)
const showApiEditor = computed(() => props.apiSettingsOpen || !hasActiveApiConfig.value)

const activeApiDisplayModel = computed(() => {
  if (props.useHostConfig) return props.hostApiModel || m('hostModel')
  if (props.apiModel === 'huiyu-local') return m('localChat')
  return props.apiModel || m('configureChat')
})

const activeApiSubline = computed(() => {
  if (props.useHostConfig) return m('statusHostShared')
  const vendor = chatApiVendorFor(props.apiBaseUrl, props.apiModel)
  const label = chatApiPreset(vendor).label
  try {
    const host = props.apiBaseUrl ? new URL(props.apiBaseUrl).host : ''
    return host ? `${label} · ${host}` : label
  } catch {
    return label || m('statusPersonalApi')
  }
})

const activeModelSummary = computed(() => {
  if (props.chatProvider === 'api') {
    return hasActiveApiConfig.value ? activeApiDisplayModel.value : m('statusPending')
  }
  if (props.chatProvider === 'chatgpt') {
    return props.chatGpt?.ready.value ? `ChatGPT · ${props.chatGpt.selectedModelName.value}` : 'ChatGPT'
  }
  if (props.chatProvider === 'local') {
    return props.currentModel || m('ollama')
  }
  return 'Muse'
})

const reasoningOptions = computed(() => [
  { value: 'off', label: m('offLevel') },
  { value: 'low', label: m('low') },
  { value: 'medium', label: m('medium') },
  { value: 'high', label: m('high') },
] as const)

const reasoningLabel = computed(() =>
  reasoningOptions.value.find(item => item.value === props.reasoning)?.label ?? m('offLevel'),
)

const capabilitiesSummary = computed(() => {
  if (!supportsTools.value && props.chatProvider !== 'muse') return m('off')
  return m('roomToolsSummary', {
    reasoning: reasoningLabel.value,
    tools: props.companionTools ? m('on') : m('off'),
  })
})

const voiceSummaryNav = computed(() =>
  m('voiceSummaryShort', {
    auto: props.autoVoice && props.hasCharacterVoice ? m('on') : m('off'),
    volume: props.volume,
  }),
)

const tabs = computed(() => [
  { id: 'connection' as const, label: m('tabConnection'), summary: activeModelSummary.value },
  { id: 'capabilities' as const, label: m('tabCapabilities'), summary: capabilitiesSummary.value },
  { id: 'room' as const, label: m('tabRoom'), summary: voiceSummaryNav.value },
])

const museInstructions = computed(() => museInboxInstructions(props.museStatus?.transport === 'tailscale'))

const reasoningHint = computed(() => {
  if (props.chatProvider === 'chatgpt') return m('defaultReasoning')
  const model = props.useHostConfig ? props.hostApiModel : props.apiModel
  const vendor = chatApiVendorFor((props.useHostConfig ? props.hostApiBaseUrl : props.apiBaseUrl) || '', model)
  const tools = props.companionTools || props.webSearchEnabled
  if (vendor === 'groq') return m('groqDefault')
  if (vendor === 'deepseek' && tools) return m('disableForTools')
  if (vendor === 'gemini' && (model.startsWith('gemini-3') || model.startsWith('gemini-2.5-pro'))) return m('minimum')
  if ((vendor === 'kimi' && model.startsWith('kimi-k2.6')) || (vendor === 'qwen' && model.startsWith('qwen'))) return m('levelsOn')
  if (vendor === 'openai' && tools && (model.startsWith('gpt-6-luna') || model.startsWith('gpt-6-sol'))) return m('toolsNoReasoning')
  return undefined
})
</script>

<style scoped>
.rcs-panel {
  container: rcs / inline-size;
  width: 100%;
  min-width: 0;
  font-family: var(--font-sans);
}

.rcs-head {
  align-items: center;
  padding: var(--s-3) var(--s-4);
}

.rcs-head-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2) var(--s-3);
  min-width: 0;
}

.rcs-live-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.3;
}

.rcs-live-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
}

.rcs-live-status[data-ready='true'] .rcs-live-dot {
  background: var(--success);
}

.rcs-live-text {
  min-width: 0;
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rcs-shell {
  display: grid;
  grid-template-columns: 196px minmax(0, 1fr);
  min-height: min(460px, calc(100dvh - 180px));
  overflow: hidden;
}

.rcs-nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: var(--s-3);
  border-inline-end: 1px solid var(--border-soft);
  background: var(--bg-base);
}

.rcs-nav-item {
  position: relative;
  display: grid;
  gap: 2px;
  width: 100%;
  min-width: 0;
  padding: var(--s-2) var(--s-3);
  border: 0;
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text-secondary);
  text-align: start;
  cursor: pointer;
  transition: background-color 150ms var(--ease-out), color 150ms var(--ease-out);
}

.rcs-nav-item::before {
  content: '';
  position: absolute;
  inset-block: 8px;
  inset-inline-start: 0;
  width: 3px;
  border-radius: var(--r-pill);
  background: var(--character-accent, var(--accent));
  opacity: 0;
  transform: scaleY(0.5);
  transition: opacity 150ms var(--ease-out), transform 180ms var(--ease-out);
}

.rcs-nav-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.rcs-nav-item[aria-selected='true'] {
  background: var(--bg-elevated);
  color: var(--text-primary);
}

.rcs-nav-item[aria-selected='true']::before {
  opacity: 1;
  transform: scaleY(1);
}

.rcs-nav-label {
  font-size: var(--fs-body-sm);
  font-weight: 600;
  line-height: 1.35;
}

.rcs-nav-summary {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rcs-body {
  padding: var(--s-5);
  gap: var(--s-4);
}

.rcs-pane {
  display: grid;
  align-content: start;
  gap: var(--s-4);
  min-width: 0;
}

.rcs-section {
  display: grid;
  gap: var(--s-2);
  min-width: 0;
}

.rcs-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-2);
}

.rcs-section-head h3,
.rcs-group-title {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
  line-height: 1.4;
}

.rcs-state-caption {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 500;
}

.rcs-state-caption[data-ready='true'] {
  color: var(--success-text);
}

.rcs-provider-switch {
  width: 100%;
}

.rcs-provider-switch :deep(button) {
  flex: 1 1 0;
  min-width: 0;
}

.rcs-channel-stage {
  display: grid;
  gap: var(--s-4);
  min-width: 0;
  padding-top: var(--s-3);
  border-top: 1px solid var(--border-soft);
}

.rcs-connection-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
}

.rcs-connection-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.rcs-connection-model {
  color: var(--text-primary);
  font-size: var(--fs-body-sm);
  font-weight: 600;
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rcs-connection-meta {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rcs-editor-slot {
  min-width: 0;
}

.rcs-async-block {
  width: 100%;
  min-width: 0;
}

.rcs-inline-bar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--s-2);
}

.rcs-model-picker {
  min-width: 0;
}

.rcs-model-picker[aria-busy='true'] :deep(.async-panel-feedback) {
  min-height: var(--control-height);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-md);
  font: 500 var(--fs-body-sm)/var(--lh-label) var(--font-sans);
}

.rcs-hint,
.rcs-status-note,
.rcs-empty-note {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.rcs-empty-note {
  padding: var(--s-4);
  border-radius: var(--r-md);
  background: var(--bg-base);
  font-size: var(--fs-body-sm);
}

.rcs-group {
  display: grid;
  gap: 0;
  min-width: 0;
}

.rcs-group + .rcs-group {
  padding-top: var(--s-4);
  border-top: 1px solid var(--border-soft);
}

.rcs-group-title {
  margin-bottom: var(--s-2);
}

.rcs-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-4);
  min-width: 0;
  padding-block: var(--s-3);
}

.rcs-row + .rcs-row {
  border-top: 1px solid color-mix(in srgb, var(--border-soft) 65%, transparent);
}

.rcs-row-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.rcs-row-title {
  color: var(--text-primary);
  font-size: var(--fs-body-sm);
  font-weight: 500;
  line-height: 1.45;
}

.rcs-row-desc {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.rcs-row-desc a {
  color: var(--character-ink, var(--accent));
  text-decoration: underline;
  text-underline-offset: 3px;
}

.rcs-row-error {
  margin: 2px 0 0;
  color: var(--danger-text);
  font-size: var(--fs-label-xs);
  line-height: 1.45;
}

.rcs-bg-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rcs-row-control {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--s-2);
}

.rcs-row--slider .rcs-row-copy {
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
}

.rcs-tabular-value {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-variant-numeric: tabular-nums;
}

.rcs-slider-control {
  width: min(190px, 46%);
}

.rcs-action-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
}

.rcs-subsection {
  padding-top: var(--s-3);
  border-top: 1px solid var(--border-soft);
}

@container rcs (max-width: 580px) {
  .rcs-shell {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    min-height: 0;
  }

  .rcs-nav {
    flex-direction: row;
    padding: var(--s-2) var(--s-3);
    border-inline-end: 0;
    border-bottom: 1px solid var(--border-soft);
    overflow-x: auto;
  }

  .rcs-nav-item {
    flex: 1 1 0;
    padding: var(--s-2);
    text-align: center;
    justify-items: center;
  }

  .rcs-nav-item::before {
    inset-block: auto 0;
    inset-inline: 16px;
    width: auto;
    height: 2px;
    transform: scaleX(0.5);
  }

  .rcs-nav-item[aria-selected='true']::before {
    transform: scaleX(1);
  }

  .rcs-nav-summary {
    display: none;
  }

  .rcs-body {
    padding: var(--s-4);
  }

  .rcs-row--stack-narrow {
    flex-direction: column;
    align-items: stretch;
    gap: var(--s-2);
  }

  .rcs-row--stack-narrow .rcs-row-control {
    justify-content: flex-start;
  }

  .rcs-slider-control {
    width: min(160px, 48%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .rcs-nav-item,
  .rcs-nav-item::before {
    transition: none;
  }
}
</style>
