<template>
  <form class="api-settings" novalidate @submit="handleSubmit">
    <div class="api-field">
      <span class="api-field-head api-provider-head">
        <span class="api-field-label-group">
          <label :for="id + '-vendor'">{{ chatRoomApiText('provider') }}</label>
          <StudioTooltip side="bottom" :content="chatRoomApiText(providerHelp[preset.value])">
            <button type="button" class="api-help-dot" :aria-label="chatRoomApiText('providerHelp')">?</button>
          </StudioTooltip>
        </span>
        <span v-if="preset.keyUrl || preset.docsUrl" class="api-help-links">
          <a v-if="preset.keyUrl" :href="preset.keyUrl" target="_blank" rel="noopener noreferrer" :aria-label="chatRoomApiText('getKeyNewWindow')">{{ chatRoomApiText('getKey') }}</a>
          <a v-if="preset.docsUrl" :href="preset.docsUrl" target="_blank" rel="noopener noreferrer" :aria-label="chatRoomApiText('docsNewWindow')">{{ chatRoomApiText('docs') }}</a>
        </span>
      </span>
      <StudioSelect :id="id + '-vendor'" :model-value="vendor" :label="chatRoomApiText('provider')" :groups="providerGroups" :disabled="locked"
        @update:model-value="selectVendor($event as ApiVendor)" />
    </div>

    <div v-if="needsKey" class="api-field">
      <span class="api-field-head">
        <label :for="id + '-key'">{{ chatRoomApiText('apiKey') }}</label>
        <StudioTooltip :content="desktopCredentials ? chatRoomApiText('windowsKey') : chatRoomApiText('sessionKey')">
          <span class="api-key-storage-inline">
            <ArchiveIcon name="lock" aria-hidden="true" />{{ desktopCredentials ? chatRoomApiText('savedLocally') : chatRoomApiText('sessionOnly') }}
          </span>
        </StudioTooltip>
      </span>
      <div class="api-key-field">
        <input :id="id + '-key'" v-model.trim="apiKeyProxy" class="input" :type="showApiKey ? 'text' : 'password'" :disabled="locked"
          maxlength="1000" :placeholder="chatRoomApiText('pasteKey')" autocomplete="off" required spellcheck="false" />
        <button class="btn btn-ghost btn-sm" type="button" :disabled="locked" :aria-label="showApiKey ? chatRoomApiText('hideKey') : chatRoomApiText('showKey')" :aria-pressed="showApiKey" @click="showApiKey = !showApiKey">{{ showApiKey ? chatRoomApiText('hide') : chatRoomApiText('show') }}</button>
      </div>
    </div>

    <StudioCheckbox v-if="vendor === 'openrouter'" v-model:checked="freeModelsOnly" :label="chatRoomApiText('freeOnly')" :disabled="locked">{{ chatRoomApiText('freeOnly') }}</StudioCheckbox>

    <div class="api-model-row" data-chat-model-field>
      <div class="api-field">
        <span>{{ chatRoomApiText('chatModel') }}</span>
        <ChatModelPicker v-model="modelProxy" :options="modelOptions" :label="chatRoomApiText('chatModel')"
          :placeholder="filteringFreeModels ? chatRoomApiText('findFree') : chatRoomApiText('findModel')" :allow-custom="!filteringFreeModels" :disabled="locked" />
      </div>
      <StudioTooltip :content="fetchingModels ? undefined : connectionHint || undefined" :anchor="!canFetchModels && !fetchingModels">
        <button class="btn btn-ghost api-fetch-models" type="button" :disabled="!fetchingModels && !canFetchModels"
          @click="fetchingModels ? cancelFetch() : fetchModels()">{{ fetchingModels ? chatRoomApiText('cancelFetch') : chatRoomApiText('fetch') }}</button>
      </StudioTooltip>
    </div>

    <div class="api-settings-actions">
      <div class="api-status-stack">
        <p v-if="hint" class="api-test-status" role="status">{{ hint }}</p>
        <p v-if="statusText" class="api-test-status" :data-state="state" role="status">{{ statusText }}</p>
      </div>
      <div class="api-settings-buttons">
        <StudioTooltip :content="saveHint || (!preset.local ? usageNote : undefined)" :anchor="!canSave">
          <button class="btn btn-primary btn-sm" type="submit" :disabled="!canSave">{{ chatRoomApiText('save') }}</button>
        </StudioTooltip>
      </div>
    </div>

    <div class="api-secondary-group">
      <details class="api-connection-settings" :open="connectionOpen" @toggle="onConnectionToggle">
        <StudioDisclosureSummary>
          <span>{{ chatRoomApiText('connection') }}</span>
          <span class="api-disclosure-meta" :data-error="Boolean(visibleAddressError) || undefined">{{ visibleAddressError ? chatRoomApiText('invalidAddress') : connectionHostLabel }}</span>
        </StudioDisclosureSummary>
        <div class="api-connection-body" data-disclosure-content>
          <label class="api-field">
            <span>{{ chatRoomApiText('endpoint') }}</span>
            <input v-model.trim="baseUrlProxy" class="input" type="url" maxlength="500" :disabled="locked"
              placeholder="https://api.example.com/v1" autocomplete="url" required :aria-invalid="Boolean(visibleAddressError)"
              :aria-describedby="visibleAddressError ? id + '-address-help' : undefined" @blur="endpointTouched = true" />
            <small v-if="visibleAddressError" :id="id + '-address-help'" class="api-address-error">{{ visibleAddressError }}</small>
          </label>
          <div v-if="!needsKey" class="api-field">
            <label :for="id + '-key'">{{ chatRoomApiText('accessKey') }}<small>{{ chatRoomApiText('optional') }}</small></label>
            <div class="api-key-field">
              <input :id="id + '-key'" v-model.trim="apiKeyProxy" class="input" :type="showApiKey ? 'text' : 'password'" :disabled="locked"
                maxlength="1000" :placeholder="chatRoomApiText('optionalHint')" autocomplete="off" spellcheck="false" />
              <button class="btn btn-ghost btn-sm" type="button" :disabled="locked" :aria-label="showApiKey ? chatRoomApiText('hideKey') : chatRoomApiText('showKey')" :aria-pressed="showApiKey" @click="showApiKey = !showApiKey">{{ showApiKey ? chatRoomApiText('hide') : chatRoomApiText('show') }}</button>
            </div>
          </div>
          <div class="api-connection-actions">
            <button v-if="preset.baseUrl && baseUrl !== preset.baseUrl" class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="baseUrlProxy = preset.baseUrl">{{ chatRoomApiText('resetAddress') }}</button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="clearPersonalKey">{{ clearingKey ? chatRoomApiText('clearing') : chatRoomApiText('clearKey') }}</button>
          </div>
        </div>
      </details>

      <details v-if="isLocalHost" class="api-host-advanced">
        <StudioDisclosureSummary>
          <span>{{ chatRoomApiText('share') }}</span>
          <span class="api-disclosure-meta" :data-active="hostConfigured || undefined">{{ hostConfigured ? chatRoomApiText('shared') : chatRoomApiText('notShared') }}</span>
        </StudioDisclosureSummary>
        <div class="api-connection-body" data-disclosure-content>
          <p class="api-guest-note">{{ chatRoomApiText('guestHint') }}</p>
          <div class="api-connection-actions">
            <button class="btn btn-ghost btn-sm" type="button" :disabled="!canSave" @click="emit('save-host')"><ArchiveIcon name="upload" />{{ chatRoomApiText('shareCurrent') }}</button>
            <button v-if="hostConfigured" class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="emit('clear-host')"><ArchiveIcon name="close" />{{ chatRoomApiText('stopSharing') }}</button>
          </div>
        </div>
      </details>
    </div>
    <p v-if="!isLocalHost && hostConfigured" class="api-host-hint"><ArchiveIcon name="lock" />{{ chatRoomApiText('hostModel', { hostModel: hostModel ?? '' }) }}</p>
  </form>
