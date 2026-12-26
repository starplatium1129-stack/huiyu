import type { SceneBlueprint } from '../types/scene'
import { inferBlueprintLighting } from './promptDirection.ts'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'
import { localizeBlueprintDescription, localizeBlueprintLocation, localizeBlueprintTitle, localizeSceneCategory } from '../i18n/dataDisplay.ts'
import { uiLocale } from '../i18n/runtime.ts'

interface PopularBlueprintDecision {
  shot: string | null
  lighting: string | null
  composition: string | null
  colorMood: string | null
  size: string
}

const CAMERA_TO_SHOT: Record<string, string> = {
  closeup: 'close', 'close-up': 'close', close_up: 'close', close: 'close',
  'medium shot': 'medium', half_body: 'medium', medium: 'medium',
  'cowboy shot': 'medium', cowboy_shot: 'medium', cowboy: 'medium',
  'wide shot': 'wide', wide_shot: 'wide', full_body: 'wide', wide: 'wide',
  pov: 'pov', 'high angle': 'high', from_above: 'high', 'low angle': 'low',
  from_below: 'low', 'side view': 'side', looking_back: 'turn', 'looking back': 'turn',
}

/** 蓝图 camera 字段漏网短语补映射。 */
const EXTRA_CAMERA_TO_SHOT: ReadonlyArray<readonly [RegExp, string]> = [
  [/cowboy (?:shot)?|cowboy_shot/, 'medium'],
  [/dynamic action (?:shot|angle)|action shot/, 'wide'],
  [/\bfull[ -]body\b/, 'wide'],
  [/couch level|low level/, 'low'],
  [/three quarter/, 'medium'],
  [/upper body/, 'medium'],
  [/intimate (?:dramatic )?angle|dramatic intimate angle/, 'medium'],
  [/back[_ ](?:view|shot)/, 'medium'],
  [/front[_ ]view/, 'medium'],
]

/** 角度词优先于取景词，避免长景别短语覆盖刻意的高低机位。 */
const BLUEPRINT_ANGLE_RE: ReadonlyArray<readonly [RegExp, string]> = [
  [/low angle|from below/, 'low'],
  [/high angle|from above|overhead/, 'high'],
  [/\bpov\b|first-person|first person|主观/, 'pov'],
]

function blueprintAngleShot(cameraText: string): string | null {
  const text = String(cameraText || '').toLowerCase().replace(/[_-]+/g, ' ')
  if (!text) return null
  return BLUEPRINT_ANGLE_RE.find(([pattern]) => pattern.test(text))?.[1] ?? null
}

const CAMERA_SHOT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = Object.keys(CAMERA_TO_SHOT)
  .sort((a, b) => b.length - a.length)
  .map(key => {
    const normalized = key.replace(/[_-]+/g, ' ')
    return [new RegExp(`(?:^|[^a-z0-9])${normalized}(?=$|[^a-z0-9])`), CAMERA_TO_SHOT[key]!] as const
  })

function matchCameraShot(text: string): string | null {
  const lower = text.toLowerCase()
  for (let i = 0; i < CAMERA_SHOT_PATTERNS.length; i++) {
    if (CAMERA_SHOT_PATTERNS[i]![0].test(lower)) return CAMERA_SHOT_PATTERNS[i]![1]
  }
  return null
}

export function inferBlueprintDecisions(blueprint: SceneBlueprint | null): PopularBlueprintDecision {
  if (!blueprint) return { shot: null, lighting: null, composition: null, colorMood: null, size: '832x1216' }
  const angleShot = blueprintAngleShot(blueprint.camera)
  const cameraText = String(blueprint.camera || '').toLowerCase().replace(/[_-]+/g, ' ')
  const shot = angleShot ?? matchCameraShot(cameraText)
    ?? EXTRA_CAMERA_TO_SHOT.find(([pattern]) => pattern.test(cameraText))?.[1]
    ?? null
  return {
    shot,
    lighting: inferBlueprintLighting(blueprint),
    composition: /\bsymmetrical[ _-]composition\b/.test(cameraText) ? 'center'
      : /\brule[ _-]of[ _-]thirds?\b/.test(cameraText) ? 'rule3' : null,
    colorMood: null,
    size: blueprint.recommendedSize || '832x1216',
  }
}

