import type { CompanionDetectedEvent } from '@/utils/companionBehavior'
import { CHAT_HISTORY_STORAGE_VERSION } from '@/utils/storageKeys'
import neneCard from '#contracts/nene.json?chat-presentation' with { type: 'json' }
import natsumeCard from '#contracts/natsume.json?chat-presentation' with { type: 'json' }
import { tCharacterConfig, type CharacterConfigMessageKey } from '../i18n/characterConfig.ts'

export interface CharacterConfig {
  id: string
  name: string
  caption: string
  description: string
  image: string
  icon: string
  greeting: string
  greetings?: string[]
  roomCode: string
  roomMood: string
  starters: string[]
  voice: string
  accent: string
  live2dLayout: {
    scale: number
    anchorX: number
    anchorY?: number
    bottomOffset: number
  }
  officialQuote?: string
  officialQuoteCn?: string
  birthday?: string
  bloodType?: string
  height?: string
  threeSizes?: string
}

export const CHARACTERS: Record<string, CharacterConfig> = {
  nene: {
    id: 'nene',
    name: neneCard.data.name,
    get caption() { return tCharacterConfig('charNeneCaption') },
    get description() { return tCharacterConfig('charNeneDesc') },
    image: '/assets/characters/nene-portrait.webp',
    icon: 'nene',
    greeting: neneCard.data.first_mes,
    roomCode: 'ROOM 01 · MOONLIT LIBRARY',
    get roomMood() { return tCharacterConfig('charNeneRoomMood') },
    get starters() {
      return [
        tCharacterConfig('charNeneStarter1'),
        tCharacterConfig('charNeneStarter2'),
        tCharacterConfig('charNeneStarter3'),
      ]
    },
    voice: 'nene',
    accent: '#b784f6',
    live2dLayout: { scale: 1.1, anchorX: 0.5, bottomOffset: 34 },
    officialQuote: '「……あの、さっきのコト……忘れちゃってくださいね？」', // i18n-ignore: verbatim Japanese character quote
    get officialQuoteCn() { return tCharacterConfig('charNeneQuoteTrans') },
    get birthday() { return tCharacterConfig('charNeneBirthday') },
    get bloodType() { return tCharacterConfig('charNeneBlood') },
    height: '154 cm',
    threeSizes: 'B88 (F-Cup) / W58 / H85',
  },
  natsume: {
    id: 'natsume',
    name: natsumeCard.data.name,
    get caption() { return tCharacterConfig('charNatsumeCaption') },
    get description() { return tCharacterConfig('charNatsumeDesc') },
    image: '/assets/characters/natsume-portrait.webp',
    icon: 'natsume',
    greeting: natsumeCard.data.first_mes,
    roomCode: 'ROOM 02 · AFTER HOURS',
    get roomMood() { return tCharacterConfig('charNatsumeRoomMood') },
    get starters() {
      return [
        tCharacterConfig('charNatsumeStarter1'),
        tCharacterConfig('charNatsumeStarter2'),
        tCharacterConfig('charNatsumeStarter3'),
      ]
    },
    voice: 'natsume',
    accent: '#fbb040',
    live2dLayout: { scale: 1, anchorX: 0.5, bottomOffset: 0 },
    officialQuote: '「私を雇えば、もれなく優秀なアルバイトがついてきますよ」', // i18n-ignore: verbatim Japanese character quote
    get officialQuoteCn() { return tCharacterConfig('charNatsumeQuoteTrans') },
    get birthday() { return tCharacterConfig('charNatsumeBirthday') },
    get bloodType() { return tCharacterConfig('charNatsumeBlood') },
    height: '158 cm',
    threeSizes: 'B82 (C-Cup) / W57 / H82',
  },
}

export const LIVE2D_OUTFITS = [
  { id: 'school', get label() { return tCharacterConfig('outfitSchool') }, expression: 'expression1' },
  { id: 'casual', get label() { return tCharacterConfig('outfitCasual') }, expression: 'expression2' },
  { id: 'sleepwear', get label() { return tCharacterConfig('outfitSleepwear') }, expression: 'expression3' },
  { id: 'cosplay', get label() { return tCharacterConfig('outfitCosplay') }, expression: 'expression4' },
  { id: 'witch', get label() { return tCharacterConfig('outfitWitch') }, expression: 'expression5' },
] as const

