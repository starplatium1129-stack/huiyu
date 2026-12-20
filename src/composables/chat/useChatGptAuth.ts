import { deferredChatText, useChatUiFeedback, type ChatUiFeedback } from '@/composables/chat/chatUiFeedback'
import { chatRoomAuthText } from '@/i18n/chatRoomAuth'
import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
import { chatApi } from '@/api/chatApi'
import type { ChatGptModel, ChatGptStatus } from '@/types/companion'
import { ApiClientError } from '@/api/client'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'

const feedbackText = deferredChatText(chatRoomAuthText)

export const CHATGPT_USAGE_SETTINGS_URL = 'https://chatgpt.com/settings/usage'
const SYNC_CHANNEL = 'huiyu-chatgpt-auth'

function errorMessage(error: unknown, fallback: ChatUiFeedback): ChatUiFeedback {
  if (error instanceof ApiClientError) {
    if (error.code === 'LOCAL_ONLY') return feedbackText('hostOnly')
    if (error.kind === 'timeout') return feedbackText('timeout')
    if (error.kind === 'network') return feedbackText('network')
    if (error.message) return error.message
  }
  return error instanceof Error && error.message ? error.message : fallback
}

export function useChatGptAuth(onStatusChange?: () => void) {
  const status = ref<ChatGptStatus | null>(null)
  const models = ref<ChatGptModel[]>([])
  const loadingStatus = ref(false)
  const loadingModels = ref(false)
  const acting = ref(false)
  const errorText = useChatUiFeedback()
  const noticeText = useChatUiFeedback()
  const welcomeOpen = ref(false)
  const modelsLoaded = ref(false)

  let disposed = false
  let pollTimer = 0
  let statusRevision = 0
  let queuedRefresh: boolean | undefined
  let welcomeDismissed = false
  const controller = new AbortController()
  let modelsController: AbortController | null = null
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(SYNC_CHANNEL) : null

  function broadcastChange() {
    try { channel?.postMessage({ type: 'changed', ts: Date.now() }) } catch { /* optional sync */ }
  }

  function stopPolling() {
    clearTimeout(pollTimer)
    pollTimer = 0
  }

  const activeAccount = computed(() => status.value?.accounts.find(account => account.active) ?? null)
  const activeClientId = computed(() => status.value?.activeClientId || '')
  const signedIn = computed(() => Boolean(status.value?.signedIn))
  const planEnabled = computed(() => Boolean(status.value?.planEnabled))
  const usagePaused = computed(() => Boolean(status.value?.usagePaused))
  const authPending = computed(() => status.value?.authFlow.status === 'pending')
  const canRetryRegistration = computed(() => Boolean(status.value?.authFlow.retryRegistration))
  const selectedModel = computed(() => status.value?.selectedModel || '')
  const selectedModelName = computed(() => status.value?.selectedModelName || status.value?.selectedModel || '')
  const ready = computed(() => {
    if (!isLocalStudioHost() || !planEnabled.value || usagePaused.value || !selectedModel.value) return false
    return !modelsLoaded.value || models.value.some(model => model.slug === selectedModel.value)
  })

  const statusText = computed(() => {
    if (!isLocalStudioHost()) return chatRoomAuthText('localOnly')
    if (!status.value) return loadingStatus.value ? chatRoomAuthText('checking') : chatRoomAuthText('disconnected')
    if (authPending.value) return chatRoomAuthText('waiting')
    if (!signedIn.value) return chatRoomAuthText('signIn')
    if (!planEnabled.value) return chatRoomAuthText('needsConsent')
    if (usagePaused.value) return chatRoomAuthText('paused')
    if (selectedModel.value && (!modelsLoaded.value || models.value.some(model => model.slug === selectedModel.value))) {
      return chatRoomAuthText('active', { selectedModelName: selectedModelName.value })
    }
    if (loadingModels.value) return chatRoomAuthText('fetching')
    if (!modelsLoaded.value) return chatRoomAuthText('fetchFirst')
    if (!selectedModel.value) return chatRoomAuthText('noModels')
    return chatRoomAuthText('active', { selectedModelName: selectedModelName.value })
  })

  function schedulePoll() {
    stopPolling()
    if (disposed || !authPending.value) return
    pollTimer = window.setTimeout(() => {
      void refreshStatus(true)
    }, 1200)
  }

  function clearModels() {
    modelsController?.abort()
    modelsController = null
    loadingModels.value = false
    modelsLoaded.value = false
    models.value = []
  }

  function applyStatus(next: ChatGptStatus) {
    const previous = status.value
    const previousFlow = previous?.authFlow
    const authChanged = previousFlow?.status !== next.authFlow.status || previousFlow?.startedAt !== next.authFlow.startedAt
    const justCompleted = next.authFlow.status === 'completed' && authChanged
    if (previous?.activeClientId !== next.activeClientId || !next.planEnabled || justCompleted) clearModels()

    statusRevision++
    status.value = next
    schedulePoll()
    if (next.authFlow.status === 'error' && next.authFlow.error && authChanged) {
      errorText.value = next.authFlow.error
      noticeText.value = ''
    } else if (justCompleted && previousFlow?.status === 'pending') {
      errorText.value = ''
      noticeText.value = next.planEnabled ? feedbackText('connected') : feedbackText('pending')
      broadcastChange()
    }
    welcomeOpen.value = next.planEnabled && !next.welcomeConfirmed && !welcomeDismissed
    onStatusChange?.()
  }

  async function refreshStatus(loadModelsIfEmpty = false) {
    if (disposed || !isLocalStudioHost()) return
    if (loadingStatus.value) {
      queuedRefresh = queuedRefresh || loadModelsIfEmpty
      return
    }
    const revision = statusRevision
    loadingStatus.value = true
    try {
      const next = await chatApi.getChatGptStatus({ signal: controller.signal })
      if (disposed || revision !== statusRevision) return
      applyStatus(next)
      if (loadModelsIfEmpty && next.planEnabled && !modelsLoaded.value && !loadingModels.value) {
        void refreshModels()
      }
    } catch {
      if (!disposed) {
        schedulePoll()
        onStatusChange?.()
      }
    } finally {
      loadingStatus.value = false
      if (queuedRefresh !== undefined) {
        const load = queuedRefresh
        queuedRefresh = undefined
        void refreshStatus(load)
      }
    }
  }

  async function refreshModels(force = false) {
    const clientId = activeClientId.value
    const modelBeforeFetch = selectedModel.value
    if (disposed || !clientId || !planEnabled.value || loadingModels.value) return
    const current = new AbortController()
    modelsController = current
    loadingModels.value = true
    errorText.value = ''
    try {
      const result = await chatApi.getChatGptModels({ signal: current.signal, refresh: force })
      if (disposed || modelsController !== current || activeClientId.value !== clientId) return
      if (result.clientId !== clientId) {
        void refreshStatus(true)
        return
      }
      models.value = result.models
      modelsLoaded.value = true
      if (status.value && status.value.selectedModel === modelBeforeFetch
        && (status.value.selectedModel !== result.selectedModel || status.value.selectedModelName !== result.selectedModelName)) {
        statusRevision++
        status.value = {
          ...status.value,
          selectedModel: result.selectedModel,
          selectedModelName: result.selectedModelName,
          accounts: status.value.accounts.map(account => account.active
            ? { ...account, selectedModel: result.selectedModel, selectedModelName: result.selectedModelName }
            : account),
        }
        broadcastChange()
      }
      if (!result.models.length) {
        noticeText.value = feedbackText('emptyList')
      }
      onStatusChange?.()
    } catch (error) {
      if (disposed || modelsController !== current || current.signal.aborted) return
      errorText.value = errorMessage(error, feedbackText('fetchError'))
      if (error instanceof ApiClientError && ['CHATGPT_REAUTH_REQUIRED', 'CHATGPT_PLAN_NOT_ENABLED', 'CHATGPT_SELECTION_CHANGED', 'CHATGPT_USAGE_LIMIT'].includes(error.code ?? '')) {
        broadcastChange()
        void refreshStatus()
      }
    } finally {
      if (modelsController === current) {
        modelsController = null
        loadingModels.value = false
      }
    }
  }

  async function startAuth(mode: 'new' | 'retry' | 'reauth' | 'consent', clientId?: string) {
    if (disposed || !isLocalStudioHost() || acting.value || authPending.value) return
    acting.value = true
    errorText.value = ''
    noticeText.value = ''
    try {
      const next = await chatApi.startChatGptAuth({ mode, clientId }, { signal: controller.signal })
      if (disposed) return
      applyStatus(next)
      broadcastChange()
    } catch (error) {
      if (!disposed) {
        errorText.value = errorMessage(error, feedbackText('startError'))
        void refreshStatus(true)
      }
    } finally {
      acting.value = false
    }
  }

  async function cancelAuth() {
    if (disposed || !authPending.value || acting.value) return
    acting.value = true
    try {
      const next = await chatApi.cancelChatGptAuth({ signal: controller.signal })
      if (disposed) return
      applyStatus(next)
      if (next.authFlow.status === 'idle') noticeText.value = feedbackText('canceled')
      if (next.planEnabled && !modelsLoaded.value && !loadingModels.value) void refreshModels()
      broadcastChange()
    } catch (error) {
      if (!disposed) errorText.value = errorMessage(error, feedbackText('cancelError'))
    } finally {
      acting.value = false
    }
  }

  async function selectAccount(clientId: string) {
    if (disposed || !isLocalStudioHost() || acting.value) return
    acting.value = true
    errorText.value = ''
    noticeText.value = ''
    try {
      const next = await chatApi.selectChatGptAccount(clientId, { signal: controller.signal })
      if (disposed) return
      applyStatus(next)
      broadcastChange()
      if (next.signedIn && next.planEnabled) {
        void refreshModels()
      }
    } catch (error) {
      if (!disposed) errorText.value = errorMessage(error, feedbackText('switchError'))
    } finally {
      acting.value = false
    }
  }

  async function selectModel(slug: string) {
    const clientId = activeClientId.value
    if (disposed || acting.value || !clientId || !models.value.some(item => item.slug === slug)) return
    acting.value = true
    errorText.value = ''
    try {
      const next = await chatApi.setChatGptModel(clientId, slug, { signal: controller.signal })
      if (disposed) return
      applyStatus(next)
      broadcastChange()
    } catch (error) {
      if (!disposed) {
        errorText.value = errorMessage(error, feedbackText('modelError'))
        if (error instanceof ApiClientError && error.code === 'CHATGPT_MODEL_UNAVAILABLE') clearModels()
        void refreshStatus(true)
      }
    } finally {
      acting.value = false
    }
  }

  async function resumeUsage() {
    const clientId = activeClientId.value
    if (disposed || acting.value || !clientId || !usagePaused.value) return false
    acting.value = true
    errorText.value = ''
    try {
      const next = await chatApi.resumeChatGptUsage(clientId, { signal: controller.signal })
      if (disposed) return false
      applyStatus(next)
      noticeText.value = feedbackText('resumed')
      broadcastChange()
      return true
    } catch (error) {
      if (!disposed) {
        errorText.value = errorMessage(error, feedbackText('resumeError'))
        void refreshStatus(true)
      }
      return false
    } finally {
      acting.value = false
    }
  }

  async function signOut(clientId?: string) {
    if (disposed || !isLocalStudioHost() || acting.value) return
    acting.value = true
    errorText.value = ''
    noticeText.value = ''
    try {
      const result = await chatApi.signOutChatGpt(clientId, { signal: controller.signal })
      if (disposed) return
      applyStatus(result.status)
      noticeText.value = result.remoteRevoked
        ? feedbackText('signedOut')
        : feedbackText('revokeUnconfirmed')
      broadcastChange()
    } catch (error) {
      if (!disposed) errorText.value = errorMessage(error, feedbackText('signOutError'))
    } finally {
      acting.value = false
    }
  }

  async function removeAccount(clientId: string) {
    if (disposed || !isLocalStudioHost() || acting.value) return
    acting.value = true
    errorText.value = ''
    noticeText.value = ''
    try {
      const result = await chatApi.removeChatGptAccount(clientId, { signal: controller.signal })
      if (disposed) return
      applyStatus(result.status)
      if (result.status.planEnabled && !modelsLoaded.value) void refreshModels()
      noticeText.value = result.remoteRevoked
        ? feedbackText('removed')
        : feedbackText('removeUnconfirmed')
      broadcastChange()
    } catch (error) {
      if (!disposed) errorText.value = errorMessage(error, feedbackText('removeError'))
    } finally {
      acting.value = false
    }
  }

  async function confirmWelcome() {
    welcomeOpen.value = false
    welcomeDismissed = true
    if (disposed || !isLocalStudioHost()) return
    const revision = statusRevision
    try {
      const next = await chatApi.confirmChatGptWelcome({ signal: controller.signal })
      if (disposed) return
      // A delayed welcome receipt can describe an account or model already replaced.
      if (revision === statusRevision && !acting.value) applyStatus(next)
      else void refreshStatus()
      broadcastChange()
    } catch { /* local dismissal already applied */ }
  }

  if (channel) {
    channel.onmessage = () => {
      if (!disposed && isLocalStudioHost()) void refreshStatus(true)
    }
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      stopPolling()
      controller.abort()
      modelsController?.abort()
      channel?.close()
    })
  }

  return {
    status,
    models,
    loadingStatus,
    loadingModels,
    acting,
    errorText,
    noticeText,
    welcomeOpen,
    activeAccount,
    activeClientId,
    signedIn,
    planEnabled,
    usagePaused,
    authPending,
    canRetryRegistration,
    selectedModel,
    selectedModelName,
    ready,
    statusText,
    refreshStatus,
    refreshModels,
    startSignIn: () => startAuth('new'),
    retryRegistration: () => startAuth('retry'),
    reauthorizeAccount: (clientId?: string) => startAuth('reauth', clientId),
    requestPlanConsent: (clientId?: string) => startAuth('consent', clientId),
    cancelAuth,
    selectAccount,
    selectModel,
    resumeUsage,
    refreshAfterRequest: () => {
      broadcastChange()
      return refreshStatus(true)
    },
    signOut,
    removeAccount,
    confirmWelcome,
  }
}

export type ChatGptAuthController = ReturnType<typeof useChatGptAuth>
