import { computed, onScopeDispose, reactive, ref, shallowReactive, watch, type Ref } from 'vue'
import { createMessageId } from '../../config/characters.ts'
import { chatApiPreset, supportsRoomTools, textOnlyChatProvider } from '@/config/chatApi'
import { isAbortError } from '../../utils/stream.ts'
import { isLocalStudioHost } from '../../platform/desktop/hostApi.ts'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { chatProfile } from '@/storage/chatProfile'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { withChatTurn, createChatDraftPersistence } from './chatWindowHelpers'
import { confirmAction } from '@/composables/useConfirm'
import { clearStorySummary } from '@/utils/chatStorySummary'
import { clearStoredChatSceneState } from '@/utils/chatSceneState'
import { CHAT_RESET_KEY } from '@/utils/storageKeys'
import type { ChatMessage } from './chatStorageState'
import type { useChatStorage } from './useChatStorage'
import type { CompanionChatSendOptions } from '@/types/companion'
import type { CompanionToolContext } from './companionChatTools'
import { abortableTask } from '@/utils/abortableTask'
import { loadCompanionToolPermissions, companionToolAllowed, type CompanionToolResult as ToolCallResult } from './executeCompanionTool'
import { hasRuntimeTaskSession } from '@/platform/desktop/runtime'
import { dispatchTransition } from '@/utils/stateMachine'
import {
  canAdvanceChatTurn, initialChatTurnState, ownsChatTurn, sameChatTurnOwner, transitionChatTurn,
  type ChatTurnEvent, type ChatTurnOwner, type ChatTurnTicket,
} from './chatTurnState'
import { captureCompanionImageSource, createChatTurnConnection, startTurnWatchdog } from './chatTurnConnection'
import { cancelSpeculative } from '@/api/speculativeApi'
import type {
  ChatConnectionSnapshot, ChatConversationOptions, ChatTurn, PendingToolCall, TurnFallbackState, TurnMessages, TurnSpeechState,
} from './chatTurnExecution'

