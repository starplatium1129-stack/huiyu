<template>
  <form class="api-settings" novalidate @submit="handleSubmit">
    <div class="api-settings-head">
      <div class="api-title-lockup">
        <span class="api-mark" aria-hidden="true"><ArchiveIcon name="chat" /></span>
        <div><strong>对话模型</strong></div>
      </div>
      <div class="api-head-badges">
        <span class="api-ready-pill" :data-state="readinessBadge.tone">
          <span class="api-ready-dot" aria-hidden="true"></span>
          {{ readinessBadge.label }}
        </span>
        <span class="api-storage-note" role="note" :aria-label="desktopCredentials ? '密钥由 Windows 安全保存' : '密钥仅用于当前页面会话'">
          <ArchiveIcon name="lock" aria-hidden="true" />{{ desktopCredentials ? '本机保存' : '仅本次会话' }}
        </span>
      </div>
    </div>

    <div class="api-provider-row">
      <div class="api-field">
        <label :for="id + '-vendor'">服务商</label>
        <StudioSelect :id="id + '-vendor'" :model-value="vendor" label="服务商" :groups="providerGroups" :disabled="locked"
          @update:model-value="selectVendor($event as ApiVendor)" />
      </div>
      <div v-if="preset.keyUrl || preset.docsUrl" class="api-provider-help api-help-links">
        <a v-if="preset.keyUrl" :href="preset.keyUrl" target="_blank" rel="noopener noreferrer" aria-label="获取密钥，在新窗口打开">获取密钥</a>
        <a v-if="preset.docsUrl" :href="preset.docsUrl" target="_blank" rel="noopener noreferrer" aria-label="官方说明，在新窗口打开">官方说明</a>
      </div>
    </div>

    <p class="api-provider-description">{{ preset.help }}</p>

    <div v-if="needsKey" class="api-field">
      <label :for="id + '-key'">API 密钥</label>
      <div class="api-key-field">
        <input :id="id + '-key'" v-model.trim="apiKeyProxy" class="input" :type="showApiKey ? 'text' : 'password'" :disabled="locked"
          maxlength="1000" placeholder="粘贴服务商的 API Key" autocomplete="off" required spellcheck="false" />
        <button class="btn btn-quiet btn-sm" type="button" :disabled="locked" :aria-label="showApiKey ? '隐藏密钥' : '显示密钥'" :aria-pressed="showApiKey" @click="showApiKey = !showApiKey">{{ showApiKey ? '隐藏' : '显示' }}</button>
      </div>
    </div>

    <StudioCheckbox v-if="vendor === 'openrouter'" v-model:checked="freeModelsOnly" label="只选免费模型" :disabled="locked">只选免费模型</StudioCheckbox>

    <div class="api-model-row">
      <div class="api-field">
        <span>聊天模型</span>
        <ChatModelPicker v-model="modelProxy" :options="modelOptions" label="聊天模型"
          :placeholder="filteringFreeModels ? '搜索免费模型' : '搜索或输入模型名'" :allow-custom="!filteringFreeModels" :disabled="locked" />
      </div>
      <StudioTooltip :content="fetchingModels ? undefined : connectionHint || undefined" :anchor="!canFetchModels && !fetchingModels">
        <button class="btn btn-ghost api-fetch-models" type="button" :disabled="!fetchingModels && !canFetchModels"
          @click="fetchingModels ? cancelFetch() : fetchModels()">{{ fetchingModels ? '取消获取' : '获取模型' }}</button>
      </StudioTooltip>
    </div>

    <details class="api-connection-settings" :open="connectionOpen" @toggle="onConnectionToggle">
      <StudioDisclosureSummary>
        <span>连接设置</span>
        <span class="api-disclosure-meta" :data-error="Boolean(addressError) || undefined">{{ addressError ? '地址有误' : connectionHostLabel }}</span>
      </StudioDisclosureSummary>
      <div class="api-connection-body" data-disclosure-content>
        <label class="api-field">
          <span>API 地址</span>
          <input v-model.trim="baseUrlProxy" class="input" type="url" maxlength="500" :disabled="locked"
            placeholder="https://api.example.com/v1" autocomplete="url" required :aria-invalid="Boolean(addressError)"
            :aria-describedby="addressError ? id + '-address-help' : undefined" />
          <small v-if="addressError" :id="id + '-address-help'" class="api-address-error">{{ addressError }}</small>
        </label>
        <div v-if="!needsKey" class="api-field">
          <label :for="id + '-key'">访问密钥 <small>可选</small></label>
          <div class="api-key-field">
            <input :id="id + '-key'" v-model.trim="apiKeyProxy" class="input" :type="showApiKey ? 'text' : 'password'" :disabled="locked"
              maxlength="1000" placeholder="服务未开启认证时留空" autocomplete="off" spellcheck="false" />
            <button class="btn btn-quiet btn-sm" type="button" :disabled="locked" :aria-label="showApiKey ? '隐藏密钥' : '显示密钥'" :aria-pressed="showApiKey" @click="showApiKey = !showApiKey">{{ showApiKey ? '隐藏' : '显示' }}</button>
          </div>
        </div>
        <div class="api-connection-actions">
          <button v-if="preset.baseUrl && baseUrl !== preset.baseUrl" class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="baseUrlProxy = preset.baseUrl">恢复默认地址</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="clearPersonalKey">{{ clearingKey ? '清除中…' : '清除密钥' }}</button>
        </div>
      </div>
    </details>

    <div class="api-settings-actions">
      <p v-if="hint" class="api-test-status" role="status">{{ hint }}</p>
      <p v-if="statusText" class="api-test-status" :data-state="state" role="status">{{ statusText }}</p>
      <div class="api-settings-buttons">
        <p v-if="!preset.local" class="api-model-note">{{ usageNote }}</p>
        <StudioTooltip :content="saveHint || undefined" :anchor="!canSave">
          <button class="btn btn-primary" type="submit" :disabled="!canSave">保存并使用</button>
        </StudioTooltip>
      </div>
    </div>
    <details v-if="isLocalHost" class="api-host-advanced">
      <StudioDisclosureSummary>
        <span>共享给访客</span>
        <span class="api-disclosure-meta" :data-active="hostConfigured || undefined">{{ hostConfigured ? '已共享' : '未共享' }}</span>
      </StudioDisclosureSummary>
      <div data-disclosure-content>
        <p>访客将使用你的模型与额度，密钥保留在后端。</p>
        <div class="api-connection-actions">
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!canSave" @click="emit('save-host')"><ArchiveIcon name="upload" />共享当前配置</button>
          <button v-if="hostConfigured" class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="emit('clear-host')"><ArchiveIcon name="close" />停止共享</button>
        </div>
      </div>
    </details>
    <p v-else-if="hostConfigured" class="api-host-hint"><ArchiveIcon name="lock" />站主模型：{{ hostModel }}，可直接对话。</p>
  </form>
