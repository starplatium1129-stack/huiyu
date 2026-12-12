import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { CHAT_RP_SETTINGS_KEY } from './storageKeys.ts'
import { normalizeChatRpState, type ChatRpState } from './chatRpSettingsDomain.ts'

export * from './chatRpSettingsDomain.ts'

export function loadChatRpState(): ChatRpState {
  try {
    const raw = localStorage.getItem(CHAT_RP_SETTINGS_KEY)
    return normalizeChatRpState(raw ? JSON.parse(raw) : null)
  } catch {
    return normalizeChatRpState(null)
  }
}

export function saveChatRpState(state: ChatRpState): ChatRpState {
  const normalized = normalizeChatRpState(state)
  try {
    localStorage.setItem(CHAT_RP_SETTINGS_KEY, JSON.stringify(normalized))
  } catch {
    /* ignore storage quota failures */
  }
  return normalized
}
