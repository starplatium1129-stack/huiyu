import { watch } from 'vue'
import { STORAGE_VERSION } from '@/config/characters'
import type { createChatHistorySource } from '@/storage/chatHistorySource'
import { chatProfile, preserveRetiredCompanionChat } from '@/storage/chatProfile'
import { listCompanionCharacterIds } from '@/utils/companionRegistry'
import { assertChatVersion } from '@/utils/storageKeys'
import { normalizeChatStorage, serializeChatStorage, type ChatStorageOptions, type PersistedChatState } from '@/utils/chatStorageCore'
import {
  captureChatConversations, emptyChatConversation, mergeChatConversationStates, projectChatConversations, rememberChatConversations,
} from '@/utils/chatArchive'
import type { ChatState } from './chatStorageState'

/** Legacy preferences are retained for old imports; only the separate preference record advances them. */
function chatHistorySnapshot(
  state: ChatState,
  legacy: string | null | Record<string, unknown>,
  options: ChatStorageOptions,
  characters?: string[],
): PersistedChatState {
  const previous = typeof legacy === 'string' || legacy === null ? JSON.parse(legacy || '{}') : legacy
  const metadata = normalizeChatStorage({ ...previous, histories: {}, conversations: {} }, '', options).state
  metadata.settings.apiSettingsRevision = typeof previous?.settings?.apiSettingsRevision === 'string' ? previous.settings.apiSettingsRevision.slice(0, 80) : ''
  const selected = new Set(characters || options.characterIds)
  const histories = Object.fromEntries(options.characterIds.map(char => [char, selected.has(char) ? state.histories[char] : previous?.histories?.[char] || []]))
  const conversations = Object.fromEntries(options.characterIds.filter(char => !selected.has(char))
    .map(char => [char, previous?.conversations?.[char] || emptyChatConversation(histories[char])]))
  Object.assign(conversations, projectChatConversations(state, [...selected]))
  return { version: state.version, historiesRevision: state.historiesRevision, historiesRevisions: { ...state.historiesRevisions },
    histories, conversations, active: metadata.active, settings: metadata.settings }
}

export function clearActiveChatHistories(state: ChatState, characters: readonly string[], persist: () => boolean) {
  const previous = {
    histories: { ...state.histories },
    conversations: state.conversations,
    historiesRevision: state.historiesRevision,
    historiesRevisions: { ...state.historiesRevisions },
  }
  state.conversations = { ...state.conversations }
  const nextRevision = Math.max(state.historiesRevision + 1, Date.now())
  for (const id of characters) {
    const conversation = captureChatConversations(state, [id])[id]
    const active = conversation.branches.find(branch => branch.id === conversation.activeId)
    if (active) active.messages = []
    state.histories[id] = []
    state.conversations[id] = conversation
    state.historiesRevisions[id] = Math.max((state.historiesRevisions[id] || 0) + 1, nextRevision)
  }
  state.historiesRevision = nextRevision
  if (persist()) return true
  Object.assign(state, previous)
  return false
}

export function createChatHistorySync(
  state: ChatState, characterIds: string[], normalizeOptions: ChatStorageOptions,
  historySource: ReturnType<typeof createChatHistorySource>, canWrite: () => boolean,
) {
  const messageSnapshots = new Map<string, string>()
  let synchronizedToken: unknown
  let synchronizedParsed: Record<string, unknown> | undefined
  function includeCharacter(id: string) {
    if (characterIds.includes(id)) return
    characterIds.push(id)
    state.histories[id] = []
    state.historiesRevisions[id] = 0
    state.conversations[id] = emptyChatConversation()
    state.settings.drafts[id] = ''
    state.settings.live2dOutfits[id] = ''
    synchronizedToken = undefined
    synchronizedParsed = undefined
  }
  watch(listCompanionCharacterIds, ids => ids.forEach(includeCharacter), { flush: 'sync' })
  // A different window can save a new card's branch before our directory refresh arrives.
  function includeStoredCards(raw: unknown) {
    const data = raw as { histories?: object; conversations?: object } | null
    for (const id of [...Object.keys(data?.histories || {}), ...Object.keys(data?.conversations || {})])
      if (/^card-[a-f0-9]{64}$/.test(id)) includeCharacter(id)
  }
  function rememberMessages(characters?: string[]) { rememberChatConversations(state, messageSnapshots, characters) }
  function writeHistory(characters?: string[]) {
    const marker = historySource.token()
    const legacySource = marker !== null && marker === synchronizedToken && synchronizedParsed
      ? synchronizedParsed
      : marker
    const snapshot = chatHistorySnapshot(state, legacySource, normalizeOptions, characters)
    const text = serializeChatStorage(snapshot)
    const written = historySource.write(text, characters)
    synchronizedToken = written.token
    synchronizedParsed = snapshot as unknown as Record<string, unknown>
    return written
  }

  /** 把 localStorage 中其他窗口更新的历史合并进内存（按 mid 去重，零丢失）。 */
  function mergeRemoteIntoState(): boolean {
    if (!canWrite()) return false
    try {
      const marker = historySource.token()
      if (marker === synchronizedToken) return true
      const raw = historySource.decode(marker)
      assertChatVersion(raw, STORAGE_VERSION)
      if (!raw || typeof raw !== 'object') return true
      if (!chatProfile.active()) preserveRetiredCompanionChat(raw)
      includeStoredCards(raw)
      const remote = normalizeChatStorage(raw, '', { ...normalizeOptions, maxMessages: Number.MAX_SAFE_INTEGER }).state
      mergeChatConversationStates(state, remote, messageSnapshots)
      synchronizedToken = marker
      synchronizedParsed = raw as Record<string, unknown>
      return true
    } catch {
      /* 解析失败保持现状，下次保存仍会重试. */
      return true
    }
  }

  function acceptLoaded(marker: unknown, raw: unknown) {
    synchronizedToken = marker
    synchronizedParsed = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined
  }
  return {
    get lastToken() { return synchronizedToken },
    acceptLoaded, includeStoredCards, writeHistory, rememberMessages, mergeRemoteIntoState,
  }
}
