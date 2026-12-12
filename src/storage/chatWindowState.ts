import { CHAT_STRATA_PROFILE_KEY, CHAT_TURN_KEY, ROOM_PRESENTATION_KEY } from '../utils/storageKeys.ts'

// These keys coordinate windows on the same device and must not sync to a profile.
export function loadSavedStrataProfile(): string {
  try {
    return (localStorage.getItem(CHAT_STRATA_PROFILE_KEY) || '').trim()
  } catch {
    return ''
  }
}

export function saveStrataProfile(value: string) {
  if (value) localStorage.setItem(CHAT_STRATA_PROFILE_KEY, value)
  else localStorage.removeItem(CHAT_STRATA_PROFILE_KEY)
}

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
