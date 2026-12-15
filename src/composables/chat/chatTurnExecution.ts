import type { ComputedRef, Ref } from 'vue'
import type { useChatStorage } from './useChatStorage'
import type { useVoice } from '../useVoice'
import type { ChatUserProfile } from '@/storage/chatPreferences'
import { runtimeFetch } from '../../platform/runtimeUrl.ts'
import type { CompanionToolResult as ToolCallResult } from './executeCompanionTool'
import type { CharacterConfig } from '../../config/characters.ts'
import { chatApiAddressError, chatApiEndpoint, chatApiPreset, chatApiVendorFor } from '@/config/chatApi'
import { loadSavedApiKeyDrafts } from '@/utils/chatApiDrafts'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import {
  isAbortError,
  parseNdjsonResponse,
  streamErrorCode,
  streamErrorMessage,
} from '../../utils/stream.ts'
import type { ChatMessage, ChatProvider, ChatToolTraceEntry } from './chatStorageState'
import { describeCompanionToolCall, isReadOnlyCompanionTool, summarizeCompanionToolResult } from './chatToolPresentation'
import { parseCompanionChatImages } from '@/utils/chatStorageSchema'
import type { CompanionChatSendOptions } from '@/types/companion'
import type { CompanionToolContext } from './companionChatTools'
import { abortableTask } from '@/utils/abortableTask'
import type { ChatRpState } from '@/utils/chatRpSettings'
import type { ChatConnectionOptions, createChatTurnConnection, startTurnWatchdog } from './chatTurnConnection'

interface ChatFallbackCandidate {
  kind: 'api' | 'host'
  label: string
  baseUrl: string
  model: string
  apiKey: string
}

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
        label: `${formatApiLabel(host.baseUrl, host.model)}（托管）`,
        baseUrl: host.baseUrl.trim(),
        model: host.model.trim(),
        apiKey: '',
      })
    }
  }

  return candidates
}

export type ChatStorage = ReturnType<typeof useChatStorage>
type VoiceController = ReturnType<typeof useVoice>
export type TurnMessages = ReturnType<ChatStorage['messages']>
export type ChatConnectionSnapshot = ReturnType<ReturnType<typeof createChatTurnConnection>['captureConnection']>
type TurnWatchdog = ReturnType<typeof startTurnWatchdog>
type TurnEmotionTracker = ReturnType<typeof import('./chatTurnRuntime')['createTurnEmotionTracker']>

export interface ChatConversationOptions extends ChatConnectionOptions {
  storage: ChatStorage
  voice: VoiceController
  activeChar: Ref<string>
  currentCharacter: ComputedRef<CharacterConfig>
  busy: Ref<boolean>
  chatReady: ComputedRef<boolean>
  userProfile: Ref<ChatUserProfile>
  rpState?: Ref<ChatRpState>
  selectedGreeting?: () => string
  affection?: {
    getScore: (character: string) => number
    getLevelInfo: (character: string) => { level: number; title: string; description: string }
    addScore: (character: string, delta: number) => number
  }
  sceneState?: {
    getSceneState: (character: string, branchId?: string) => { location: string; outfit: string; mood: string }
    updateSceneState: (character: string, patch: { location?: string; outfit?: string; mood?: string }, branchId?: string) => void
    clearSceneState?: (character: string, branchId?: string) => void
    extractStatusUpdate?: (replyText: string, currentScore?: number) => {
      affectionDelta?: number
      mood?: string
      location?: string
      outfit?: string
    } | null
  }
  recallMemories: (character: string, query: string) => string[]
  setBusy: (value: boolean) => void
  /** 流式回复文本驱动情绪（无配音时替代 TTS 情绪通道）；情绪变化才回调 */
  onStreamEmotion?: (emotion: string) => void
  /** 工具执行活动指示（null 表示本轮工具全部结束） */
  onToolActivity?: (activity: string | null) => void
  /** 思考过程进行中（收到 reasoning 增量）；第一个正文 token 到达时以 null 结束 */
  onThinking?: (thinking: string | null) => void
  onChatGptStatusChanged?: () => void
  getExtraPayload?: (characterId: string, branchId: string) => Promise<Record<string, unknown>> | Record<string, unknown>
  onTurnCompleted?: (characterId: string, branchId: string) => void
  nearBottom: () => boolean
  scrollBottom: () => void
}

export interface ChatTurn {
  characterId: string
  branch: string
  sessionId: string
  character: CharacterConfig
  user: ChatMessage
  assistant: ChatMessage
  messages: TurnMessages
  restricted: boolean
  regeneration?: { replyId: string; previousMid: string; continuePrefix?: string }
  continueMode?: boolean
  continuePrefix?: string
  text: string
}

