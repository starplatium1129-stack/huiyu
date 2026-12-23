/**
 * franchiseLabel.ts — 作品（franchise / 作品源）多语言展示名与语言无关分组键（跨页面共享）。
 *
 * 数据源两种形态，首页、角色库、角色档案与绘图选择器共用同一份映射：
 * - characters.json 的 source 写成「公司《中文名 / 英文名》」：
 *     miHoYo《原神 / Genshin Impact》 / TYPE-MOON《Fate/stay night》
 * - popular-characters.json 的 franchise 是纯英文：Genshin Impact / Re:Zero …
 */

import { franchiseCatalogZh, tFranchiseCatalog, type FranchiseCatalogKey } from '../i18n/franchiseCatalog.ts'
import { uiLocale } from '../i18n/runtime.ts'

/** Every catalog franchise must explicitly register a display label. Unknown imports remain identifiable. */
function isFranchiseCatalogKey(source: string): source is FranchiseCatalogKey {
  return Object.hasOwn(franchiseCatalogZh, source)
}

const HAS_HAN = /[\u4e00-\u9fff]/
const HAS_KANA = /[\u3040-\u30ff]/

const normalizeFranchise = (value: string) => value.normalize('NFKC').replace(/[\s:：‐‑–—－-]+/g, '').toLowerCase()
const GROUP_ALIASES: Record<string, string> = {
  'Fate/stay night': 'Fate',
  '命运之夜': 'Fate', // i18n-ignore: canonical Chinese franchise alias for locale-independent grouping
  'Grisaia no Kajitsu': 'Grisaia',
  '灰色的果实': 'Grisaia', // i18n-ignore: canonical Chinese franchise alias for locale-independent grouping
}
const GROUP_KEYS = new Map<string, string>()
const ZH_TO_CANONICAL = new Map<string, FranchiseCatalogKey>()

for (const [key, zhLabel] of Object.entries(franchiseCatalogZh) as [FranchiseCatalogKey, string][]) {
  const canonical = GROUP_ALIASES[key] || key
  GROUP_KEYS.set(normalizeFranchise(key), canonical)
  GROUP_KEYS.set(normalizeFranchise(zhLabel), canonical)
  ZH_TO_CANONICAL.set(normalizeFranchise(zhLabel), key)
}
for (const [alias, canonical] of Object.entries(GROUP_ALIASES)) {
  GROUP_KEYS.set(normalizeFranchise(alias), canonical)
}

function pickBracketPart(parts: string[], inner: string): string {
  const locale = uiLocale.value
  if (locale === 'en') {
    const latin = parts.find(part => !HAS_HAN.test(part) && !HAS_KANA.test(part))
    if (latin) return latin
  } else if (locale === 'ja') {
    const kana = parts.find(part => HAS_KANA.test(part))
    if (kana) return kana
  }
  const han = parts.find(part => HAS_HAN.test(part) && !HAS_KANA.test(part))
  if (han) return han
  const cjk = parts.find(part => HAS_HAN.test(part))
  if (cjk) return cjk
  return inner
}

/** 作品展示名：映射表优先 → 《》内已知作品映射 → 按当前语言取《》分段 → 原文。 */
export function franchiseLabel(source: string): string {
  const raw = String(source || '').trim()
  if (!raw) return ''
  if (isFranchiseCatalogKey(raw)) return tFranchiseCatalog(raw)
  const rawCanonical = ZH_TO_CANONICAL.get(normalizeFranchise(raw))
  if (rawCanonical) return tFranchiseCatalog(rawCanonical)
  // 取最后一对《》（同一出处可能写多个作品，如御坂美琴的
  // 「《魔法禁书目录》/《某科学的超电磁炮》」，角色所属取最后的作品）。
  const brackets = raw.match(/《([^》]+)》/g)
  const bracket = brackets && brackets.length ? brackets[brackets.length - 1] : null
  if (bracket) {
    const inner = bracket.slice(1, -1)
    if (isFranchiseCatalogKey(inner)) return tFranchiseCatalog(inner)
    const parts = inner.split('/').map(part => part.trim()).filter(Boolean)
    for (const part of parts) {
      if (isFranchiseCatalogKey(part)) return tFranchiseCatalog(part)
      const partCanonical = ZH_TO_CANONICAL.get(normalizeFranchise(part))
      if (partCanonical) return tFranchiseCatalog(partCanonical)
    }
    if (!parts.length) return inner
    return pickBracketPart(parts, inner)
  }
  return raw
}

/** Group by work identity, not by author/publisher prefixes or translated spelling. */
export function franchiseKey(source: string): string {
  const raw = String(source || '').trim()
  const brackets = raw.match(/《([^》]+)》/g)
  const inner = brackets?.at(-1)?.slice(1, -1) || raw
  for (const candidate of [raw, inner, ...inner.split('/').map(part => part.trim())]) {
    const key = GROUP_KEYS.get(normalizeFranchise(candidate))
    if (key) return key
  }
  return inner || raw
}
