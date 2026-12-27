import { markRaw, reactive, ref, watch } from 'vue'
import { createMessageId } from '../../config/characters.ts'
import { textOnlyChatProvider } from '@/config/chatProviderIdentity'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { createChatDraftPersistence } from './chatWindowHelpers'
import type { ChatMessage } from './chatStorageState'
import type { CompanionChatSendOptions } from '@/types/companion'
import { abortableTask } from '@/utils/abortableTask'
import { dispatchTransition } from '@/utils/stateMachine'
import {
  canAdvanceChatTurn, initialChatTurnState, ownsChatTurn, sameChatTurnOwner, transitionChatTurn,
  type ChatTurnEvent, type ChatTurnOwner, type ChatTurnTicket,
} from './chatTurnState'
import { cancelSpeculative } from '@/api/speculativeApi'
import type { createChatTurnRunner, ChatTurnRequest } from './chatTurnRunner'
import type { ChatConversationOptions, ChatTurn, TurnMessages } from './chatTurnTypes'
import { tComposablesChat } from '@/i18n/composablesChat'

export { useChatConversationClear } from './useChatConversationClear'

export function useChatConversation(options: ChatConversationOptions) {
  const inputText = ref('')
  let inputRevision = 0
  watch(inputText, () => { inputRevision++ }, { flush: 'sync' })
  const streamingMid = ref('')
  const replyAnnouncement = ref('')

  let turnState = initialChatTurnState
  let requestEffect: ChatTurnRequest | undefined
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
    if (!silent) options.onError(tComposablesChat('stoppedCurrentReply'), 'info', 2500)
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
    options.onError(wasBusy ? tComposablesChat('stoppedCurrentReply') : tComposablesChat('stoppedVoicePlayback'), 'info', 2500)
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

  async function beginUserTurn(request: ChatTurnRequest, text: string, imageUrl: string | undefined,
    customText?: string, sendOptions: CompanionChatSendOptions = {}) {
    const { ticket, controller } = request
    const characterId = ticket.owner.character, messages = options.storage.messages(characterId)
    const revision = inputRevision, reset = chatResetRevision()
    const greeting = options.selectedGreeting?.() || options.currentCharacter.value.greeting
    const greetingMid = !messages.length && greeting ? createMessageId() : undefined
    if (greetingMid) messages.push(markRaw({ role: 'assistant', content: greeting, mid: greetingMid, stopped: false }))
    const user: ChatMessage = markRaw({ role: 'user', content: imageUrl || sendOptions.image ? tComposablesChat('sentImageMessageFormat', { text: text || tComposablesChat('sentImageFallbackText') }) : text,
      mid: createMessageId(), stopped: false, ...(sendOptions.image ? { images: [{ ...sendOptions.image }] } : {}) })
    messages.push(user)
    options.storage.trim(characterId)
    const assistant = createAssistant()
    messages.push(assistant)
    const written = options.storage.saveMessages(characterId)
    const current = () => !disposed && canAdvanceChatTurn(turnState, ticket)
      && sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value)) && chatResetRevision() === reset
    try {
      if (!written) throw new Error(tComposablesChat('chatWriteFailed'))
      if (written.receipt.state !== 'confirmed') {
        options.setBusy(true)
        await abortableTask(() => written.receipt.confirm(), controller.signal)
      }
      if (!current() || !options.storage.messages(characterId).includes(assistant)
        || !written.committedMessages(characterId, ticket.owner.branch)?.some(item => item.mid === user.mid)) {
        throw new Error(tComposablesChat('conversationChanged'))
      }
    } catch {
      // Roll back only this attempt, never a newer turn or another room's draft.
      for (let i = messages.length - 1; i >= 0; i--) {
        const mid = messages[i].mid
        if (mid === greetingMid || mid === user.mid || mid === assistant.mid) messages.splice(i, 1)
      }
      if (current()) options.onError(tComposablesChat('chatNotSavedNotSent'))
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

  let runTurnPromise: Promise<ReturnType<typeof createChatTurnRunner>> | null = null
  function getRunTurn() {
    return runTurnPromise ??= import('./chatTurnRunner').then(({ createChatTurnRunner }) => createChatTurnRunner(options, {
      streamingMid, replyAnnouncement, ownerFor, dispatch, releaseTurn,
      get disposed() { return disposed },
      owns: ticket => ownsChatTurn(turnState, ticket),
      canAdvance: ticket => canAdvanceChatTurn(turnState, ticket),
    })).catch(error => {
      runTurnPromise = null
      throw error
    })
  }

  async function sendMessage(customText?: string, imageUrl?: string, sendOptions: CompanionChatSendOptions = {}) {
    const text = (customText !== undefined ? customText : inputText.value).trim()
    if ((!text && !imageUrl && !sendOptions.image)
      || (!options.chatReady.value && sendOptions.action !== 'generate-from-image')) return
    const request = reserveTurn()
    if (!request) return
    try {
      const pendingRunner = getRunTurn()
      const turn = await beginUserTurn(request, text, imageUrl, customText, sendOptions)
      if (turn) await (await pendingRunner)(request, turn, imageUrl, sendOptions)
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
        if (canAdvanceChatTurn(turnState, ticket)) options.onError(tComposablesChat('chatSyncFailedKept'))
        return
      }
      if (disposed || controller.signal.aborted || !canAdvanceChatTurn(turnState, ticket)
        || !sameChatTurnOwner(ticket.owner, ownerFor(options.activeChar.value)) || !options.storage.canWrite()) return
      const history = options.storage.messages(characterId), target = history.at(-1)
      if (!target || target.mid !== mid || (keepWriting && (target.role !== 'assistant' || !target.content.trim()))) {
        options.onError(tComposablesChat('switchToBranchEndFirst'), 'info'); return
      }
      const userIndex = target.role === 'user' ? history.length - 1
        : history.map(message => message.role).lastIndexOf('user', history.length - 2)
      const user = history[userIndex] ?? (keepWriting ? target : undefined)
      if (!user) { options.onError(tComposablesChat('cannotFindPromptForReply')); return }
      if (keepWriting) {
        const prepared = options.storage.prepareContinue(characterId, mid)
        if (!prepared) return
        const turn = captureTurn(characterId, user, prepared.message, true, {
          replyId: prepared.replyId, previousMid: prepared.previousMid, continuePrefix: prepared.prefix,
        })
        turn.continueMode = true; turn.continuePrefix = prepared.prefix; turn.messages = [...history]
        await (await getRunTurn())(request, turn)
        return
      }
      if (textOnlyChatProvider(options.chatProvider.value, options.strataVision?.value) && (user.images?.length || /\[图片\]\s*$/.test(user.content))) {
        options.onError(tComposablesChat('modelTextOnlyDescribeImage'), 'info')
        return
      }
      const regeneration = target.role === 'assistant' ? { replyId: target.replyId || target.mid, previousMid: target.mid } : undefined
      const assistant = regeneration ? options.storage.prepareRegeneration(characterId, mid) : createAssistant()
      if (!assistant) return
      if (!regeneration) {
        history.push(assistant)
        if (!options.storage.save(true, true, [characterId])) { history.pop(); options.onError(tComposablesChat('chatSaveFailedRetry')); return }
      }
      const turn = captureTurn(characterId, user, assistant, true, regeneration)
      turn.messages = [...history.slice(0, userIndex + 1), assistant]
      await (await getRunTurn())(request, turn)
    } finally { releaseTurn(ticket) }
  }
  const regenerateMessage = (mid: string) => regenerateOrContinue(mid, false)
  const continueMessage = (mid: string) => regenerateOrContinue(mid, true)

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
