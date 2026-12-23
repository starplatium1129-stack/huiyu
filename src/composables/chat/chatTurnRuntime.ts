import { selectPromptHistory } from '@/utils/chatPromptHistory'
import { inferEmotion, createMoodTagStream } from '@/utils/stream'
import { supportsRoomTools } from '@/config/chatProviderIdentity'
import { hasChatUserProfile, type ChatUserProfile } from '@/storage/chatPreferences'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { resolveActiveRpPreset, resolveEffectiveSampling, type ChatRpState } from '@/utils/chatRpSettings'
import { artworkRepository } from '@/storage/artworkRepository'
import { assertWorkspaceMediaAuthority, workspaceMediaSource } from '@/platform/desktop/workspaceMediaSource'
import type { CompanionChatImage } from '@/types/companion'
import { captureCompanionImageSource } from './chatTurnConnection'
import type { ChatMessage, ChatProvider } from './chatStorageState'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

/** Regeneration reads the original question's media, never later assistant images. */
export function captureRegenerationImages(images: CompanionChatImage[], controller: AbortController) {
  const repository = artworkRepository
  const sources = images.map(image => captureCompanionImageSource(image, undefined, controller))
  const signal = controller.signal
  return {
    async read(): Promise<string[]> {
      const urls: string[] = []
      for (const source of sources) {
        signal.throwIfAborted()
        if (!source) throw new Error(tComposablesChatLazy('imageRecordIncomplete'))
        const image = await source.read()
        signal.throwIfAborted()
        if (typeof image === 'string') { urls.push(image); continue }
        assertWorkspaceMediaAuthority(image.authority)
        const blob = await repository.getImage(image.alias, signal)
        signal.throwIfAborted()
        assertWorkspaceMediaAuthority(image.authority)
        if (!blob || !blob.size) throw new Error(tComposablesChatLazy('originalImageUnreadable'))
        const loaded = workspaceMediaSource(blob)
        if (!loaded || loaded.sha256 !== image.sha256 || loaded.bytes !== image.bytes || loaded.mime !== image.mime) {
          throw new Error(tComposablesChatLazy('originalImageChangedDuringRead'))
        }
        urls.push(await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          const cleanup = () => signal.removeEventListener('abort', abort)
          // i18n-ignore: internal AbortError reason
    const abort = () => { cleanup(); reader.abort(); reject(new DOMException('已取消', 'AbortError')) }
          reader.onload = () => {
            cleanup()
            try { signal.throwIfAborted(); assertWorkspaceMediaAuthority(image.authority); resolve(String(reader.result || '')) }
            catch (error) { reject(error) }
          }
          reader.onerror = () => { cleanup(); reject(new Error(tComposablesChatLazy('readOriginalImageFailed'))) }
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) { abort(); return }
          reader.readAsDataURL(blob)
        }))
      }
      return urls
    },
    release() { sources.forEach(source => source?.release()) },
  }
}

/** Protocol mood tags own the whole turn once present; text hints are a fallback. */
export function createTurnEmotionTracker(
  characterId: string,
  append: (text: string) => void,
  onEmotion?: (emotion: string, explicit?: boolean) => void,
  initialText = '',
) {
  const emotionState = { value: 'neutral', moodTagged: false }
  let moodStream = createMoodTagStream()
  const hintPriority = ['shy', 'happy', 'sad', 'serious', 'gentle', 'neutral']
  let hintRank = hintPriority.length - 1
  let fallbackEmotion = 'neutral'
  function maybeStreamEmotion(replyText: string, committedLength: number) {
    if (!onEmotion || replyText.length < 4) return
    const tail = replyText.slice(Math.max(0, committedLength - 3))
    const hint = inferEmotion(tail)
    hintRank = Math.min(hintRank, hintPriority.indexOf(hint))
    if (hintRank === hintPriority.length - 1 && fallbackEmotion === 'neutral') fallbackEmotion = inferEmotion(tail, characterId)
    const emotion = hintRank < hintPriority.length - 1 ? hintPriority[hintRank]! : fallbackEmotion
    if (emotion !== emotionState.value) {
      emotionState.value = emotion
      onEmotion(emotion, false)
    }
  }
  return {
    applyTokenDelta(assistant: { content: string }, delta: string, publish = true) {
      const prevTailLen = Math.max(0, assistant.content.length - initialText.length)
      const committedLength = moodStream.committedLength
      const extracted = moodStream.push(delta)
      if (!publish && !assistant.content && !extracted.cleanText.trim()) return
      assistant.content = initialText + extracted.cleanText
      if (!publish) return
      if (extracted.emotion) {
        const wasTagged = emotionState.moodTagged
        emotionState.moodTagged = true
        if (!wasTagged || extracted.emotion !== emotionState.value) {
          emotionState.value = extracted.emotion
          onEmotion?.(extracted.emotion, true)
        }
      } else if (!emotionState.moodTagged) maybeStreamEmotion(extracted.cleanText, committedLength)
      append(extracted.cleanText.slice(prevTailLen))
    },
    reset() {
      if (emotionState.value !== 'neutral') onEmotion?.('neutral', false)
      emotionState.value = 'neutral'
      emotionState.moodTagged = false
      moodStream = createMoodTagStream()
      hintRank = hintPriority.length - 1
      fallbackEmotion = 'neutral'
    },
  }
}

