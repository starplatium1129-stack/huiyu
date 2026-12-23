import { WIDE_TOKENS, CLOSE_TOKENS, MID_TOKENS } from './sceneInference.ts'
import { normalizeKey, tokenize, splitBreaks } from './promptPrimitives.ts'
import { resolveDrawCapabilities } from './drawCapabilities.ts'
import type { PromptPart, PromptEngine, ModelProfile } from '../types/prompt.ts'
import { tUtilsDrawing, type UtilsDrawingMessageKey } from '../i18n/utilsDrawing.ts'
export const BANNED_TAGS = [
  'neon', 'glowing', 'oversaturated', 'vivid colors', 'vivid', 'rainbow',
  'high contrast', 'harsh lighting', 'extremely detailed', 'ultra detailed',
]

const BANNED_TAG_PAIRS = BANNED_TAGS.map(
  tag => [tag, normalizeKey(tag), tag.toLowerCase(), tag.toLowerCase().replace(/\s/g, '_')] as const,
)
const ART_DIRECTION_DEFAULTS_CACHE = new Map<string, Set<string>>()
let lastArtText = ''
let lastArtPrefix = ''
let lastArtResult: string[] = []

function artDirectionDefaults(prefix: string): Set<string> {
  let cached = ART_DIRECTION_DEFAULTS_CACHE.get(prefix)
  if (!cached) {
    if (ART_DIRECTION_DEFAULTS_CACHE.size >= 16) ART_DIRECTION_DEFAULTS_CACHE.clear()
    cached = new Set(tokenize(prefix).map(normalizeKey))
    ART_DIRECTION_DEFAULTS_CACHE.set(prefix, cached)
  }
  return cached
}

export function checkArtDirection(text: string, profile?: ModelProfile | null): string[] {
  const source = String(text || '')
  const prefix = profile?.quality_prefix || ''
  if (source === lastArtText && prefix === lastArtPrefix) return [...lastArtResult]
  const lower = source.toLowerCase()
  const modelDefaults = artDirectionDefaults(prefix)
  const matches: string[] = []
  for (const [tag, key, spaced, underscored] of BANNED_TAG_PAIRS) {
    if (!modelDefaults.has(key) && (lower.includes(spaced) || lower.includes(underscored))) {
      matches.push(tag)
    }
  }
  lastArtText = source
  lastArtPrefix = prefix
  lastArtResult = matches
  return [...matches]
}

/** 质量词唯一权威清单（Danbooru 下划线形式）。
 *  三处消费方共用一份，禁止各自维护副本（2026-08-15 审计）：
 *  QUALITY_TOKENS（堆叠计数）与 QUALITY_OR_SCORE_RE（Anima 剥离）均由本清单派生；
 *  UI 分类（PromptHealthPanel）用空格形式派生；Krea 散文净化（promptCompiler）复用。 */
export const QUALITY_WORDS = [
  'masterpiece', 'best_quality', 'amazing_quality', 'very_aesthetic',
  'absurdres', 'newest', 'highres', 'highly_detailed',
] as const

/** 质量词堆叠：WAI0731 官方建议正向只用 3 个左右质量词，
 * 过多或过长的负面会降低成图质量（官方原话）。 */
export const QUALITY_TOKENS: ReadonlySet<string> = new Set(QUALITY_WORDS)

/** 质量词 + score 评分词（Anima 正层剥离用）。 */
export const QUALITY_OR_SCORE_RE = new RegExp(`^(?:${QUALITY_WORDS.join('|')}|score_\\d+)$`, 'i')