export const RATING_OPTS = [
  { v: 'all', get l() { return tUtilsDrawing('ratingAllFilter') } },
  { v: 'All', get l() { return tUtilsDrawing('ratingAllAges') } },
  { v: 'R15', l: 'R15' },
  { v: 'R18', l: 'R18' },
] as const

const CATEGORY_ORDER = ['all', '现代日常', '温馨日常', '和风奇幻', '奇幻', '泰拉日常', '泰拉都市', '泰拉自然'] // i18n-ignore: canonical data category ids for sort order

export const adultCategoryId = '成人' // i18n-ignore: canonical data category id
export function popularCategoryId(blueprint: SceneBlueprint) { return blueprint.adult ? adultCategoryId : blueprint.category }

export function buildPopularCategories(pool: SceneBlueprint[]) {
  const counts = new Map<string, number>()
  counts.set('all', pool.length)
  for (const blueprint of pool) {
    const key = popularCategoryId(blueprint)
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ id: key === 'all' ? 'all' : key, label: key === 'all' ? tUtilsDrawing('categoryAll') : localizeSceneCategory(key), count }))
    .sort((a, b) => {
      if (a.id === adultCategoryId) return 1
      if (b.id === adultCategoryId) return -1
      const indexA = CATEGORY_ORDER.indexOf(a.id)
      const indexB = CATEGORY_ORDER.indexOf(b.id)
      if (indexA >= 0 || indexB >= 0) {
        const rankA = indexA >= 0 ? indexA : Number.MAX_SAFE_INTEGER
        const rankB = indexB >= 0 ? indexB : Number.MAX_SAFE_INTEGER
        if (rankA !== rankB) return rankA - rankB
      }
      if (a.count !== b.count) return b.count - a.count
      return a.label.localeCompare(b.label, uiLocale.value)
    })
}

export function artistLabel(blueprint: SceneBlueprint): string {
  return blueprint.adultArtistHint?.replace(/^@/, '') ?? ''
}

export function displayBlueprintDescription(blueprint: SceneBlueprint): string {
  const desc = localizeBlueprintDescription(blueprint.id, blueprint.description)
  const title = localizeBlueprintTitle(blueprint.id, blueprint.title)
  const prefix = `[${title}]`
  const zhPrefix = `[${blueprint.title}]`
  if (desc.startsWith(prefix)) return desc.slice(prefix.length).trim()
  if (desc.startsWith(zhPrefix)) return desc.slice(zhPrefix.length).trim()
  return desc
}

export function blueprintContext(blueprint: SceneBlueprint): { source: 'location' | 'description'; text: string } {
  if (uiLocale.value !== 'zh-CN') {
    const localizedLoc = localizeBlueprintLocation(blueprint.id, blueprint.location.trim())
    return { source: 'location', text: localizedLoc }
  }
  const location = blueprint.location.trim()
  const hasChinese = (value: string) => /[\u3400-\u9fff]/.test(value)
  if (!/[a-z]/i.test(location) || hasChinese(location)) return { source: 'location', text: location }

  // Some authored locations are English prompt text; use the existing Chinese story as a display cue.
  const sentence = displayBlueprintDescription(blueprint).split(/[。！？\n]/, 1)[0].trim()
  const clauses = sentence.split(/[，；]/, 2).map(clause => clause.trim()).filter(Boolean)
  const firstClause = clauses[0] || ''
  const cue = firstClause.length >= 6 ? firstClause : clauses.join('，')
  return hasChinese(cue) ? { source: 'description', text: cue } : { source: 'location', text: location }
}

export function sampleRatingOf(blueprint: SceneBlueprint): string {
  if (blueprint.sampleRating === 'SFW') return 'All'
  return blueprint.sampleRating || (blueprint.adult ? 'R18' : 'All')
}
