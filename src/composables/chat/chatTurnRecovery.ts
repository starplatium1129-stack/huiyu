import { chatApiAddressError, chatApiEndpoint, chatApiPreset, chatApiVendorFor } from '@/config/chatApi'
import { loadSavedApiKeyDrafts } from '@/utils/chatApiDrafts'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { isAbortError, streamErrorCode, streamErrorMessage } from '../../utils/stream.ts'
import type { ChatProvider } from './chatStorageState'
import type { CompanionChatSendOptions } from '@/types/companion'
import type { ChatConnectionSnapshot, ChatConversationOptions, ChatFallbackCandidate, ChatTurn, TurnFallbackState, TurnWatchdog } from './chatTurnTypes'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

interface PrimaryConnectionSnapshot {
  provider: ChatProvider
  baseUrl: string
  apiModel: string
  apiKey: string
  hostConfig: boolean
  hostBaseUrl: string
}

const NON_FALLBACK_CODES = new Set([
  'ABORTED',
  'DESKTOP_DRAINING',
  'LOCAL_ONLY',
  'TOOL_DESTINATION_CHANGED',
  'INVALID_REQUEST',
  'UPSTREAM_REQUEST_SIZE',
  'PRIVATE_UPSTREAM_FORBIDDEN',
])

function shouldFallbackOnError(error: unknown, aborted: boolean, watchdogIdleTimedOut: boolean, sawFirstEvent: boolean): boolean {
  if (aborted) return watchdogIdleTimedOut && !sawFirstEvent
  const code = streamErrorCode(error)
  if (code && NON_FALLBACK_CODES.has(code)) return false
  return true
}

function candidateKey(baseUrl: string, model: string): string {
  return `${chatApiEndpoint(baseUrl) || baseUrl.trim().toLowerCase()}|${model.trim().toLowerCase()}`
}

function formatApiLabel(baseUrl: string, model: string): string {
  const vendor = chatApiPreset(chatApiVendorFor(baseUrl, model)).label
  return model ? `${vendor} · ${model}` : vendor
}

/**
 * Build an ordered, deduplicated list of fallback API models that already have
 * a saved API key (plus the configured host API as final fallback when active).
 */
async function buildChatFallbackCandidates(
  primary: PrimaryConnectionSnapshot,
  host: { configured: boolean; baseUrl: string; model: string },
): Promise<ChatFallbackCandidate[]> {
  if (!isLocalStudioHost() || (primary.provider !== 'chatgpt' && primary.provider !== 'api')) return []
  const seen = new Set<string>()
  if (primary.provider === 'api') {
    const primaryUrl = primary.hostConfig ? primary.hostBaseUrl : primary.baseUrl
    const primaryModel = primary.hostConfig ? host.model : primary.apiModel
    if (primaryUrl && primaryModel) seen.add(candidateKey(primaryUrl, primaryModel))
  }
  const candidates: ChatFallbackCandidate[] = []
  const pushApi = (baseUrl: string, model: string, apiKey: string) => {
    const cleanUrl = baseUrl.trim()
    const cleanKey = apiKey.trim()
    if (!cleanUrl || !cleanKey || chatApiAddressError(cleanUrl)) return
    const preset = chatApiPreset(chatApiVendorFor(cleanUrl, model))
    const cleanModel = model.trim() || preset.models[0]?.value || ''
    if (!cleanModel) return
    const key = candidateKey(cleanUrl, cleanModel)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({
      kind: 'api',
      label: formatApiLabel(cleanUrl, cleanModel),
      baseUrl: cleanUrl,
      model: cleanModel,
      apiKey: cleanKey,
    })
  }

  if (primary.provider === 'chatgpt') {
    pushApi(primary.baseUrl, primary.apiModel, primary.apiKey)
  }

  const drafts = await loadSavedApiKeyDrafts()
  for (const draft of drafts) {
    pushApi(draft.baseUrl, draft.model, draft.apiKey)
  }

  if (host.configured && host.baseUrl.trim() && host.model.trim() && !(primary.provider === 'api' && primary.hostConfig)) {
    const key = candidateKey(host.baseUrl, host.model)
    if (!seen.has(key)) {
      seen.add(key)
      candidates.push({
        kind: 'host',
        label: tComposablesChatLazy('managedHostLabel', { label: formatApiLabel(host.baseUrl, host.model) }),
        baseUrl: host.baseUrl.trim(),
        model: host.model.trim(),
        apiKey: '',
      })
    }
  }

  return candidates
}

