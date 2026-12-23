import type { ArtworkRecord } from '@/types/artwork'

export const GENERATION_FILTER_FIELDS = ['engine', 'model', 'outfit', 'seed', 'size', 'reviewState'] as const
export type GenerationFilterField = typeof GENERATION_FILTER_FIELDS[number]
// Seed is entered directly. Its exact-match index is independent of menu counts.
export const GENERATION_OPTION_FIELDS = GENERATION_FILTER_FIELDS.filter(field => field !== 'seed')
export type GenerationOptions = Record<typeof GENERATION_OPTION_FIELDS[number], { value: string; label: string }[]>
export type GalleryGenerationConditions = Record<GenerationFilterField, string>
export interface GalleryFilterSnapshot {
  favoriteOnly: boolean
  projectFilter: string
  characterFilter: string
  searchQuery: string
  tagFilter: string
  generation: GalleryGenerationConditions
}
export const UNRECORDED_CONDITION = 'missing'
export const recordedCondition = (value: string): string => `v:${value}`
export const conditionText = (value: string): string => value.startsWith('v:') ? value.slice(2) : ''
export function emptyGenerationConditions(): GalleryGenerationConditions {
  return { engine: '', model: '', outfit: '', seed: '', size: '', reviewState: '' }
}
export function normalizeGenerationConditions(raw: unknown): GalleryGenerationConditions {
  const input = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  return Object.fromEntries(GENERATION_FILTER_FIELDS.map(field => {
    const value = input[field]
    return [field, typeof value === 'string' && (value === UNRECORDED_CONDITION || (value.startsWith('v:') && value.length > 2 && value.length <= 2048)) ? value : '']
  })) as GalleryGenerationConditions
}
export function normalizeGalleryFilterSnapshot(raw: unknown): GalleryFilterSnapshot {
  const input = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const text = (key: string) => typeof input[key] === 'string' ? input[key] as string : ''
  return { favoriteOnly: input.favoriteOnly === true, projectFilter: text('projectFilter'), characterFilter: text('characterFilter'), searchQuery: text('searchQuery'), tagFilter: text('tagFilter'), generation: normalizeGenerationConditions(input.generation) }
}

const savedText = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
export function recordedSeed(value: unknown): string {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? String(value) : ''
  if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) return ''
  return BigInt(value.trim()).toString()
}
function savedSize(item: ArtworkRecord): string {
  const size = savedText(item.size)
  const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(size)
  if (match && Number(match[1]) > 0 && Number(match[2]) > 0) return `${Number(match[1])}x${Number(match[2])}`
  // width/height are measured output pixels (including hires), not generation parameters.
  return size
}
export type GalleryMatches = Map<string, ArtworkRecord[]>

/** Index saved values in display order. A model and a checkpoint can both match the same work. */
export function indexGalleryFilters(items: ArtworkRecord[], tagsFor: (item: ArtworkRecord) => string[]) {
  const fields = Object.fromEntries(GENERATION_FILTER_FIELDS.map(field =>
    [field, new Map<string, ArtworkRecord[]>([[UNRECORDED_CONDITION, []]])])) as Record<GenerationFilterField, GalleryMatches>
  const tags: GalleryMatches = new Map()
  function add(groups: GalleryMatches, key: string, item: ArtworkRecord) {
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  function record(field: GenerationFilterField, item: ArtworkRecord, value: string) {
    add(fields[field], value ? recordedCondition(value) : UNRECORDED_CONDITION, item)
  }
  for (const item of items) {
    for (const tag of tagsFor(item)) add(tags, tag, item)
    const role = savedText(item.characterId) || savedText(item.character), outfit = savedText(item.outfitId)
    const model = savedText(item.model), checkpoint = savedText(item.checkpoint)
    record('engine', item, savedText(item.engine))
    record('model', item, checkpoint || model)
    if (model && checkpoint && model !== checkpoint) record('model', item, model)
    record('outfit', item, role && outfit ? JSON.stringify([role, outfit]) : '')
    record('seed', item, recordedSeed(item.seed))
    record('size', item, savedSize(item))
    record('reviewState', item, ['candidate', 'preferred', 'rejected'].includes(String(item.reviewState)) ? String(item.reviewState) : '')
  }
  return { ...fields, tags }
}
import { tAppArtwork } from '../../i18n/appArtwork.ts'

export function generationConditionLabel(field: GenerationFilterField, selected: string): string {
  if (selected === UNRECORDED_CONDITION) return tAppArtwork('condUnrecorded')
  const value = conditionText(selected)
  if (field === 'engine') return ({ sd: 'SD WebUI', anima: 'Anima', krea2: 'Krea 2' } as Record<string, string>)[value] || value
  if (field === 'reviewState') return ({ candidate: tAppArtwork('condCandidate'), preferred: tAppArtwork('condPreferred'), rejected: tAppArtwork('condRejected') } as Record<string, string>)[value] || value
  if (field === 'outfit') {
    try {
      const pair = JSON.parse(value)
      if (Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === 'string')) return `${pair[0]} · ${pair[1]}`
    } catch { /* An unknown URL selection remains visible with zero matches. */ }
  }
  return value
}
