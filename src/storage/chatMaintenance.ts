import { assertProfileChatVersion, profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { assertChatJsonVersion, CHAT_RESET_KEY } from '../utils/storageKeys.ts'

export function assertStoredChatVersion(key: string, current: number): void {
  if (!assertProfileChatVersion(key, current)) assertChatJsonVersion(localStorage.getItem(key), current)
}

export function chatResetRevision(): string { return localStorage.getItem(CHAT_RESET_KEY) || '' }
