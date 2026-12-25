import {
  profileLocalStorage, writeProfileLocal,
  profileLocalStorage as localStorage,
} from '../platform/web/profileStorage.ts'
import { CHAT_PREFERENCES_KEY, CHAT_USER_PROFILE_KEY, CHAT_ROOM_BG_KEY } from '../utils/storageKeys.ts'
import { normalizeChatConnection, type ChatStorageOptions } from '@/utils/chatStorageCore'
import { STORAGE_VERSION } from '@/config/characters'
import { tStorageChat } from '@/i18n/storageChat'
import type { ChatState } from '@/types/chatState'
import {
  parseChatPreferences, chatPreferencesFromState, type ChatPreferences, parseCompanionChatImage,
} from '@/utils/chatStorageSchema'
import type { CompanionChatImage } from '@/types/companion'

export type { ChatPreferences } from '@/utils/chatStorageSchema'
export function readChatPreferences(): ChatPreferences | null {
  const raw = profileLocalStorage.getItem(CHAT_PREFERENCES_KEY)
  return raw === null ? null : parseChatPreferences(JSON.parse(raw))
}

export function createChatPreferences(state: ChatState, options: ChatStorageOptions, onError: (message: string) => void) {
  let latestWrite: Promise<void> | undefined
  const connection = (legacy: () => unknown) => {
    const stored = readChatPreferences()
    return normalizeChatConnection(stored ? { version: STORAGE_VERSION, active: stored.active, settings: stored } : legacy(), profileLocalStorage.getItem('aics_chat_model'), options)
  }
  function overlay(legacy: unknown) {
    const stored = readChatPreferences()
    if (!stored) return legacy
    const raw = legacy && typeof legacy === 'object' ? legacy as Record<string, unknown> : {}
    const old = raw.settings && typeof raw.settings === 'object' ? raw.settings as Record<string, unknown> : {}
    // A legacy credential belongs only to its original endpoint, never a newer preference binding.
    const previous = normalizeChatConnection(raw, '', options)
    const api = raw.api && typeof raw.api === 'object' ? raw.api as Record<string, unknown> : {}
    const key = previous.apiBaseUrl === stored.apiBaseUrl && previous.apiSettingsRevision === stored.apiSettingsRevision
      ? old.apiKey || raw.apiKey || api.apiKey || '' : ''
    return { ...raw, api: undefined, apiKey: undefined, active: stored.active, settings: { ...old, ...stored, apiKey: key } }
  }
  function save(patch: Partial<ChatPreferences>, configured: boolean, apiRevision: string) {
    const current = readChatPreferences() || chatPreferencesFromState(state, configured, apiRevision)
    const next = { ...current, ...patch, live2dOutfits: { ...current.live2dOutfits, ...patch.live2dOutfits } }
    const written = writeProfileLocal(CHAT_PREFERENCES_KEY, JSON.stringify(next))
    latestWrite = written
    void written.catch(() => { if (latestWrite === written) onError(tStorageChat('chatPrefsUnsaved')) })
    return written
  }
  return { connection, overlay, save, confirm: () => latestWrite }
}

type ChatRelationship = 'atelier_owner' | 'friend' | 'confidant' | 'lover'

export interface ChatUserProfile {
  callName: string
  relationship: ChatRelationship
  note: string
}

export const CHAT_RELATIONSHIPS: ReadonlyArray<{ id: ChatRelationship; label: string }> = [
  { id: 'atelier_owner', get label() { return tStorageChat('relOwner') } },
  { id: 'friend', get label() { return tStorageChat('relFriend') } },
  { id: 'confidant', get label() { return tStorageChat('relConfidant') } },
  { id: 'lover', get label() { return tStorageChat('relLover') } },
]

export const EMPTY_CHAT_USER_PROFILE: ChatUserProfile = {
  callName: '',
  relationship: 'atelier_owner',
  note: '',
}

function clean(value: unknown, maxLength: number): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength)
}