</template>

<script lang="ts">
import { deferredChatText, useChatUiFeedback, type ChatUiFeedback } from '@/composables/chat/chatUiFeedback'
import { chatRoomConnectionText } from '@/i18n/chatRoomConnection'
import { chatRoomApiText } from '@/i18n/chatRoomApi'

import { computed, onBeforeUnmount, ref, watch, nextTick, onUnmounted, useId } from 'vue'
import { chatApi } from '@/api/chatApi'
import { ApiClientError } from '@/api/client'
import {
  chatApiAddressIssue, chatApiEndpoint, isOpenRouterFreeModel,
  type ApiVendor,
} from '@/config/chatApi'
import { CHAT_API_SETTINGS_PRESETS, chatApiSettingsPreset } from '@/config/chatApiSettings'
import { createChatApiDrafts } from '@/utils/chatApiDrafts'

const feedbackText = deferredChatText(chatRoomApiText)

interface ChatApiEditorProps {
  readonly vendor: ApiVendor
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly credentialsLoading?: boolean
  readonly busy?: boolean
  readonly hint?: string
}
interface EditorEmit {
  (event: 'update:vendor', value: ApiVendor): void
  (event: 'update:baseUrl', value: string): void
  (event: 'update:model', value: string): void
  (event: 'update:apiKey', value: string): void
  (event: 'clear-key'): void
}

