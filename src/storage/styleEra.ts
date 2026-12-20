import { profileSelection } from './profileSelection'
import { ATMOSPHERE_BOOSTS, STYLE_ERAS, type AtmosphereBoostDef, type StyleEraDef } from '@/config/promptConstants'
import { DRAWING_ATMOSPHERE_BOOSTS_KEY, DRAWING_STYLE_ERA_KEY } from '@/utils/storageKeys'

const validEraIds = new Set(STYLE_ERAS.map(item => item.id))
const validBoostIds = new Set<string>(ATMOSPHERE_BOOSTS.map(item => item.id))

const era = profileSelection(DRAWING_STYLE_ERA_KEY, raw => raw && validEraIds.has(raw) ? raw : '')
const atmosphere = profileSelection<AtmosphereBoostDef['id'][]>(DRAWING_ATMOSPHERE_BOOSTS_KEY, raw => {
  if (!raw) return []
  try {
    const ids: unknown = JSON.parse(raw)
    return Array.isArray(ids) ? ids.filter((id): id is AtmosphereBoostDef['id'] => typeof id === 'string' && validBoostIds.has(id)) : []
  } catch { return [] }
})
export const drawingStyleEra = era.value, drawingAtmosphereBoosts = atmosphere.value

export function setDrawingStyleEra(id: string) { era.select(id && validEraIds.has(id) ? id : null) }

export function toggleAtmosphereBoost(id: AtmosphereBoostDef['id']) {
  if (!validBoostIds.has(id)) return
  const current = drawingAtmosphereBoosts.value
  // An empty set still carries the delta against the old selection during a cross-window rebase.
  atmosphere.select(JSON.stringify(current.includes(id) ? current.filter(item => item !== id) : [...current, id]))
}

export function findStyleEra(id = drawingStyleEra.value): StyleEraDef {
  return STYLE_ERAS.find(item => item.id === id) ?? STYLE_ERAS[0]
}

export function styleEraTokens(id = drawingStyleEra.value): string[] {
  const prompt = findStyleEra(id).prompt
  return prompt ? prompt.split(',').map(part => part.trim()).filter(Boolean) : []
}

export function atmosphereBoostTokens(ids: readonly string[] = drawingAtmosphereBoosts.value): string[] {
  if (!ids.length) return []
  const active = new Set(ids)
  return ATMOSPHERE_BOOSTS.filter(item => active.has(item.id)).map(item => item.prompt)
}

export function stripEraConflictingNegative(negative: string, id = drawingStyleEra.value): string {
  const blocked = findStyleEra(id).stripNegative
  if (!blocked?.length || !negative.trim()) return negative
  const blockedSet = new Set(blocked.map(token => token.toLowerCase()))
  return negative
    .split(',')
    .map(part => part.trim())
    .filter(part => part && !blockedSet.has(part.toLowerCase().replace(/_/g, ' ')))
    .join(', ')
}

/** 正向词显式要求巧合遮挡或抽象/泼彩背景时，自动剥离默认负向里会抵消效果的冲突词。 */
export function stripPromptConflictingNegative(negative: string, positive: string): string {
  if (!negative.trim() || !positive.trim()) return negative
  const normalizedPositive = positive.toLowerCase().replace(/_/g, ' ')
  const blocked = new Set<string>()
  if (/\bconvenient censoring\b/.test(normalizedPositive)) {
    blocked.add('censor')
  }
  if (/\b(?:abstract background|multicolored background|paint splatter|sketchy painterly|watercolor brush strokes|pastel shapes)\b/.test(normalizedPositive)) {
    blocked.add('abstract')
    blocked.add('simple background')
  }
  if (!blocked.size) return negative
  return negative
    .split(',')
    .map(part => part.trim())
    .filter(part => {
      if (!part) return false
      const bare = part.toLowerCase().replace(/^[(\[]+|[)\]]+$/g, '').replace(/_/g, ' ').trim()
      return !blocked.has(bare)
    })
    .join(', ')
}

/** Merge era (into quality line) and atmosphere tokens into a compiled MOSS prompt without breaking layout JSON. */
export function applyMossStyleModifiers(
  prompt: string,
  eraTags: readonly string[],
  atmosphereTags: readonly string[],
): string {
  const extras = [...eraTags, ...atmosphereTags].filter(Boolean)
  if (!extras.length || !prompt.trim()) return prompt
  const existing = new Set(
    prompt.split(/[,\n]/).map(token => token.trim().toLowerCase().replace(/_/g, ' ')),
  )
  const missingEra = eraTags.filter(tag => !existing.has(tag.toLowerCase().replace(/_/g, ' ')))
  const missingAtmo = atmosphereTags.filter(tag => !existing.has(tag.toLowerCase().replace(/_/g, ' ')))
  if (!missingEra.length && !missingAtmo.length) return prompt

  // Layout prompt starts with a JSON or structured directive; prepend missing tags safely to the first line.
  const firstBreak = prompt.indexOf('\n')
  const firstLine = firstBreak < 0 ? prompt : prompt.slice(0, firstBreak)
  const rest = firstBreak < 0 ? '' : prompt.slice(firstBreak)
  const isQualityLine = /\b(?:masterpiece|best quality|very aesthetic)\b/i.test(firstLine)
  if (isQualityLine) {
    const mergedFirst = [firstLine.trim(), ...missingEra, ...missingAtmo].filter(Boolean).join(', ')
    return mergedFirst + rest
  }
  const prefix = [...missingEra, ...missingAtmo].join(', ')
  return `${prefix}\n${prompt}`
}