</template>

<script lang="ts">
import { computed, onBeforeUnmount, ref, watch, nextTick, onUnmounted, useId } from 'vue'
import { chatApi } from '@/api/chatApi'
import { ApiClientError } from '@/api/client'
import {
  CHAT_API_PRESETS, chatApiAddressError, chatApiEndpoint, chatApiPreset, isOpenRouterFreeModel,
  type ApiVendor,
} from '@/config/chatApi'
import { createChatApiDrafts } from '@/utils/chatApiDrafts'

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
  const preset = computed(() => chatApiPreset(props.vendor))
  const addressError = computed(() => chatApiAddressError(props.baseUrl))
  const fetchingModels = ref(false)
  const clearingKey = ref(false)
  const state = ref('')
  const message = ref('')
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
    message.value = '密钥迁移未完成，原值已保留，请重试。'
  })
  const baseUrlProxy = computed({ get: () => props.baseUrl, set: value => { invalidate(); emit('update:baseUrl', value) } })
  const modelProxy = computed({ get: () => props.model, set: value => { invalidate(false); emit('update:model', value) } })
  const apiKeyProxy = computed({ get: () => props.apiKey, set: value => { invalidate(); emit('update:apiKey', value) } })
  const needsKey = computed(() => preset.value.keyRequired || authenticationRequired.value)
  const locked = computed(() => Boolean(props.busy || props.credentialsLoading || fetchingModels.value || clearingKey.value))
  const connectionHint = computed(() => props.busy ? '回复结束后可修改配置。'
    : props.credentialsLoading ? '正在读取密钥…'
      : clearingKey.value ? '正在清除密钥…'
        : addressError.value || (credentialRejected.value ? '请重新填写有效密钥。' : needsKey.value && !props.apiKey.trim() ? '先填写 API 密钥。' : ''))
  const canFetchModels = computed(() => !locked.value && !connectionHint.value)
  const saveHint = computed(() => connectionHint.value || (!props.model.trim() ? '选择或填写一个模型。'
    : filteringFreeModels.value && !isOpenRouterFreeModel(props.model.trim()) ? '请选择免费模型，或关闭“只选免费模型”。' : ''))
  const canSave = computed(() => !locked.value && !saveHint.value)
  const modelOptions = computed(() => {
    const options = discoveredModels.value.length
      ? discoveredModels.value.map(value => ({ value, label: value })) : preset.value.models
    if (props.vendor !== 'openrouter') return options
    const choices = [...preset.value.models, ...options.filter(option => !preset.value.models.some(item => item.value === option.value))]
    return filteringFreeModels.value ? choices.filter(option => isOpenRouterFreeModel(option.value)) : choices
  })
  const usageNote = computed(() => props.vendor === 'openrouter'
    ? isOpenRouterFreeModel(props.model.trim()) ? '免费模型，有使用额度限制。' : '当前模型按 OpenRouter 价格计费。'
    : preset.value.freeTier ? '免费账户可用；已开通付费的账户按其方案计费。'
      : props.vendor === 'openai' ? 'API 单独计费。' : '按服务商规则计费。')
  const statusText = computed(() => props.credentialsLoading ? '正在读取密钥…' : message.value || '')
  const providerGroups = [
    { label: '免费模型与额度', options: CHAT_API_PRESETS.filter(item => item.freeTier) },
    { label: '本机服务', options: CHAT_API_PRESETS.filter(item => item.local) },
    { label: '云端服务', options: CHAT_API_PRESETS.filter(item => !item.freeTier && !item.local && item.value !== 'custom' && item.value !== 'opencode-go') },
    { label: '其他', options: CHAT_API_PRESETS.filter(item => item.value === 'custom' || item.value === 'opencode-go') },
  ]

  async function selectVendor(vendor: ApiVendor) {
    const selection = ++vendorSelection
    if (vendor === props.vendor || locked.value) return
    invalidate()
    const revision = draftRevision
    await drafts.ready
    if (locked.value || selection !== vendorSelection || revision !== draftRevision) return
    drafts.set(props.vendor, { baseUrl: props.baseUrl, model: props.model, apiKey: props.apiKey })
    const saved = drafts.drafts.value[vendor]
    const target = chatApiPreset(vendor)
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
      if (revision === draftRevision) { state.value = 'error'; message.value = '密钥清除未完成，请重试。' }
    } finally { clearingKey.value = false }
  }

  function connectionError(error: unknown): string {
    if (!(error instanceof ApiClientError)) return '无法获取模型，请检查服务地址和网络。'
    if (error.code === 'LOCAL_ONLY') return '请在运行绘遇的电脑上配置；访客可使用站主配置。'
    if (error.kind === 'timeout' || error.code === 'UPSTREAM_TIMEOUT') return '获取超时，请确认服务已启动后重试。'
    if (error.code === 'UPSTREAM_UNAVAILABLE' || error.kind === 'network') return preset.value.local
      ? '无法连接本机服务，请先启动服务，并检查端口。' : '无法连接服务，请检查地址、网络或代理。'
    if (error.status === 401) return props.apiKey.trim() ? '密钥无效，请重新填写。' : '服务需要访问密钥，填写后再获取模型。'
    if (error.status === 404 || error.status === 405) return '此地址未提供模型列表，可直接填写模型名，或修改连接地址。'
    if (error.code?.startsWith('UPSTREAM_') || error.code?.startsWith('OPENCODE_')) return error.message
    if (error.status === 403) return '服务拒绝访问，请核对模型权限、地域和服务商的使用限制。'
    if (error.status === 402) return 'API 额度不足，请检查服务商账户。'
    if (error.status === 429) return '请求过于频繁或额度受限，请稍后重试。'
    if (error.code === 'INVALID_MODEL_LIST' || error.kind === 'invalid-response') return '这个地址没有返回模型列表，请确认填写的是 API 地址。'
    if (error.status === 400) return '配置格式无效，请检查连接地址，密钥请填在专用输入框。'
    return '获取失败，请核对服务商的接入说明后重试。'
  }

  function cancelFetch() {
    controller?.abort()
    controller = null
    fetchingModels.value = false
    state.value = ''
    message.value = '已取消获取。'
  }

  async function fetchModels() {
    if (!canFetchModels.value) return
    const request = new AbortController()
    controller = request
    fetchingModels.value = true
    state.value = 'loading'
    message.value = '正在获取模型…'
    try {
      const data = await chatApi.testProvider({ baseUrl: props.baseUrl, model: props.model, apiKey: props.apiKey }, { signal: request.signal })
      if (controller !== request || request.signal.aborted) return
      discoveredModels.value = [...new Set(data.models.map(model => model.trim()).filter(Boolean))]
      const missing = props.model.trim() && !modelOptions.value.some(option => option.value === props.model.trim())
      state.value = discoveredModels.value.length && !missing ? 'success' : 'warning'
      message.value = !discoveredModels.value.length ? (filteringFreeModels.value
        ? '目录未列出模型，仍可选择免费自动选择；实际可用性以聊天结果为准。' : '没有可选模型，可直接填写模型名。')
        : missing ? `发现 ${discoveredModels.value.length} 个模型，当前填写的模型未列出。`
          : filteringFreeModels.value ? `可选 ${modelOptions.value.length} 个免费模型（含自动选择）。` : `已获取 ${discoveredModels.value.length} 个模型。`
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
const id = useId()
const showApiKey = ref(false)
const desktopCredentials = Boolean(getDesktopCapabilities())
onUnmounted(registerMaintenanceParticipant(() => { throw new Error('OPEN_API_SETTINGS') }))
watch(() => props.vendor, () => { showApiKey.value = false })
const { preset, needsKey, providerGroups, addressError, baseUrlProxy, modelProxy, apiKeyProxy, locked, connectionOpen,
  fetchingModels, clearingKey, state, statusText, modelOptions, freeModelsOnly, filteringFreeModels, usageNote, connectionHint, saveHint, canFetchModels, canSave,
  selectVendor, fetchModels, cancelFetch, clearPersonalKey } = useChatApiEditor(props, emit)
const readinessBadge = computed<{ tone: 'ready' | 'warning' | 'danger'; label: string }>(() => {
  if (addressError.value) return { tone: 'danger', label: '地址有误' }
  if (needsKey.value && !props.apiKey.trim()) return { tone: 'warning', label: '待填密钥' }
  if (!props.model.trim()) return { tone: 'warning', label: '待选模型' }
  return { tone: 'ready', label: '可保存' }
})
const connectionHostLabel = computed(() => {
  const raw = props.baseUrl.trim()
  if (!raw) return '未填地址'
  try { return new URL(raw).host } catch { return '自定义地址' }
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
    const el = form.querySelector<HTMLElement>('[aria-label="聊天模型"], [role="combobox"]')
    el?.scrollIntoView({ behavior: 'instant', block: 'nearest' })
    el?.focus()
  }
}
</script>

<style scoped>
.api-settings { container:chat-api / inline-size; }
.api-head-badges { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); }
.api-ready-pill { display:inline-flex; align-items:center; gap:var(--s-1); padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); font-size:var(--fs-label-xs); font-weight:500; line-height:var(--lh-label); color:var(--text-secondary); }
.api-ready-pill[data-state='ready'] { color:var(--success-text); }
.api-ready-pill[data-state='warning'] { color:var(--warning-text); }
.api-ready-pill[data-state='danger'] { color:var(--danger-text); }
.api-ready-dot { width:6px; height:6px; border-radius:var(--r-pill); background:currentColor; flex:none; }
.api-disclosure-meta { margin-inline-start:auto; color:var(--text-muted); font-size:var(--fs-label-xs); font-weight:400; font-family:var(--font-mono); }
.api-disclosure-meta[data-error='true'] { color:var(--danger-text); font-family:var(--font-sans); }
.api-disclosure-meta[data-active='true'] { color:var(--success-text); font-family:var(--font-sans); }
.api-disclosure-meta + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
.api-provider-row { display:grid; grid-template-columns:minmax(0,1fr); gap:var(--s-2); align-items:end; }
.api-provider-help { min-height:var(--control-height-sm); align-items:center; }
.api-provider-description { margin:0; color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:1.6; }
.api-provider-help, .api-host-advanced { color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:1.6; }
.api-help-links { display:flex; flex-wrap:wrap; gap:var(--s-2) var(--s-4); }
.api-help-links a { color:var(--character-ink, var(--accent)); text-decoration:underline; text-underline-offset:3px; }
.api-model-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:var(--s-3); align-items:end; }
.api-model-row > :last-child { align-self:end; }
.api-fetch-models { white-space:nowrap; }
.api-connection-settings { min-width:0; color:var(--text-secondary); font-size:var(--fs-label-sm); }
.api-connection-settings > summary, .api-host-advanced > summary { cursor:pointer; padding:var(--s-2) 0; }
.api-connection-body { display:grid; gap:var(--s-3); padding-top:var(--s-2); }
.api-connection-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.api-settings-buttons { align-items:center; }
.api-settings-buttons .api-model-note { margin:0 auto 0 0; }
.api-host-advanced p { margin:var(--s-2) 0; }
.api-test-status[data-state="warning"] { color:var(--warning-text); }
.api-field .api-address-error { color:var(--danger-text); }
.api-field > label small { font-weight:400; }
@container chat-api (min-width:25rem) {
  .api-provider-row:has(.api-provider-help) { grid-template-columns:minmax(0,1fr) auto; gap:var(--s-3); }
  .api-provider-help { min-height:var(--control-height); }
}
@container chat-api (max-width:20rem) {
  .api-model-row { grid-template-columns:minmax(0,1fr); }
  .api-model-row > :last-child { justify-self:start; }
}
</style>