function useChatApiEditor(props: ChatApiEditorProps, emit: EditorEmit) {
  const preset = computed(() => chatApiSettingsPreset(props.vendor))
  const addressError = computed(() => {
    const issue = chatApiAddressIssue(props.baseUrl)
    return issue ? chatRoomConnectionText(issue, { length: props.baseUrl.length }) : ''
  })
  const fetchingModels = ref(false)
  const clearingKey = ref(false)
  const state = ref('')
  const message = useChatUiFeedback()
  const authenticationRequired = ref(false)
  const credentialRejected = ref(false)
  const discoveredModels = ref<string[]>([])
  const freeModelsOnly = ref(true)
  const filteringFreeModels = computed(() => props.vendor === 'openrouter' && freeModelsOnly.value)
  const connectionOpen = ref(false)
  let draftRevision = 0
  let vendorSelection = 0
  let controller: AbortController | null = null

  function invalidate(clearModels = true) {
    draftRevision++
    controller?.abort()
    controller = null
    fetchingModels.value = false
    state.value = ''
    message.value = ''
    if (clearModels) discoveredModels.value = []
  }
  watch(() => [props.vendor, props.baseUrl, props.apiKey], () => invalidate(), { flush: 'sync' })
  watch(() => [props.vendor, props.baseUrl], () => { authenticationRequired.value = false; credentialRejected.value = false }, { flush: 'sync' })
  watch(() => props.apiKey, () => { credentialRejected.value = false }, { flush: 'sync' })
  watch(() => [props.model, freeModelsOnly.value], () => invalidate(false), { flush: 'sync' })
  onBeforeUnmount(invalidate)
  watch(() => props.vendor, () => {
    freeModelsOnly.value = !props.model.trim() || isOpenRouterFreeModel(props.model.trim())
    connectionOpen.value = props.vendor === 'custom' || Boolean(addressError.value)
      || chatApiEndpoint(props.baseUrl) !== chatApiEndpoint(preset.value.baseUrl)
  }, { immediate: true, flush: 'post' })
  watch(addressError, error => { if (error) connectionOpen.value = true })

  const drafts = createChatApiDrafts(() => {
    state.value = 'warning'
    message.value = feedbackText('migrationFailed')
  })
  const baseUrlProxy = computed({ get: () => props.baseUrl, set: value => { invalidate(); emit('update:baseUrl', value) } })
  const modelProxy = computed({ get: () => props.model, set: value => { invalidate(false); emit('update:model', value) } })
  const apiKeyProxy = computed({ get: () => props.apiKey, set: value => { invalidate(); emit('update:apiKey', value) } })
  const needsKey = computed(() => preset.value.keyRequired || authenticationRequired.value)
  const locked = computed(() => Boolean(props.busy || props.credentialsLoading || fetchingModels.value || clearingKey.value))
  const connectionHint = computed(() => props.busy ? chatRoomApiText('busyHint')
    : props.credentialsLoading ? chatRoomApiText('reading')
      : clearingKey.value ? chatRoomApiText('clearingHint')
        : addressError.value || (credentialRejected.value ? chatRoomApiText('replaceKey') : needsKey.value && !props.apiKey.trim() ? chatRoomApiText('enterKey') : ''))
  const canFetchModels = computed(() => !locked.value && !connectionHint.value)
  const saveHint = computed(() => connectionHint.value || (!props.model.trim() ? chatRoomApiText('selectModel')
    : filteringFreeModels.value && !isOpenRouterFreeModel(props.model.trim()) ? chatRoomApiText('selectFree') : ''))
  const canSave = computed(() => !locked.value && !saveHint.value)
  const modelOptions = computed(() => {
    const listed = preset.value.models.map(item => ({ ...item, label: item.value === 'openrouter/free' ? chatRoomApiText('autoRouter') : item.label }))
    const options = discoveredModels.value.length
      ? discoveredModels.value.map(value => ({ value, label: value })) : listed
    if (props.vendor !== 'openrouter') return options
    const choices = [...listed, ...options.filter(option => !listed.some(item => item.value === option.value))]
    return filteringFreeModels.value ? choices.filter(option => isOpenRouterFreeModel(option.value)) : choices
  })
  const usageNote = computed(() => props.vendor === 'openrouter'
    ? isOpenRouterFreeModel(props.model.trim()) ? chatRoomApiText('freeQuota') : chatRoomApiText('routerPricing')
    : preset.value.freeTier ? chatRoomApiText('freeAccount')
      : props.vendor === 'openai' ? chatRoomApiText('apiPricing') : chatRoomApiText('providerPricing'))
  const statusText = computed(() => props.credentialsLoading ? chatRoomApiText('reading') : message.value || '')
  function providerLabel(item: ReturnType<typeof chatApiSettingsPreset>) {
    return { value: item.value, label: item.value === 'custom' ? chatRoomApiText('customProvider')
      : item.value === 'qwen' ? chatRoomApiText('qwenProvider') : item.value === 'siliconflow' ? chatRoomApiText('siliconflowProvider') : item.label }
  }
  const providerGroups = computed(() => [
    { label: chatRoomApiText('freeGroup'), options: CHAT_API_SETTINGS_PRESETS.filter(item => item.freeTier).map(providerLabel) },
    { label: chatRoomApiText('localGroup'), options: CHAT_API_SETTINGS_PRESETS.filter(item => item.local).map(providerLabel) },
    { label: chatRoomApiText('cloudGroup'), options: CHAT_API_SETTINGS_PRESETS.filter(item => !item.freeTier && !item.local && item.value !== 'custom' && item.value !== 'opencode-go').map(providerLabel) },
    { label: chatRoomApiText('otherGroup'), options: CHAT_API_SETTINGS_PRESETS.filter(item => item.value === 'custom' || item.value === 'opencode-go').map(providerLabel) },
  ])

  async function selectVendor(vendor: ApiVendor) {
    const selection = ++vendorSelection
    if (vendor === props.vendor || locked.value) return
    invalidate()
    const revision = draftRevision
    await drafts.ready
    if (locked.value || selection !== vendorSelection || revision !== draftRevision) return
    drafts.set(props.vendor, { baseUrl: props.baseUrl, model: props.model, apiKey: props.apiKey })
    const saved = drafts.drafts.value[vendor]
    const target = chatApiSettingsPreset(vendor)
    emit('update:vendor', vendor)
    emit('update:apiKey', saved?.apiKey || '')
    emit('update:baseUrl', saved?.baseUrl ?? target.baseUrl)
    emit('update:model', saved?.model ?? target.models[0]?.value ?? '')
  }

  async function clearPersonalKey() {
    if (locked.value) return
    clearingKey.value = true
    const revision = draftRevision
    try {
      await drafts.clear(props.vendor, { baseUrl: props.baseUrl, model: props.model, apiKey: props.apiKey })
      if (revision !== draftRevision) return
      emit('update:apiKey', '')
      emit('clear-key')
    } catch {
      if (revision === draftRevision) { state.value = 'error'; message.value = feedbackText('clearFailed') }
    } finally { clearingKey.value = false }
  }

  function connectionError(error: unknown): ChatUiFeedback {
    if (!(error instanceof ApiClientError)) return feedbackText('fetchFailed')
    if (error.code === 'LOCAL_ONLY') return feedbackText('localOnly')
    if (error.kind === 'timeout' || error.code === 'UPSTREAM_TIMEOUT') return feedbackText('timeout')
    if (error.code === 'UPSTREAM_UNAVAILABLE' || error.kind === 'network') return preset.value.local
      ? feedbackText('localOffline') : feedbackText('offline')
    if (error.status === 401) return props.apiKey.trim() ? feedbackText('invalidKey') : feedbackText('authRequired')
    if (error.status === 404 || error.status === 405) return feedbackText('noList')
    if (error.code?.startsWith('UPSTREAM_') || error.code?.startsWith('OPENCODE_')) return error.message
    if (error.status === 403) return feedbackText('forbidden')
    if (error.status === 402) return feedbackText('quota')
    if (error.status === 429) return feedbackText('rateLimited')
    if (error.code === 'INVALID_MODEL_LIST' || error.kind === 'invalid-response') return feedbackText('invalidList')
    if (error.status === 400) return feedbackText('invalidConfig')
    return feedbackText('providerError')
  }

  function cancelFetch() {
    controller?.abort()
    controller = null
    fetchingModels.value = false
    state.value = ''
    message.value = feedbackText('canceled')
  }

  async function fetchModels() {
    if (!canFetchModels.value) return
    const request = new AbortController()
    controller = request
    fetchingModels.value = true
    state.value = 'loading'
    message.value = feedbackText('fetching')
    try {
      const data = await chatApi.testProvider({ baseUrl: props.baseUrl, model: props.model, apiKey: props.apiKey }, { signal: request.signal })
      if (controller !== request || request.signal.aborted) return
      discoveredModels.value = [...new Set(data.models.map(model => model.trim()).filter(Boolean))]
      const missing = props.model.trim() && !modelOptions.value.some(option => option.value === props.model.trim())
      state.value = discoveredModels.value.length && !missing ? 'success' : 'warning'
      message.value = !discoveredModels.value.length ? (filteringFreeModels.value
        ? feedbackText('emptyFree') : feedbackText('empty'))
        : missing ? feedbackText('missingModel', { length: discoveredModels.value.length })
          : filteringFreeModels.value ? feedbackText('freeCount', { length: modelOptions.value.length }) : feedbackText('modelCount', { length: discoveredModels.value.length })
    } catch (error) {
      if (controller !== request || request.signal.aborted) return
      state.value = 'error'
      message.value = connectionError(error)
      if (error instanceof ApiClientError && error.status === 401) {
        authenticationRequired.value = true
        credentialRejected.value = true
        connectionOpen.value = true
      }
      if (error instanceof ApiClientError && [400, 404, 405].includes(error.status)) connectionOpen.value = true
    } finally {
      if (controller === request) { controller = null; fetchingModels.value = false }
    }
  }

  return { preset, needsKey, providerGroups, addressError, baseUrlProxy, modelProxy, apiKeyProxy, locked, connectionOpen,
    fetchingModels, clearingKey, state, statusText, modelOptions, freeModelsOnly, filteringFreeModels, usageNote, connectionHint, saveHint, canFetchModels, canSave,
    selectVendor, fetchModels, cancelFetch, clearPersonalKey }
}
</script>

