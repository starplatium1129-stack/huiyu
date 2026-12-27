import { reactive } from 'vue'
import type { ChatHistoryWrite } from '@/storage/chatHistorySource'
import { createMessageId } from '@/config/characters'
import { captureChatConversations, chatBranchArchiveKey, emptyChatConversation } from '@/utils/chatArchive'
import {
  applyReplyVariant, chatMessageKey, cloneChatMessages, mergeReplyVariants, replySnapshot,
  MAX_CHAT_DRAWINGS,
} from '@/utils/chatStorageSchema'
import { cloneStorySummary, invalidateStorySummaryCoverage } from '@/utils/chatStorySummary'
import { cloneStoredChatSceneState } from '@/utils/chatSceneState'
import type { CompanionChatImage } from '@/types/companion'
import { markRawConversation, markRawMessage, markRawMessages, type ChatMessage, type ChatState } from './chatStorageState'
import { tComposablesChat } from '@/i18n/composablesChat'

export function useChatBranches(state: ChatState, canWrite: () => boolean, refresh: () => boolean, save: (merge: boolean, char: string) => ChatHistoryWrite | undefined,
  copyArchive: (source: string, target: string, forkMessageId: string, followingMessageIds: string[]) => void) {
  const regenerations = new Map<string, { branch: string; history: ChatMessage[] }>()
  const conversation = (char: string) => state.conversations[char] ||= emptyChatConversation(state.histories[char] || [])
  const branchId = (char = state.active) => conversation(char).activeId
  function branches(char = state.active) {
    return conversation(char).branches.map(({ messages: _messages, ...metadata }) => ({ ...metadata }))
  }
  function snapshot(char: string) {
    return {
      conversation: captureChatConversations(state, [char])[char],
      history: cloneChatMessages(state.histories[char] || []),
      historiesRevision: state.historiesRevision,
      charRevision: state.historiesRevisions[char] ?? state.historiesRevision,
    }
  }
  function rollback(char: string, before: ReturnType<typeof snapshot>) {
    state.conversations[char] = markRawConversation(before.conversation)
    state.histories[char] = markRawMessages(before.history)
    state.historiesRevision = before.historiesRevision
    state.historiesRevisions[char] = before.charRevision
  }
  function bumpRevision(char: string) {
    const next = Math.max((state.historiesRevisions[char] || 0) + 1, state.historiesRevision + 1, Date.now())
    state.historiesRevision = next
    state.historiesRevisions[char] = next
  }
  function syncActiveBranch(char: string) {
    const current = conversation(char)
    const active = current.branches.find(branch => branch.id === current.activeId)
    if (active) active.messages = markRawMessages(cloneChatMessages(state.histories[char] || []))
  }
  function shallowCopyConversation<B extends object, T extends { branches: B[] }>(conv: T): T {
    return { ...conv, branches: conv.branches.map(branch => ({ ...branch })) }
  }
  function switchBranch(char: string, id: string): boolean {
    if (!canWrite() || !Object.hasOwn(state.histories, char) || !refresh()) return false
    const current = conversation(char), target = current.branches.find(branch => branch.id === id)
    if (!target) return false
    if (current.activeId === id) return true
    const before = snapshot(char)
    state.conversations[char] = markRawConversation(shallowCopyConversation(before.conversation))
    const next = conversation(char)
    next.activeId = id; next.selectionRevision = Math.max(current.selectionRevision + 1, Date.now())
    state.histories[char] = markRawMessages(cloneChatMessages(target.messages))
    if (save(false, char)) return true
    rollback(char, before); return false
  }
  function forkBranch(char: string, mid: string): string | null {
    if (!canWrite() || !Object.hasOwn(state.histories, char) || !refresh()) return null
    const history = state.histories[char], index = history.findIndex(message => message.mid === mid || chatMessageKey(message) === mid)
    if (index < 0 || !history[index].content) return null
    const before = snapshot(char), id = `branch-${crypto.randomUUID()}`
    state.conversations[char] = markRawConversation(shallowCopyConversation(before.conversation))
    const current = conversation(char), parentId = current.activeId
    const name = tComposablesChat('storyBranchDefaultName', { index: current.branches.filter(branch => branch.id !== 'main').length + 1 })
    const messages = markRawMessages(cloneChatMessages(history.slice(0, index + 1))), forkMessageId = chatMessageKey(history[index])
    current.branches.push({ id, name, createdAt: Date.now(), parentId, forkMessageId, messages: markRawMessages(cloneChatMessages(messages)) })
    current.activeId = id; current.selectionRevision = Math.max(current.selectionRevision + 1, Date.now())
    state.histories[char] = messages
    if (!save(false, char)) { rollback(char, before); return null }
    try {
      cloneStorySummary(char, parentId, char, id, messages)
      cloneStoredChatSceneState(char, parentId, id)
    } catch { /* Branch creation succeeded; secondary summary/scene cloning stays best-effort. */ }
    copyArchive(chatBranchArchiveKey(char, parentId), chatBranchArchiveKey(char, id), forkMessageId, history.slice(index + 1).map(chatMessageKey))
    return id
  }
  function selectVariant(char: string, mid: string, variantMid: string): boolean {
    if (!canWrite() || !refresh()) return false
    const history = state.histories[char] || [], message = history.at(-1)
    if (!message || message.role !== 'assistant' || (message.mid !== mid && chatMessageKey(message) !== mid)) return false
    const variant = message.variants?.find(item => item.mid === variantMid)
    if (!variant) return message.mid === variantMid
    const beforeHistory = cloneChatMessages(history)
    const nextMessage = cloneChatMessages([message])[0]
    applyReplyVariant(nextMessage, variant)
    history.splice(history.length - 1, 1, markRawMessage(nextMessage))
    if (save(false, char)) {
      try { invalidateStorySummaryCoverage(char, branchId(char), beforeHistory, history.length - 1) }
      catch { /* Keep committed variant selection even if summary metadata fails to save. */ }
      return true
    }
    history.splice(history.length - 1, 1, message); return false
  }
  function editMessage(char: string, mid: string, content: string): boolean {
    const trimmed = content.trim()
    if (!trimmed || !canWrite() || !Object.hasOwn(state.histories, char) || !refresh()) return false
    const history = state.histories[char] || []
    const index = history.findIndex(message => message.mid === mid || chatMessageKey(message) === mid)
    if (index < 0) return false
    const before = snapshot(char)
    state.conversations[char] = markRawConversation(shallowCopyConversation(before.conversation))
    const nextTarget = cloneChatMessages([history[index]])[0]
    nextTarget.content = trimmed
    const activeVariant = nextTarget.variants?.find(variant => variant.mid === nextTarget.mid)
    if (activeVariant) activeVariant.content = trimmed
    history.splice(index, 1, markRawMessage(nextTarget))
    syncActiveBranch(char)
    bumpRevision(char)
    if (save(false, char)) {
      try { invalidateStorySummaryCoverage(char, branchId(char), before.history, index) }
      catch { /* A summary preference write cannot roll back committed dialogue. */ }
      return true
    }
    rollback(char, before); return false
  }
  function deleteMessage(char: string, mid: string): boolean {
    if (!canWrite() || !Object.hasOwn(state.histories, char) || !refresh()) return false
    const history = state.histories[char] || []
    const index = history.findIndex(message => message.mid === mid || chatMessageKey(message) === mid)
    if (index < 0) return false
    const before = snapshot(char)
    state.conversations[char] = shallowCopyConversation(before.conversation)
    history.splice(index, 1)
    syncActiveBranch(char)
    bumpRevision(char)
    if (save(false, char)) {
      try { invalidateStorySummaryCoverage(char, branchId(char), before.history, index) }
      catch { /* A summary preference write cannot roll back committed dialogue. */ }
      return true
    }
    rollback(char, before); return false
  }
  function truncateFrom(char: string, mid: string): boolean {
    if (!canWrite() || !Object.hasOwn(state.histories, char) || !refresh()) return false
    const history = state.histories[char] || []
    const index = history.findIndex(message => message.mid === mid || chatMessageKey(message) === mid)
    if (index < 0) return false
    const before = snapshot(char)
    state.conversations[char] = shallowCopyConversation(before.conversation)
    history.splice(index)
    syncActiveBranch(char)
    bumpRevision(char)
    if (save(false, char)) {
      try { invalidateStorySummaryCoverage(char, branchId(char), before.history, index) }
      catch { /* A summary preference write cannot roll back committed dialogue. */ }
      return true
    }
    rollback(char, before); return false
  }
  function attachMessageImage(char: string, branch: string, mid: string, image: CompanionChatImage): ChatHistoryWrite | undefined {
    if (!canWrite() || !Object.hasOwn(state.histories, char) || !refresh()) return
    const current = conversation(char)
    const isActive = current.activeId === branch
    const history = isActive ? state.histories[char] : current.branches.find(item => item.id === branch)?.messages
    const targetIndex = history?.findIndex(message => message.mid === mid || message.variants?.some(variant => variant.mid === mid)) ?? -1
    if (!history || targetIndex < 0) return
    const target = history[targetIndex]
    const variant = target.variants?.find(item => item.mid === mid)
    const existing = (target.mid === mid ? target.images : variant?.images) || []
    if (existing.some(item => (image.taskId && item.taskId === image.taskId)
      || item.path === image.path || (image.imageId && item.imageId === image.imageId))) return save(false, char)
    const before = snapshot(char)
    const images = [...existing, { ...image }].slice(-MAX_CHAT_DRAWINGS)
    const nextTarget = cloneChatMessages([target])[0]
    if (nextTarget.mid === mid) nextTarget.images = images
    const nextVariant = nextTarget.variants?.find(item => item.mid === mid)
    if (nextVariant) nextVariant.images = [...images]
    history.splice(targetIndex, 1, markRawMessage(nextTarget))
    if (isActive) syncActiveBranch(char)
    bumpRevision(char)
    const written = save(false, char)
    if (!written) rollback(char, before)
    return written
  }
  function prepareRegeneration(char: string, mid: string): ChatMessage | null {
    if (!canWrite()) return null
    const history = state.histories[char] || [], message = history.at(-1)
    if (!message || message.role !== 'assistant' || !message.content || (message.mid !== mid && chatMessageKey(message) !== mid)) return null
    // Re-wrap as reactive so live streaming updates trigger Vue rendering.
    const liveMessage = reactive<ChatMessage>(cloneChatMessages([message])[0])
    liveMessage.replyId ||= liveMessage.mid
    liveMessage.variants = mergeReplyVariants(liveMessage.variants || [], [replySnapshot(liveMessage)])
    regenerations.set(`${char}::${liveMessage.replyId}`, { branch: branchId(char), history })
    applyReplyVariant(liveMessage, { mid: createMessageId(), content: '', stopped: false })
    history.splice(history.length - 1, 1, liveMessage)
    return liveMessage
  }
  function prepareContinue(char: string, mid: string): { message: ChatMessage; prefix: string; previousMid: string; replyId: string } | null {
    if (!canWrite()) return null
    const history = state.histories[char] || [], message = history.at(-1)
    if (!message || message.role !== 'assistant' || !message.content.trim() || (message.mid !== mid && chatMessageKey(message) !== mid)) return null
    const previousMid = message.mid
    const prefix = message.content
    const liveMessage = reactive<ChatMessage>(cloneChatMessages([message])[0])
    liveMessage.replyId ||= liveMessage.mid
    liveMessage.variants = mergeReplyVariants(liveMessage.variants || [], [replySnapshot(liveMessage)])
    regenerations.set(`${char}::${liveMessage.replyId}`, { branch: branchId(char), history })
    const nextMid = createMessageId()
    applyReplyVariant(liveMessage, { mid: nextMid, content: prefix, stopped: false })
    history.splice(history.length - 1, 1, liveMessage)
    return { message: liveMessage, prefix, previousMid, replyId: liveMessage.replyId }
  }
  function finishRegeneration(char: string, replyId: string, previousMid: string, continuePrefix?: string, publish = true) {
    const key = `${char}::${replyId}`, active = regenerations.get(key)
    regenerations.delete(key)
    if (!active || !publish || !canWrite()) return
    const target = active.history.find(message => chatMessageKey(message) === replyId)
    if (!target) return
    const unchangedContinue = continuePrefix !== undefined && target.content.trim() === continuePrefix.trim()
    if (target.content.trim() && !unchangedContinue) {
      target.variants = mergeReplyVariants(target.variants || [], [replySnapshot(target)])
    } else {
      const previous = target.variants?.find(variant => variant.mid === previousMid)
      if (previous) applyReplyVariant(target, previous)
    }
    if (branchId(char) !== active.branch) {
      const branch = conversation(char).branches.find(item => item.id === active.branch)
      if (!branch) return
      branch.messages = markRawMessages(cloneChatMessages(active.history))
    }
    save(true, char)
  }
  return {
    branchId, branches, forkBranch, switchBranch, selectVariant,
    editMessage, deleteMessage, truncateFrom, attachMessageImage,
    prepareRegeneration, prepareContinue, finishRegeneration,
  }
}
