<template>
  <details class="room-model-settings" open>
    <StudioDisclosureSummary>{{ chatRoomModelsText('model') }}</StudioDisclosureSummary>
    <div data-disclosure-content class="model-controls">
      <div class="provider-switch studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="chatRoomModelsText('source')">
        <AnimatedSelection />
        <button v-if="isLocalHost" type="button" :class="{ active: chatProvider === 'strata' }"
          :aria-pressed="chatProvider === 'strata'" :disabled="busy"
          :aria-label="chatRoomModelsText('chooseStrata')" @click="emit('set-provider', 'strata')">{{ chatRoomModelsText('qwen') }}</button>
        <button
          type="button"
          :class="{ active: chatProvider === 'local' }"
          :aria-pressed="chatProvider === 'local'"
          :disabled="busy"
          @click="emit('set-provider', 'local')"
        >{{ chatRoomModelsText('ollama') }}</button>
        <button
          type="button"
          :class="{ active: chatProvider === 'api' }"
          :aria-pressed="chatProvider === 'api'"
          :disabled="busy"
          @click="emit('set-provider', 'api')"
        >{{ chatRoomModelsText('api') }}</button>
        <button v-if="isLocalHost" type="button" :class="{ active: chatProvider === 'chatgpt' }"
          :aria-pressed="chatProvider === 'chatgpt'" :disabled="busy" @click="emit('set-provider', 'chatgpt')">ChatGPT</button>
        <button v-if="isLocalHost" type="button" :class="{ active: chatProvider === 'muse' }"
          :aria-pressed="chatProvider === 'muse'" :disabled="busy" @click="emit('set-provider', 'muse')">Muse</button>
      </div>
      <div v-if="chatProvider === 'strata'" class="provider-model-controls">
        <AsyncPanel class="model-select" :loader="loadChatModelPicker" :label="chatRoomModelsText('profiles')" v-slot="{ component }"><component :is="component"
          :model-value="strataPickerValue"
          :disabled="busy || !!strataAction"
          :label="chatRoomModelsText('chooseProfile')"
          :placeholder="chatRoomModelsText('detectProfile')"
          :options="strataProfileOptions"
          @update:model-value="onSelectStrataProfile(String($event))"
        /></AsyncPanel>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="busy || !!strataAction" @click="emit('refresh-local')">{{ chatRoomModelsText('redetect') }}</button>
        <p class="local-model-help" role="status">{{ strataSummaryLine }}</p>
        <button v-if="strataReady === true" class="btn btn-ghost btn-sm" type="button" :disabled="busy || !!strataAction"
          @click="emit('strata-action', 'stop')">{{ chatRoomModelsText('release') }}</button>
        <template v-else-if="strataSwitching">
          <button class="btn btn-primary btn-sm" type="button" :disabled="busy || !!strataAction"
            @click="emit('strata-action', 'start')">{{ chatRoomModelsText('switchStart') }}</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="busy || !!strataAction"
            @click="emit('strata-action', 'stop')">{{ chatRoomModelsText('stop') }}</button>
        </template>
        <button v-else-if="strataReady === false" class="btn btn-primary btn-sm" type="button" :disabled="busy || !!strataAction"
          @click="emit('strata-action', 'start')">{{ chatRoomModelsText('start') }}</button>
        <p class="local-model-help">{{ strataFootNote }}</p>
        <p v-if="strataError" class="local-model-help" role="alert">{{ strataError }}</p>
      </div>
      <div v-else-if="chatProvider === 'local'" v-content-motion:right="chatProvider" class="provider-model-controls">
        <AsyncPanel class="model-select" :loader="loadChatModelPicker" :label="chatRoomModelsText('localPicker')" v-slot="{ component }"><component :is="component"
          :model-value="currentModel"
          :disabled="busy || !ollamaOnline || !models.length"
          :label="chatRoomModelsText('chooseLocal')"
          :placeholder="ollamaOnline ? (models.length ? chatRoomModelsText('search') : chatRoomModelsText('noModels')) : chatRoomModelsText('offline')"
          :options="models.map(m => ({ value: m.name, label: m.name + (m.parameters ? ' · ' + m.parameters : '') }))"
          @update:model-value="emit('update:currentModel', String($event))"
        /></AsyncPanel>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="busy || checkingLocal" @click="emit('refresh-local')">{{ checkingLocal ? chatRoomModelsText('checking') : chatRoomModelsText('redetect') }}</button>
        <p v-if="localStatusText" class="local-model-help" role="status">{{ localStatusText }}</p>
      </div>
      <div v-else-if="chatProvider === 'chatgpt'" v-content-motion:right="chatProvider" class="provider-model-controls chatgpt-model-controls">
        <p v-if="!isLocalHost" class="local-model-help" role="status">{{ chatRoomModelsText('hostOnly') }}</p>
        <AsyncPanel v-else-if="chatGpt" class="chatgpt-settings-loader" :loader="loadChatGptPlanSettings" :label="chatRoomModelsText('planSettings')" v-slot="{ component }">
          <component :is="component" :auth="chatGpt" :busy="busy" @switch-api="emit('set-provider', 'api')" />
        </AsyncPanel>
      </div>
      <div v-else-if="chatProvider === 'muse'" v-content-motion:right="chatProvider" class="provider-model-controls">
        <p class="local-model-help" role="status">{{ museStatusText }}</p>
        <p v-if="museStatus?.available && !museStatus.receiving" class="local-model-help">{{ chatRoomModelsText('museHelp') }}</p>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="busy || checkingMuse" @click="emit('refresh-muse')">{{ chatRoomModelsText('checkMuse') }}</button>
        <StudioCopyButton v-if="museStatus?.transport" class="btn btn-ghost btn-sm" :label="chatRoomModelsText('copyInstructions')"
          :content-key="museInstructions" :action="() => copyText(museInstructions)" />
        <RouterLink v-if="isLocalHost && !museStatus?.available" class="btn btn-ghost btn-sm" to="/control#control-inference">{{ chatRoomModelsText('remoteSettings') }}</RouterLink>
      </div>
      <div v-else v-content-motion:right="chatProvider" class="provider-model-controls api-model-controls">
        <StudioTooltip anchor :content="busy ? chatRoomModelsText('busy') : apiConfigured || useHostConfig ? chatRoomModelsText('editConfig') : chatRoomModelsText('configure')">
        <button
          class="btn btn-ghost api-settings-toggle"
          type="button"
          :aria-expanded="apiSettingsOpen"
          :disabled="busy"
          @click="emit('toggle-api-settings')"
        >
          <span class="studio-control-label">{{ useHostConfig ? (hostApiModel || chatRoomModelsText('hostModel')) : (apiConfigured ? (apiModel==='huiyu-local'?chatRoomModelsText('localChat'):apiModel) : chatRoomModelsText('configureChat')) }}</span>
          <ArchiveIcon name="gear" />
        </button>
        </StudioTooltip>
      </div>
      <details class="model-more-settings" @toggle="onMoreToggle">
        <StudioDisclosureSummary>{{ chatRoomModelsText('more') }}</StudioDisclosureSummary>
        <div v-if="moreRevealed" class="model-more-body" data-disclosure-content>
          <template v-if="supportsRoomTools(chatProvider) || chatProvider === 'muse'">
            <StudioTooltip anchor :content="chatProvider === 'muse' ? chatRoomModelsText('drawingHelp') : chatRoomModelsText('shared')">
              <button class="btn btn-ghost btn-sm" type="button" :aria-pressed="companionTools" :disabled="toolsSaving" :aria-busy="toolsSaving" :data-loading="toolsSaving || undefined" @click="emit('update:companion-tools', !companionTools)">{{ chatRoomModelsText('roomTools', { value: companionTools ? chatRoomModelsText('on') : chatRoomModelsText('off') }) }}</button>
            </StudioTooltip>
          </template>
          <template v-if="supportsRoomTools(chatProvider)">
            <ChatToolPermissions />
            <StudioTooltip :content="reasoningHint">
              <div class="thinking-group" :tabindex="reasoningHint ? 0 : undefined" :aria-label="reasoningHint ? chatRoomModelsText('reasoningHelp') : undefined">
                <span class="thinking-title">{{ chatRoomModelsText('reasoning') }}</span>
                <div class="thinking-segments studio-segments studio-segments--compact" role="radiogroup" :aria-label="chatRoomModelsText('effort')">
                  <AnimatedSelection />
                  <button v-for="opt in reasoningOptions" :key="opt.value" type="button" role="radio"
                    :aria-checked="reasoning === opt.value" :class="{ active: reasoning === opt.value }" :disabled="busy"
                    @click="emit('reasoning-change', opt.value)">{{ opt.label }}</button>
                </div>
              </div>
            </StudioTooltip>
          </template>
          <slot />
        </div>
      </details>
    </div>
  </details>
