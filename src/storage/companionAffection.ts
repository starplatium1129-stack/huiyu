import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { tStorageChat } from '../i18n/storageChat.ts'
import {
  COMPANION_AFFECTION_KEY,
} from '@/utils/storageKeys'

interface CharacterAffectionState {
  score: number
  lastInteractedAt?: number
}

export type AffectionStoreState = Record<string, CharacterAffectionState>

export function loadInitialState(strict = false): AffectionStoreState {
  if (typeof globalThis.localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(COMPANION_AFFECTION_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).flatMap(([key, entry]) => {
        const item = entry as Partial<CharacterAffectionState> | null
        return item && typeof item.score === 'number' && Number.isFinite(item.score)
          ? [[key, { score: Math.max(0, Math.min(100, item.score)), lastInteractedAt: Number(item.lastInteractedAt) || undefined }]] : []
      }))
    }
    if (strict) throw new Error(tStorageChat('affectionInvalid'))
  } catch (err) {
    if (strict) throw err
    console.warn('[useCompanionAffection] Failed to load affection state:', err)
  }
  return {}
}

/** Camp counters need only aggregate interaction metadata, never chat text. */
export function readCompanionAffectionActivity() { return loadInitialState(true) }

export function saveAffection(state: AffectionStoreState) {
  if (typeof globalThis.localStorage === 'undefined') return false
  try {
    localStorage.setItem(COMPANION_AFFECTION_KEY, JSON.stringify(state))
    return true
  } catch (err) {
    console.warn('[useCompanionAffection] Failed to save affection state:', err)
    return false
  }
}