<script setup lang="ts">
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ChatModelPicker from '@/components/ChatModelPicker.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'

const props = defineProps<ChatApiEditorProps & { isLocalHost?: boolean; hostConfigured?: boolean; hostModel?: string }>()
const emit = defineEmits<{
  'update:vendor': [value: ApiVendor]
  'update:baseUrl': [value: string]
  'update:model': [value: string]
  'update:apiKey': [value: string]
  save: []
  'save-host': []
  'clear-host': []
  'clear-key': []
}>()
const providerHelp = {
  'deepseek': 'helpDeepseek',
  'openai': 'helpOpenai',
  'gemini': 'helpGemini',
  'openrouter': 'helpOpenrouter',
  'groq': 'helpGroq',
  'siliconflow': 'helpSiliconflow',
  'qwen': 'helpQwen',
  'kimi': 'helpKimi',
  'cliproxy': 'helpCliproxy',
  'lmstudio': 'helpLmstudio',
  'ollama': 'helpOllama',
  'opencode': 'helpOpencode',
  'opencode-go': 'helpOpencodeGo',
  'custom': 'helpCustom',
} as const satisfies Record<ApiVendor, Parameters<typeof chatRoomApiText>[0]>
const id = useId()
const showApiKey = ref(false)
const desktopCredentials = Boolean(getDesktopCapabilities())
const endpointTouched = ref(false)
onUnmounted(registerMaintenanceParticipant(() => { throw new Error('OPEN_API_SETTINGS') }))
watch(() => props.vendor, () => { showApiKey.value = false; endpointTouched.value = false })
const { preset, needsKey, providerGroups, addressError, baseUrlProxy, modelProxy, apiKeyProxy, locked, connectionOpen,
  fetchingModels, clearingKey, state, statusText, modelOptions, freeModelsOnly, filteringFreeModels, usageNote, connectionHint, saveHint, canFetchModels, canSave,
  selectVendor, fetchModels, cancelFetch, clearPersonalKey } = useChatApiEditor(props, emit)