export function useChatConversation(options: ChatConversationOptions) {
  const inputText = ref('')
  let inputRevision = 0
  watch(inputText, () => { inputRevision++ }, { flush: 'sync' })
  const streamingMid = ref('')
  const replyAnnouncement = ref('')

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
  let turnState = initialChatTurnState
  let requestEffect: { ticket: ChatTurnTicket; controller: AbortController } | undefined
  let disposed = false
  const sessions = new Map<string, { revision: number; branch: string; mids: string[]; id: string }>()
  const draft = createChatDraftPersistence((character, value) => options.storage.setDraft(character, value))
  const releaseMaintenance = registerMaintenanceParticipant(() => { if (requestEffect) throw new Error('CHAT_BUSY') })

  function dispatch(event: ChatTurnEvent, effect?: () => void) {
    return dispatchTransition('chat-turn', transitionChatTurn(turnState, event), next => { turnState = next }, { dev: import.meta.env?.DEV, afterCommit: effect })
  }
  function ownerFor(character: string): ChatTurnOwner {
    return { character, branch: options.storage.branchId(character),
      revision: options.storage.state.historiesRevisions[character] ?? options.storage.state.historiesRevision,
      selection: options.storage.state.conversations[character]?.selectionRevision ?? 0 }
  }
  function reserveTurn() {
    if (disposed || requestEffect || options.busy.value) return
    if (!dispatch({ type: 'begin', owner: ownerFor(options.activeChar.value), writable: options.storage.canWrite() }) || !('ticket' in turnState)) return
    return requestEffect = { ticket: turnState.ticket, controller: new AbortController() }
  }
  function releaseTurn(ticket: ChatTurnTicket, failed = false) {
    if (!ownsChatTurn(turnState, ticket)) return
    dispatch({ type: failed ? 'fail' : 'finish', ticket }, () => { requestEffect = undefined })
    if (disposed) dispatch({ type: 'dispose' })
  }
  function abortCurrentRequest(silent = false, cancelImage = true) {
    const request = requestEffect
    if (!request) return false
    dispatch({ type: 'cancel', ticket: request.ticket }, () => request.controller.abort(cancelImage ? 'user-cancel' : undefined))
    options.voice.stop({ preserveMessageAudio: true, silent: true, cancelSpeculativeReason: 'client-cancel' })
    cancelSpeculative({ lane: 'voice', reason: 'client-cancel' })
    if (!silent) options.onError('已停止本次回复。', 'info', 2500)
    return true
  }

  const stopOwnerWatch = watch(() => [
    options.activeChar.value, options.storage.branchId(options.activeChar.value),
    options.storage.state.historiesRevisions[options.activeChar.value] ?? options.storage.state.historiesRevision,
    options.storage.state.conversations[options.activeChar.value]?.selectionRevision ?? 0,
  ], () => {
    cancelSpeculative({ lane: 'voice', reason: 'session-switch' })
    const request = requestEffect
    if (!request) return
    dispatch({ type: 'ownerChanged', owner: ownerFor(options.activeChar.value) }, () => {
      request.controller.abort()
      options.voice.stop({ preserveMessageAudio: true, silent: true, cancelSpeculativeReason: 'session-switch' })
    })
  }, { flush: 'sync' })

  function stopEverything() {
    const wasBusy = Boolean(requestEffect)
    const wasSpeaking = options.voice.isActive()
    if (!wasBusy && !wasSpeaking) return false
    abortCurrentRequest(true)
    options.voice.stop({ preserveMessageAudio: true, silent: true })
    options.onError(wasBusy ? '已停止本次回复。' : '已停止语音播放。', 'info', 2500)
    return true
  }

  function sessionId(characterId: string, messages: TurnMessages) {
    const revision = options.storage.state.historiesRevisions[characterId] ?? 0
    const branch = options.storage.branchId(characterId), mids = messages.map(message => message.mid)
    let session = sessions.get(characterId)
    // Appending continues the same session; branch/variant changes select a new tool owner.
    if (!session || session.revision !== revision || session.branch !== branch
      || session.mids.some((mid, index) => mids[index] !== mid)) {
      session = { revision, branch, mids, id: createMessageId() }
      sessions.set(characterId, session)
    } else session.mids = mids
    return session.id
  }

  function createAssistant() {
    const mid = createMessageId()
    return reactive<ChatMessage>({ role: 'assistant', content: '', mid, replyId: mid, stopped: false })
  }

  function captureTurn(characterId: string, user: ChatMessage, assistant: ChatMessage, restricted = false,
    regeneration?: { replyId: string; previousMid: string; continuePrefix?: string }): ChatTurn {
    const messages = options.storage.messages(characterId)
    replyAnnouncement.value = ''
    streamingMid.value = assistant.mid
    options.scrollBottom()
    options.setBusy(true)
    return { characterId, branch: options.storage.branchId(characterId), sessionId: sessionId(characterId, messages),
      character: options.currentCharacter.value, user, assistant, messages, restricted, regeneration,
      text: restricted ? user.content.replace(/\s*\[图片\]\s*$/, '').trim() : user.content }
  }

  async function beginUserTurn(request: NonNullable<typeof requestEffect>, text: string, imageUrl: string | undefined,
    customText?: string, sendOptions: CompanionChatSendOptions = {}) {
    const { ticket, controller } = request
    const characterId = ticket.owner.character, messages = options.storage.messages(characterId)
    const revision = inputRevision, reset = chatResetRevision()
    const greeting = options.selectedGreeting?.() || options.currentCharacter.value.greeting
    const greetingMid = !messages.length && greeting ? createMessageId() : undefined
    if (greetingMid) messages.push({ role: 'assistant', content: greeting, mid: greetingMid, stopped: false })
    const user: ChatMessage = { role: 'user', content: imageUrl || sendOptions.image ? `${text || '（发送了图片）'} [图片]` : text,
      mid: createMessageId(), stopped: false, ...(sendOptions.image ? { images: [{ ...sendOptions.image }] } : {}) }
    messages.push(user)
    options.storage.trim(characterId)
    const assistant = createAssistant()
    messages.push(assistant)
    const written = options.storage.saveMessages(characterId)
    const current = () => !disposed && canAdvanceChatTurn(turnState, ticket)
      && sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value)) && chatResetRevision() === reset
    try {
      if (!written) throw new Error('聊天记录未能写入')
      if (written.receipt.state !== 'confirmed') {
        options.setBusy(true)
        await abortableTask(() => written.receipt.confirm(), controller.signal)
      }
      if (!current() || !options.storage.messages(characterId).includes(assistant)
        || !written.committedMessages(characterId, ticket.owner.branch)?.some(item => item.mid === user.mid)) {
        throw new Error('对话已变化')
      }
    } catch {
      // Roll back only this attempt, never a newer turn or another room's draft.
      for (let i = messages.length - 1; i >= 0; i--) {
        const mid = messages[i].mid
        if (mid === greetingMid || mid === user.mid || mid === assistant.mid) messages.splice(i, 1)
      }
      if (current()) options.onError('对话尚未确认保存，未发送给模型，请检查后重试。')
      options.setBusy(false)
      return
    }
    if (customText === undefined && revision === inputRevision) {
      draft.clear()
      inputText.value = ''
      options.storage.setDraft(characterId, '')
    }
    const turn = captureTurn(characterId, user, assistant)
    turn.text = text
    return turn
  }

  const { captureConnection, connectionMatches, applyModelWriteback } = createChatTurnConnection(options)

  async function sendMessage(customText?: string, imageUrl?: string, sendOptions: CompanionChatSendOptions = {}) {
    const text = (customText !== undefined ? customText : inputText.value).trim()
    if ((!text && !imageUrl && !sendOptions.image)
      || (!options.chatReady.value && sendOptions.action !== 'generate-from-image')) return
    const request = reserveTurn()
    if (!request) return
    try {
      const turn = await beginUserTurn(request, text, imageUrl, customText, sendOptions)
      if (turn) await runTurn(request, turn, imageUrl, sendOptions)
    } finally { releaseTurn(request.ticket) }
  }

  async function regenerateOrContinue(mid: string, keepWriting: boolean) {
    if (!options.chatReady.value || !options.storage.canWrite()) return
    cancelSpeculative({ lane: 'voice', reason: 'regenerate' })
    const request = reserveTurn()
    if (!request) return
    const { ticket, controller } = request
    const characterId = ticket.owner.character
    try {
      try { await options.storage.refresh() }
      catch {
        if (canAdvanceChatTurn(turnState, ticket)) options.onError('对话未能同步，请重试；原回复已保留。')
        return
      }
      if (disposed || controller.signal.aborted || !canAdvanceChatTurn(turnState, ticket)
        || !sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value)) || !options.storage.canWrite()) return
      const history = options.storage.messages(characterId), target = history.at(-1)
      if (!target || target.mid !== mid || (keepWriting && (target.role !== 'assistant' || !target.content.trim()))) {
        options.onError('请先切换到这条消息所在的剧情末尾。', 'info'); return
      }
      const userIndex = target.role === 'user' ? history.length - 1
        : history.map(message => message.role).lastIndexOf('user', history.length - 2)
      const user = history[userIndex] ?? (keepWriting ? target : undefined)
      if (!user) { options.onError('找不到这条回复对应的问题，请重新发送消息。'); return }
      if (keepWriting) {
        const prepared = options.storage.prepareContinue(characterId, mid)
        if (!prepared) return
        const turn = captureTurn(characterId, user, prepared.message, true, {
          replyId: prepared.replyId, previousMid: prepared.previousMid, continuePrefix: prepared.prefix,
        })
        turn.continueMode = true; turn.continuePrefix = prepared.prefix; turn.messages = [...history]
        await runTurn(request, turn)
        return
      }
      if (textOnlyChatProvider(options.chatProvider.value, options.strataVision?.value) && (user.images?.length || /\[图片\]\s*$/.test(user.content))) {
        options.onError('当前聊天模型只接收文字，请用文字描述图片。', 'info')
        return
      }
      const regeneration = target.role === 'assistant' ? { replyId: target.replyId || target.mid, previousMid: target.mid } : undefined
      const assistant = regeneration ? options.storage.prepareRegeneration(characterId, mid) : createAssistant()
      if (!assistant) return
      if (!regeneration) {
        history.push(assistant)
        if (!options.storage.save(true, true, [characterId])) { history.pop(); options.onError('对话未能保存，请重试。'); return }
      }
      const turn = captureTurn(characterId, user, assistant, true, regeneration)
      turn.messages = [...history.slice(0, userIndex + 1), assistant]
      await runTurn(request, turn)
    } finally { releaseTurn(ticket) }
  }
  const regenerateMessage = (mid: string) => regenerateOrContinue(mid, false)
  const continueMessage = (mid: string) => regenerateOrContinue(mid, true)

  async function runTurn(request: NonNullable<typeof requestEffect>, turn: ChatTurn, imageUrl?: string, sendOptions: CompanionChatSendOptions = {}) {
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
    const ownsRequest = () => ownsChatTurn(turnState, ticket)
    const sameHistorySource = () => sameChatTurnOwner(ticket.owner, ownerFor(turn.characterId))
    const ownsHistory = () => sameHistorySource() && options.storage.messages(turn.characterId).includes(turn.assistant)
      && turn.assistant.mid === turnMid
    const canKeepPartial = () => !disposed && ownsRequest() && ownsHistory()
    const canPresent = () => !disposed && ownsRequest() && sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value))
    const checkCurrent = () => {
      if (!canAdvanceChatTurn(turnState, ticket) || !ownsHistory() || options.activeChar.value !== turn.characterId) {
        dispatch({ type: 'cancel', ticket }, () => controller.abort())
        if (!controller.signal.aborted) throw new DOMException('Chat turn superseded', 'AbortError')
      }
      controller.signal.throwIfAborted()
      if (screen && !screen.current()) throw new Error('角色或视觉连接已改变，请重新确认看屏。')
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
          throw new Error('原消息没有保存图片，无法重新生成；请重新发送原图。')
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
        if (imageUrls.length) throw new Error('这套起步本地模型尚未准备视觉投影，请先用文字聊天，或选择支持图片的 API')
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
            { type: 'text', text: text || '（这是发送给你的图片，请结合你的性格给出锐评）' },
            ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } })),
          ],
        })
      }
      if (screen?.native) {
        // The dialogue may have refreshed a new grant before this writer.
        // Recheck the grant here; checkCurrent pins the recipient separately.
        const policy = await loadCompanionToolPermissions(controller.signal)
        if (!companionToolAllowed('capture_screen', policy)) throw new Error('屏幕截图权限已关闭，截图未发送。')
      }
      while (true) {
        checkCurrent()
        if (usedTools.size) {
          const policy = await loadCompanionToolPermissions(controller.signal)
          if (!connectionMatches(connection) || [...usedTools].some(name => !companionToolAllowed(name, policy))) throw new Error('工具权限或 API 配置已改变，已停止发送工具结果。')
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
              options.onToolActivity?.(`当前模型暂不可用，正在切换至 ${nextCandidate.label} 重试…`)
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
        if (toolRounds > MAX_TOOL_ROUNDS) throw new Error('本次工具调用已达到上限，已停止。请缩小任务范围后继续。')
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
        throw new Error('模型没有返回续写内容，请重试；已有回复已保留。')
      }
      if (turn.restricted && !turn.assistant.content) throw new Error('模型没有返回回复，请重试；已有回复已保留。')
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
      if (canPresent() && turn.assistant.content) replyAnnouncement.value = `${turn.character.name}说：${turn.assistant.content}`
      if (canPresent() && fallbackState.activeFallbackLabel) {
        options.onError(`原模型暂不可用，已自动切换至 ${fallbackState.activeFallbackLabel} 完成本次回复。`, 'info', 4500)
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
          if (canPresent()) options.onError(watchdog.idleTimedOut ? '对话等待超时（长时间未开始），请重试。' : '聊天暂不可用，请稍后重试。')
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
          if (!disposed) { options.onToolActivity?.(null); options.onThinking?.(null) }
          streamingMid.value = ''
          releaseTurn(ticket, failed)
          options.setBusy(false)
          if (turnCompleted && !disposed && sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value))) {
            options.onTurnCompleted?.(turn.characterId, turn.branch)
          }
          if (!disposed && options.nearBottom()) options.scrollBottom()
        }
      }
    }
  }

  function useStarter(text: string) {
    draft.clear()
    inputText.value = text
    options.storage.setDraft(options.activeChar.value, text)
  }

  function onInputChange() {
    draft.schedule(options.activeChar.value, inputText.value)
  }

  function clearDraftInput() {
    draft.clear()
    inputText.value = ''
  }

  function destroy() {
    disposed = true
    draft.dispose(); releaseMaintenance(); stopOwnerWatch()
    options.storage.setDraft(options.activeChar.value, inputText.value)
    if (!abortCurrentRequest(true, false)) dispatch({ type: 'dispose' })
  }

  return {
    inputText,
    streamingMid,
    replyAnnouncement,
    abortCurrentRequest,
    stopEverything,
    sendMessage,
    regenerateMessage,
    continueMessage,
    useStarter,
    onInputChange,
    clearDraftInput,
    destroy,
  }
}

