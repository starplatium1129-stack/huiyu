import type { Ref } from 'vue'
import type { useChatStorage } from './useChatStorage'
import type { ChatProvider } from './chatStorageState'
import type { CompanionChatImage } from '@/types/companion'
import type { MediaSource } from '@/platform/desktop/workspaceMediaSource'
import { parseCompanionChatImage } from '@/utils/chatStorageSchema'
import { artworkRepository } from '@/storage/artworkRepository'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

export interface ChatConnectionOptions {
  storage: Pick<ReturnType<typeof useChatStorage>, 'setApiSettings' | 'setModel'>
  onError: (message: string, kind?: string, timeout?: number, code?: string) => void
  chatProvider: Ref<ChatProvider>
  currentModel: Ref<string>
  chatgptModel?: Ref<string>
  chatgptClientId?: Ref<string>
  strataProfile?: Ref<string>
  strataVision?: Ref<boolean>
  apiBaseUrl: Ref<string>
  hostApiBaseUrl?: Ref<string>
  hostApiConfigured?: Ref<boolean>
  hostApiModel?: Ref<string>
  apiModel: Ref<string>
  apiKey: Ref<string>
  webSearchEnabled: Ref<boolean>
  /** 使用站主托管配置（访客模式）：前端不带 key，服务端代填 */
  useHostConfig: Ref<boolean>
  /** 启用桌宠本地工具（companionTools）：仅桌面应用 + API/ChatGPT 模式生效 */
  companionTools: Ref<boolean>
  /** 模型推理强度（off/low/medium/high，用户可调；API/ChatGPT 模式生效） */
  reasoning: Ref<'off' | 'low' | 'medium' | 'high'>
}

export function createChatTurnConnection(options: ChatConnectionOptions) {
  function captureConnection() {
    return { provider: options.chatProvider.value, currentModel: options.currentModel.value,
      chatgptModel: options.chatgptModel?.value || '', chatgptClientId: options.chatgptClientId?.value || '',
      strataProfile: options.strataProfile?.value || '',
      baseUrl: options.apiBaseUrl.value, apiModel: options.apiModel.value, apiKey: options.apiKey.value,
      hostConfig: options.useHostConfig.value, webSearch: options.webSearchEnabled.value,
      tools: options.companionTools.value, reasoning: options.reasoning.value, hostBaseUrl: options.hostApiBaseUrl?.value || '' }
  }
  type TurnConnection = ReturnType<typeof captureConnection>
  const connectionMatches = (connection: TurnConnection) => {
    const live = captureConnection()
    return (Object.keys(connection) as Array<keyof TurnConnection>).every(key => live[key] === connection[key])
  }

  // A stream may canonicalize its own model, but never a newer connection draft.
  function applyModelWriteback(rawModel: unknown, hostMode: boolean, useVision: boolean, connection: TurnConnection, canPresent: () => boolean) {
    if (connection.provider === 'muse' || connection.provider === 'chatgpt' || connection.provider === 'strata') return
    if (connection.provider === 'api' && !hostMode && !useVision && String(rawModel) === connection.apiModel) return
    const ownsDraft = connectionMatches(connection)
    if (connection.provider === 'api' && !hostMode && !useVision) {
      connection.apiModel = String(rawModel)
      if (!ownsDraft) return
      options.apiModel.value = connection.apiModel
      void Promise.resolve(options.storage.setApiSettings({
        baseUrl: connection.baseUrl, model: connection.apiModel, apiKey: connection.apiKey,
      }, 'model')).catch(() => { if (canPresent() && connectionMatches(connection)) options.onError(tComposablesChatLazy('modelConfigSaveFailed')) })
    } else if (connection.provider !== 'api' || hostMode) {
      connection.currentModel = String(rawModel)
      if (!ownsDraft) return
      options.currentModel.value = connection.currentModel
      options.storage.setModel(connection.currentModel)
    }
  }
  return { captureConnection, connectionMatches, applyModelWriteback }
}

// Include module loading, connection/queue waits and interrupted streams.
const CHAT_FIRST_EVENT_TIMEOUT_MS = 180_000
const CHAT_STREAM_IDLE_MS = 180_000
const WATCHDOG_INTERVAL_MS = 4_000

export function startTurnWatchdog(controller: AbortController) {
  const state = { firstEventAt: 0, idleTimedOut: false, lastEventAt: Date.now() }
  const handle = window.setInterval(() => {
    const silentFor = Date.now() - state.lastEventAt
    if ((!state.firstEventAt && silentFor > CHAT_FIRST_EVENT_TIMEOUT_MS)
      || (state.firstEventAt && silentFor > CHAT_STREAM_IDLE_MS)) {
      state.idleTimedOut = true
      controller.abort()
    }
  }, WATCHDOG_INTERVAL_MS)
  return {
    touch() {
      state.lastEventAt = Date.now()
    },
    markUpstreamActivity() {
      const now = Date.now()
      if (!state.firstEventAt) state.firstEventAt = now
      state.lastEventAt = now
    },
    stop() { window.clearInterval(handle) },
    get sawFirstEvent() { return Boolean(state.firstEventAt) },
    get idleTimedOut() { return state.idleTimedOut },
  }
}

/** A turn selects its reference now; later tool rounds only read that same owner. */
export function captureCompanionImageSource(raw: CompanionChatImage | undefined, expectedAuthority: string | undefined, controller: AbortController) {
  const image = parseCompanionChatImage(raw)
  if (!image) return undefined
  const repository = artworkRepository, session = imageMediaSession()
  const signal = controller.signal
  function checkOwner() {
    if (repository !== artworkRepository || session !== imageMediaSession()) controller.abort()
  }
  const stopRuntime = onRuntimeChange(checkOwner)
  function check() {
    checkOwner()
    signal.throwIfAborted()
  }
  async function read(): Promise<string | Readonly<MediaSource>> {
    check()
    const { readCompanionImage } = await import('./companionChatTools')
    check()
    return readCompanionImage(image!, repository, expectedAuthority, signal, check)
  }
  return { read, release: () => { stopRuntime(); controller.abort() } }
}
