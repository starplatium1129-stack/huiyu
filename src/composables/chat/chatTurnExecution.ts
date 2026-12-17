import { runtimeFetch } from '../../platform/runtimeUrl.ts'
import { parseNdjsonResponse } from '../../utils/stream.ts'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import type { createChatTurnConnection } from './chatTurnConnection'
import type { ChatConnectionSnapshot, ChatConversationOptions, ChatTurn, PendingToolCall, TurnEmotionTracker, TurnSpeechState, TurnWatchdog } from './chatTurnTypes'

// One lazy entry per admitted turn; no tool execution or fallback discovery on room startup.
export { resolveChatFallback, handleChatTurnError } from './chatTurnRecovery'
export { MAX_TOOL_ROUNDS, submitMuseDrawing, executeChatToolRound } from './chatTurnTools'
export type { ChatStorage, TurnMessages, ChatConnectionSnapshot, ChatConversationOptions, ChatTurn, PendingToolCall, TurnSpeechState, TurnFallbackState } from './chatTurnTypes'

export async function streamChatAttempt(params: {
  turn: ChatTurn
  imageUrls: string[]
  hostMode: boolean
  useVision: boolean
  toolsEnabled: boolean
  museDrawing: boolean
  japaneseVoice: boolean
  toolResultOrigin?: string
  roundMessages: Array<Record<string, unknown>>
  activeConnection: ChatConnectionSnapshot
  activeFallbackLabel: string
  memories: string[]
  options: ChatConversationOptions
  attemptSignal: AbortSignal
  watchdog: TurnWatchdog
  tracker: TurnEmotionTracker
  speechState: TurnSpeechState
  toolCalls: PendingToolCall[]
  roundTextStart: number
  buildChatRequestBody: typeof import('./chatTurnRuntime')['buildChatRequestBody']
  applyModelWriteback: ReturnType<typeof createChatTurnConnection>['applyModelWriteback']
  checkCurrent: () => void
  canPresent: () => boolean
  canKeepPartial: () => boolean
  onStreaming: () => void
}) {
  const {
    turn, imageUrls, hostMode, useVision, toolsEnabled, museDrawing, japaneseVoice,
    toolResultOrigin, roundMessages, activeConnection, activeFallbackLabel, memories,
    options, attemptSignal, watchdog, tracker, speechState, toolCalls, roundTextStart,
    buildChatRequestBody, applyModelWriteback, checkCurrent, canPresent, canKeepPartial, onStreaming,
  } = params
  // DeepSeek V4：思考轮带 tool_calls 时必须回传 reasoning_content
  let roundReasoning = ''
  let drawing: Record<string, unknown> | undefined
  let speechFirst = false
  // Undefined before the first script; an explicit empty block requests fallback even for a short reply.
  let textHasSpeech: boolean | undefined
  let streamedSpeech = false
  let legacySpeech = ''

  const affectionInfo = options.affection && options.rpState?.value.affectionPromptEnabled !== false
    ? (() => {
        const score = Math.round(options.affection.getScore(turn.characterId))
        const level = options.affection.getLevelInfo(turn.characterId)
        return { score, level: level.level, title: level.title, description: level.description }
      })()
    : undefined
  const sceneInfo = options.sceneState?.getSceneState(turn.characterId, turn.branch)
  const extraPayload = options.getExtraPayload ? await options.getExtraPayload(turn.characterId, turn.branch) : undefined

  checkCurrent()
  attemptSignal.throwIfAborted()
  onStreaming()
  const response = await runtimeFetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: buildChatRequestBody({
      characterId: turn.characterId,
      sessionId: turn.sessionId,
      imageUrls,
      hostMode,
      useVision,
      toolsEnabled,
      museDrawing,
      japaneseVoice,
      speculativeVoice: isLocalStudioHost() && activeConnection.provider !== 'muse'
        ? options.voice.speculativeVoiceHint(turn.character.voice)
        : undefined,
      continueMode: turn.continueMode,
      rpState: options.rpState?.value,
      affection: affectionInfo,
      sceneState: sceneInfo,
      extraPayload,
      toolResultOrigin,
      roundMessages,
      messages: turn.messages,
      connection: activeConnection,
      restricted: turn.restricted,
      userProfile: options.userProfile.value,
      memories,
    }),
    signal: attemptSignal,
  })

  const page = typeof document === 'undefined' ? undefined : document
  let pendingTokens = ''
  let pendingFrame = 0
  let pendingTimer: ReturnType<typeof setTimeout> | undefined
  const cancelPendingSchedule = () => {
    if (pendingFrame && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingFrame)
      pendingFrame = 0
    }
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer)
      pendingTimer = undefined
    }
  }
  const flushPendingTokens = () => {
    cancelPendingSchedule()
    if (!pendingTokens) return
    const delta = pendingTokens
    pendingTokens = ''
    if (canPresent()) options.onThinking?.(null)
    const prevLen = turn.assistant.content.length
    tracker.applyTokenDelta(turn.assistant, delta)
    if (textHasSpeech) {
      const scanStart = Math.max(0, prevLen - 1)
      const boundary = turn.assistant.content.slice(scanStart).indexOf('\n\n')
      if (boundary >= 0) {
        speechState.spokenThrough = scanStart + boundary + 2
        textHasSpeech = undefined
      } else {
        speechState.spokenThrough = turn.assistant.content.length
      }
    }
    if (canPresent() && !page?.hidden && options.nearBottom()) options.scrollBottom()
  }
  const flushScheduledTokens = () => {
    if (!attemptSignal.aborted && canKeepPartial()) flushPendingTokens()
  }
  // Hidden tabs can stop painting while the stream and voice are still active.
  const scheduleTokenFlush = () => {
    if (pendingFrame || pendingTimer !== undefined) return
    if (typeof requestAnimationFrame === 'function' && !page?.hidden) {
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = 0
        flushScheduledTokens()
      })
    } else {
      pendingTimer = setTimeout(() => {
        pendingTimer = undefined
        flushScheduledTokens()
      }, 16)
    }
  }

  const onVisibility = () => {
    if (!pendingTokens) return
    cancelPendingSchedule()
    scheduleTokenFlush()
  }
  page?.addEventListener('visibilitychange', onVisibility)
  try {
    await parseNdjsonResponse(response, event => {
      checkCurrent()
      watchdog.touch()
      if (event.type === 'meta') {
        if (event.model && !activeFallbackLabel) applyModelWriteback(event.model, hostMode, useVision, activeConnection, canPresent)
        if (event.matchedLore?.length) turn.assistant.matchedLore = [...event.matchedLore]
      }
      if (event.type === 'tool-call') {
        watchdog.markUpstreamActivity()
        flushPendingTokens()
        if (event.id && event.name) {
          if (!toolCalls.length && streamedSpeech) options.voice.stop({ preserveMessageAudio: true, cancelSpeculativeReason: 'tool-call' })
          toolCalls.push({ id: event.id, name: event.name, arguments: String(event.arguments || '{}'), thoughtSignature: event.thoughtSignature })
        }
        return
      }
      if (event.type === 'drawing' && museDrawing) {
        watchdog.markUpstreamActivity()
        flushPendingTokens()
        drawing = event.drawing
        return
      }
      if (event.type === 'reasoning') {
        watchdog.markUpstreamActivity()
        flushPendingTokens()
        roundReasoning += event.content || ''
        if (canPresent()) options.onThinking?.(event.content || '')
        return
      }
      if (event.type === 'japanese-speech-mode' && japaneseVoice) {
        speechState.separateSpeech = true
        speechFirst = event.speechFirst === true
        return
      }
      if (event.type === 'japanese-speech-chunk' && speechState.separateSpeech) {
        watchdog.markUpstreamActivity()
        flushPendingTokens()
        if (toolCalls.length) return
        const script = event.content?.trim()
        if (!script) {
          if (speechFirst) textHasSpeech = false
          return
        }
        if (!speechFirst && !turn.assistant.content.slice(roundTextStart).trim()) return
        if (speechFirst && textHasSpeech === undefined) {
          const uncovered = turn.assistant.content.slice(speechState.spokenThrough).trim()
          if (uncovered) options.voice.append(uncovered)
        }
        textHasSpeech = true
        speechState.spokenJapanese = true
        options.voice.appendJapanese(script)
        streamedSpeech = true
        speechState.spokenThrough = turn.assistant.content.length
        return
      }
      if (event.type === 'japanese-speech' && speechState.separateSpeech) {
        watchdog.markUpstreamActivity()
        flushPendingTokens()
        legacySpeech = event.content || ''
        return
      }
      if (event.type !== 'token') return
      watchdog.markUpstreamActivity()
      if (!pendingTokens && canPresent()) options.onThinking?.(null)
      const chunk = event.content || ''
      if (!chunk) return
      pendingTokens += chunk
      scheduleTokenFlush()
    })
    checkCurrent()
    attemptSignal.throwIfAborted()
    flushPendingTokens()
  } catch (error) {
    // A transport failure may beat the next paint. Keep admitted text for
    // this history owner, but do not enqueue more audio or announce a mood.
    if (pendingTokens && canKeepPartial()) tracker.applyTokenDelta(turn.assistant, pendingTokens, false)
    throw error
  } finally {
    page?.removeEventListener('visibilitychange', onVisibility)
    cancelPendingSchedule()
  }

  return { roundReasoning, drawing, streamedSpeech, legacySpeech }
}