type Live2DOutfitId = typeof LIVE2D_OUTFITS[number]['id']
export const DEFAULT_LIVE2D_OUTFIT: Live2DOutfitId = 'school'

/** 夏目只有源模型自带的咖啡店制服；互动 motion 的临时叠层不属于可选换装。 */
export const NATSUME_OUTFITS = [
  {
    id: 'natsume-cafe', get label() { return tCharacterConfig('outfitNatsumeCafe') },
  },
] as const

type NatsumeOutfitId = typeof NATSUME_OUTFITS[number]['id']
export const DEFAULT_NATSUME_OUTFIT: NatsumeOutfitId = 'natsume-cafe'

export const STORAGE_KEY = 'aics_chat_v1'
export const STORAGE_VERSION = CHAT_HISTORY_STORAGE_VERSION
export const MAX_LOCAL_MESSAGES = 120

export function createMessageId(): string {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return 'm-' + globalThis.crypto.randomUUID()
  }
  return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

/** 陪伴模式确定性台词：无操作提醒、归来欢迎与事件播报（不调用 LLM，离线可用）。 */
type CompanionEventLineKeys = Record<CompanionDetectedEvent, readonly CharacterConfigMessageKey[]>

const COMPANION_LINE_KEYS: Record<string, { idle: readonly CharacterConfigMessageKey[]; return: readonly CharacterConfigMessageKey[]; events: CompanionEventLineKeys }> = {
  nene: {
    idle: ['compNeneIdle1', 'compNeneIdle2', 'compNeneIdle3'],
    return: ['compNeneReturn1', 'compNeneReturn2'],
    events: {
      'image-ready': ['compNeneImgReady1', 'compNeneImgReady2'],
      'studio-inspiration': ['compNeneInsp1', 'compNeneInsp2'],
      'service-back': ['compNeneSvcBack1', 'compNeneSvcBack2'],
      'service-down': ['compNeneSvcDown1', 'compNeneSvcDown2'],
      'image-files-ready': ['compNeneFilesReady1'],
      'image-files-missing': ['compNeneFilesMissing1'],
    },
  },
  natsume: {
    idle: ['compNatsumeIdle1', 'compNatsumeIdle2', 'compNatsumeIdle3'],
    return: ['compNatsumeReturn1', 'compNatsumeReturn2'],
    events: {
      'image-ready': ['compNatsumeImgReady1', 'compNatsumeImgReady2'],
      'studio-inspiration': ['compNatsumeInsp1', 'compNatsumeInsp2'],
      'service-back': ['compNatsumeSvcBack1', 'compNatsumeSvcBack2'],
      'service-down': ['compNatsumeSvcDown1', 'compNatsumeSvcDown2'],
      'image-files-ready': ['compNatsumeFilesReady1'],
      'image-files-missing': ['compNatsumeFilesMissing1'],
    },
  },
}

export function pickCompanionLine(
  characterId: string,
  kind: 'idle' | 'return' | 'event',
  offset = 0,
  eventKind?: CompanionDetectedEvent,
): string {
  const character = COMPANION_LINE_KEYS[characterId]
  let keys: readonly CharacterConfigMessageKey[] | undefined
  if (kind === 'event' && eventKind) {
    keys = character?.events?.[eventKind]
  } else if (kind === 'idle' || kind === 'return') {
    keys = character?.[kind]
  }
  if (!keys || !keys.length) {
    if (kind === 'idle') return tCharacterConfig('compFallbackIdle')
    if (kind === 'return') return tCharacterConfig('compFallbackReturn')
    return tCharacterConfig('compFallbackEvent')
  }
  return tCharacterConfig(keys[((Math.abs(offset) % keys.length) + keys.length) % keys.length]!)
}
