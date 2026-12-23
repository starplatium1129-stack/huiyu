import { shallowReactive } from 'vue'
import {
  CHARACTERS,
  DEFAULT_LIVE2D_OUTFIT,
  DEFAULT_NATSUME_OUTFIT,
  LIVE2D_OUTFITS,
  NATSUME_OUTFITS,
  type CharacterConfig,
} from '../config/characters.ts'
import { tUtilsCompanion } from '../i18n/utilsCompanion.ts'

const NENE_BUILTIN_PROFILE_ID = 'nene-builtin-v1'
const NATSUME_BUILTIN_PROFILE_ID = 'natsume-builtin-v1'

export const DEFAULT_COMPANION_CHARACTER_ID = 'nene'

interface CompanionOutfitDefinition {
  id: string
  label: string
  expression?: string
}

export interface CompanionCharacterDefinition {
  catalogId?: string
  source?: string
  aliases?: string[]
  id: string
  name: string
  shortName: string
  defaultAvatarId: string
  presentation?: CharacterConfig
  emotionProfileId?: string
  personaPrompt?: string
  voiceId?: string
  tags?: string[]
}

export interface CompanionAvatarDefinition {
  id: string
  characterId: string
  name: string
  modelPath: string
  version: string
  profileId: string
  defaultOutfitId?: string
  outfits?: readonly CompanionOutfitDefinition[]
  expressions?: readonly { id: string; label: string; parameterIds?: readonly string[] }[]
  thumbnailUrl?: string
  license?: {
    author?: string
    terms?: string
  }
}

const characters = shallowReactive(new Map<string, CompanionCharacterDefinition>())
const avatars = new Map<string, CompanionAvatarDefinition>()

function initBuiltins(): void {
  const nene = CHARACTERS.nene
  characters.set('nene', {
    id: nene.id,
    name: nene.name,
    get shortName() { return tUtilsCompanion('shortNene') },
    source: 'Sabbat of the Witch',
    // i18n-ignore: multilingual character alias matching table
    aliases: ['Ayachi Nene', '綾地寧々'],
    defaultAvatarId: 'avatar-nene-default',
    presentation: nene,
    emotionProfileId: 'nene',
    voiceId: nene.voice,
    tags: ['studio', 'protagonist'],
  })
  avatars.set('avatar-nene-default', {
    id: 'avatar-nene-default',
    characterId: 'nene',
    get name() { return tUtilsCompanion('defaultPortraitName') },
    modelPath: '/assets/live2d-current/nene/nene.model3.json',
    version: '1.0.0',
    profileId: NENE_BUILTIN_PROFILE_ID,
    defaultOutfitId: DEFAULT_LIVE2D_OUTFIT,
    outfits: LIVE2D_OUTFITS,
  })

  const natsume = CHARACTERS.natsume
  characters.set('natsume', {
    id: natsume.id,
    name: natsume.name,
    get shortName() { return tUtilsCompanion('shortNatsume') },
    source: "Cafe Stella and the Reapers' Butterflies",
    // i18n-ignore: multilingual character alias matching table
    aliases: ['Shiki Natsume', '四季ナツメ'],
    defaultAvatarId: 'avatar-natsume-default',
    presentation: natsume,
    emotionProfileId: 'natsume',
    voiceId: natsume.voice,
    tags: ['studio', 'protagonist'],
  })
  avatars.set('avatar-natsume-default', {
    id: 'avatar-natsume-default',
    characterId: 'natsume',
    get name() { return tUtilsCompanion('defaultPortraitName') },
    modelPath: '/assets/live2d-current/natsume/natsume.model3.json',
    version: '1.0.0',
    profileId: NATSUME_BUILTIN_PROFILE_ID,
    defaultOutfitId: DEFAULT_NATSUME_OUTFIT,
    outfits: NATSUME_OUTFITS,
  })
}

initBuiltins()

export function getCompanionCharacter(id: string): CompanionCharacterDefinition | undefined {
  return characters.get(id)
}

function listCompanionCharacters(): CompanionCharacterDefinition[] {
  return Array.from(characters.values())
}

/** Characters that have enough presentation metadata to appear in production UI. */
export function listCompanionUiCharacters(): CompanionCharacterDefinition[] {
  return listCompanionCharacters().filter(character => Boolean(character.presentation))
}

export function listCompanionCharacterIds(): string[] {
  return listCompanionUiCharacters().map(character => character.id)
}

export function isCompanionCharacterId(value: unknown): value is string {
  return typeof value === 'string' && characters.has(value)
}

export function getCompanionCharacterConfig(id: string): CharacterConfig | undefined {
  return characters.get(id)?.presentation
}

export function forgetChatCard(id: string) {
  if (characters.get(id)?.tags?.includes('chat-card')) characters.delete(id)
}

export function renderChatGreeting(config: CharacterConfig, callName: string): CharacterConfig {
  const replaceMacros = (text: string) =>
    text.includes('{{')
      ? text.replace(/\{\{(char|user)\}\}/gi, (_, key: string) => key.toLowerCase() === 'char' ? config.name : callName.trim() || tUtilsCompanion('defaultUserPronoun'))
      : text
  const greeting = replaceMacros(config.greeting)
  const greetings = config.greetings?.map(replaceMacros)
  if (greeting === config.greeting && !greetings?.some((item, index) => item !== config.greetings?.[index])) return config
  return { ...config, greeting, ...(greetings ? { greetings } : {}) }
}

export function registerCompanionCharacter(character: CompanionCharacterDefinition): void {
  if (!character.id || typeof character.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(character.id)) {
    throw new Error('Invalid companion character ID')
  }
  if (!character.name || typeof character.name !== 'string') {
    throw new Error('Invalid companion character name')
  }
  if (!character.shortName || typeof character.shortName !== 'string') {
    throw new Error('shortName is required')
  }
  if ((!character.defaultAvatarId && !character.tags?.includes('chat-card')) || typeof character.defaultAvatarId !== 'string') {
    throw new Error('defaultAvatarId is required')
  }
  if (character.presentation && (character.presentation.id !== character.id
    || character.presentation.name !== character.name
    || (character.voiceId && character.presentation.voice !== character.voiceId))) {
    throw new Error('Companion presentation identity must match its registry definition')
  }
  characters.set(character.id, character)
}

export function registerCompanionAvatarEntry(avatar: CompanionAvatarDefinition): void {
  avatars.set(avatar.id, avatar)
}

export function getCompanionAvatar(
  characterId: string,
  avatarId?: string,
): CompanionAvatarDefinition | null {
  const character = characters.get(characterId)
  if (!character) return null
  const targetAvatarId = avatarId || character.defaultAvatarId
  const avatar = avatars.get(targetAvatarId)
  if (!avatar || avatar.characterId !== characterId) return null
  return avatar
}

export function getCompanionDefaultOutfit(characterId: string): string {
  return getCompanionAvatar(characterId)?.defaultOutfitId || ''
}

export function listCompanionOutfits(characterId: string): readonly CompanionOutfitDefinition[] {
  return getCompanionAvatar(characterId)?.outfits || []
}

export function normalizeCompanionOutfit(characterId: string, value: unknown): string {
  const outfits = listCompanionOutfits(characterId)
  const candidate = typeof value === 'string' ? value.trim() : ''
  return outfits.some(outfit => outfit.id === candidate)
    ? candidate
    : getCompanionDefaultOutfit(characterId)
}
