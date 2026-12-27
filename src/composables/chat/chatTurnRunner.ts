import { computed, ref, type Ref } from 'vue'
import { chatApiPreset, supportsRoomTools } from '@/config/chatApi'
import { isAbortError } from '../../utils/stream.ts'
import { isLocalStudioHost } from '../../platform/desktop/hostApi.ts'
import type { CompanionChatSendOptions } from '@/types/companion'
import type { CompanionToolContext } from './companionChatTools'
import { abortableTask } from '@/utils/abortableTask'
import { loadCompanionToolPermissions, companionToolAllowed, type CompanionToolResult as ToolCallResult } from './executeCompanionTool'
import { hasRuntimeTaskSession } from '@/platform/desktop/runtime'
import { sameChatTurnOwner, type ChatTurnEvent, type ChatTurnOwner, type ChatTurnTicket } from './chatTurnState'
import { captureCompanionImageSource, createChatTurnConnection, startTurnWatchdog } from './chatTurnConnection'
import type { ChatConnectionSnapshot, ChatConversationOptions, ChatTurn, PendingToolCall, TurnFallbackState, TurnSpeechState } from './chatTurnTypes'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

export interface ChatTurnRequest { ticket: ChatTurnTicket; controller: AbortController }

/** The conversation remains the sole owner of admission, cancellation and release. */
interface ConversationAccess {
  readonly disposed: boolean
  readonly streamingMid: Ref<string>
  readonly replyAnnouncement: Ref<string>
  ownerFor(character: string): ChatTurnOwner
  owns(ticket: ChatTurnTicket): boolean
  canAdvance(ticket: ChatTurnTicket): boolean
  dispatch(event: ChatTurnEvent, afterCommit?: () => void): void
  releaseTurn(ticket: ChatTurnTicket, failed: boolean): void
}