const visibleAddressError = computed(() => (endpointTouched.value || props.baseUrl.trim().length > 0) ? addressError.value : '')
const connectionHostLabel = computed(() => {
  const raw = props.baseUrl.trim()
  if (!raw) return chatRoomApiText('noAddress')
  try { return new URL(raw).host } catch { return chatRoomApiText('customAddress') }
})
function onConnectionToggle(event: Event) { connectionOpen.value = (event.currentTarget as HTMLDetailsElement).open }

function handleSubmit(event: Event) {
  event.preventDefault()
  if (canSave.value) {
    emit('save')
    return
  }
  const form = event.currentTarget as HTMLElement
  if (addressError.value) {
    endpointTouched.value = true
    connectionOpen.value = true
    void nextTick(() => {
      const el = form.querySelector<HTMLInputElement>('input[type="url"]')
      el?.scrollIntoView({ behavior: 'instant', block: 'nearest' })
      el?.focus()
    })
    return
  }
  if (needsKey.value && !props.apiKey.trim()) {
    const el = form.querySelector<HTMLInputElement>('.api-key-field input')
    el?.scrollIntoView({ behavior: 'instant', block: 'nearest' })
    el?.focus()
    return
  }
  if (!props.model.trim()) {
    const el = form.querySelector<HTMLElement>('[data-chat-model-field] input')
    el?.scrollIntoView({ behavior: 'instant', block: 'nearest' })
    el?.focus()
  }
}
</script>