</template>

<script setup lang="ts">
import { chatRoomModelsText } from '@/i18n/chatRoomModels'

import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ChatToolPermissions from '@/components/ChatToolPermissions.vue'
import { useCompanionToolPermissions } from '@/composables/chat/executeCompanionTool'
const { saving: toolsSaving } = useCompanionToolPermissions()
import { computed, ref } from 'vue'
import { museInboxInstructions } from '@/utils/museInboxInstructions'
import { chatApiVendorFor, supportsRoomTools } from '@/config/chatApi'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import { copyText } from '@/utils/clipboard'
import type { MuseChatStatus } from '@/types/companion'
import type { StrataProfileInfo, StrataStatus } from '@/api/chatApi'
import type { ChatGptAuthController } from '@/composables/chat/useChatGptAuth'
import type { ChatProvider } from '@/composables/chat/chatStorageState'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
const loadChatModelPicker = () => import('@/components/ChatModelPicker.vue')
const loadChatGptPlanSettings = () => import('@/components/ChatGptPlanSettings.vue')
const moreRevealed = ref(false)
function onMoreToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) moreRevealed.value = true
}

const reasoningOptions = computed(() => [
  { value: 'off', label: chatRoomModelsText('offLevel') },
  { value: 'low', label: chatRoomModelsText('low') },
  { value: 'medium', label: chatRoomModelsText('medium') },
  { value: 'high', label: chatRoomModelsText('high') },
] as const)