interface ClearIntent { reset: string; revision: number; runtime: boolean }

/** Retrying a clear confirms its original queued write, never deletes newer messages. */
export function useChatConversationClear(options: {
  storage: ReturnType<typeof useChatStorage>
  activeChar: Ref<string>
  isBusy: () => boolean
  clearDraftInput: () => void
  clearAudio: (mids: string[]) => void
  onBranchCleared?: (character: string, branch: string) => void
  notice: (message: string, kind?: string, timeout?: number) => void
}) {
  const { storage, activeChar } = options
  const clearBusy = ref(false)
  const pending = shallowReactive(new Map<string, ClearIntent>())
  const key = (character: string, branch: string) => JSON.stringify([character, branch])
  const clearLabel = computed(() => clearBusy.value ? '正在确认清空…'
    : pending.has(key(activeChar.value, storage.branchId(activeChar.value))) ? '重试确认清空' : '新对话')
  let alive = true, visit = 0
  watch(activeChar, () => { visit++ }, { flush: 'sync' })
  const historyRevision = (character: string) => storage.state.historiesRevisions[character] ?? storage.state.historiesRevision
  const confirmation = new AbortController()
  function forgetSuperseded() {
    const reset = chatResetRevision()
    for (const [id, intent] of pending) if (intent.reset !== reset) pending.delete(id)
  }
  function onStorage(event: StorageEvent) { if (event.key === CHAT_RESET_KEY || event.key === null) forgetSuperseded() }
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => { alive = false; confirmation.abort(); pending.clear(); window.removeEventListener('storage', onStorage) })

  async function clearCharacterConversation() {
    if (!alive || clearBusy.value || options.isBusy()) return
    const character = activeChar.value, branch = storage.branchId(character), id = key(character, branch)
    let intent = pending.get(id)
    // An explicit whole-chat reset supersedes an old retry, not a new clear request.
    if (intent && (intent.reset !== chatResetRevision() || intent.runtime !== chatProfile.active())) { pending.delete(id); return }
    if (!storage.canWrite() || (!intent && !storage.messages(character).length)) return
    const reset = chatResetRevision(), runtime = chatProfile.active(), expectedVisit = visit
    const selection = storage.state.conversations[character]?.selectionRevision
    const viewingTarget = () => alive && visit === expectedVisit && activeChar.value === character
      && storage.branchId(character) === branch && storage.state.conversations[character]?.selectionRevision === selection
    clearBusy.value = true
    try {
      if (!intent) {
        const confirmed = await confirmAction({
          title: '清空当前对话？',
          message: '将清空当前剧情的对话记录并重新开始。其他剧情和历史归档会保留，此操作无法撤销。',
          confirmLabel: '清空对话', danger: true, signal: confirmation.signal,
        })
        if (!confirmed || !viewingTarget() || reset !== chatResetRevision() || runtime !== chatProfile.active()) return
      }
      await withChatTurn(async () => {
        if (!alive || options.isBusy() || !storage.refresh() || reset !== chatResetRevision() || runtime !== chatProfile.active()) return
        if (!intent) {
          if (!viewingTarget()) return
          const mids = storage.messages(character).map(message => message.mid).filter(Boolean)
          if (!storage.clear(character)) {
            options.notice('清空未完成，请保持窗口打开并检查存储后重试。', 'warning', 0)
            return
          }
          intent = { reset, revision: historyRevision(character), runtime }
          pending.set(id, intent)
          // Only acceptance clears the old input. Neither settlement nor retry touches new typing.
          options.clearDraftInput()
          storage.setDraft(character, '')
          options.clearAudio(mids)
          try {
            clearStorySummary(character, branch)
            clearStoredChatSceneState(character, branch)
            options.onBranchCleared?.(character, branch)
          } catch { /* Secondary branch metadata cleanup cannot roll back a committed clear. */ }
        }
        await chatProfile.flush()
        if (pending.get(id) !== intent) return
        if (!storage.refresh()) { forgetSuperseded(); return }
        pending.delete(id)
        if (reset !== chatResetRevision() || runtime !== chatProfile.active() || historyRevision(character) !== intent.revision) { forgetSuperseded(); return }
        if (viewingTarget()) options.notice('此前清空已确认，后续对话和输入已保留。', 'info', 3000)
      }, () => {
        if (viewingTarget()) options.notice('另一个聊天窗口正在回复，请等回复结束后再确认清空。', 'info')
      })
    } catch {
      if (reset !== chatResetRevision()) forgetSuperseded()
      else if (viewingTarget()) options.notice(intent
        ? '清空尚未确认，请保持窗口打开并点击“重试确认清空”；重试不会删除之后的新消息或输入。'
        : '清空尚未接收，请检查存储后重试。', 'warning', 0)
    } finally { clearBusy.value = false }
  }

  return { clearBusy, clearLabel, clearCharacterConversation, forgetSuperseded }
}
