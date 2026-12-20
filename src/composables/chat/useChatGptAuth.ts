import { computed, effectScope, getCurrentScope, onScopeDispose, shallowRef } from 'vue'
import type { ChatGptModel, ChatGptStatus } from '@/types/companion'
import type { ChatGptAuthControllerImpl } from './chatGptAuthController'

export const CHATGPT_USAGE_SETTINGS_URL = 'https://chatgpt.com/settings/usage'

const EMPTY_MODELS: ChatGptModel[] = []

export function useChatGptAuth(onStatusChange?: () => void) {
  const impl = shallowRef<ChatGptAuthControllerImpl | null>(null)
  const scope = effectScope(true)
  let disposed = false
  let pending: Promise<ChatGptAuthControllerImpl> | null = null

  function ensureImpl(): Promise<ChatGptAuthControllerImpl> {
    if (impl.value) return Promise.resolve(impl.value)
    if (!pending) {
      pending = import('./chatGptAuthController').then(({ createChatGptAuthController }) => {
        const created = scope.run(() => createChatGptAuthController(onStatusChange))!
        if (disposed) {
          scope.stop()
          return created
        }
        impl.value = created
        return created
      }).catch(error => {
        pending = null
        throw error
      })
    }
    return pending
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      scope.stop()
      impl.value = null
    })
  }

  return {
    status: computed<ChatGptStatus | null>(() => impl.value?.status.value ?? null),
    models: computed<ChatGptModel[]>(() => impl.value?.models.value ?? EMPTY_MODELS),
    loadingStatus: computed(() => impl.value?.loadingStatus.value ?? false),
    loadingModels: computed(() => impl.value?.loadingModels.value ?? false),
    acting: computed(() => impl.value?.acting.value ?? false),
    errorText: computed(() => impl.value?.errorText.value ?? ''),
    noticeText: computed(() => impl.value?.noticeText.value ?? ''),
    welcomeOpen: computed(() => impl.value?.welcomeOpen.value ?? false),
    activeAccount: computed(() => impl.value?.activeAccount.value ?? null),
    activeClientId: computed(() => impl.value?.activeClientId.value ?? ''),
    signedIn: computed(() => impl.value?.signedIn.value ?? false),
    planEnabled: computed(() => impl.value?.planEnabled.value ?? false),
    usagePaused: computed(() => impl.value?.usagePaused.value ?? false),
    authPending: computed(() => impl.value?.authPending.value ?? false),
    canRetryRegistration: computed(() => impl.value?.canRetryRegistration.value ?? false),
    selectedModel: computed(() => impl.value?.selectedModel.value ?? ''),
    selectedModelName: computed(() => impl.value?.selectedModelName.value ?? ''),
    ready: computed(() => impl.value?.ready.value ?? false),
    statusText: computed(() => impl.value?.statusText.value ?? ''),
    refreshStatus: async (force = false) => (await ensureImpl()).refreshStatus(force),
    refreshModels: async (force = false) => (await ensureImpl()).refreshModels(force),
    startSignIn: async () => (await ensureImpl()).startSignIn(),
    retryRegistration: async () => (await ensureImpl()).retryRegistration(),
    reauthorizeAccount: async (clientId?: string) => (await ensureImpl()).reauthorizeAccount(clientId),
    requestPlanConsent: async (clientId?: string) => (await ensureImpl()).requestPlanConsent(clientId),
    cancelAuth: async () => { if (impl.value) return impl.value.cancelAuth() },
    selectAccount: async (clientId: string) => (await ensureImpl()).selectAccount(clientId),
    selectModel: async (model: string) => (await ensureImpl()).selectModel(model),
    resumeUsage: async () => (await ensureImpl()).resumeUsage(),
    refreshAfterRequest: async () => {
      if (!impl.value) return null
      return impl.value.refreshAfterRequest()
    },
    signOut: async (clientId?: string) => (await ensureImpl()).signOut(clientId),
    removeAccount: async (clientId: string) => (await ensureImpl()).removeAccount(clientId),
    confirmWelcome: async () => { if (impl.value) return impl.value.confirmWelcome() },
  }
}

export type ChatGptAuthController = ReturnType<typeof useChatGptAuth>
