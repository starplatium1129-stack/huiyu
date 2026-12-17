import type { ComputedRef, Ref } from 'vue'
import type { useChatStorage } from './useChatStorage'
import type { useVoice } from '../useVoice'
import type { ChatUserProfile } from '@/storage/chatPreferences'
import type { CharacterConfig } from '../../config/characters.ts'
import type { ChatMessage } from './chatStorageState'
import type { ChatRpState } from '@/utils/chatRpSettings'
import type { ChatConnectionOptions, createChatTurnConnection, startTurnWatchdog } from './chatTurnConnection'

export interface ChatFallbackCandidate {
  kind: 'api' | 'host'
  label: string
  baseUrl: string
  model: string
  apiKey: string
}

export type ChatStorage = ReturnType<typeof useChatStorage>
type VoiceController = ReturnType<typeof useVoice>
export type TurnMessages = ReturnType<ChatStorage['messages']>
export type ChatConnectionSnapshot = ReturnType<ReturnType<typeof createChatTurnConnection>['captureConnection']>
export type TurnWatchdog = ReturnType<typeof startTurnWatchdog>
export type TurnEmotionTracker = ReturnType<typeof import('./chatTurnRuntime')['createTurnEmotionTracker']>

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

export interface VoiceTurnMeta {
  mid: string
  voice: string
  character: string
  directJapanese: boolean
}
