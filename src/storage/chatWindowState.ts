import { CHAT_TURN_KEY, ROOM_PRESENTATION_KEY } from '../utils/storageKeys.ts'

// Playback notifications and presentation ownership deliberately stay device-local.
export function notifyChatPlayback() {
  try { localStorage.setItem(CHAT_TURN_KEY, String(Date.now())) } catch { /* optional playback coordination */ }
}

export function claimPresentation(id: string) {
  localStorage.setItem(ROOM_PRESENTATION_KEY, JSON.stringify({ id, ts: Date.now() }))
}

function presentation() {
  return JSON.parse(localStorage.getItem(ROOM_PRESENTATION_KEY) || 'null')
}

export function releasePresentation(id: string) {
  if (presentation()?.id === id) localStorage.removeItem(ROOM_PRESENTATION_KEY)
}

export function presentationRemaining(expiry: number) {
  return Number(presentation()?.ts ?? 0) + expiry - Date.now()
}