const props = defineProps<{
  chatProvider: ChatProvider
  isLocalHost: boolean
  strataReady: boolean | null
  strataAction: 'start' | 'stop' | null
  strataStatusText: string
  strataError: string
  strataProfile: string
  strataProfiles: StrataProfileInfo[]
  strataStatus: StrataStatus | null
  strataRunningLabel: string | null
  strataSwitching: boolean
  museStatus: MuseChatStatus | null
  museStatusText: string
  checkingMuse: boolean
  chatGpt?: ChatGptAuthController
  busy: boolean
  ollamaOnline: boolean
  localStatusText?: string
  checkingLocal?: boolean
  models: Array<{ name: string; parameters?: string }>
  currentModel: string
  reasoning: string
  companionTools?: boolean
  webSearchEnabled?: boolean
  apiSettingsOpen: boolean
  useHostConfig: boolean
  hostApiModel: string
  hostApiBaseUrl?: string
  apiConfigured: boolean
  apiModel: string
  apiBaseUrl?: string
}>()

const museInstructions = computed(() => museInboxInstructions(props.museStatus?.transport === 'tailscale'))

const reasoningHint = computed(() => {
  if (props.chatProvider === 'strata') return undefined
  if (props.chatProvider === 'chatgpt') return chatRoomModelsText('defaultReasoning')
  const model = props.useHostConfig ? props.hostApiModel : props.apiModel
  const vendor = chatApiVendorFor((props.useHostConfig ? props.hostApiBaseUrl : props.apiBaseUrl) || '', model)
  const tools = props.companionTools || props.webSearchEnabled
  if (vendor === 'groq') return chatRoomModelsText('groqDefault')
  if (vendor === 'deepseek' && tools) return chatRoomModelsText('disableForTools')
  if (vendor === 'gemini' && (model.startsWith('gemini-3') || model.startsWith('gemini-2.5-pro'))) return chatRoomModelsText('minimum')
  if ((vendor === 'kimi' && model.startsWith('kimi-k2.6')) || (vendor === 'qwen' && model.startsWith('qwen'))) return chatRoomModelsText('levelsOn')
  if (vendor === 'openai' && tools && (model.startsWith('gpt-6-luna') || model.startsWith('gpt-6-sol'))) return chatRoomModelsText('toolsNoReasoning')
  return undefined
})

const STRATA_AUTO_VALUE = '__auto__'

function formatContextK(tokens: number | null | undefined): string {
  if (!tokens || tokens <= 0) return ''
  if (tokens >= 1_048_576) return `${Math.round(tokens / 1_048_576)}M`
  return `${Math.round(tokens / 1024)}K`
}

const strataPickerValue = computed(() => props.strataProfile || STRATA_AUTO_VALUE)