<style scoped>
.api-settings { container:chat-api / inline-size; display:grid; position:relative; gap:var(--s-3); min-width:0; margin:0; padding:0; border:0; background:transparent; }
.api-field { display:grid; align-content:start; gap:var(--s-2); min-width:0; }
.api-field > :is(span, label) { display:flex; align-items:center; gap:var(--s-2); color:var(--text-secondary); font:600 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.api-field small { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:1.4; }
.api-key-field { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:var(--s-2); }
.api-key-storage-inline { display:inline-flex; align-items:center; gap:4px; color:var(--text-secondary); font-size:var(--fs-label-xs); font-weight:400; cursor:help; }
.api-key-storage-inline .archive-icon { width:12px; height:12px; }
.api-secondary-group { display:grid; border-top:1px solid var(--border-soft); margin-top:var(--s-1); padding-top:var(--s-1); }
.api-disclosure-meta { margin-inline-start:auto; color:var(--text-secondary); font-size:var(--fs-label-xs); font-weight:400; font-family:var(--font-mono); }
.api-disclosure-meta[data-error='true'] { color:var(--danger-text); font-family:var(--font-sans); }
.api-disclosure-meta[data-active='true'] { color:var(--success-text); font-family:var(--font-sans); }
.api-disclosure-meta + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
.api-field-head { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); width:100%; }
.api-field-label-group { display:inline-flex; align-items:center; gap:var(--s-1); }
.api-help-dot { display:inline-grid; place-items:center; width:16px; height:16px; padding:0; border:1px solid var(--border-strong); border-radius:var(--r-pill); background:transparent; color:var(--text-secondary); font-size:10px; line-height:1; cursor:help; }
.api-help-dot:hover, .api-help-dot:focus-visible { color:var(--text-primary); border-color:var(--text-secondary); outline:none; }
.api-provider-head { min-height:20px; }
.api-host-advanced { color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:1.5; border-top:1px solid var(--border-soft); }
.api-help-links { display:inline-flex; flex-wrap:wrap; gap:var(--s-2) var(--s-3); font-size:var(--fs-label-xs); font-weight:400; }
.api-help-links a { color:var(--character-ink, var(--accent)); text-decoration:underline; text-underline-offset:3px; white-space:nowrap; }
.api-model-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:var(--s-2); align-items:end; }
.api-model-row > :last-child { align-self:end; }
.api-fetch-models { white-space:nowrap; }
.api-connection-settings { min-width:0; color:var(--text-secondary); font-size:var(--fs-label-sm); }
.api-connection-settings > summary, .api-host-advanced > summary { cursor:pointer; padding:var(--s-2) 0; min-height:36px; font-size:var(--fs-label-sm); }
.api-connection-body { display:grid; gap:var(--s-3); padding:var(--s-2) 0 var(--s-3); }
.api-connection-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.api-settings-actions { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.api-status-stack { display:grid; gap:2px; min-width:0; flex:1 1 12rem; }
.api-settings-buttons { display:flex; align-items:center; justify-content:flex-end; margin-inline-start:auto; }
.api-guest-note, .api-host-hint { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:1.5; }
.api-host-hint { display:inline-flex; align-items:center; gap:var(--s-1); }
.api-test-status { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:1.5; overflow-wrap:anywhere; }
.api-test-status[data-state="loading"] { color:var(--warning-text); }
.api-test-status[data-state="success"] { color:var(--success-text); }
.api-test-status[data-state="error"] { color:var(--danger-text); }
.api-test-status[data-state="warning"] { color:var(--warning-text); }
.api-field .api-address-error { color:var(--danger-text); }
.api-field > label small { font-weight:400; }
@container chat-api (max-width:20rem) {
  .api-model-row { grid-template-columns:minmax(0,1fr); }
  .api-model-row > :last-child { justify-self:start; }
}
</style>
