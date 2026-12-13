import type { DirectorControlKey, DirectorControlSources, DirectorControlValues } from '../types/prompt.ts'

/** Shared token and rating operations; no policy, diagnostics or platform dependencies. */
// 纯函数结果缓存：批量编译会对同一词条反复规范化；超过上限整体清空，避免长会话无限增长。
const NORMALIZED_KEYS = new Map<string, string>()

export function normalizeKey(token: string): string {
  const input = String(token || '')
  const cached = NORMALIZED_KEYS.get(input)
  if (cached !== undefined) return cached
  if (NORMALIZED_KEYS.size >= 20000) NORMALIZED_KEYS.clear()
  const key = computeNormalizedKey(input)
  NORMALIZED_KEYS.set(input, key)
  return key
}

function computeNormalizedKey(input: string): string {
  return input
    .replace(/^\s*\[NEG\]\s*/i, '')
    .replace(/^\s*<lora:|>\s*$/gi, '')
    .replace(/^\s*\(+|\)+\s*$/g, '')
    .replace(/:\s*-?\d+(?:\.\d+)?\s*$/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-/]+/g, '_')
}

export function tokenize(text: string): string[] {
  return String(text || '').split(',').map(token => token.trim()).filter(Boolean)
}

export function splitBreaks(text: string): string[] {
  return String(text || '')
    .replace(/\s*,?\s*\bBREAK\b\s*,?\s*/g, '\u0000BREAK\u0000')
    .split('\u0000BREAK\u0000')
    .map(section => section.trim())
}

export function sceneRating(scene: unknown): 'R18' | 'R15' | 'ALL' {
  const s = (scene ?? {}) as { rating?: unknown; mature?: unknown }
  const rating = String(s.rating || '').toUpperCase()
  if (rating === 'R18' || s.mature) return 'R18'
  if (rating === 'R15') return 'R15'
  return 'ALL'
}

/** Literal tag names are not prompt weighting syntax. Only registered names are escaped. */
const LITERAL_SUFFIX = /^[^()[\]<>\n,]+[ _]\([^()\n,]+\)(?:[ _]\([^()\n,]+\))*$/
const NUMERIC_WEIGHT = /:\s*-?\d+(?:\.\d+)?\s*\)/

function rawLiteralTag(value: string): string {
  const raw = value.trim().replace(/\\([()])/g, '$1')
  return LITERAL_SUFFIX.test(raw) && !NUMERIC_WEIGHT.test(raw) ? raw : ''
}

/** Idempotent on already escaped parentheses; never call this on an entire free-form prompt. */
function escapeLiteralTagParentheses(tag: string): string {
  let result = ''
  let backslashes = 0
  for (const character of tag) {
    if ((character === '(' || character === ')') && backslashes % 2 === 0) result += '\\'
    result += character
    backslashes = character === '\\' ? backslashes + 1 : 0
  }
  return result
}

/** Preserve existing exact-token spelling when an already escaped prompt is compiled again. */
export function escapedLiteralExactTokens(tokens: readonly string[]): string[] {
  return [...new Set(tokens.map(rawLiteralTag).filter(Boolean).map(escapeLiteralTagParentheses))]
}

function matchLiteralTag(tag: string): string {
  return [...tag].map(character => {
    // Accept either raw or already escaped literal parentheses, without accepting a double escape.
    if (character === '(' || character === ')') return `(?:\\\\)?\\${character}`
    return character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }).join('')
}

/**
 * Escape known character names after engine spelling/weight processing. Both source underscore
 * tags and Anima's space spelling are accepted. Unregistered parentheses, outer (tag:weight),
 * BREAK, scores and prose are not interpreted or rewritten here.
 */
export function escapeKnownLiteralTags(text: string, literalTags: readonly string[]): string {
  if (!text.includes('(') || !text.includes(')')) return text
  // Escaping only inserts backslashes, so this prefilter stays valid across replacements.
  // The original pattern still decides spelling, escape depth and token boundaries.
  const searchable = text.replace(/\\/g, '')
  const variants = [...new Set(literalTags.map(rawLiteralTag).filter(Boolean)
    .flatMap(tag => [tag, tag.replace(/_/g, ' ').replace(/\s+/g, ' ')])
    .filter(tag => searchable.includes(tag.replace(/\\/g, ''))))]
    .sort((a, b) => b.length - a.length)
  let result = text
  for (const tag of variants) {
    const pattern = new RegExp(`(^|[^A-Za-z0-9_\\\\])(${matchLiteralTag(tag)})(?=$|[^A-Za-z0-9_])`, 'g')
    result = result.replace(pattern, (_match, prefix: string, name: string) =>
      prefix + escapeLiteralTagParentheses(name))
  }
  return result
}

export const DIRECTOR_CONTROL_KEYS = ['shot', 'lighting', 'composition', 'colorMood'] as const

/** Explicit ownership wins even when a user selected the inherited value or cleared it. */
export function isManualDirectorValue(
  sources: Readonly<DirectorControlSources> | null | undefined,
  key: DirectorControlKey,
  value: string | null | undefined,
  inheritedValue: string | null | undefined,
): boolean {
  const source = sources?.[key]
  if (source) return source === 'manual'
  return Boolean(value && value !== inheritedValue)
}

/** Validate persisted input and detach it from the caller's mutable object. */
export function normalizeDirectorSources(value: unknown): DirectorControlSources {
  const result: DirectorControlSources = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  const input = value as Record<string, unknown>
  for (const key of DIRECTOR_CONTROL_KEYS) {
    const source = input[key]
    if (source === 'scene' || source === 'manual') result[key] = source
  }
  return result
}

export function sceneDirectorSources(): DirectorControlSources {
  return { shot: 'scene', lighting: 'scene', composition: 'scene', colorMood: 'scene' }
}

/** Old drafts/history infer ownership once on restore; live state always keeps explicit sources. */
export function restoreDirectorSources(
  sources: unknown,
  values: DirectorControlValues,
  inherited: DirectorControlValues = {},
): DirectorControlSources {
  const result = normalizeDirectorSources(sources)
  for (const key of DIRECTOR_CONTROL_KEYS) {
    result[key] = isManualDirectorValue(result, key, values[key], inherited[key]) ? 'manual' : 'scene'
  }
  return result
}