/** 同一画面里出现两个以上服装族系会互相打架（校服 vs 泳装 vs 浴衣…） */
const OUTFIT_FAMILIES: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }> = [
  { id: 'diagOutfitSchool', tokens: ['school_uniform', 'sailor_uniform', 'blazer', 'serafuku', 'sailor_shirt', 'pleated_skirt', 'plaid_skirt'] },
  { id: 'diagOutfitSwimsuit', tokens: ['swimsuit', 'school_swimsuit', 'one-piece_swimsuit', 'wet_swimsuit', 'tight_swimsuit', 'bikini', 'triangle_bikini', 'front-tie_bikini', 'front-tie_bikini_top', 'bandeau_bikini', 'criss-cross_bikini', 'micro_bikini', 'string_bikini', 'competitive_swimsuit', 'competition_swimsuit', 'white_competition_swimsuit', 'highleg_swimsuit', 'monokini', 'halterneck_swimsuit', 'wet_white_shirt', 'bikini_under_clothes'] },
  { id: 'diagOutfitKimono', tokens: ['kimono', 'yukata', 'furisode', 'hakama', 'japanese_clothes', 'cheongsam', 'qipao', 'china_dress', 'hanbok'] },
  { id: 'diagOutfitSleepwear', tokens: ['pajamas', 'nightgown', 'sleepwear', 'roomwear', 'sheer_babydoll', 'open-front_negligee', 'silk_slip'] },
  { id: 'diagOutfitMaid', tokens: ['maid', 'maid_apron', 'maid_headdress', 'waitress', 'cafe_uniform'] },
  { id: 'diagOutfitSweater', tokens: ['virgin_killer_sweater', 'backless_sweater', 'turtleneck_sweater', 'ribbed_sweater', 'oversized_sweater', 'off_shoulder_sweater', 'keyhole_sweater', 'sleeveless_turtleneck', 'cleavage_opening'] },
  { id: 'diagOutfitBodysuit', tokens: ['bunny_suit', 'playboy_bunny', 'sheer_bunny_suit', 'reverse_bunny_suit', 'bodysuit', 'sleeveless_bodysuit', 'latex_catsuit', 'skin-tight', 'backless_bodysuit'] },
  { id: 'diagOutfitJersey', tokens: ['oversized_shirt', 'boyfriend_shirt', 'oversized_jersey', 'basketball_jersey', 'sleeveless_jersey'] },
  { id: 'diagOutfitCostume', tokens: ['santa_costume', 'santa_capelet', 'succubus_costume'] },
  { id: 'diagOutfitTowel', tokens: ['naked_apron', 'apron_only', 'bath_towel', 'towel_around_body', 'slipping_towel'] },
]

/** 时间段互斥：夜间场景不该同时出现日间词 */
const TIME_GROUPS: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }> = [
  { id: 'diagTimeDay', tokens: ['morning', 'day', 'daylight', 'daytime', 'noon'] },
  { id: 'diagTimeEvening', tokens: ['afternoon', 'evening', 'sunset', 'dusk', 'golden_hour', 'golden hour'] },
  { id: 'diagTimeNight', tokens: ['night', 'midnight', 'nighttime', 'moonlight', 'night_sky', 'city_lights'] },
]

const NIGHT_TIME_KEYS = new Set((TIME_GROUPS.find(group => group.id === 'diagTimeNight')?.tokens ?? []).map(token => normalizeKey(token)))
const DAY_TIME_KEYS = new Set((TIME_GROUPS.find(group => group.id === 'diagTimeDay')?.tokens ?? []).map(token => normalizeKey(token)))
const DAYLIGHT_LIGHTING_RE = /(?:^|_)(?:sunlight|sunshine|daylight|sunlit)(?:_|$)/

export function nightSceneDaylightHits(input: {
  tokens?: readonly string[]
  prose?: string
  timeOfDay?: string
}): string[] {
  const keys = (input.tokens ?? []).map(token => normalizeKey(token)).filter(Boolean)
  const night = keys.some(key => NIGHT_TIME_KEYS.has(key)) || /夜/.test(input.timeOfDay ?? '')
  if (!night) return []
  const hits = keys.filter(key => DAY_TIME_KEYS.has(key) || DAYLIGHT_LIGHTING_RE.test(key))
  for (const match of (input.prose ?? '').matchAll(/\b(?:sunlight|sunshine|daylight|sunlit)\b/gi)) hits.push(match[0].toLowerCase())
  return [...new Set(hits)]
}

export function formatNightSceneDaylight(hits: readonly string[]): string {
  return tUtilsDrawing('diagNightDaylightWarn', { hits: hits.join(', ') })
}

/** 天气互斥：下雨 vs 晴天 vs 下雪 */
const WEATHER_GROUPS: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }> = [
  { id: 'diagWeatherRain', tokens: ['rain', 'rainy', 'raining', 'rainy_day', 'rainy_night', 'rain_storm'] },
  { id: 'diagWeatherSnow', tokens: ['snow', 'snowing', 'snowy', 'snowstorm'] },
  { id: 'diagWeatherClear', tokens: ['clear_sky', 'sunny', 'sunshine', 'clear_weather'] },
]