export function createChatTurnRunner(options: ChatConversationOptions, access: ConversationAccess) {
  const { streamingMid, replyAnnouncement, dispatch, ownerFor, releaseTurn } = access
  // Edits and forks keep the message ID. Match the completed text too, so
  // returning to the unedited branch can still use its original recording.
  const replayMessages = computed(() => new Map(
    options.storage.messages(options.activeChar.value).map(message => [message.mid, message] as const),
  ))
  function trackVoiceMessage(character: string, mid: string) {
    const original = ref<string>()
    return {
      seal(content: string) { original.value = content },
      matches(prefix?: string) {
        if (options.activeChar.value !== character) return false
        if (prefix !== undefined) return original.value === prefix
        if (original.value === undefined) return true
        const message = replayMessages.value.get(mid)
        return message?.role === 'assistant' && message.content === original.value
      },
    }
  }

  const { captureConnection, connectionMatches, applyModelWriteback } = createChatTurnConnection(options)

  return async function runTurn(request: ChatTurnRequest, turn: ChatTurn, imageUrl?: string, sendOptions: CompanionChatSendOptions = {}) {
    options.onError('')
    const connection = captureConnection(), text = turn.text, turnMid = turn.assistant.mid
    const screen = sendOptions.screen
    const fallbackState: TurnFallbackState = {
      // A one-shot screen request cannot grant tool access or web search.
      activeConnection: screen ? { ...connection, tools: false, webSearch: false } : connection,
      activeFallbackLabel: '',
      fallbackCandidates: null,
      fallbackIndex: 0,
      triedModels: 1,
      notifiedChatGptFailure: false,
    }
    const { controller, ticket } = request
    let attemptController = new AbortController()
    const forwardAbort = () => attemptController.abort(controller.signal.reason)
    controller.signal.addEventListener('abort', forwardAbort, { once: true })
    if (controller.signal.aborted) forwardAbort()
    let watchdog = startTurnWatchdog(attemptController)
    const japaneseVoice = sendOptions.action !== 'generate-from-image' && isLocalStudioHost()
      && connection.provider !== 'muse' && options.voice.wantsJapanese(turn.character.voice)
    const speechState: TurnSpeechState = { separateSpeech: false, spokenThrough: turn.continuePrefix?.length || 0, spokenJapanese: false }
    let resetEmotion = () => {}
    const recording = trackVoiceMessage(turn.characterId, turnMid)
    const voiceTurn = {
      mid: turnMid,
      message: {
        matches: recording.matches,
        previous: turn.regeneration && turn.continuePrefix
          ? { mid: turn.regeneration.previousMid, content: turn.continuePrefix }
          : undefined,
      },
      voice: turn.character.voice,
      character: turn.characterId,
      directJapanese: japaneseVoice,
    }
    const ownsRequest = () => access.owns(ticket)
    const sameHistorySource = () => sameChatTurnOwner(ticket.owner, ownerFor(turn.characterId))
    const ownsHistory = () => sameHistorySource() && options.storage.messages(turn.characterId).includes(turn.assistant)
      && turn.assistant.mid === turnMid
    const canKeepPartial = () => !access.disposed && ownsRequest() && ownsHistory()
    const canPresent = () => !access.disposed && ownsRequest() && sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value))
    const checkCurrent = () => {
      if (!access.canAdvance(ticket) || !ownsHistory() || options.activeChar.value !== turn.characterId) {
        dispatch({ type: 'cancel', ticket }, () => controller.abort())
        if (!controller.signal.aborted) throw new DOMException('Chat turn superseded', 'AbortError')
      }
      controller.signal.throwIfAborted()
      if (screen && !screen.current()) throw new Error(tComposablesChatLazy('characterOrVisionChanged'))
    }
    const enter = (type: 'stream' | 'tool') => { checkCurrent(); dispatch({ type, ticket }) }
    const report = (message: string) => { watchdog.touch(); if (canPresent()) options.onToolActivity?.(message) }
    let sourceImage: ReturnType<typeof captureCompanionImageSource>
    let originalImages: ReturnType<typeof import('./chatTurnRuntime')['captureRegenerationImages']> | undefined
    let imageUrls = imageUrl ? [imageUrl] : []
    const toolContext: CompanionToolContext = {
      character: turn.characterId, branch: turn.branch, signal: controller.signal, report, imageUrl,
      async onDrawingBatch(id) {
        const { retainCompanionImageMessage } = await import('./companionChatTools')
        checkCurrent()
        if (!turn.messages.some(message => message.drawingBatchId === id)) {
          turn.assistant.drawingBatchId = id
        }
        await retainCompanionImageMessage(options.storage.saveMessages(turn.characterId), {
          characterId: turn.characterId, branch: turn.branch, checkCurrent, batchId: id, keepBatchDraft: true,
        })
        checkCurrent()
        if (options.nearBottom()) options.scrollBottom()
      },
    }
    let toolOrigin: string | undefined
    const syncToolOrigin = (target: ChatConnectionSnapshot) => {
      toolOrigin = undefined
      toolContext.screenDestination = undefined
      if (target.provider === 'chatgpt') {
        toolOrigin = toolContext.screenDestination = 'https://api.openai.com'
      } else if (target.provider === 'strata') {
        toolOrigin = new URL(chatApiPreset('strata').baseUrl).origin
      } else {
        try { toolOrigin = toolContext.screenDestination = new URL(target.hostConfig ? target.hostBaseUrl : target.baseUrl).origin } catch { /* Unknown recipients cannot receive screenshots. */ }
      }
    }
    syncToolOrigin(fallbackState.activeConnection)
    const usedTools = new Set<string>()
    const drawingResults = new Map<string, ToolCallResult>()
    let turnCompleted = false, failed = false
    let execution: typeof import('./chatTurnExecution') | undefined

    try {
      checkCurrent()
      options.voice.startTurn(voiceTurn)
      sourceImage = turn.restricted || screen ? undefined : captureCompanionImageSource(
        sendOptions.image || turn.messages.findLast(message => message.images?.length)?.images?.[0],
        sendOptions.imageAuthority, controller)
      toolContext.readImage = sourceImage?.read
      checkCurrent()
      const recentContext = turn.messages
        .slice(Math.max(0, turn.messages.length - 4), Math.max(0, turn.messages.length - 1))
        .map(m => typeof m.content === 'string' ? m.content.trim().slice(0, 160) : '')
        .filter(Boolean)
        .join('\n')
      const recallQuery = recentContext ? `${text}\n${recentContext}` : text
      const memories = options.recallMemories(turn.characterId, recallQuery)
      if (memories.length) turn.assistant.recalledMemories = [...memories]
      else delete turn.assistant.recalledMemories
      const [runtime, executor] = await abortableTask(
        () => Promise.all([import('./chatTurnRuntime'), import('./chatTurnExecution')]), controller.signal,
      )
      checkCurrent()
      execution = executor
      const { buildChatRequestBody, createTurnEmotionTracker, captureRegenerationImages } = runtime
      const { MAX_TOOL_ROUNDS, executeChatToolRound, resolveChatFallback, streamChatAttempt, submitMuseDrawing } = executor
      const tracker = createTurnEmotionTracker(turn.characterId, delta => {
        if (!speechState.separateSpeech) options.voice.append(delta)
      },
        (emotion, explicit) => {
          options.voice.setTurnEmotion(emotion, Boolean(explicit))
          if (canPresent()) options.onStreamEmotion?.(emotion)
        },
        turn.continuePrefix || '')
      resetEmotion = tracker.reset
      if (turn.restricted) {
        originalImages = captureRegenerationImages(turn.user.images || [], controller)
      }
      if (originalImages) {
        if (/\[图片\]\s*$/.test(turn.user.content) && !turn.user.images?.length) {
          throw new Error(tComposablesChatLazy('originalMessageNoImage'))
        }
        imageUrls = await originalImages.read()
        checkCurrent()
      }
      if (sendOptions.action === 'generate-from-image') {
        enter('tool')
        const { executeCompanionChatTool, appendCompanionImages, retainCompanionImageMessage } = await abortableTask(() => import('./companionChatTools'), controller.signal)
        checkCurrent()
        const result = await executeCompanionChatTool('generate_image_from_reference', { character: turn.characterId, description: text }, toolContext)
        checkCurrent()
        turn.assistant.content = result.output
        if (result.image) {
          appendCompanionImages(turn, [result.image])
          await retainCompanionImageMessage(options.storage.saveMessages(turn.characterId), {
            characterId: turn.characterId, branch: turn.branch, checkCurrent, taskId: result.image.taskId, images: [result.image],
          })
        }
        checkCurrent()
        replyAnnouncement.value = result.output
        options.voice.append(result.output)
        options.voice.finishTurn()
        return
      }
      if (connection.provider === 'api' && connection.apiModel === 'huiyu-local' && !connection.hostConfig && isLocalStudioHost()) {
        if (imageUrls.length) throw new Error(tComposablesChatLazy('starterLocalNoVision'))
        const { localSetupApi } = await abortableTask(() => import('@/api/localSetupApi'), controller.signal)
        const result = await localSetupApi.ensureLlama(connection.baseUrl, controller.signal)
        if (!result.ready) {
          const { waitLocalSetupOperation } = await abortableTask(() => import('@/api/localSetupOperation'), controller.signal)
          await waitLocalSetupOperation(result, { signal: controller.signal, onMessage: report })
        }
      }
      const toolsAvailable = !screen && !turn.restricted && supportsRoomTools(connection.provider) && isLocalStudioHost()
      const toolsEnabled = toolsAvailable && connection.tools
      const searchEnabled = toolsAvailable && connection.webSearch
      const museDrawing = !turn.restricted && connection.provider === 'muse' && connection.tools
        && isLocalStudioHost() && hasRuntimeTaskSession()
      // 工具循环的临时消息（assistant tool_calls / role:tool）只存内存，
      // 不进持久化历史：它们是同一轮对话的中间过程，不应污染聊天记录。
      const roundMessages: Array<Record<string, unknown>> = []
      let toolRounds = 0
      // 视觉轮沿用本次选定的 API；模型是否支持图片由服务商确认。
      let visionRound = Boolean(imageUrls.length)
      if (imageUrls.length) {
        roundMessages.push({
          role: 'user',
          content: [
            // i18n-ignore: LLM image-turn fallback instruction sent to model, not shown in UI
      { type: 'text', text: text || '（这是发送给你的图片，请结合你的性格给出锐评）' },
            ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } })),
          ],
        })
      }
      if (screen?.native) {
        // The dialogue may have refreshed a new grant before this writer.
        // Recheck the grant here; checkCurrent pins the recipient separately.
        const policy = await loadCompanionToolPermissions(controller.signal)
        if (!companionToolAllowed('capture_screen', policy)) throw new Error(tComposablesChatLazy('screenCaptureDisabledNotSent'))
      }
      while (true) {
        checkCurrent()
        if (usedTools.size) {
          const policy = await loadCompanionToolPermissions(controller.signal)
          if (!connectionMatches(connection) || [...usedTools].some(name => !companionToolAllowed(name, policy))) throw new Error(tComposablesChatLazy('toolPermOrApiChanged'))
          checkCurrent()
        }
        const hostMode = fallbackState.activeConnection.provider === 'api' && fallbackState.activeConnection.hostConfig
        const useVision = visionRound
        visionRound = false
        const toolCalls: PendingToolCall[] = []
        const roundTextStart = turn.assistant.content.length
        let roundResult: Awaited<ReturnType<typeof import('./chatTurnExecution')['streamChatAttempt']>>
        try {
          roundResult = await streamChatAttempt({
            turn, imageUrls, hostMode, useVision, toolsEnabled, museDrawing, japaneseVoice,
            toolResultOrigin: screen?.origin ?? (usedTools.size ? toolOrigin : undefined),
            roundMessages, activeConnection: fallbackState.activeConnection, activeFallbackLabel: fallbackState.activeFallbackLabel,
            memories, options, attemptSignal: attemptController.signal, watchdog, tracker, speechState, toolCalls, roundTextStart,
            buildChatRequestBody, applyModelWriteback, checkCurrent, canPresent, canKeepPartial, onStreaming: () => enter('stream'),
          })
        } catch (attemptError) {
          // Consent names a single recipient: never forward this frame to a backup model.
          if (screen) throw attemptError
          const nextCandidate = await resolveChatFallback({
            attemptError,
            userAborted: controller.signal.aborted,
            attemptAborted: attemptController.signal.aborted || isAbortError(attemptError),
            watchdog, turn, usedToolsSize: usedTools.size, toolCallsLength: toolCalls.length,
            spokenJapanese: speechState.spokenJapanese, connection, fallbackState, options, checkCurrent,
          })
          if (nextCandidate) {
            syncToolOrigin(fallbackState.activeConnection)
            visionRound = useVision
            speechState.separateSpeech = false
            speechState.spokenThrough = 0
            tracker.reset()
            if (canPresent()) {
              options.onThinking?.(null)
              options.onToolActivity?.(tComposablesChatLazy('switchingFallbackModel', { label: nextCandidate.label }))
            }
            watchdog.stop()
            controller.signal.removeEventListener('abort', forwardAbort)
            attemptController = new AbortController()
            controller.signal.addEventListener('abort', forwardAbort, { once: true })
            watchdog = startTurnWatchdog(attemptController)
            continue
          }
          throw attemptError
        }

        if (roundResult.drawing) {
          enter('tool')
          await submitMuseDrawing({
            drawing: roundResult.drawing, connection, connectionMatches, options, toolContext, report, checkCurrent, canPresent,
          })
        }
        if (!toolCalls.length) {
          if (!roundResult.streamedSpeech && roundResult.legacySpeech && turn.assistant.content.slice(roundTextStart).trim()) {
            options.voice.appendJapanese(roundResult.legacySpeech)
            speechState.spokenJapanese = true
            speechState.spokenThrough = turn.assistant.content.length
          }
          break
        }
        toolRounds += 1
        if (toolRounds > MAX_TOOL_ROUNDS) throw new Error(tComposablesChatLazy('toolRoundsLimitReached'))
        enter('tool')
        visionRound = await executeChatToolRound({
          toolCalls, roundReasoning: roundResult.roundReasoning, searchEnabled, toolsEnabled, roundMessages,
          controller, turn, options, toolContext, usedTools, drawingResults,
          streamedSpeech: roundResult.streamedSpeech, speechState, voiceTurn, report, checkCurrent, canPresent,
        })
      }

      // 收尾：空回复兜底、屏幕阅读器播报、配音收轨。
      checkCurrent()
      if (speechState.separateSpeech) {
        const uncovered = turn.assistant.content.slice(speechState.spokenThrough).trim()
        if (uncovered) options.voice.append(uncovered)
      }
      turn.assistant.content = turn.assistant.content.trim()
      if (turn.continuePrefix && turn.assistant.content === turn.continuePrefix.trim()) {
        throw new Error(tComposablesChatLazy('modelNoContinuation'))
      }
      if (turn.restricted && !turn.assistant.content) throw new Error(tComposablesChatLazy('modelNoReply'))
      if (!turn.assistant.drawingBatchId) turn.assistant.content ||= '……'
      if (turn.assistant.content && turn.assistant.content !== '……') {
        const currentScore = options.affection?.getScore(turn.characterId)
        const statusUpdate = options.sceneState?.extractStatusUpdate?.(turn.assistant.content, currentScore) ?? null
        if (options.affection) {
          if (statusUpdate?.affectionDelta !== undefined) {
            options.affection.addScore(turn.characterId, statusUpdate.affectionDelta)
          } else if (options.rpState?.value.affectionPromptEnabled !== false && !turn.restricted) {
            options.affection.addScore(turn.characterId, 1)
          }
        }
        if (statusUpdate && (statusUpdate.location || statusUpdate.outfit || statusUpdate.mood)) {
          options.sceneState?.updateSceneState(turn.characterId, {
            ...(statusUpdate.location ? { location: statusUpdate.location } : {}),
            ...(statusUpdate.outfit ? { outfit: statusUpdate.outfit } : {}),
            ...(statusUpdate.mood ? { mood: statusUpdate.mood } : {}),
          }, turn.branch)
        }
        if (statusUpdate?.mood && canPresent()) {
          options.onStreamEmotion?.(statusUpdate.mood)
        }
      }
      if (canPresent() && turn.assistant.content) replyAnnouncement.value = tComposablesChatLazy('replyAnnouncement', { name: turn.character.name, content: turn.assistant.content })
      if (canPresent() && fallbackState.activeFallbackLabel) {
        options.onError(tComposablesChatLazy('autoSwitchedFallbackDone', { label: fallbackState.activeFallbackLabel }), 'info', 4500)
      }
      options.voice.finishTurn()
      turnCompleted = true
    } catch (error) {
      failed = !controller.signal.aborted && (!isAbortError(error) || watchdog.idleTimedOut)
      if (!ownsRequest() || !ownsHistory()) return
      if (execution) {
        execution.handleChatTurnError({ error, controller, attemptController, sendOptions, turn, options, watchdog, connection, fallbackState, canPresent })
      } else {
        // Preparation can fail before the turn-only executor is available.
        const list = options.storage.messages(turn.characterId), index = list.indexOf(turn.assistant)
        if (index >= 0 && !turn.regeneration && !turn.assistant.content) list.splice(index, 1)
        if (failed) {
          options.voice.stop({ preserveMessageAudio: true, silent: true })
          if (canPresent()) options.onError(watchdog.idleTimedOut ? tComposablesChatLazy('chatTimeoutWaitStart') : tComposablesChatLazy('chatUnavailableRetryLater'))
        }
      }
    } finally {
      recording.seal(turn.assistant.content)
      controller.signal.removeEventListener('abort', forwardAbort)
      sourceImage?.release()
      originalImages?.release()
      watchdog.stop()
      if (ownsRequest()) {
        try {
          const ownsSource = sameHistorySource()
          if (!ownsSource) options.voice.stop({ preserveMessageAudio: true, silent: true })
          if (turn.regeneration) options.storage.finishRegeneration(turn.characterId, turn.regeneration.replyId,
            turn.regeneration.previousMid, turn.regeneration.continuePrefix, ownsSource && ownsHistory())
          if (ownsSource) {
            options.storage.trim(turn.characterId)
            options.storage.save(true, true, [turn.characterId])
          }
        } finally {
          resetEmotion()
          if (!access.disposed) { options.onToolActivity?.(null); options.onThinking?.(null) }
          streamingMid.value = ''
          options.storage.sealMessage(turn.characterId, turn.assistant.mid)
          releaseTurn(ticket, failed)
          options.setBusy(false)
          if (turnCompleted && !access.disposed && sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value))) {
            options.onTurnCompleted?.(turn.characterId, turn.branch)
          }
          if (!access.disposed && options.nearBottom()) options.scrollBottom()
        }
      }
    }
  }
}
