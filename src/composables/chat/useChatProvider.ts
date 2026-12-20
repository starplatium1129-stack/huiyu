import { deferredChatText, useChatUiFeedback, type ChatUiFeedback } from './chatUiFeedback'
import { chatRoomConnectionText } from '@/i18n/chatRoomConnection'
import { loadSavedStrataProfile, observeStrataProfile, saveStrataProfile } from '@/storage/chatWindowState'
import { getDesktopCapabilities } from '../../platform/desktop/capabilities.ts'
import { computed, getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue'
import { useChatStorage, type ChatState } from './useChatStorage.ts'
interface ChatModel { name: string; parameters?: string }
interface ChatStatus { online: boolean; model: string; models: ChatModel[] }
const isChatRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
function parseChatStatus(value: unknown): ChatStatus {
  const status = isChatRecord(value) ? value : {}
  const models = Array.isArray(status.models)
    ? status.models.flatMap((item): ChatModel[] => {
        if (!isChatRecord(item) || typeof item.name !== 'string' || !item.name.trim()) return []
        const parameters = typeof item.parameters === 'string' && item.parameters.trim() ? item.parameters : undefined
        return [{ name: item.name.trim(), parameters }]
      })
    : []
  return { online: status.online === true, model: typeof status.model === 'string' ? status.model : '', models }
}
import { DEFAULT_CHAT_API_BASE_URL, DEFAULT_CHAT_API_MODEL, chatApiPreset, chatApiVendorFor, chatApiAddressIssue, type ApiVendor } from '../../config/chatApi.ts'
import { CHAT_PREFERENCES_KEY } from '@/utils/storageKeys'
import { STORAGE_KEY } from '../../config/characters.ts'
import { chatApi, type StrataAction, type StrataProfileInfo, type StrataStatus } from '../../api/chatApi.ts'
import type { MuseChatStatus } from '../../types/companion.ts'
import type { ChatProvider } from './chatStorageState'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { ApiClientError } from '../../api/client.ts'
import { rememberSavedChatApiDraft } from '../../utils/chatApiDrafts.ts'
import { useChatGptAuth } from './useChatGptAuth.ts'

type ChatStorage = ReturnType<typeof useChatStorage>

interface ChatProviderOptions {
  storage: ChatStorage
  isBusy: Ref<boolean>
}

const feedbackText = deferredChatText(chatRoomConnectionText)

export function useChatProvider({ storage, isBusy }: ChatProviderOptions) {
  const ollamaOnline = ref(false)
  const localStatusText = useChatUiFeedback(feedbackText('detectOllama'))
  const checkingChatStatus = ref(false)
  const models = ref<ChatModel[]>([])
  const currentModel = ref('')
  const chatProvider = ref<ChatProvider>('local')
  const strataReady = ref<boolean | null>(null)
  const strataAction = ref<StrataAction | null>(null)
  const strataError = useChatUiFeedback()
  const strataProfile = ref<string>(loadSavedStrataProfile())
  const strataProfiles = ref<StrataProfileInfo[]>([])
  const strataStatus = ref<StrataStatus | null>(null)
  const strataVision = computed(() => Boolean(strataStatus.value?.vision))
  const strataRunningProfile = computed(() => strataStatus.value?.runningProfile ?? null)
  const strataRunningLabel = computed(() => strataStatus.value?.runningLabel ?? null)
  const strataSwitching = computed(() => Boolean(strataStatus.value?.running && strataReady.value === false))
  let strataRevision = 0
  const strataStatusText = computed(() => {
    if (strataAction.value === 'start') return strataSwitching.value ? chatRoomConnectionText('switchQwen') : chatRoomConnectionText('startQwen')
    if (strataAction.value === 'stop') return chatRoomConnectionText('stopQwen')
    if (strataReady.value === null) return strataError.value ? chatRoomConnectionText('unknownQwen') : chatRoomConnectionText('checkingQwen')
    if (strataReady.value) {
      const label = strataRunningLabel.value || strataProfiles.value.find(p => p.id === strataStatus.value?.profile)?.label
      return label ? chatRoomConnectionText('modelReady', { label }) : chatRoomConnectionText('qwenReady')
    }
    if (strataStatus.value?.running) {
      const runningName = strataRunningLabel.value || strataRunningProfile.value || chatRoomConnectionText('otherModel')
      return chatRoomConnectionText('running', { runningName })
    }
    return chatRoomConnectionText('qwenInactive')
  })
  const museStatus = ref<MuseChatStatus | null>(null)
  const checkingMuse = ref(false)
  const museStatusText = computed(() => {
    if (!isLocalStudioHost()) return chatRoomConnectionText('museDesktop')
    if (!museStatus.value) return checkingMuse.value ? chatRoomConnectionText('checkMuse') : chatRoomConnectionText('readMuseError')
    if (!museStatus.value.available) return chatRoomConnectionText('connectMuse')
    return museStatus.value.receiving ? chatRoomConnectionText('museReceived') : chatRoomConnectionText('museWaiting')
  })
  const apiBaseUrl = ref(DEFAULT_CHAT_API_BASE_URL)
  const apiModel = ref(DEFAULT_CHAT_API_MODEL)
  const apiKey = ref('')
  const apiVendor = ref<ApiVendor>('custom')
  const apiSettingsOpen = ref(false)
  const apiConfigHint = useChatUiFeedback()
  /** 站主托管配置（公网访客可直接使用，密钥留在服务端） */
  const hostApiConfigured = ref(false)
  const hostApiModel = ref('')
  const hostApiBaseUrl = ref('')
  const chatStatusText = useChatUiFeedback(feedbackText('checkLocal'))
  const statusKind = ref('')

  function restoreSettings(state: ChatState, resetEditor = true) {
    currentModel.value = state.settings.model || ''
    chatProvider.value = state.settings.provider
    apiBaseUrl.value = state.settings.apiBaseUrl
    apiModel.value = state.settings.apiModel
    apiKey.value = state.settings.apiKey
    apiVendor.value = chatApiVendorFor(apiBaseUrl.value, apiModel.value)
    if (resetEditor) apiSettingsOpen.value = chatProvider.value === 'api' && !apiModel.value
  }

  restoreSettings(storage.state)
  const storedConnection = () => { const value = storage.state.settings; return [value.model, value.provider, value.apiBaseUrl, value.apiModel, value.apiKey] }
  const liveConnection = () => [currentModel.value, chatProvider.value, apiBaseUrl.value, apiModel.value, apiKey.value, apiVendor.value]
  let savedConnection = [...storedConnection(), apiVendor.value]
  const cleanConnection = () => liveConnection().every((value, index) => value === savedConnection[index])
  let settingsRevision = 0
  let settingsRequest = 0
  let settingsWrites = 0
  let disposed = false
  const readController = new AbortController()
  let chatStatusRevision = 0, museStatusRevision = 0, modelSelectionRevision = 0
  let chatStatusRequest: AbortController | null = null, museStatusRequest: AbortController | null = null
  watch([chatProvider, currentModel, () => storage.state.settings.provider, () => storage.state.settings.model],
    () => { modelSelectionRevision++ }, { flush: 'sync' })
  watch(() => [chatProvider.value, apiVendor.value, apiBaseUrl.value, apiModel.value, apiKey.value, apiSettingsOpen.value], () => { settingsRevision++ }, { flush: 'sync' })
  watch(storedConnection, next => {
    if (settingsWrites) return
    const clean = cleanConnection()
    const sameModel = next[2] === savedConnection[2] && next[3] === savedConnection[3]
    const vendor = sameModel ? savedConnection[5] as ApiVendor : chatApiVendorFor(next[2], next[3])
    if (clean) { restoreSettings(storage.state, false); apiVendor.value = vendor }
    else if (next[1] !== savedConnection[1]) chatProvider.value = storage.state.settings.provider
    savedConnection = [...next, vendor]
  })
  function settingsOwner() {
    const request = ++settingsRequest, revision = settingsRevision
    const latest = () => !disposed && request === settingsRequest
    return { latest, current: () => latest() && revision === settingsRevision }
  }

  let hostRevision = 0
  let hostMutationPending = false

  /** 拉取站主托管配置（接口不回传密钥，只告知是否可用） */
  async function refreshHostConfig() {
    if (disposed) return
    const revision = ++hostRevision
    try {
      const data = await chatApi.getHostConfig({ signal: readController.signal })
      if (disposed || revision !== hostRevision) return
      hostApiConfigured.value = data.configured
      hostApiModel.value = data.model || ''
      hostApiBaseUrl.value = data.baseUrl || ''
    } catch { /* 服务端不支持时静默降级 */ }
  }

  /** 本机：把当前本地配置保存为站主托管配置（访客直接可用） */
  async function saveHostConfig(): Promise<string> {
    if (!apiConfigured.value) return chatRoomConnectionText('configureFirst')
    if (hostMutationPending) return chatRoomConnectionText('hostBusy')
    hostMutationPending = true
    hostRevision++
    try {
      await chatApi.saveHostConfig({
          baseUrl: apiBaseUrl.value,
          model: apiModel.value,
          apiKey: apiKey.value,
      })
      await refreshHostConfig()
      return chatRoomConnectionText('hostSaved')
    } catch (error) {
      if (error instanceof ApiClientError) {
        if (error.kind === 'timeout') return chatRoomConnectionText('saveTimeout')
        if (error.kind === 'network') return chatRoomConnectionText('saveNetwork')
        if (error.kind === 'aborted') return chatRoomConnectionText('saveCanceled')
        return error.status ? chatRoomConnectionText('saveHttp', { status: error.status }) : chatRoomConnectionText('saveNetwork')
      }
      return chatRoomConnectionText('saveNetwork')
    } finally { hostMutationPending = false }
  }

  async function clearHostConfig(): Promise<boolean> {
    if (hostMutationPending) return false
    hostMutationPending = true
    hostRevision++
    try {
      await chatApi.clearHostConfig()
      // A read started before the acknowledgement cannot restore cleared state.
      hostRevision++
      hostApiConfigured.value = false
      hostApiModel.value = ''
      hostApiBaseUrl.value = ''
      return true
    } catch {
      // A transport failure cannot establish whether server-side credentials remain.
      return false
    } finally { hostMutationPending = false }
  }

  const apiConfigured = computed(() =>
    Boolean(!chatApiAddressIssue(apiBaseUrl.value) && apiModel.value.trim()
      && (!chatApiPreset(apiVendor.value).keyRequired || apiKey.value.trim())),
  )
  /** 用户真实保存过自己的 API 配置（而非开箱即用的兜底默认值） */
  const apiConfiguredByUser = computed(() => !storage.neverConfigured.value)
  /** 访客模式：本地从未配置（或仅是兜底默认）且站主已托管时，使用站主配置 */
  const useHostConfig = computed(() =>
    chatProvider.value === 'api' && !apiConfiguredByUser.value && hostApiConfigured.value,
  )
  const chatGpt = useChatGptAuth(() => {
    if (!disposed && !isBusy.value && chatProvider.value === 'chatgpt') {
      setChatStatus(() => chatGpt.statusText.value, chatGpt.ready.value ? 'online' : '')
    }
  })
  const chatReady = computed(() => {
    if (chatProvider.value === 'strata') return isLocalStudioHost() && strataReady.value === true && !strataAction.value
    if (chatProvider.value === 'muse') return isLocalStudioHost() && museStatus.value?.available === true
    if (chatProvider.value === 'chatgpt') {
      return chatGpt.ready.value || (isLocalStudioHost() && (apiConfigured.value || hostApiConfigured.value))
    }
    if (chatProvider.value === 'api') return apiConfigured.value || useHostConfig.value
    return ollamaOnline.value
  })

  function setChatStatus(text: ChatUiFeedback, kind = '') {
    chatStatusText.value = text
    statusKind.value = kind
  }

  async function refreshMuseStatus() {
    if (disposed || !isLocalStudioHost()) return
    const revision = ++museStatusRevision
    museStatusRequest?.abort()
    const controller = new AbortController()
    museStatusRequest = controller
    const isCurrent = () => !disposed && revision === museStatusRevision && !controller.signal.aborted
    checkingMuse.value = true
    try {
      const status = await chatApi.getMuseStatus({ signal: controller.signal })
      if (isCurrent()) museStatus.value = status
    } catch {
      if (isCurrent()) museStatus.value = null
    } finally {
      if (isCurrent()) {
        museStatusRequest = null
        checkingMuse.value = false
        if (!isBusy.value && chatProvider.value === 'muse') {
          setChatStatus(() => museStatusText.value, museStatus.value?.receiving ? 'online' : '')
        }
      }
    }
  }

  watch(chatProvider, provider => {
    if (provider === 'strata') {
      void refreshStrataStatus()
    } else if (provider === 'muse') {
      if (!isBusy.value) setChatStatus(() => museStatusText.value)
      void refreshMuseStatus()
    } else if (provider === 'chatgpt') {
      if (!isBusy.value) setChatStatus(() => chatGpt.statusText.value, chatGpt.ready.value ? 'online' : '')
      void chatGpt.refreshStatus(true)
    }
  }, { immediate: true })

  async function refreshChatStatus() {
    if (disposed) return
    if (chatProvider.value === 'strata') return refreshStrataStatus()
    if (chatProvider.value === 'muse') return refreshMuseStatus()
    if (chatProvider.value === 'chatgpt') return chatGpt.refreshStatus(true)
    if (chatProvider.value === 'api') return
    const revision = ++chatStatusRevision
    const selection = modelSelectionRevision
    chatStatusRequest?.abort()
    const controller = new AbortController()
    chatStatusRequest = controller
    const isCurrent = () => !disposed && revision === chatStatusRevision && !controller.signal.aborted
    checkingChatStatus.value = true
    try {
      const data = parseChatStatus(await chatApi.getStatus({ signal: controller.signal }))
      if (!isCurrent()) return
      ollamaOnline.value = data.online && Boolean(data.models.length)
      localStatusText.value = data.online
        ? (data.models.length ? feedbackText('ollamaOnline', { length: data.models.length }) : feedbackText('ollamaNoModels'))
        : feedbackText('ollamaOffline')
      models.value = data.models
      if (!isBusy.value && chatProvider.value === 'local') {
        setChatStatus(() => localStatusText.value, ollamaOnline.value ? 'online' : '')
      }
      if (chatProvider.value !== 'local' || selection !== modelSelectionRevision) return
      const saved = storage.state.settings.model
      if (!data.models.length) {
        currentModel.value = ''
      } else if (data.models.some(model => model.name === saved)) {
        currentModel.value = saved
      } else {
        currentModel.value = data.model || data.models[0]!.name
        storage.setModel(currentModel.value)
      }
    } catch {
      if (!isCurrent()) return
      ollamaOnline.value = false
      models.value = []
      localStatusText.value = feedbackText('ollamaCheckFailed')
      if (!isBusy.value && chatProvider.value === 'local') setChatStatus(() => localStatusText.value)
    } finally {
      if (isCurrent()) {
        chatStatusRequest = null
        checkingChatStatus.value = false
      }
    }
  }

  function apiStatusText(): string {
    if (useHostConfig.value) return chatRoomConnectionText('hostConfig', { value: hostApiModel.value || 'API' })
    return apiConfigured.value ? chatRoomConnectionText('customApi', { apiModel: apiModel.value }) : chatRoomConnectionText('awaitingApi')
  }

  function showStrataStatus() {
    if (!isBusy.value && chatProvider.value === 'strata') {
      setChatStatus(() => strataStatusText.value, strataReady.value && !strataAction.value ? 'online' : '')
    }
  }

  function applyStrataStatus(result: StrataStatus) {
    strataStatus.value = result
    strataProfiles.value = result.profiles
    if (strataProfile.value && result.profiles.length > 0 && !result.profiles.some(p => p.id === strataProfile.value)) {
      try { saveStrataProfile(''); strataProfile.value = '' } catch (cause) {
        strataError.value = cause instanceof Error ? cause.message : feedbackText('profileSaveError')
      }
    }
    strataReady.value = result.ready
  }

  function selectStrataProfile(profileId: string) {
    if (isBusy.value || strataAction.value) return
    const next = profileId.trim()
    if (strataProfile.value === next) return
    try { saveStrataProfile(next) } catch (cause) {
      strataError.value = cause instanceof Error ? cause.message : feedbackText('profileSaveError')
      return
    }
    strataProfile.value = next
    strataError.value = ''
    void refreshStrataStatus()
  }

  async function refreshStrataStatus() {
    if (disposed || strataAction.value || !isLocalStudioHost()) return
    const revision = ++strataRevision
    try {
      const result = await chatApi.getStrataStatus({
        signal: readController.signal,
        profile: strataProfile.value || undefined,
      })
      if (disposed || revision !== strataRevision) return
      if (strataReady.value === null) strataError.value = ''
      applyStrataStatus(result)
    } catch (error) {
      if (disposed || revision !== strataRevision) return
      strataReady.value = null
      strataError.value = error instanceof Error ? error.message : feedbackText('qwenReadError')
    }
    showStrataStatus()
  }

  async function setStrataRunning(action: StrataAction) {
    if (disposed || strataAction.value || isBusy.value || chatProvider.value !== 'strata' || !isLocalStudioHost()) return
    ++strataRevision
    strataAction.value = action
    strataError.value = ''
    showStrataStatus()
    try {
      const targetProfile = action === 'start'
        ? (strataProfile.value || strataStatus.value?.profile || undefined)
        : (strataRunningProfile.value || strataProfile.value || undefined)
      const status = await chatApi.setStrataRunning(action, {
        signal: readController.signal,
        profile: targetProfile,
      })
      if (!disposed) applyStrataStatus(status)
    } catch (error) {
      if (!disposed) strataError.value = error instanceof Error ? error.message : feedbackText('qwenActionError')
    } finally {
      if (!disposed) {
        strataAction.value = null
        showStrataStatus()
        if (strataError.value) void refreshStrataStatus()
      }
    }
  }

  function setChatProvider(provider: ChatProvider) {
    if (isBusy.value) return
    if (chatProvider.value === provider) return
    if ((provider === 'muse' || provider === 'chatgpt' || provider === 'strata') && !isLocalStudioHost()) return
    chatProvider.value = provider
    storage.setProvider(provider)
    apiConfigHint.value = ''
    if (provider === 'api') {
      apiSettingsOpen.value = !apiConfigured.value && !useHostConfig.value
      setChatStatus(apiStatusText, (apiConfigured.value || useHostConfig.value) ? 'online' : '')
    } else if (provider === 'chatgpt') {
      apiSettingsOpen.value = false
      setChatStatus(() => chatGpt.statusText.value, chatGpt.ready.value ? 'online' : '')
      void chatGpt.refreshStatus(true)
    } else if (provider === 'local') {
      setChatStatus(() => localStatusText.value, ollamaOnline.value ? 'online' : '')
      void refreshChatStatus()
    } else {
      apiSettingsOpen.value = false
    }
  }

  async function saveApiSettings() {
    if (!apiConfigured.value) {
      const issue = chatApiAddressIssue(apiBaseUrl.value)
      apiConfigHint.value = issue ? feedbackText(issue, { length: apiBaseUrl.value.length }) : (!apiModel.value.trim() ? feedbackText('enterModel') : feedbackText('enterKey', { value: chatApiPreset(apiVendor.value).label }))
      return
    }
    const { latest, current } = settingsOwner()
    const vendor = apiVendor.value
    const draft = { baseUrl: apiBaseUrl.value, model: apiModel.value, apiKey: apiKey.value }
    settingsWrites++
    try {
      await storage.setApiSettings(draft)
      if (latest()) savedConnection = [...storedConnection(), vendor]
      // A completed save owns its stored connection, not later edits or clears
      // that were published when this editor switched to another provider.
      if (!current()) return
      let remembered = true
      try { await rememberSavedChatApiDraft(vendor, draft) } catch { remembered = false }
      if (!current()) return
      const savedMessage = getDesktopCapabilities() ? 'keySaved' : 'sessionSaved'
      apiConfigHint.value = () => chatRoomConnectionText(savedMessage) + (remembered ? '' : chatRoomConnectionText('draftUnsaved'))
      apiSettingsOpen.value = false
      setChatStatus(feedbackText('savedModel', { model: draft.model }), 'online')
    } catch {
      if (current()) apiConfigHint.value = feedbackText('saveFailed')
    } finally { settingsWrites-- }
  }

  async function clearApiCredential() {
    const { latest, current } = settingsOwner()
    const vendor = apiVendor.value
    const draft = { baseUrl: apiBaseUrl.value, model: apiModel.value, apiKey: '' }
    settingsWrites++
    try {
      await storage.setApiSettings(draft)
      if (latest()) savedConnection = [...storedConnection(), vendor]
      if (!current()) return
      apiKey.value = ''
      apiConfigHint.value = feedbackText('cleared')
    } catch { if (current()) apiConfigHint.value = feedbackText('clearUnconfirmed') }
    finally { settingsWrites-- }
  }

  function setBusyStatus(value: boolean) {
    isBusy.value = value
    if (value) setChatStatus(chatProvider.value === 'muse' ? feedbackText('museReply') : feedbackText('generating'), 'busy')
    else if (chatProvider.value === 'strata') {
      showStrataStatus()
      void refreshStrataStatus()
    }
    else if (chatProvider.value === 'muse') setChatStatus(() => museStatusText.value, museStatus.value?.receiving ? 'online' : '')
    else if (chatProvider.value === 'chatgpt') setChatStatus(() => chatGpt.statusText.value, chatGpt.ready.value ? 'online' : '')
    else if (chatProvider.value === 'api') {
      setChatStatus(apiStatusText, (apiConfigured.value || useHostConfig.value) ? 'online' : '')
    } else {
      setChatStatus(ollamaOnline.value ? feedbackText('connected') : feedbackText('disconnected'), ollamaOnline.value ? 'online' : '')
    }
  }

  // 跨窗口配置同步：在 Atelier 聊天页保存配置后，已打开的 Companion 悬浮窗
  // （或另一个标签页）立即生效。storage 事件只由其他窗口的写入触发，本窗口
  // 只读不写，不会循环。
  async function syncApiSettingsFromStorage(event: StorageEvent) {
    if (event.storageArea !== null && event.storageArea !== globalThis.localStorage) return
    if (event.key !== null && event.key !== STORAGE_KEY && event.key !== CHAT_PREFERENCES_KEY && event.key !== 'aics_chat_model') return
    try {
      if (!await storage.reloadConnectionSettings() || disposed) return
      if (!isBusy.value) setBusyStatus(false)
      if (!getDesktopCapabilities() && !apiKey.value && cleanConnection()) apiConfigHint.value = feedbackText('synced')
      void refreshHostConfig()
      if (chatProvider.value === 'chatgpt') void chatGpt.refreshStatus(true)
    } catch { if (!disposed && cleanConnection()) apiConfigHint.value = feedbackText('syncFailed') }
  }
  const stopStrata = observeStrataProfile(() => {
    const next = loadSavedStrataProfile()
    if (next === strataProfile.value) return
    strataProfile.value = next
    if (chatProvider.value === 'strata') void refreshStrataStatus()
  })
  window.addEventListener('storage', syncApiSettingsFromStorage)
  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      readController.abort()
      chatStatusRequest?.abort()
      museStatusRequest?.abort()
      chatStatusRequest = museStatusRequest = null
      stopStrata()
      window.removeEventListener('storage', syncApiSettingsFromStorage)
    })
  }

  return {
    strataReady, strataAction, strataStatusText, strataError, setStrataRunning,
    strataProfile, strataProfiles, strataStatus, strataVision, strataRunningProfile, strataRunningLabel, strataSwitching, selectStrataProfile,
    museStatus, museStatusText, checkingMuse, refreshMuseStatus,
    chatGpt,
    ollamaOnline, localStatusText, checkingChatStatus, models, currentModel, chatProvider, apiBaseUrl, apiModel, apiKey,
    apiVendor, apiSettingsOpen, apiConfigHint, chatStatusText, statusKind,
    hostApiConfigured, hostApiModel, hostApiBaseUrl, useHostConfig,
    apiConfigured, apiConfiguredByUser, chatReady, refreshChatStatus, refreshHostConfig,
    saveHostConfig, clearHostConfig,
    setChatProvider, saveApiSettings, clearApiCredential,
    setChatStatus, setBusy: setBusyStatus,
  }
}