const strataProfileOptions = computed(() => {
  const runningId = props.strataStatus?.runningProfile ?? null
  const autoLabel = props.strataStatus?.running && props.strataRunningLabel
    ? chatRoomModelsText('detectRunning', { strataRunningLabel: props.strataRunningLabel })
    : chatRoomModelsText('auto')
  const items: Array<{ value: string; label: string }> = [{ value: STRATA_AUTO_VALUE, label: autoLabel }]
  for (const profile of props.strataProfiles) {
    const tags: string[] = []
    const ctx = formatContextK(profile.context)
    if (ctx) tags.push(ctx)
    if (profile.vision) tags.push(chatRoomModelsText('vision'))
    if (profile.id === runningId) tags.push(chatRoomModelsText('running'))
    else if (!profile.available) tags.push(chatRoomModelsText('missingWeights'))
    items.push({
      value: profile.id,
      label: tags.length ? `${profile.label} · ${tags.join(' · ')}` : profile.label,
    })
  }
  return items
})

const selectedStrataProfileInfo = computed(() => {
  const activeId = props.strataProfile || props.strataStatus?.profile || ''
  return props.strataProfiles.find(profile => profile.id === activeId) ?? null
})

const strataSummaryLine = computed(() => {
  const parts: string[] = []
  const info = selectedStrataProfileInfo.value
  const ctx = formatContextK(props.strataReady ? props.strataStatus?.context : info?.context ?? props.strataStatus?.context)
  if (ctx) parts.push(ctx)
  if (info?.kv) parts.push(`KV ${info.kv}`)
  if (props.strataReady ? props.strataStatus?.vision : info?.vision) parts.push(chatRoomModelsText('visionSupported'))
  parts.push(props.strataStatusText)
  return parts.join(' · ')
})

const strataFootNote = computed(() => {
  const info = selectedStrataProfileInfo.value
  const scope = info?.sharedHarness
    ? chatRoomModelsText('sharedProfile')
    : info
      ? chatRoomModelsText('independent', { id: info.id })
      : chatRoomModelsText('localScan')
  if (props.strataSwitching) return chatRoomModelsText('switchHelp', { scope })
  return `${scope}${props.strataReady ? chatRoomModelsText('stopHelp') : chatRoomModelsText('loadHelp')}`
})

function onSelectStrataProfile(value: string) {
  emit('update:strata-profile', value === STRATA_AUTO_VALUE ? '' : value)
}

const emit = defineEmits<{
  (e: 'set-provider', provider: ChatProvider): void
  (e: 'strata-action', action: 'start' | 'stop'): void
  (e: 'update:strata-profile', profile: string): void
  (e: 'update:currentModel', model: string): void
  (e: 'reasoning-change', level: 'off' | 'low' | 'medium' | 'high'): void
  (e: 'toggle-api-settings'): void
  (e: 'refresh-local'): void
  (e: 'refresh-muse'): void
  (e: 'update:companion-tools', enabled: boolean): void
}>()
</script>

<style scoped>
.provider-model-controls { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); min-width:0; }
.chatgpt-model-controls { width:100%; }
.chatgpt-settings-loader { width:100%; min-width:0; }
.provider-model-controls .model-select { flex:1; min-width:min(180px,100%); max-width:none; }
/* This deferred panel becomes one model field; keep its loading frame at that field's size. */
.model-select[aria-busy='true'] :deep(.async-panel-feedback) { min-height:var(--control-height); padding:var(--s-2) var(--s-3); border-radius:var(--r-md); font:500 var(--fs-body-sm)/var(--lh-label) var(--font-sans); }
.model-select :deep(.async-panel-failure) { min-height:var(--control-height); padding:0; }
.model-select :deep(.async-panel-failure .archive-state-panel) { min-height:0; margin:0; padding:var(--s-2) var(--s-3); }
.model-select :deep(.async-panel-failure .archive-state-mark) { display:none; }
.model-select[aria-busy='true'] :deep(.async-panel-loading) { width:100%; min-width:0; overflow:hidden; line-height:inherit; white-space:nowrap; }
.model-select[aria-busy='true'] :deep(.studio-orbit-spinner) { flex:none; width:22px; height:22px; }
@media (pointer:coarse) { .model-select[aria-busy='true'] :deep(.async-panel-feedback) { min-height:46px; } }
.api-model-controls > :deep(.studio-tooltip-anchor) { width:100%; min-width:0; }
.api-settings-toggle { width:100%; min-width:0; max-width:100%; justify-content:space-between; text-align:left; }
.api-settings-toggle > span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.local-model-help { flex-basis:100%; margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:1.6; }
.model-more-settings { flex-basis:100%; color:var(--text-secondary); font-size:var(--fs-label-sm); }
.model-more-settings > summary { cursor:pointer; }
.model-more-body { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-3); padding-top:var(--s-2); }
</style>
