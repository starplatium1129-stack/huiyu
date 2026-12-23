import { tAppStudio } from '../../i18n/appStudio.ts'

export const STORY_CHAPTER_VERSION = 1
export const STORY_MAX_LINES = 800
export const STORY_MAX_BYTES = 32 * 1024 * 1024
export const STORY_MAX_ASSET_BYTES = 8 * 1024 * 1024

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'])
const audioTypes = new Set(['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/mp4'])
export type StoryMediaKind = 'image' | 'audio'
export interface StoryMedia { id: string; kind: StoryMediaKind; blob: Blob }
export interface StoryLine {
  id: string
  role: 'user' | 'assistant'
  speaker: string
  text: string
  portraitId?: string
  imageIds: string[]
  audioIds: string[]
  mood?: string
  location?: string
  outfit?: string
  affectionDelta?: number
  affectionScore?: number
}
export interface StoryChapter {
  version: typeof STORY_CHAPTER_VERSION
  id: string
  title: string
  characterId: string
  createdAt: number
  backgroundId?: string
  lines: StoryLine[]
  media: StoryMedia[]
  omittedMedia: number
}

export function storyMediaType(kind: StoryMediaKind, mime: string) {
  const clean = mime.toLowerCase().split(';', 1)[0]!.trim()
  return (kind === 'image' ? imageTypes : audioTypes).has(clean) ? clean : undefined
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown, length: number, allowEmpty = false): value is string =>
  typeof value === 'string' && value.length <= length && (allowEmpty || !!value.trim()) && !value.includes('\0')
const id = (value: unknown): value is string => text(value, 160) && /^[\w:.-]+$/u.test(value)
const validScore = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= -5 && value <= 5

export function decodeStoryChapter(value: unknown): StoryChapter {
  const fail = (): never => { throw new Error(tAppStudio('chapterInvalid')) }
  if (!object(value) || value.version !== STORY_CHAPTER_VERSION || !id(value.id)
    || !text(value.title, 120) || !text(value.characterId, 160)
    || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) || value.createdAt < 0
    || !Array.isArray(value.lines) || value.lines.length < 1 || value.lines.length > STORY_MAX_LINES
    || !Array.isArray(value.media) || value.media.length > STORY_MAX_LINES * 6
    || !Number.isSafeInteger(value.omittedMedia) || Number(value.omittedMedia) < 0) return fail()
  const mediaById = new Map<string, StoryMedia>()
  let totalBytes = 0
  for (const item of value.media) {
    if (!object(item) || !id(item.id) || mediaById.has(item.id) || !['image', 'audio'].includes(String(item.kind))
      || !(item.blob instanceof Blob) || !item.blob.size || item.blob.size > STORY_MAX_ASSET_BYTES
      || !storyMediaType(item.kind as StoryMediaKind, item.blob.type)) return fail()
    totalBytes += item.blob.size
    if (totalBytes > STORY_MAX_BYTES) return fail()
    mediaById.set(item.id, { id: item.id, kind: item.kind as StoryMediaKind, blob: item.blob })
  }
  const reference = (key: unknown, kind: StoryMediaKind): key is string => id(key) && mediaById.get(key)?.kind === kind
  const allReferences = (keys: unknown, kind: StoryMediaKind, max: number): keys is string[] =>
    Array.isArray(keys) && keys.length <= max && keys.every(key => reference(key, kind))
  if (value.backgroundId !== undefined && !reference(value.backgroundId, 'image')) return fail()
  const lines: StoryLine[] = [], seen = new Set<string>()
  for (const raw of value.lines) {
    if (!object(raw) || !id(raw.id) || seen.has(raw.id) || raw.role !== 'user' && raw.role !== 'assistant'
      || !text(raw.speaker, 120) || !text(raw.text, 32_000, true)
      || raw.portraitId !== undefined && !reference(raw.portraitId, 'image')
      || !allReferences(raw.imageIds, 'image', 8) || !allReferences(raw.audioIds, 'audio', 24)
      || raw.affectionDelta !== undefined && !validScore(raw.affectionDelta)
      || raw.affectionScore !== undefined && (!Number.isInteger(raw.affectionScore) || Number(raw.affectionScore) < 0 || Number(raw.affectionScore) > 100)
      || ['mood', 'location', 'outfit'].some(field => raw[field] !== undefined && !text(raw[field], 160))) return fail()
    seen.add(raw.id)
    lines.push({
      id: raw.id, role: raw.role, speaker: raw.speaker, text: raw.text,
      portraitId: raw.portraitId as string | undefined, imageIds: [...raw.imageIds], audioIds: [...raw.audioIds],
      mood: raw.mood as string | undefined, location: raw.location as string | undefined,
      outfit: raw.outfit as string | undefined, affectionDelta: raw.affectionDelta as number | undefined, affectionScore: raw.affectionScore as number | undefined,
    })
  }
  return {
    version: STORY_CHAPTER_VERSION, id: value.id, title: value.title, characterId: value.characterId,
    createdAt: value.createdAt, backgroundId: value.backgroundId as string | undefined,
    lines, media: [...mediaById.values()], omittedMedia: Number(value.omittedMedia),
  }
}

/** Use stable message IDs: a branch mutation never silently shifts the requested interval. */
export function storyMessageRange<T extends { mid: string }>(messages: readonly T[], from: string, to: string): T[] {
  if (!messages.length) throw new Error(tAppStudio('storyEmpty'))
  const first = from ? messages.findIndex(item => item.mid === from) : 0
  const last = to ? messages.findIndex(item => item.mid === to) : messages.length - 1
  if (first < 0 || last < first) throw new Error(tAppStudio('storyRangeChanged'))
  if (last - first + 1 > STORY_MAX_LINES) throw new Error(tAppStudio('storyRangeTooLong', { max: STORY_MAX_LINES }))
  return messages.slice(first, last + 1)
}
export function storyReadingTime(text: string): number {
  return Math.min(10_000, Math.max(1500, 1000 + [...text].length * 95))
}
