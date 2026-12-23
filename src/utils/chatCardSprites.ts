import { isRecord } from './dataRecords.ts'
import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { parseCompanionChatImage } from '@/utils/chatStorageSchema'
import type { CompanionChatImage } from '@/types/companion'
import { CHAT_CARD_SPRITES_KEY } from './storageKeys.ts'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'

export type CardSpriteEmotion = 'neutral' | 'happy' | 'gentle' | 'shy' | 'serious' | 'sad'

interface CardSpriteEmotionMeta {
  id: CardSpriteEmotion
  label: string
  prompt: string
}

export const CARD_SPRITE_EMOTIONS: readonly CardSpriteEmotionMeta[] = [
  {
    id: 'neutral',
    get label() { return tUtilsChatCompanion('spriteEmotionNeutral') },
    prompt: 'upper body portrait, looking at viewer, calm natural expression, soft studio lighting, simple clean pastel background',
  },
  {
    id: 'happy',
    get label() { return tUtilsChatCompanion('spriteEmotionHappy') },
    prompt: 'upper body portrait, looking at viewer, bright warm smile, sparkling happy eyes, soft lighting, simple clean pastel background',
  },
  {
    id: 'gentle',
    get label() { return tUtilsChatCompanion('spriteEmotionGentle') },
    prompt: 'upper body portrait, looking at viewer, gentle affectionate smile, relaxed tender gaze, warm soft lighting, simple clean pastel background',
  },
  {
    id: 'shy',
    get label() { return tUtilsChatCompanion('spriteEmotionShy') },
    prompt: 'upper body portrait, looking at viewer, blushing cheeks, shy flustered expression, slightly averted bashful eyes, soft lighting, simple clean pastel background',
  },
  {
    id: 'serious',
    get label() { return tUtilsChatCompanion('spriteEmotionSerious') },
    prompt: 'upper body portrait, looking at viewer, serious focused expression, steady determined gaze, clean lighting, simple clean pastel background',
  },
  {
    id: 'sad',
    get label() { return tUtilsChatCompanion('spriteEmotionSad') },
    prompt: 'upper body portrait, looking at viewer, melancholic sad expression, glistening eyes, downcast vulnerable mood, soft lighting, simple clean pastel background',
  },
]

export interface CardSpriteRecord {
  appearanceTags: string
  sprites: Partial<Record<CardSpriteEmotion, CompanionChatImage>>
}

type CardSpritesStore = Record<string, CardSpriteRecord>

const VALID_EMOTIONS = new Set<string>(CARD_SPRITE_EMOTIONS.map(item => item.id))

function normalizeCardSpriteRecord(raw: unknown): CardSpriteRecord {
  if (!isRecord(raw)) return { appearanceTags: '', sprites: {} }
  const appearanceTags = typeof raw.appearanceTags === 'string' ? raw.appearanceTags.trim().slice(0, 1200) : ''
  const sprites: Partial<Record<CardSpriteEmotion, CompanionChatImage>> = {}
  if (isRecord(raw.sprites)) {
    for (const [emotion, img] of Object.entries(raw.sprites)) {
      if (!VALID_EMOTIONS.has(emotion)) continue
      const parsed = parseCompanionChatImage(img)
      if (parsed) sprites[emotion as CardSpriteEmotion] = parsed
    }
  }
  return { appearanceTags, sprites }
}

function loadCardSpritesStore(): CardSpritesStore {
  if (typeof globalThis.localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(CHAT_CARD_SPRITES_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return {}
    const store: CardSpritesStore = {}
    for (const [cardId, entry] of Object.entries(parsed)) {
      if (!cardId || cardId.length > 100) continue
      const record = normalizeCardSpriteRecord(entry)
      if (record.appearanceTags || Object.keys(record.sprites).length) {
        store[cardId] = record
      }
    }
    return store
  } catch {
    return {}
  }
}

function saveCardSpritesStore(store: CardSpritesStore): boolean {
  if (typeof globalThis.localStorage === 'undefined') return false
  try {
    localStorage.setItem(CHAT_CARD_SPRITES_KEY, JSON.stringify(store))
    return true
  } catch {
    return false
  }
}

export function getCardSpriteRecord(cardId: string): CardSpriteRecord {
  return loadCardSpritesStore()[cardId] || { appearanceTags: '', sprites: {} }
}

export function setCardAppearanceTags(cardId: string, appearanceTags: string): CardSpriteRecord {
  const store = loadCardSpritesStore()
  const current = store[cardId] || { appearanceTags: '', sprites: {} }
  const next: CardSpriteRecord = {
    ...current,
    appearanceTags: appearanceTags.trim().slice(0, 1200),
  }
  if (!next.appearanceTags && !Object.keys(next.sprites).length) delete store[cardId]
  else store[cardId] = next
  saveCardSpritesStore(store)
  return next
}

export function saveCardSpriteSlot(cardId: string, emotion: CardSpriteEmotion, image: CompanionChatImage): CardSpriteRecord {
  const store = loadCardSpritesStore()
  const current = store[cardId] || { appearanceTags: '', sprites: {} }
  const next: CardSpriteRecord = {
    ...current,
    sprites: { ...current.sprites, [emotion]: image },
  }
  store[cardId] = next
  saveCardSpritesStore(store)
  return next
}

export function removeCardSpriteSlot(cardId: string, emotion: CardSpriteEmotion): CardSpriteRecord {
  const store = loadCardSpritesStore()
  const current = store[cardId] || { appearanceTags: '', sprites: {} }
  const sprites = { ...current.sprites }
  delete sprites[emotion]
  const next: CardSpriteRecord = { ...current, sprites }
  if (!next.appearanceTags && !Object.keys(next.sprites).length) delete store[cardId]
  else store[cardId] = next
  saveCardSpritesStore(store)
  return next
}

const SPRITE_CHANGE_EVENT = 'huiyu-card-sprites-changed'
export function dispatchChatCardSpritesChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SPRITE_CHANGE_EVENT))
}
export function onChatCardSpritesChanged(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(SPRITE_CHANGE_EVENT, listener)
  return () => window.removeEventListener(SPRITE_CHANGE_EVENT, listener)
}
