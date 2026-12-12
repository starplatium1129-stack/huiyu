import { profileLocalStorage } from '../platform/web/profileStorage.ts'
import { COMPANION_CHAT_LIVE_KEY } from '../utils/storageKeys.ts'
import { decodeCompanionChatLiveState, type CompanionChatLiveState } from '../utils/companionChatRelay.ts'

export function readCompanionLiveState(previous: CompanionChatLiveState) {
  const raw = profileLocalStorage.getItem(COMPANION_CHAT_LIVE_KEY)
  return decodeCompanionChatLiveState(JSON.parse(raw || 'null'), previous)
}

export function publishCompanionLiveState(snapshot: CompanionChatLiveState) {
  profileLocalStorage.setItem(COMPANION_CHAT_LIVE_KEY, JSON.stringify(snapshot))
}