interface TurnConnection {
  provider: ChatProvider
  currentModel: string
  chatgptModel: string
  chatgptClientId: string
  strataProfile?: string
  baseUrl: string
  apiModel: string
  apiKey: string
  hostConfig: boolean
  webSearch: boolean
  reasoning: 'off' | 'low' | 'medium' | 'high'
}

function isVisionMessage(message: Record<string, unknown>): boolean {
  return Array.isArray(message.content)
    && (message.content as Array<{ type?: string }>).some(part => part.type === 'image_url')
}

export function buildChatRequestBody(args: {
  characterId: string; sessionId: string; imageUrls: string[]; hostMode: boolean; useVision: boolean
  toolsEnabled: boolean; museDrawing: boolean; toolResultOrigin?: string; restricted: boolean; roundMessages: Array<Record<string, unknown>>
  japaneseVoice: boolean; speculativeVoice?: { voice: string; language: 'zh' | 'ja'; emotion: string; referenceEmotion: string; consistency: 'locked'; speed: number }
  continueMode?: boolean; rpState?: ChatRpState
  affection?: { score: number; level: number; title: string; description: string }
  sceneState?: { location: string; outfit: string; mood: string }
  extraPayload?: Record<string, unknown>
  messages: ChatMessage[]; connection: TurnConnection; userProfile: ChatUserProfile; memories: string[]
}): string {
  const { characterId, sessionId, imageUrls, hostMode, useVision, toolsEnabled, restricted,
    roundMessages, messages, connection, userProfile, memories, continueMode, rpState, affection, sceneState, extraPayload } = args
  const maxMessages = rpState?.contextBudget.maxMessages ?? 48
  const maxChars = rpState?.contextBudget.maxChars ?? 32_000
  const rawHistory = continueMode
    ? messages
    : messages.slice(0, useVision && imageUrls.length ? -2 : -1)
  const statusBarEnabled = Boolean(rpState?.statusBarEnabled)
  const boundedHistory = selectPromptHistory(rawHistory, { maxMessages, maxChars }, {
    text: extraPayload?.storySummary,
    summarizedThroughMid: extraPayload?.summarizedThroughMid,
  }, {
    statusBarEnabled,
    regexRules: rpState?.regexRules,
  })

  const activePreset = rpState ? resolveActiveRpPreset(rpState) : undefined
  const sampling = rpState ? resolveEffectiveSampling(rpState) : undefined
  if (sampling && (connection.provider !== 'api' || (!hostMode && connection.apiModel !== 'huiyu-local'))) {
    delete sampling.dryMultiplier
  }
  const authorNote = rpState?.authorNotes[characterId]
  const activeNote = authorNote?.enabled && authorNote.text.trim()
    ? { text: authorNote.text.trim(), depth: authorNote.depth }
    : undefined
  const hasRpPreset = Boolean(activePreset && (activePreset.systemPrefix || activePreset.postHistory || activePreset.disableBubbleSplit || statusBarEnabled))
  const hasSceneState = Boolean(sceneState && (sceneState.location || sceneState.outfit || sceneState.mood))

  const resolvedProfile = extraPayload?.userProfile && typeof extraPayload.userProfile === 'object'
    ? extraPayload.userProfile as ChatUserProfile
    : userProfile

  return JSON.stringify({
    character: characterId, sessionId, provider: connection.provider,
    chatgptClientId: connection.provider === 'chatgpt' ? connection.chatgptClientId || undefined : undefined,
    strataProfile: connection.provider === 'strata' ? connection.strataProfile || undefined : undefined,
    model: connection.provider === 'muse' || connection.provider === 'strata' ? undefined : connection.provider === 'chatgpt' ? connection.chatgptModel : hostMode ? '' : connection.currentModel,
    api: !hostMode && connection.provider === 'api'
      ? { baseUrl: connection.baseUrl, model: connection.apiModel, apiKey: connection.apiKey } : undefined,
    hostConfig: hostMode || undefined,
    webSearch: !restricted && supportsRoomTools(connection.provider) && connection.webSearch && isLocalStudioHost(),
    companionTools: toolsEnabled || undefined,
    museDrawing: args.museDrawing || undefined,
    japaneseVoice: args.japaneseVoice || undefined,
    speculativeVoice: args.speculativeVoice || undefined,
    toolResultOrigin: args.toolResultOrigin,
    reasoning: connection.reasoning,
    contextBudget: rpState ? { maxMessages, maxChars } : undefined,
    sampling: sampling && Object.keys(sampling).length ? sampling : undefined,
    rpPreset: hasRpPreset
      ? {
          systemPrefix: activePreset?.systemPrefix || '',
          postHistory: activePreset?.postHistory || '',
          disableBubbleSplit: Boolean(activePreset?.disableBubbleSplit),
          statusBarEnabled,
        }
      : undefined,
    authorNote: activeNote,
    affection: rpState?.affectionPromptEnabled !== false ? affection : undefined,
    sceneState: hasSceneState ? sceneState : undefined,
    lorebooks: extraPayload?.lorebooks,
    storySummary: typeof extraPayload?.storySummary === 'string' && extraPayload.storySummary ? extraPayload.storySummary : undefined,
    continueMode: continueMode || undefined,
    userProfile: hasChatUserProfile(resolvedProfile) ? resolvedProfile : undefined,
    memories,
    messages: [...boundedHistory, ...(useVision ? roundMessages : roundMessages.filter(message => !isVisionMessage(message)))],
  })
}