export function normalizeChatUserProfile(value: unknown): ChatUserProfile {
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const relationship = CHAT_RELATIONSHIPS.some(option => option.id === record.relationship)
    ? record.relationship as ChatRelationship
    : 'atelier_owner'
  return {
    callName: clean(record.callName, 40),
    relationship,
    note: clean(record.note, 500),
  }
}

export function hasChatUserProfile(profile: ChatUserProfile): boolean {
  return Boolean(profile.callName || profile.note || profile.relationship !== 'atelier_owner')
}

export function loadChatUserProfile(strict = false): ChatUserProfile {
  try {
    return normalizeChatUserProfile(JSON.parse(localStorage.getItem(CHAT_USER_PROFILE_KEY) || 'null'))
  } catch (error) {
    if (strict) throw error
    return { ...EMPTY_CHAT_USER_PROFILE }
  }
}

export function saveChatUserProfile(profile: ChatUserProfile): ChatUserProfile {
  const normalized = normalizeChatUserProfile(profile)
  localStorage.setItem(CHAT_USER_PROFILE_KEY, JSON.stringify(normalized))
  return normalized
}

export interface ChatRoomBackgroundEntry {
  image: CompanionChatImage
  opacity: number
  enabled: boolean
}

export type ChatRoomBackgroundStore = Record<string, ChatRoomBackgroundEntry>

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function clampRoomBackgroundOpacity(value: unknown): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return 0.24
  return Math.max(0.12, Math.min(0.45, Math.round(num * 100) / 100))
}

export function loadChatRoomBackgrounds(): ChatRoomBackgroundStore {
  if (typeof globalThis.localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(CHAT_ROOM_BG_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return {}
    const out: ChatRoomBackgroundStore = {}
    for (const [charId, entry] of Object.entries(parsed)) {
      if (!charId || charId.length > 100 || !isRecord(entry)) continue
      const image = parseCompanionChatImage(entry.image)
      if (!image) continue
      out[charId] = {
        image,
        opacity: clampRoomBackgroundOpacity(entry.opacity),
        enabled: entry.enabled !== false,
      }
    }
    return out
  } catch {
    return {}
  }
}

function saveChatRoomBackgrounds(store: ChatRoomBackgroundStore): boolean {
  if (typeof globalThis.localStorage === 'undefined') return false
  try {
    localStorage.setItem(CHAT_ROOM_BG_KEY, JSON.stringify(store))
    return true
  } catch {
    return false
  }
}

export function setChatRoomBackground(characterId: string, image: CompanionChatImage, opacity?: number): { entry: ChatRoomBackgroundEntry; saved: boolean } {
  const store = loadChatRoomBackgrounds()
  const entry: ChatRoomBackgroundEntry = {
    image,
    opacity: clampRoomBackgroundOpacity(opacity ?? store[characterId]?.opacity ?? 0.24),
    enabled: true,
  }
  store[characterId] = entry
  const saved = saveChatRoomBackgrounds(store)
  return { entry, saved }
}

export async function setConfirmedChatRoomBackground(characterId: string, image: CompanionChatImage) {
  const store = loadChatRoomBackgrounds()
  store[characterId] = {
    image,
    opacity: clampRoomBackgroundOpacity(store[characterId]?.opacity ?? 0.24),
    enabled: true,
  }
  await writeProfileLocal(CHAT_ROOM_BG_KEY, JSON.stringify(store))
  const current = loadChatRoomBackgrounds()[characterId]
  return !!current?.enabled && current.image.path === image.path && current.image.imageId === image.imageId
}

export function updateChatRoomBackground(characterId: string, patch: Partial<Pick<ChatRoomBackgroundEntry, 'opacity' | 'enabled'>>): boolean {
  const store = loadChatRoomBackgrounds()
  const current = store[characterId]
  if (!current) return false
  store[characterId] = {
    ...current,
    ...(patch.opacity !== undefined ? { opacity: clampRoomBackgroundOpacity(patch.opacity) } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
  }
  return saveChatRoomBackgrounds(store)
}

export function clearChatRoomBackground(characterId: string): boolean {
  const store = loadChatRoomBackgrounds()
  if (!store[characterId]) return true
  delete store[characterId]
  return saveChatRoomBackgrounds(store)
}
