import { ref } from 'vue'
import { ATMOSPHERE_BOOSTS, STYLE_ERAS, type AtmosphereBoostDef, type StyleEraDef } from '@/config/promptConstants'
import { DRAWING_ATMOSPHERE_BOOSTS_KEY, DRAWING_STYLE_ERA_KEY } from '@/utils/storageKeys'

const validEraIds = new Set(STYLE_ERAS.map(item => item.id))
const validBoostIds = new Set<string>(ATMOSPHERE_BOOSTS.map(item => item.id))

function readStoredStyleEra(): string {
  try {
    const value = localStorage.getItem(DRAWING_STYLE_ERA_KEY)
    return value && validEraIds.has(value) ? value : ''
  } catch {
    return ''
  }
}

function readStoredAtmosphereBoosts(): AtmosphereBoostDef['id'][] {
  try {
    const raw = localStorage.getItem(DRAWING_ATMOSPHERE_BOOSTS_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is AtmosphereBoostDef['id'] => typeof item === 'string' && validBoostIds.has(item))
  } catch {
    return []
  }
}

export const drawingStyleEra = ref<string>(readStoredStyleEra())
export const drawingAtmosphereBoosts = ref<AtmosphereBoostDef['id'][]>(readStoredAtmosphereBoosts())

export function setDrawingStyleEra(id: string) {
  const next = validEraIds.has(id) ? id : ''
  drawingStyleEra.value = next
  try {
    if (next) localStorage.setItem(DRAWING_STYLE_ERA_KEY, next)
    else localStorage.removeItem(DRAWING_STYLE_ERA_KEY)
  } catch { /* ignore storage restrictions */ }
}

export function toggleAtmosphereBoost(id: AtmosphereBoostDef['id']) {
  const current = drawingAtmosphereBoosts.value
  const next = current.includes(id) ? current.filter(item => item !== id) : [...current, id]
  drawingAtmosphereBoosts.value = next
  try {
    if (next.length) localStorage.setItem(DRAWING_ATMOSPHERE_BOOSTS_KEY, JSON.stringify(next))
    else localStorage.removeItem(DRAWING_ATMOSPHERE_BOOSTS_KEY)
  } catch { /* ignore storage restrictions */ }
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
