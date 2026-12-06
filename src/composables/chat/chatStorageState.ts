import type { CompanionChatImage, CompanionDrawingDraft } from '@/types/companion'
import { STORAGE_VERSION, MAX_LOCAL_MESSAGES, createMessageId } from '@/config/characters'
import { DEFAULT_CHAT_API_BASE_URL, DEFAULT_CHAT_API_MODEL } from '@/config/chatApi'
import {
  DEFAULT_COMPANION_CHARACTER_ID,
  getCompanionDefaultOutfit,
  normalizeCompanionOutfit,
} from '@/utils/companionRegistry'
import { emptyChatConversation } from '@/utils/chatArchive'

export type ChatProvider = 'local' | 'api' | 'chatgpt' | 'muse' | 'strata'

export interface ChatReplyVariant {
  content: string
  mid: string
  stopped: boolean
  recalledMemories?: string[]
  matchedLore?: string[]
  drawingDrafts?: CompanionDrawingDraft[]
  drawingBatchId?: string
  images?: CompanionChatImage[]
}
export interface ChatMessage extends ChatReplyVariant {
  role: 'user' | 'assistant'
  replyId?: string
  variants?: ChatReplyVariant[]
}
export interface ChatBranch {
  id: string
  name: string
  createdAt: number
  parentId?: string
  forkMessageId?: string
  messages: ChatMessage[]
}
export interface ChatConversation {
  activeId: string
  selectionRevision: number
  branches: ChatBranch[]
}

export interface ChatState {
  version: number
  historiesRevision: number
  historiesRevisions: Record<string, number>
  active: string
  histories: Record<string, ChatMessage[]>
  conversations: Record<string, ChatConversation>
  settings: {
    model: string
    provider: ChatProvider
    apiBaseUrl: string
    apiModel: string
    apiKey: string
    webSearchEnabled: boolean
    live2dEnabled: boolean
    live2dOutfit: string
    live2dOutfits: Record<string, string>
    autoVoice: boolean
    volume: number
    drafts: Record<string, string>
  }
}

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