export interface PendingToolCall {
  id: string
  name: string
  arguments: string
  thoughtSignature?: string
}

export interface TurnSpeechState {
  separateSpeech: boolean
  spokenThrough: number
  spokenJapanese: boolean
}

export interface TurnFallbackState {
  activeConnection: ChatConnectionSnapshot
  activeFallbackLabel: string
  fallbackCandidates: ChatFallbackCandidate[] | null
  fallbackIndex: number
  triedModels: number
  notifiedChatGptFailure: boolean
}

interface VoiceTurnMeta {
  mid: string
  voice: string
  character: string
  directJapanese: boolean
}

export const MAX_TOOL_ROUNDS = 4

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

export async function submitMuseDrawing(params: {
  drawing: Record<string, unknown>
  connection: ChatConnectionSnapshot
  connectionMatches: ReturnType<typeof createChatTurnConnection>['connectionMatches']
  options: ChatConversationOptions
  toolContext: CompanionToolContext
  report: (message: string) => void
  checkCurrent: () => void
  canPresent: () => boolean
}) {
  const { drawing, connection, connectionMatches, options, toolContext, report, checkCurrent, canPresent } = params
  try {
    const { generateCompanionDrawingBatch } = await import('./companionDrawingBatch')
    checkCurrent()
    if (!connectionMatches(connection) || !options.companionTools.value) throw new Error('房间工具或连接已改变')
    report('正在提交出图…')
    const batch = await generateCompanionDrawingBatch({ ...drawing, action: 'generate' }, toolContext, { background: true })
    checkCurrent()
    if (batch.output && canPresent()) options.onError(batch.output, 'info')
  } catch (error) {
    checkCurrent()
    if (canPresent()) options.onError(`出图提交未确认：${error instanceof Error ? error.message : '请稍后重试。'}`)
  }
}

