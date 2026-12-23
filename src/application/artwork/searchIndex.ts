import { artworkTimestamp, parseArtworkRecords } from './artworkRepository.ts'
import type { ArtworkRecord, ArtworkSearchSummary } from '../../types/artwork.ts'
import { apiErrorsText } from '../../i18n/apiErrors.ts'

/** Saved metadata shared by full-text search and exact gallery filters. */
export function artworkTags(item: ArtworkRecord): string[] {
  const tags = new Set<string>()
  for (const source of [item.collectionTags, item.manual_tags, item.tags]) {
    if (!Array.isArray(source)) continue
    for (const value of source) if (typeof value === 'string') tags.add(value.trim())
  }
  tags.delete('')
  return [...tags]
}

export function artworkSearchText(item: ArtworkRecord): string {
  const fields = [item.title, item.sceneTitle, item.scene, item.character, item.characterId, item.story, item.project, item.prompt]
  return fields.filter(part => typeof part === 'string' && part).concat(artworkTags(item)).join(' ').toLowerCase()
}

export function artworkSearchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

/** Local Web/offline search retains five detached summaries, never a full text copy. */
export function searchArtworkRecords(raw: unknown, query: string): ArtworkSearchSummary[] {
  const terms = artworkSearchTerms(query)
  if (!terms.length) return []
  const selected: ArtworkRecord[] = []
  for (const item of parseArtworkRecords(raw)) {
    const text = artworkSearchText(item)
    if (!terms.every(term => text.includes(term))) continue
    selected.push(item)
    selected.sort((a, b) => artworkTimestamp(b) - artworkTimestamp(a))
    selected.length = Math.min(selected.length, 5)
  }
  return structuredClone(parseArtworkSearchSummaries(selected))
}

export function parseArtworkSearchSummaries(raw: unknown): ArtworkSearchSummary[] {
  if (!Array.isArray(raw) || raw.length > 205 || parseArtworkRecords(raw).length !== raw.length) {
    throw new Error(apiErrorsText('searchResponseInvalid'))
  }
  return raw.map(({ id, title, sceneTitle, scene, timestamp, size }) => ({ id, title, sceneTitle, scene, timestamp, size }))
}
