import type { PromptPlan, DrawCapabilities } from '../types/prompt'
import { QUALITY_OR_SCORE_RE } from './promptDiagnostics.ts'
import { splitBreaks, tokenize } from './promptPrimitives.ts'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

/** Classification only: preserve original spelling, literal parentheses and weights in output. */
export function tagKey(token: string): string {
  let value = token.trim()
  const weighted = /^\((.*):\s*-?\d+(?:\.\d+)?\s*\)$/.exec(value)
  if (weighted) value = weighted[1]
  return value.replace(/\\([()])/g, '$1').replace(/[_\s]+/g, ' ').trim().toLowerCase()
}

const ERA_TAG_RE = /^(?:newest|recent|oldest|early|retro artstyle|year \d{4}|\d{4}s)$/i

/** Order tokens already present without adding character or copyright candidates. */
function orderPromptTags(
  plan: PromptPlan,
  tokens: string[],
  stripQuality = false,
  qualityPosition: 'prefix' | 'suffix' = 'prefix',
): string[] {
  const characters = new Set(plan.characterTokens.map(tagKey))
  const copyrights = new Set(plan.copyrightTokens.map(tagKey))
  const artists = new Set(plan.artists.flatMap(tokenize).map(tagKey))
  const quality = new Set(plan.quality.map(tagKey))
  const rating = new Set(plan.rating.map(tagKey))
  const groups: string[][] = Array.from({ length: 8 }, () => [])
  for (const token of tokens) {
    const key = tagKey(token)
    const isEra = ERA_TAG_RE.test(key)
    const isQuality = quality.has(key) || QUALITY_OR_SCORE_RE.test(key.replace(/ /g, '_'))
    if (stripQuality && isQuality) continue
    const group = (isQuality || isEra) ? (qualityPosition === 'suffix' ? 7 : 0)
      : rating.has(key) || /^(?:safe|general|sensitive|questionable|explicit|nsfw|r[\s_-]?(?:18|15))$/i.test(key) ? 1
      : /^(?:\d+\+?(?:girls?|boys?|others?|people)|solo|multiple girls|multiple boys|no humans)$/.test(key) ? 2
      : characters.has(key) ? 3
      : copyrights.has(key) ? 4
      : artists.has(key) || key.startsWith('@') ? 5 : 6
    groups[group].push(token)
  }
  return groups.flat()
}

/** Anima's six sections; BREAK keeps its existing character scope. Prose is rendered separately. */
export function orderedAnimaTags(
  plan: PromptPlan,
  tags: string[],
  stripQuality = false,
  qualityPosition: 'prefix' | 'suffix' = 'prefix',
): string {
  const sections = splitBreaks(tags.join(', ')).map(tokenize)
  sections[0].push(...plan.copyrightTokens)
  return sections.map(tokens => orderPromptTags(plan, tokens, stripQuality, qualityPosition).join(', ')).filter(Boolean).join(' BREAK ')
}

export interface PromptPreviewContext {
  format: DrawCapabilities['promptFormat']
  characterTokens: readonly string[]
  copyrightTokens: readonly string[]
  qualityTokens: readonly string[]
  artists: readonly string[]
}

type LayerId = 'quality' | 'identity' | 'artist' | 'visual' | 'prose'
interface PreviewGroup { label?: string; kind?: 'character' | 'copyright'; tokens: string[] }
export interface PromptPreviewLayer {
  id: LayerId
  number: string
  label: string
  empty: string
  groups: PreviewGroup[]
  prose?: string
}

/** Display the actual compiled text. Metadata classifies only tokens already
 * present; preview grouping never adds, reformats or reorders the sent prompt. */
export function promptPreviewScopes(positive: string, context: PromptPreviewContext): PromptPreviewLayer[][] {
  if (context.format === 'natural-language') return [[{
    id:'prose', number:'01', label: tUtilsDrawing('animaProseLabel'), empty: tUtilsDrawing('animaProseEmpty'), groups:[], prose:positive,
  }]]
  const [tagLine = '', ...caption] = positive.split('\n')
  const characters = new Set(context.characterTokens.map(tagKey))
  const copyrights = new Set(context.copyrightTokens.map(tagKey))
  const artists = new Set(context.artists.flatMap(tokenize).map(tagKey))
  const quality = new Set(context.qualityTokens.map(tagKey))
  const scopes = splitBreaks(tagLine)
  return scopes.map((scope, scopeIndex): PromptPreviewLayer[] => {
    const qualityTags: string[] = [], characterTags: string[] = [], copyrightTags: string[] = []
    const artistTags: string[] = [], visualTags: string[] = []
    for (const token of tokenize(scope)) {
      const key = tagKey(token)
      if (quality.has(key) || QUALITY_OR_SCORE_RE.test(key.replace(/ /g,'_')) || ERA_TAG_RE.test(key)
        || /^(?:safe|general|sensitive|questionable|explicit|nsfw|r[\s_-]?(?:18|15))$/i.test(key)) qualityTags.push(token)
      else if (/^(?:\d+\+?(?:girls?|boys?|others?|people)|solo|multiple girls|multiple boys|no humans)$/.test(key)
        || characters.has(key)) characterTags.push(token)
      else if (copyrights.has(key)) copyrightTags.push(token)
      else if (artists.has(key) || key.startsWith('@')) artistTags.push(token)
      else visualTags.push(token)
    }
    return [
      { id:'quality', number:'01', label: tUtilsDrawing('animaQualityLabel'), empty: tUtilsDrawing('animaQualityEmpty'), groups:[{ tokens:qualityTags }] },
      { id:'identity', number:'02', label: tUtilsDrawing('animaIdentityLabel'), empty: tUtilsDrawing('animaIdentityEmpty'), groups:[
        { label: tUtilsDrawing('animaCharacterLabel'), kind:'character', tokens:characterTags }, { label: tUtilsDrawing('animaCopyrightLabel'), kind:'copyright', tokens:copyrightTags },
      ] },
      { id:'artist', number:'03', label: tUtilsDrawing('animaArtistLabel'), empty: tUtilsDrawing('animaArtistEmpty'), groups:[{ tokens:artistTags }] },
      { id:'visual', number:'04', label: tUtilsDrawing('animaVisualLabel'), empty: tUtilsDrawing('animaVisualEmpty'), groups:[{ tokens:visualTags }] },
      { id:'prose', number:'05', label: tUtilsDrawing('animaNaturalLabel'), empty: tUtilsDrawing('animaNaturalEmpty'), groups:[],
        prose:scopeIndex === scopes.length - 1 ? caption.join('\n').trim() : '' },
    ]
  })
}
