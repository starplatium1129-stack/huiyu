import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { assertStoredChatVersion, chatResetRevision } from '../storage/chatMaintenance.ts'
import { CHAT_MEMORY_KEY } from './storageKeys.ts'
import {
  emptyChatMemoryState as emptyState, normalizeChatMemoryState as normalizeState,
  mergeChatMemoryStates as mergeStates, type ChatMemoryState,
} from './chatMemoryCore.ts'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'
export type { ChatMemoryCharacter, ChatMemoryItem, ChatMemoryState } from './chatMemoryCore.ts'
export { rememberChatFact, editChatFact, removeChatFact, recallChatFacts } from './chatMemoryCore.ts'

const resetStamp = Symbol('chatReset')
function stamp(state: ChatMemoryState): ChatMemoryState {
  if (typeof globalThis.localStorage !== 'undefined') Object.defineProperty(state, resetStamp, { value: chatResetRevision() })
  return state
}
function emptyChatMemoryState(): ChatMemoryState { return stamp(emptyState()) }
export function normalizeChatMemoryState(value: unknown): ChatMemoryState { return stamp(normalizeState(value)) }
export function mergeChatMemoryStates(current: ChatMemoryState, incoming: ChatMemoryState): ChatMemoryState {
  return stamp(mergeStates(current, incoming))
}

export function loadChatMemoryState(): ChatMemoryState {
  try {
    return normalizeChatMemoryState(JSON.parse(localStorage.getItem(CHAT_MEMORY_KEY) || 'null'))
  } catch {
    return emptyChatMemoryState()
  }
}

function saveChatMemoryState(state: ChatMemoryState): void {
  const revision = Reflect.get(state, resetStamp)
  if (revision !== undefined && revision !== chatResetRevision()) throw new Error(tUtilsChatCompanion('chatClearedMemoryStopped'))
  assertStoredChatVersion(CHAT_MEMORY_KEY, 1)
  localStorage.setItem(CHAT_MEMORY_KEY, JSON.stringify(normalizeChatMemoryState(state)))
}

/** Re-read persisted state before editing; a failed write never changes the displayed snapshot. */
export function changeStoredChatMemory(change: (state: ChatMemoryState) => boolean): ChatMemoryState | null {
  const state = normalizeChatMemoryState(JSON.parse(localStorage.getItem(CHAT_MEMORY_KEY) || 'null'))
  if (!change(state)) return null
  const normalized = normalizeChatMemoryState(state)
  saveChatMemoryState(normalized)
  return normalized
}

const MAX_CONTEXT_ITEMS = 4
const MAX_CONTEXT_ITEM_LENGTH = 240
const MAX_CONTEXT_TOTAL_LENGTH = 1000

function memoryContextEntry(value: string): string {
  const clean = value.replace(/[\ud800-\udfff]/gu, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\ufeff\s]+/gu, ' ').trim()
  let text = ''
  for (const character of clean) {
    if (text.length + character.length > MAX_CONTEXT_ITEM_LENGTH) break
    text += character
  }
  return text.trimEnd()
}

export function packChatMemoryContext(settings: readonly string[], facts: readonly string[]): string[] {
  const factEntries = facts.map(memoryContextEntry).filter(Boolean)
  const settingEntries = settings.map(memoryContextEntry).filter(Boolean)
  // User facts and promises always take priority over character profile snippets already present in the persona card.
  const candidates = [...factEntries, ...settingEntries.slice(0, 1)]
  const packed: string[] = []
  let used = 0
  for (const entry of candidates) {
    if (!entry || packed.includes(entry) || used + entry.length > MAX_CONTEXT_TOTAL_LENGTH) continue
    packed.push(entry)
    used += entry.length
    if (packed.length === MAX_CONTEXT_ITEMS) break
  }
  return packed
}