/** 主体姿势互斥：站姿 vs 坐姿 vs 躺姿 vs 跪姿 vs 蹲姿 */
const POSE_GROUPS: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }> = [
  { id: 'diagPoseStanding', tokens: ['standing', 'standing_up', 'standing_split'] },
  { id: 'diagPoseSitting', tokens: ['sitting', 'sitting_on_chair', 'sitting_on_bed', 'sitting_on_floor', 'sitting_on_ground', 'seiza', 'lotus_position', 'cross-legged'] },
  { id: 'diagPoseLying', tokens: ['lying', 'lying_on_back', 'lying_on_side', 'lying_on_stomach'] },
  { id: 'diagPoseKneeling', tokens: ['kneeling', 'all_fours'] },
  { id: 'diagPoseSquatting', tokens: ['squatting'] },
]

/** 视角朝向互斥：正面 vs 背面 vs 侧面 */
const VIEWPOINT_GROUPS: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }> = [
  { id: 'diagViewFront', tokens: ['front_view', 'straight-on'] },
  { id: 'diagViewBack', tokens: ['back_view', 'from_behind', 'turned_back', 'looking_back'] },
  { id: 'diagViewSide', tokens: ['profile', 'from_side'] },
]

/** 拍摄角度互斥：俯拍 vs 仰拍 */
const ANGLE_GROUPS: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }> = [
  { id: 'diagAngleAbove', tokens: ['from_above', 'high_angle'] },
  { id: 'diagAngleBelow', tokens: ['from_below', 'low_angle'] },
]

/** 空间环境互斥：室内 vs 室外 */
const ENVIRONMENT_GROUPS: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }> = [
  { id: 'diagEnvIndoor', tokens: ['indoors', 'indoor'] },
  { id: 'diagEnvOutdoor', tokens: ['outdoors', 'outdoor'] },
]

export const FOOTWEAR_AND_LEG_TOKENS: ReadonlySet<string> = new Set([
  'boots', 'shoes', 'sneakers', 'heels', 'sandals', 'socks', 'stockings',
  'thighhighs', 'thigh_highs', 'over_knee_socks', 'knee_socks', 'tights',
  'pantyhose', 'leggings', 'footwear', 'barefoot', 'bare_feet', 'feet',
  'high_heels', 'loafers', 'slippers',
])

export const SHOE_TOKENS: ReadonlySet<string> = new Set([
  'boots', 'shoes', 'sneakers', 'heels', 'sandals', 'high_heels', 'loafers', 'slippers',
])

export const BAREFOOT_TOKENS: ReadonlySet<string> = new Set([
  'barefoot', 'bare_feet',
])

export const CLOSED_EYES_TOKENS: ReadonlySet<string> = new Set([
  'closed_eyes', 'eyes_closed', 'sleeping',
])

export const GAZE_AND_EYE_DETAIL_TOKENS: ReadonlySet<string> = new Set([
  'looking_at_viewer', 'looking_away', 'sparkling_eyes', 'detailed_eyes',
  'glowing_eyes', 'wide_eyes', 'dilated_pupils', 'sparkling_pupils', 'staring',
])

function conflictGroups(groups: Array<{ id: UtilsDrawingMessageKey; tokens: string[] }>, tags: ReadonlySet<string>): string[] {
  const hit = groups.filter(group => group.tokens.some(token => tags.has(token)))
  return hit.length > 1 ? hit.map(group => tUtilsDrawing(group.id)) : []
}

/** 词条目录级互斥：服装 / 时段 / 天气 / 姿势 / 视角 / 角度 / 环境。 */
const MUTUAL_EXCLUSION_GROUPS = [
  ...OUTFIT_FAMILIES,
  ...TIME_GROUPS,
  ...WEATHER_GROUPS,
  ...POSE_GROUPS,
  ...VIEWPOINT_GROUPS,
  ...ANGLE_GROUPS,
  ...ENVIRONMENT_GROUPS,
]

// 词条到互斥组的索引；同一词条出现在多组时保留首个命中组，与逐组查找的顺序一致。
const MUTUAL_GROUP_BY_KEY = new Map<string, UtilsDrawingMessageKey>()
for (const group of MUTUAL_EXCLUSION_GROUPS) {
  for (const token of group.tokens) {
    const key = normalizeKey(token)
    if (!MUTUAL_GROUP_BY_KEY.has(key)) MUTUAL_GROUP_BY_KEY.set(key, group.id)
  }
}

/** 返回 tag 命中的互斥组键（无则 null） */
function mutualGroupOf(tag: string): UtilsDrawingMessageKey | null {
  return MUTUAL_GROUP_BY_KEY.get(normalizeKey(tag)) ?? null
}

/** 互斥组类别。 */
export type MutualGroupCategory = 'outfit' | 'time' | 'weather' | 'pose' | 'viewpoint' | 'angle' | 'environment'