export async function resolveChatFallback(params: {
  attemptError: unknown
  userAborted: boolean
  attemptAborted: boolean
  watchdog: TurnWatchdog
  turn: ChatTurn
  usedToolsSize: number
  toolCallsLength: number
  spokenJapanese: boolean
  connection: ChatConnectionSnapshot
  fallbackState: TurnFallbackState
  options: ChatConversationOptions
  checkCurrent: () => void
}): Promise<ChatFallbackCandidate | null> {
  const {
    attemptError, userAborted, attemptAborted, watchdog, turn, usedToolsSize,
    toolCallsLength, spokenJapanese, connection, fallbackState, options, checkCurrent,
  } = params
  const canSwitch = !userAborted
    && !turn.assistant.content.length
    && !usedToolsSize
    && !toolCallsLength
    && !turn.assistant.drawingBatchId
    && !spokenJapanese
    && shouldFallbackOnError(attemptError, attemptAborted, watchdog.idleTimedOut, watchdog.sawFirstEvent)
  if (!canSwitch) return null

  if (fallbackState.activeConnection.provider === 'chatgpt' && !fallbackState.notifiedChatGptFailure) {
    const code = streamErrorCode(attemptError)
    if (['CHATGPT_USAGE_LIMIT', 'CHATGPT_REAUTH_REQUIRED', 'CHATGPT_PLAN_NOT_ENABLED', 'CHATGPT_SCOPE_DENIED', 'CHATGPT_SELECTION_CHANGED'].includes(code)) {
      fallbackState.notifiedChatGptFailure = true
      options.onChatGptStatusChanged?.()
    }
  }
  if (fallbackState.fallbackCandidates === null) {
    fallbackState.fallbackCandidates = await buildChatFallbackCandidates(connection, {
      configured: Boolean(options.hostApiConfigured?.value),
      baseUrl: options.hostApiBaseUrl?.value || '',
      model: options.hostApiModel?.value || '',
    })
    checkCurrent()
  }
  const nextCandidate = fallbackState.fallbackCandidates[fallbackState.fallbackIndex++]
  if (!nextCandidate) return null

  fallbackState.triedModels += 1
  fallbackState.activeFallbackLabel = nextCandidate.label
  fallbackState.activeConnection = {
    ...connection,
    provider: 'api',
    hostConfig: nextCandidate.kind === 'host',
    baseUrl: nextCandidate.baseUrl,
    hostBaseUrl: nextCandidate.kind === 'host' ? nextCandidate.baseUrl : connection.hostBaseUrl,
    apiModel: nextCandidate.model,
    apiKey: nextCandidate.apiKey,
  }
  return nextCandidate
}

export function handleChatTurnError(params: {
  error: unknown
  controller: AbortController
  attemptController: AbortController
  sendOptions: CompanionChatSendOptions
  turn: ChatTurn
  options: ChatConversationOptions
  watchdog: TurnWatchdog
  connection: ChatConnectionSnapshot
  fallbackState: TurnFallbackState
  canPresent: () => boolean
}) {
  const { error, controller, attemptController, sendOptions, turn, options, watchdog, connection, fallbackState, canPresent } = params
  const aborted = controller.signal.aborted || attemptController.signal.aborted || isAbortError(error)
  if (sendOptions.action === 'generate-from-image' && !aborted && !turn.assistant.content) {
    turn.assistant.content = tComposablesChatLazy('imageGenFailedPrefix', { detail: error instanceof Error ? error.message : tComposablesChatLazy('checkDrawAndInterrogate') })
  }
  // 中断时保留已收到的内容，避免读到一半的回复突然消失。
  turn.assistant.content = turn.assistant.content.trim()
  turn.assistant.stopped = Boolean(turn.assistant.content)
  if (!turn.assistant.content && !turn.assistant.drawingBatchId && !turn.regeneration) {
    const history = options.storage.messages(turn.characterId), index = history.indexOf(turn.assistant)
    if (index >= 0) history.splice(index, 1)
  }
  if (aborted) {
    options.voice.stop({ preserveMessageAudio: true, silent: true, cancelSpeculativeReason: 'client-cancel' })
    if (watchdog.idleTimedOut) {
      // 超时中断：与用户主动停止不同，按失败处理并给出可理解的提示。
      const multi = fallbackState.triedModels > 1
      if (canPresent()) options.onError(watchdog.sawFirstEvent
        ? (multi ? tComposablesChatLazy('triedModelsTimeoutNoResponse', { count: fallbackState.triedModels }) : tComposablesChatLazy('chatTimeoutNoResponse'))
        : (multi ? tComposablesChatLazy('triedModelsTimeoutWaitStart', { count: fallbackState.triedModels }) : tComposablesChatLazy('chatTimeoutWaitStart')))
    }
    return
  }
  options.voice.stop({ preserveMessageAudio: true, silent: true })
  const code = streamErrorCode(error)
  const sticky = ['CHATGPT_USAGE_LIMIT', 'CHATGPT_REAUTH_REQUIRED', 'CHATGPT_PLAN_NOT_ENABLED', 'CHATGPT_SCOPE_DENIED'].includes(code)
  if (connection.provider === 'chatgpt' && !fallbackState.notifiedChatGptFailure && (sticky || code === 'CHATGPT_SELECTION_CHANGED')) {
    options.onChatGptStatusChanged?.()
  }
  const detail = streamErrorMessage(
    error,
    fallbackState.activeConnection.provider === 'muse' ? tComposablesChatLazy('museUnavailable')
      : fallbackState.activeConnection.provider === 'strata' ? tComposablesChatLazy('strataUnavailable')
      : fallbackState.activeConnection.provider === 'chatgpt' ? tComposablesChatLazy('chatgptUnavailable')
        : fallbackState.activeConnection.provider === 'api'
          ? tComposablesChatLazy('apiChatUnavailable')
          : tComposablesChatLazy('ollamaChatUnavailable'),
  )
  const finalMessage = fallbackState.triedModels > 1 ? tComposablesChatLazy('triedModelsAllUnavailable', { count: fallbackState.triedModels, detail }) : detail
  if (canPresent()) options.onError(finalMessage, 'error', sticky && fallbackState.triedModels === 1 ? 0 : 7000, code)
}
