// Pure Danbooru tag -> prose/key normalization shared across catalog & prompt layers.
export function proseToken(value: string): string {
  const token = value.trim().replace(/^\((.*):\s*-?\d+(?:\.\d+)?\s*\)$/g, '$1')
    .replace(/^\(([^()]*)\)$/g, '$1').replace(/<lora:[^>]+>/gi, '').replace(/:\s*-?\d+(?:\.\d+)?\s*$/g, '').trim()
  if (!token || /^(?:score_\d+|best_quality|amazing_quality|masterpiece|very_aesthetic|absurdres|newest|highres|highly_detailed|safe|sensitive|nsfw|nene_r18|natsume_r18)$/i.test(token)) return ''
  const readable = token
    .replace(/^ayachi_nene$/i, 'Nene').replace(/^shiki_natsume$/i, 'Natsume')
    .replace(/^nene_witch_canonical$/i, 'witch costume')
    .replace(/^nene_school_uniform$/i, 'navy school uniform')
    .replace(/^nene_sailor_uniform$/i, 'sailor school uniform')
    .replace(/^nene_red_cardigan_uniform$/i, 'school uniform with a red cardigan')
    .replace(/^nene_blue_pajamas$/i, 'blue pajamas')
    .replace(/^nene_green_sleepwear$/i, 'green sleepwear')
    .replace(/^nene_bat_dress$/i, 'black bat-themed dress')
    .replace(/^nene_black_dress$/i, 'black dress')
    .replace(/^natsume_cafe_uniform$/i, 'cafe maid uniform')
    .replace(/^natsume_pink_cafe_uniform$/i, 'pink cafe maid uniform')
    .replace(/^natsume_official_qipao$/i, 'official qipao')
    .replace(/^natsume_maid_uniform$/i, 'maid uniform')
    .replace(/^natsume_winter_coat$/i, 'winter coat')
    .replace(/^natsume_sleepwear$/i, 'sleepwear')
    .replace(/^nene_holding_marriage_contract$/i, 'Nene is holding a marriage contract')
    .replace(/^nene_interlacing_fingers_with_viewer$/i, "Nene is interlacing her fingers with the viewer's")
    .replace(/^natsume_fixing_nene_hair_ornament$/i, "Natsume is fixing Nene's hair ornament")
  if (!readable) return ''
  if (/^(?:nene|natsume)_/i.test(readable)) return ''
  return readable.replace(/_/g, ' ').replace(/\b1girl\b/gi, 'one girl').replace(/\b1boy\b/gi, 'one man').replace(/\b2people\b/gi, 'two people').replace(/\bsolo\b/gi, 'alone')
}

// 纯函数结果缓存：批量编译会对同一词条反复规范化；超过上限整体清空，避免长会话无限增长。
const PROSE_KEYS = new Map<string, string>()

export function normalizeProseKey(value: string): string {
  const input = String(value || '')
  const cached = PROSE_KEYS.get(input)
  if (cached !== undefined) return cached
  if (PROSE_KEYS.size >= 20000) PROSE_KEYS.clear()
  const key = computeProseKey(input)
  PROSE_KEYS.set(input, key)
  return key
}

function computeProseKey(input: string): string {
  return input
    .replace(/^\(+|\)+$/g, '')
    .replace(/:\s*-?\d+(?:\.\d+)?\s*$/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
}
