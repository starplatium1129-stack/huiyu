import { isReactive, markRaw } from 'vue'
import type { ChatConversation, ChatMessage, ChatState } from '@/types/chatState'
export type { ChatProvider, ChatToolTraceEntry, ChatReplyVariant, ChatMessage, ChatBranch, ChatConversation, ChatState } from '@/types/chatState'
import { STORAGE_VERSION, MAX_LOCAL_MESSAGES, createMessageId } from '@/config/characters'
import { DEFAULT_CHAT_API_BASE_URL, DEFAULT_CHAT_API_MODEL } from '@/config/chatProviderIdentity'
import {
  DEFAULT_COMPANION_CHARACTER_ID,
  getCompanionDefaultOutfit,
  normalizeCompanionOutfit,
} from '@/utils/companionRegistry'
import { emptyChatConversation } from '@/utils/chatArchive'

export function createChatStorageState(characterIds: string[]): ChatState {
  const defaultCharacterId = characterIds[0] || DEFAULT_COMPANION_CHARACTER_ID
  const defaultOutfits = Object.fromEntries(characterIds.map(id => [id, getCompanionDefaultOutfit(id)]))
  return {
    version: STORAGE_VERSION,
    historiesRevision: 0,
    historiesRevisions: Object.fromEntries(characterIds.map(id => [id, 0])),
    active: defaultCharacterId,
    histories: Object.fromEntries(characterIds.map(id => [id, []])),
    conversations: Object.fromEntries(characterIds.map(id => [id, emptyChatConversation()])),
    settings: {
      model: '',
      provider: 'api',
      apiBaseUrl: DEFAULT_CHAT_API_BASE_URL,
      apiModel: DEFAULT_CHAT_API_MODEL,
      apiKey: '',
      webSearchEnabled: false,
      live2dEnabled: false,
      live2dOutfit: defaultOutfits[defaultCharacterId] || '',
      live2dOutfits: defaultOutfits,
      autoVoice: false,
      volume: 80,
      drafts: Object.fromEntries(characterIds.map(id => [id, ''])),
    },
  }
}

export function createChatNormalizeOptions(characterIds: string[]) {
  return {
    characterIds,
    maxMessages: MAX_LOCAL_MESSAGES,
    version: STORAGE_VERSION,
    createMessageId,
    normalizeOutfit: normalizeCompanionOutfit,
  }
}

/** Mark a settled historical message raw so Vue skips deep reactive proxying.
 * Never call on an active streaming assistant message. */
export function markRawMessage(message: ChatMessage): ChatMessage {
  const plain = isReactive(message) ? JSON.parse(JSON.stringify(message)) as ChatMessage : message
  return markRaw(plain)
}

export function markRawMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map(markRawMessage)
}

export function markRawConversation(conversation: ChatConversation): ChatConversation {
  return {
    ...conversation,
    branches: conversation.branches.map(branch => ({
      ...branch,
      messages: markRawMessages(branch.messages),
    })),
  }
}

export function markRawConversations(conversations: Record<string, ChatConversation>): Record<string, ChatConversation> {
  return Object.fromEntries(
    Object.entries(conversations).map(([char, conv]) => [char, markRawConversation(conv)]),
  )
}