export async function executeChatToolRound(params: {
  toolCalls: PendingToolCall[]
  roundReasoning: string
  searchEnabled: boolean
  toolsEnabled: boolean
  roundMessages: Array<Record<string, unknown>>
  controller: AbortController
  turn: ChatTurn
  options: ChatConversationOptions
  toolContext: CompanionToolContext
  usedTools: Set<string>
  drawingResults: Map<string, ToolCallResult>
  streamedSpeech: boolean
  speechState: TurnSpeechState
  voiceTurn: VoiceTurnMeta
  report: (message: string) => void
  checkCurrent: () => void
  canPresent: () => boolean
}): Promise<boolean> {
  const {
    toolCalls, roundReasoning, searchEnabled, toolsEnabled, roundMessages,
    controller, turn, options, toolContext, usedTools, drawingResults,
    streamedSpeech, speechState, voiceTurn, report, checkCurrent, canPresent,
  } = params
  if (toolCalls.some(call => call.name === 'search_web' ? !searchEnabled : !toolsEnabled)) {
    throw new Error('请求的工具当前未启用，已停止执行。')
  }
  roundMessages.push({
    role: 'assistant',
    content: '',
    ...(roundReasoning ? { reasoning_content: roundReasoning.slice(0, 20000) } : {}),
    tool_calls: toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
      ...(call.thoughtSignature ? { extra_content: { google: { thought_signature: call.thoughtSignature } } } : {}),
    })),
  })
  const { executeSerializedCompanionChatTool, appendCompanionImages, retainCompanionImageMessage } = await abortableTask(
    () => import('./companionChatTools'),
    controller.signal,
  )
  const traceEntries: ChatToolTraceEntry[] = toolCalls.map(call => {
    const described = describeCompanionToolCall(call.name, call.arguments)
    return {
      id: call.id,
      name: call.name,
      label: described.label,
      ...(described.detail ? { detail: described.detail } : {}),
      status: 'running',
    }
  })
  const pushTrace = () => {
    const existing = turn.assistant.toolTrace || []
    const byId = new Map(existing.map(item => [item.id, item]))
    for (const entry of traceEntries) byId.set(entry.id, { ...entry })
    turn.assistant.toolTrace = [...byId.values()].slice(-16)
  }
  pushTrace()

  const runCall = async (call: PendingToolCall, entry: ChatToolTraceEntry): Promise<ToolCallResult> => {
    const started = performance.now()
    let result: ToolCallResult
    try {
      result = await executeSerializedCompanionChatTool(call, toolContext, drawingResults)
    } catch (error) {
      if (controller.signal.aborted) throw error
      result = { ok: false, output: error instanceof Error ? error.message : String(error) }
    }
    entry.status = result.ok ? 'ok' : 'error'
    entry.durationMs = Math.max(0, Math.round(performance.now() - started))
    entry.summary = summarizeCompanionToolResult(call.name, result)
    pushTrace()
    return result
  }

  for (const call of toolCalls) {
    if (call.name !== 'search_web' && !options.companionTools.value) throw new Error('房间工具已关闭，已停止后续调用。')
  }

  const parallelReadOnly = toolCalls.length > 1 && toolCalls.every(call => isReadOnlyCompanionTool(call.name))
  let results: ToolCallResult[]
  if (parallelReadOnly) {
    report(`正在并行执行 ${toolCalls.length} 项查询…`)
    results = await Promise.all(toolCalls.map((call, idx) => runCall(call, traceEntries[idx]!)))
  } else {
    results = []
    for (let idx = 0; idx < toolCalls.length; idx++) {
      checkCurrent()
      const call = toolCalls[idx]!
      const entry = traceEntries[idx]!
      if (call.name !== 'search_web' && !options.companionTools.value) throw new Error('房间工具已关闭，已停止后续调用。')
      report(`正在${entry.label}${entry.detail ? `（${entry.detail}）` : ''}…`)
      results.push(await runCall(call, entry))
    }
  }

  let nextVisionRound = false
  for (let idx = 0; idx < toolCalls.length; idx++) {
    checkCurrent()
    const call = toolCalls[idx]!
    const result = results[idx]!
    if (call.name !== 'search_web') usedTools.add(call.name)
    const images = parseCompanionChatImages(result.images ?? (result.image ? [result.image] : []))
    if (images.length && appendCompanionImages(turn, images) && !turn.assistant.content.trim() && !turn.assistant.drawingBatchId) {
      turn.assistant.content = result.output
    }
    if (images.length || result.drawingBatchId) {
      await retainCompanionImageMessage(options.storage.saveMessages(turn.characterId), {
        characterId: turn.characterId, branch: turn.branch, checkCurrent, images,
        taskId: result.image?.taskId, batchId: result.drawingBatchId,
      })
      checkCurrent()
    }
    roundMessages.push({ role: 'tool', tool_call_id: call.id, content: call.name === 'search_web' ? result.output : result.output.slice(0, 60000) })
    // 图片结果继续使用本次选定的 API 进行视觉理解。
    if (['read_image', 'capture_screen'].includes(call.name) && result.ok && result.imageDataUrl) {
      roundMessages.push({
        role: 'user',
        content: [
          { type: 'text', text: `（这是 ${call.name} 返回的图片，请结合它回答）` },
          { type: 'image_url', image_url: { url: result.imageDataUrl } },
        ],
      })
      nextVisionRound = true
    }
  }
  if (canPresent()) options.onToolActivity?.(null)
  if (options.nearBottom()) options.scrollBottom()
  // Advance past intermediate tool-round text so later rounds never fall back
  // and speak prelude Chinese before final Japanese dialogue.
  speechState.spokenThrough = turn.assistant.content.length
  if (streamedSpeech) {
    speechState.spokenJapanese = false
    options.voice.startTurn(voiceTurn)
  }
  return nextVisionRound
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
    turn.assistant.content = `这次未能生成图片：${error instanceof Error ? error.message : '请检查绘图和反推服务后重试。'}`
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
      const prefix = fallbackState.triedModels > 1 ? `已尝试 ${fallbackState.triedModels} 个可用模型，均响应超时：` : ''
      if (canPresent()) options.onError(watchdog.sawFirstEvent
        ? `${prefix}对话长时间无响应，已中断，请重试。`
        : `${prefix}对话等待超时（长时间未开始），请重试。`)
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
    fallbackState.activeConnection.provider === 'muse' ? 'Muse 暂时无法回复，请在聊天设置中检查收信状态。'
      : fallbackState.activeConnection.provider === 'strata' ? '本地千问暂不可用，请在聊天设置中重新启动。'
      : fallbackState.activeConnection.provider === 'chatgpt' ? 'ChatGPT 订阅对话暂不可用，请检查账号状态与用量限额。'
        : fallbackState.activeConnection.provider === 'api'
          ? 'API 对话暂不可用，请检查地址、模型名和密钥。'
          : '聊天暂不可用，请检查 Ollama。',
  )
  const finalMessage = fallbackState.triedModels > 1 ? `已尝试 ${fallbackState.triedModels} 个可用模型，均暂不可用：${detail}` : detail
  if (canPresent()) options.onError(finalMessage, 'error', sticky && fallbackState.triedModels === 1 ? 0 : 7000, code)
}
