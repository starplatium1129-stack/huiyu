import {
  confirmProfileKeys, profileLocalStorage as localStorage, subscribeProfileKey,
  ensureProfileChatHistory, flushProfileWrites, profileRuntimeActive, refreshProfileStorage,
} from '../platform/web/profileStorage.ts'
import {
  CHAT_MEMORY_KEY, CHAT_ARCHIVE_CHANGED_KEY, CHAT_DRAFT_PREFIX, CHAT_VOLUME_KEY,
  CHAT_ROOM_BG_KEY, CHAT_RP_SETTINGS_KEY, CHAT_SCENE_STATE_KEY, RETIRED_COMPANION_CHAT_KEY, assertChatVersion,
} from '../utils/storageKeys.ts'
import { CHAT_ARCHIVE_KEY } from '../utils/chatArchive'
import { STORAGE_KEY, STORAGE_VERSION } from '../config/characters'
import { tStorageChat } from '../i18n/storageChat.ts'
import type { ChatState } from '../types/chatState'

export const chatProfile = {
  active: profileRuntimeActive,
  flush: flushProfileWrites,
  refresh: () => refreshProfileStorage(),
  loadHistory: ensureProfileChatHistory,
  confirmMemory: () => confirmProfileKeys([CHAT_MEMORY_KEY]),
  onRolePlay: (listener: () => void) => subscribeProfileKey(CHAT_RP_SETTINGS_KEY, listener),
  onScenes: (listener: () => void) => subscribeProfileKey(CHAT_SCENE_STATE_KEY, listener),
  onRoomBackground: (listener: () => void) => subscribeProfileKey(CHAT_ROOM_BG_KEY, listener),
  onArchive: (listener: () => void) => subscribeProfileKey(CHAT_ARCHIVE_KEY, listener),
  onLegacyArchive: (listener: () => void) => subscribeProfileKey(CHAT_ARCHIVE_CHANGED_KEY, listener),
  legacyModel: () => localStorage.getItem('aics_chat_model') || '',
  writePreference(key: string, value: string) {
    if (key !== CHAT_VOLUME_KEY && !key.startsWith(CHAT_DRAFT_PREFIX)) throw new Error(tStorageChat('unknownChatProfile'))
    localStorage.setItem(key, value)
  },
}

export function restoreChatPreferences(settings: ChatState['settings'], characterIds: readonly string[]) {
  const volume = localStorage.getItem(CHAT_VOLUME_KEY)
  if (volume !== null && volume.trim() && Number.isFinite(Number(volume))) {
    settings.volume = Math.max(0, Math.min(100, Math.round(Number(volume))))
  }
  for (const char of characterIds) {
    const draft = localStorage.getItem(CHAT_DRAFT_PREFIX + char)
    if (draft === null) continue
    try {
      const value: unknown = JSON.parse(draft)
      if (typeof value === 'string') settings.drafts[char] = value.slice(0, 16000)
    } catch { /* A malformed preference must not discard legacy history. */ }
  }
}

export function clearMigratedCredential(endpoint: string, pendingLegacyKey: string) {
  // Touch only the matching migration source, never other windows' histories.
  const currentText = localStorage.getItem(STORAGE_KEY)
  if (currentText) {
    const current = JSON.parse(currentText)
    assertChatVersion(current, STORAGE_VERSION)
    if (current.settings?.apiBaseUrl === endpoint && current.settings?.apiKey === pendingLegacyKey) {
      current.settings.apiKey = ''
      localStorage.setItem(STORAGE_KEY, JSON.stringify(current))
    }
  }
}

export function preserveRetiredCompanionChat(raw: unknown) {
  const state = raw as { histories?: Record<string, unknown>; settings?: { drafts?: Record<string, unknown> } } | null
  const history = state?.histories?.raiden_shogun
  const draft = state?.settings?.drafts?.raiden_shogun
  if (!Array.isArray(history) && typeof draft !== 'string') return
  const previous = JSON.parse(localStorage.getItem(RETIRED_COMPANION_CHAT_KEY) || '{}')
  let memories: unknown
  let archive: unknown
  try { memories = JSON.parse(localStorage.getItem(CHAT_MEMORY_KEY) || '{}').byCharacter?.raiden_shogun } catch { /* Keep the original memory store untouched. */ }
  try { archive = JSON.parse(localStorage.getItem(CHAT_ARCHIVE_KEY) || '{}').archived?.raiden_shogun } catch { /* Keep the original archive untouched. */ }
  localStorage.setItem(RETIRED_COMPANION_CHAT_KEY, JSON.stringify({ ...previous, raiden_shogun: { ...previous?.raiden_shogun, history, draft, memories, ...(archive ? { archive } : {}) } }))
}