const CATEGORY_LABEL_KEY: Record<MutualGroupCategory, UtilsDrawingMessageKey> = {
  outfit: 'diagCatOutfit',
  time: 'diagCatTime',
  weather: 'diagCatWeather',
  pose: 'diagCatPose',
  viewpoint: 'diagCatViewpoint',
  angle: 'diagCatAngle',
  environment: 'diagCatEnvironment',
}

const MUTUAL_CATEGORY_BY_GROUP: Map<UtilsDrawingMessageKey, MutualGroupCategory> = new Map([
  ...OUTFIT_FAMILIES.map(g => [g.id, 'outfit'] as [UtilsDrawingMessageKey, MutualGroupCategory]),
  ...TIME_GROUPS.map(g => [g.id, 'time'] as [UtilsDrawingMessageKey, MutualGroupCategory]),
  ...WEATHER_GROUPS.map(g => [g.id, 'weather'] as [UtilsDrawingMessageKey, MutualGroupCategory]),
  ...POSE_GROUPS.map(g => [g.id, 'pose'] as [UtilsDrawingMessageKey, MutualGroupCategory]),
  ...VIEWPOINT_GROUPS.map(g => [g.id, 'viewpoint'] as [UtilsDrawingMessageKey, MutualGroupCategory]),
  ...ANGLE_GROUPS.map(g => [g.id, 'angle'] as [UtilsDrawingMessageKey, MutualGroupCategory]),
  ...ENVIRONMENT_GROUPS.map(g => [g.id, 'environment'] as [UtilsDrawingMessageKey, MutualGroupCategory]),
])

export interface MutualGroupHit {
  /** 组名（'泳装' / '夜间' / '雨天' …）。 */
  group: string
  category: MutualGroupCategory
  /** 类别中文标签（'服装' / '时段' / '天气'）。 */
  label: string
}

/**
 * 返回 tag 命中的互斥组及其类别（无则 null）。
 *
 * 与 analyzeParts 的冲突警告共用 MUTUAL_EXCLUSION_GROUPS 同一真相源 —— 反推合并
 * 用它做「写入前消解」，analyzeParts 做「最终兜底警告」，两处判定不会漂移。
 *
 * 注意语义与身份域相反：身份域是**域内互斥**（发色 pink vs blonde 不能共存），
 * 互斥组是**组间互斥**（校服 vs 泳装不能共存），同组内可叠加
 * （school_uniform + pleated_skirt 同属「校服/水手服」，叠加不冲突）。
 */
export function mutualGroupWithCategory(tag: string): MutualGroupHit | null {
  const groupId = mutualGroupOf(tag)
  if (!groupId) return null
  const category = MUTUAL_CATEGORY_BY_GROUP.get(groupId) ?? 'outfit'
  return { group: tUtilsDrawing(groupId), category, label: tUtilsDrawing(CATEGORY_LABEL_KEY[category]) }
}

export interface PromptReport {
  positiveCount: number
  negativeCount: number
  level: 'ok' | 'warn' | 'over'
  label: string
  statusCode?: 'balanced' | 'overloaded' | 'tooLong' | 'sparse'
  warnings: string[]
}

const FACE_CLOSEUP_TOKENS = ['face_focus', 'extreme_close_up', 'close_up_detail', 'macro', 'upper_face'] as const
const FOOTWEAR_LIST = ['boots', 'shoes', 'sneakers', 'heels', 'sandals', 'socks', 'stockings', 'thighhighs', 'thigh_highs', 'over_knee_socks', 'knee_socks', 'tights', 'pantyhose', 'leggings', 'footwear', 'barefoot', 'bare_feet', 'feet'] as const
const FRONT_CHEST_TOKENS = ['cleavage', 'breasts', 'bare_breasts', 'chest', 'necklace', 'neck_tie', 'breast_hold', 'breast_between_cheeks'] as const
const BACK_VIEW_TOKENS = ['back_view', 'turned_back', 'from_behind', 'looking_back'] as const
const BAREFOOT_CONFLICT_SHOES = ['boots', 'shoes', 'sneakers', 'heels', 'sandals'] as const
const EYE_DETAIL_RE = /^(?:sparkling_eyes|detailed_eyes|glowing_eyes|wide_eyes|dilated_pupils|sparkling_pupils)$/
const KREA_WEIGHT_RE = /\(([^()\n]*[a-z][^()\n]*):\s*-?\d+(?:\.\d+)?\s*\)/gi
const KREA_UNDERSCORE_RE = /[a-z0-9]+_[a-z0-9_]+/gi
const KREA_SCORE_QUALITY_RE = new RegExp(`\\b(?:${QUALITY_WORDS.join('|')}|score_\\d+)\\b`, 'gi')
const NON_ASCII_RE = /[^\x20-\x7e\n\r]/
const POSE_CONFLICT_TOKENS = ['standing', 'sitting', 'lying', 'kneeling'] as const

