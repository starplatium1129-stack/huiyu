import { lookupExactTagMeaning } from './tagMeaningExact.ts'
import {
  tagGlossaryWordZh,
  tTagGlossaryWord,
  type TagGlossaryWordKey,
} from '../i18n/tagGlossaryWord.ts'
import { uiLocale } from '../i18n/runtime.ts'

// Load both offline dictionaries in this one optional chunk. It must not import the drawing store.
import wd14ZhRaw from './tagMeaningZh.json' with { type: 'json' }
const WD14_ZH: Record<string, string> = wd14ZhRaw
import tagDictionary from '../../data/tags-dictionary.json' with { type: 'json' }

function lookupWordMeaning(word: string): string | undefined {
  if (!Object.hasOwn(tagGlossaryWordZh, word)) return undefined
  return tTagGlossaryWord(word as TagGlossaryWordKey)
}

function cleanTag(tag: string): string {
  let raw = String(tag || '')
    .replace(/^\s*<lora:|>\s*$/gi, '')
    .trim()
  // 仅当整词被括号整体包裹时才剥括号（如 (masterpiece:1.2) 加权语法）；
  // WD14 角色词尾的 (fate)/(genshin_impact) 等括号是词条的一部分，不能剥。
  const weight = /:\s*[+-]?(?:\d*\.)?\d+\s*$/
  raw = raw.replace(weight, '').trim()
  while (raw.startsWith('(') && raw.endsWith(')')) {
    let depth = 0, escaped = false, wrapsWhole = true
    for (let index = 0; index < raw.length; index++) {
      const character = raw[index]
      if (escaped) { escaped = false; continue }
      if (character === '\\') { escaped = true; continue }
      if (character === '(') depth++
      if (character === ')') depth--
      if (depth === 0 && index < raw.length - 1) { wrapsWhole = false; break }
    }
    if (!wrapsWhole || depth !== 0) break
    // Each pass shortens the input; nested emphasis/weights cannot loop indefinitely.
    raw = raw.slice(1, -1).replace(weight, '').trim()
  }
  // Decode literal parentheses only after peeling syntax, solely for display lookup.
  return raw.replace(/\\([()])/g, '$1').trim().toLowerCase().replace(/[\s_\-/]+/g, '_')
}

const PREPOSITION_WORDS = new Set([
  'of', 'on', 'at', 'in', 'the', 'a', 'an', 'to', 'for', 'with', 'from', 'by', 'into', 'under', 'over', 'behind',
])

function formatNaturalTitle(tag: string): string {
  const words = cleanTag(tag).split('_').filter(Boolean)
  if (!words.length) return String(tag || '').trim()
  return words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
}

export interface TagMeaningResult {
  meaning: string
  coverage: 'full' | 'partial' | 'english'
}

/** Display coverage, not a claim that word-by-word glosses are accurate translations. */
export function glossaryMeaning(tag: string): TagMeaningResult {
  const locale = uiLocale.value
  const whole = (meaning: string): TagMeaningResult => {
    if (locale === 'en') return { meaning, coverage: 'full' }
    if (locale === 'ja') {
      return { meaning, coverage: /[\u3040-\u30ff\u4e00-\u9fff]/.test(meaning) ? 'full' : 'english' }
    }
    return { meaning, coverage: /[\u4e00-\u9fa5]/.test(meaning) ? 'full' : 'english' }
  }
  const normalized = cleanTag(tag)

  if (locale === 'zh-CN') {
    // 分片权威字典优先：分片维护的中文直接作为最高权威单一真相源
    const fromDict = (tagDictionary.meanings as Record<string, string>)[normalized]
    if (fromDict) return whole(fromDict)

    // 只查已审核目录别名的中文，不把别名目标（可能是一组 tokens）回写到提示词。
    const alias = (tagDictionary.aliases as Record<string, string>)[normalized]
    const aliasMeaning = alias && (tagDictionary.meanings as Record<string, string>)[cleanTag(alias)]
    if (aliasMeaning) return whole(aliasMeaning)
  }

  const exactMeaning = lookupExactTagMeaning(normalized)
  if (exactMeaning) return whole(exactMeaning)

  // WD14 反推高频词整词命中（2026-08-29）：只做整词精确匹配，不参与逐词回退
  if (locale === 'zh-CN' && WD14_ZH[normalized]) return whole(WD14_ZH[normalized])

  // 整词优先：词表里的复合词（convenience_store、winter_coat…）先整体命中，
  // 否则回退到逐词翻译
  const wordExact = lookupWordMeaning(normalized)
  if (wordExact) return whole(wordExact)

  if (locale === 'en') {
    return { meaning: formatNaturalTitle(tag), coverage: 'full' }
  }

  const words = normalized.split('_').filter(Boolean)
  // 如果包含介词短语（如 depth_of_field、standing_on_tiptoe 等未在精选表收录的短语），
  // 逐词直接拼接必然导致机翻车祸，此时优雅回退为自然英文标题
  const hasPreposition = words.some(w => PREPOSITION_WORDS.has(w))
  if (hasPreposition) {
    return { meaning: formatNaturalTitle(tag), coverage: 'english' }
  }

  const translated = words.map(word => lookupWordMeaning(word))
  const translatedCount = translated.filter(Boolean).length
  const separator = locale === 'ja' ? '・' : ' · '
  // 只有当所有实词均有翻译，或者词数<=3且未翻译单词仅1个时，才进行平滑拼接
  if (translatedCount === words.length || (words.length <= 3 && translatedCount >= words.length - 1 && translatedCount >= 1)) {
    return {
      meaning: translated.map((meaning, index) => meaning || words[index]).join(separator),
      coverage: translatedCount === words.length ? 'full' : 'partial',
    }
  }

  return { meaning: formatNaturalTitle(tag), coverage: 'english' }
}