/** 逗号标签数统计（不冒充具体模型 tokenizer）。
 *  engine 可选：传入非 SD 家族时启用引擎契约违规检测（Krea 权重语法/下划线/
 *  score 质量词/负面恒空、Anima 与 Krea 的非 ASCII 混入、负面 token 重复）。 */
export function analyzeParts(parts: PromptPart[], engine?: PromptEngine, profile?: ModelProfile | null): PromptReport {
  const capabilities = resolveDrawCapabilities(engine || 'sd')
  const isNaturalLanguage = capabilities.promptFormat === 'natural-language'
  const positive: string[] = []
  const negative: string[] = []
  let hasBreak = false
  const warnings: string[] = []
  parts.forEach(part => {
    if (/\bBREAK\b/i.test(part.text)) hasBreak = true
    if (part.cls === 'l') return
    const target = part.cls === 'n' ? negative : positive
    splitBreaks(part.text.replace(/^\s*\[NEG\]\s*/i, '')).forEach(section => {
      tokenize(section).forEach(token => {
        if (!/^<lora:/i.test(token)) target.push(normalizeKey(token))
      })
    })
  })
  const framingFamilies = new Set(positive.map(token =>
    WIDE_TOKENS.has(token) ? 'wide' : CLOSE_TOKENS.has(token) ? 'close' : MID_TOKENS.has(token) ? 'mid' : '',
  ).filter(Boolean))
  if (framingFamilies.size > 1) warnings.push(tUtilsDrawing('diagWarnFraming'))
  if (!hasBreak && positive.includes('closed_eyes') && positive.includes('looking_at_viewer')) warnings.push(tUtilsDrawing('diagWarnClosedEyes'))
  if (!hasBreak && POSE_CONFLICT_TOKENS.filter(pose => positive.includes(pose)).length > 1) {
    warnings.push(tUtilsDrawing('diagWarnPose'))
  }
  // ── 镜头可见性与硬冲突（2026-08-30 K2 引擎 §10.1/§10.3 落地）───────────
  // 先确定构图，再删除镜头看不到的细节：特写不写鞋、背面不写正面胸饰、
  // 遮眼不写瞳孔、赤脚与穿鞋互斥、俯拍与仰拍互斥、正面与背面互斥。
  const positiveSet = new Set(positive)
  if (FACE_CLOSEUP_TOKENS.some(t => positiveSet.has(t)) && FOOTWEAR_LIST.some(t => positiveSet.has(t))) {
    warnings.push(tUtilsDrawing('diagWarnCloseupFeet'))
  }
  if (BACK_VIEW_TOKENS.some(t => positiveSet.has(t)) && FRONT_CHEST_TOKENS.some(t => positiveSet.has(t))) {
    warnings.push(tUtilsDrawing('diagWarnBackChest'))
  }
  if (positiveSet.has('closed_eyes') && positive.some(t => EYE_DETAIL_RE.test(t))) {
    warnings.push(tUtilsDrawing('diagWarnClosedEyeDetails'))
  }
  if (positiveSet.has('barefoot') && BAREFOOT_CONFLICT_SHOES.some(t => positiveSet.has(t))) {
    warnings.push(tUtilsDrawing('diagWarnBarefootShoes'))
  }
  if (positiveSet.has('from_above') && positiveSet.has('from_below')) warnings.push(tUtilsDrawing('diagWarnAngleConflict'))
  if (positiveSet.has('front_view') && positiveSet.has('back_view')) warnings.push(tUtilsDrawing('diagWarnViewConflict'))
  const qualityCount = positive.filter(token => QUALITY_TOKENS.has(token)).length
  if (qualityCount > 5) {
    warnings.push(tUtilsDrawing('diagWarnTooManyQuality', { count: qualityCount }))
  }
  const outfitConflict = conflictGroups(OUTFIT_FAMILIES, positiveSet)
  if (outfitConflict.length > 1) {
    warnings.push(tUtilsDrawing('diagWarnOutfitConflict', { items: outfitConflict.join(', ') }))
  }
  const timeConflict = conflictGroups(TIME_GROUPS, positiveSet)
  if (timeConflict.length > 1) {
    warnings.push(tUtilsDrawing('diagWarnTimeConflict', { items: timeConflict.join(', ') }))
  }
  const weatherConflict = conflictGroups(WEATHER_GROUPS, positiveSet)
  if (weatherConflict.length > 1) {
    warnings.push(tUtilsDrawing('diagWarnWeatherConflict', { items: weatherConflict.join(', ') }))
  }
  const negativeSet = new Set(negative)
  const overlap = [...new Set(positive.filter(tag => negativeSet.has(tag)))]
  if (overlap.length) warnings.push(tUtilsDrawing('diagWarnPosNegOverlap', { items: overlap.slice(0, 3).join(', ') }))

  // ── 引擎契约违规检测（2026-08-15 审计新增）──────────────────────────────
  // 输入必须是真实下发文本：usePromptAssembly / usePopularPromptAssembly 的
  // 非 SD 家族已把渲染结果作为单个 part 传入，SD 家族仍传分块 parts。
  const rawPositiveText = parts.filter(part => part.cls !== 'n').map(part => part.text).join('\n')
  const daylight = nightSceneDaylightHits({ tokens: positive, prose: rawPositiveText })
    .filter(hit => DAYLIGHT_LIGHTING_RE.test(normalizeKey(hit)))
  if (daylight.length) warnings.push(formatNightSceneDaylight(daylight))
  if (isNaturalLanguage) {
    const weights = rawPositiveText.match(KREA_WEIGHT_RE) || []
    if (weights.length) warnings.push(tUtilsDrawing('diagWarnKreaWeights', { items: [...new Set(weights)].slice(0, 3).join(', ') }))
    const underscored = rawPositiveText.match(KREA_UNDERSCORE_RE) || []
    if (underscored.length) warnings.push(tUtilsDrawing('diagWarnKreaUnderscore', { items: [...new Set(underscored)].slice(0, 3).join(', ') }))
    const scoreQuality = rawPositiveText.match(KREA_SCORE_QUALITY_RE) || []
    if (scoreQuality.length) warnings.push(tUtilsDrawing('diagWarnKreaQuality', { items: [...new Set(scoreQuality)].slice(0, 3).join(', ') }))
    if (negative.length && !capabilities.negative) warnings.push(tUtilsDrawing('diagWarnKreaNegative'))
  }
  if (capabilities.promptFormat !== 'danbooru') {
    // 换行是标签流/散文的可审计边界（renderPromptPlan anima 分支），不算非 ASCII 混入。
    if (NON_ASCII_RE.test(rawPositiveText)) warnings.push(tUtilsDrawing('diagWarnNonAscii'))
  }
  const duplicateNegatives = [...new Set(negative.filter((token, index) => negative.indexOf(token) !== index))]
  if (duplicateNegatives.length) warnings.push(tUtilsDrawing('diagWarnDupNegative', { items: duplicateNegatives.slice(0, 3).join(', ') }))

  let level: 'ok' | 'warn' | 'over' = 'ok'
  let label = tUtilsDrawing('diagStatusBalanced')
  let statusCode: PromptReport['statusCode'] = 'balanced'
  // Krea 是纯散文：逗号切分出的「片段数」不是 token 数，跳过数量阈值，避免误报信息偏少/过载。
  if (!isNaturalLanguage) {
    if (positive.length > 90) { level = 'over'; label = tUtilsDrawing('diagStatusOverloaded'); statusCode = 'overloaded'; warnings.push(tUtilsDrawing('diagWarnOverloaded')) }
    else if (positive.length > 72) { level = 'warn'; label = tUtilsDrawing('diagStatusTooLong'); statusCode = 'tooLong'; warnings.push(tUtilsDrawing('diagWarnTooLong')) }
    else if (positive.length < 8) { level = 'warn'; label = tUtilsDrawing('diagStatusSparse'); statusCode = 'sparse'; warnings.push(tUtilsDrawing('diagWarnSparse')) }
  }
  const violations = checkArtDirection(parts.map(p => p.text).join(', '), profile)
  if (violations.length) warnings.push(tUtilsDrawing('diagWarnArtSpec', { items: violations.join(', ') }))
  if (warnings.length && level === 'ok') { level = 'warn'; label = warnings[0]; statusCode = undefined }
  if (warnings.length > 2) level = 'over'
  return { positiveCount: positive.length, negativeCount: negative.length, level, label, statusCode, warnings }
}
