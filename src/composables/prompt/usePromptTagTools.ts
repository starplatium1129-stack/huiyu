import { suppliedTagMeaning } from '@/utils/tagMeaningLabel'
import { createPromptTagDictionary, type PromptTagSource } from '@/utils/promptTagDictionary'
import { computed, ref, watch, type Ref } from 'vue'
import type { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import type { DraftOutfitOverride, DraftReferenceInput } from '@/types/prompt'
import { mutualGroupWithCategory, normalizeKey } from '@/utils/promptPolicy'
import { cloneReferenceInput } from '@/utils/promptBuilderPersistence'
import { wardrobeTokens } from '@/utils/wardrobeContent'
import { everyNonEmpty } from '@/utils/concurrencyContract'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'
import { localizeTagMeaning } from '@/i18n/dataDisplay'
import { uiLocale } from '@/i18n/runtime'

/** All import paths (typing, random, WD14, drafts and Remix) share this state. */
export function usePromptTags(catalog: () => readonly PromptTagSource[], flash: (message: string) => void,
  reference: Ref<DraftReferenceInput | null>, outfit: Ref<DraftOutfitOverride | null>) {
  const manualTags = ref(new Set<string>())
  const tagDictionary = computed(() => createPromptTagDictionary(catalog()))
  watch([() => [...manualTags.value], tagDictionary], ([tags, { canonicalize }]) => {
    const next = new Set(tags.map(canonicalize).filter(Boolean))
    if (next.size !== tags.length || tags.some(tag => !next.has(tag))) { manualTags.value = next; return }
    if (!reference.value) return
    const current = new Set(tags.map(normalizeKey))
    reference.value = cloneReferenceInput({
      ...reference.value,
      tags: reference.value.tags.map(canonicalize).filter(tag => current.has(normalizeKey(tag))),
      characterTokens: reference.value.characterTokens?.map(canonicalize),
      copyrightTokens: reference.value.copyrightTokens?.map(canonicalize),
    })
  }, { flush: 'sync' })

  // Resolve in input order, then publish once. Re-pasting an existing tag unmutes
  // it, but only an actual edit takes ownership away from the reference image.
  function edit(inputs: readonly string[], toggle = false, report = flash) {
    const { canonicalize } = tagDictionary.value
    const unmute = outfit.value?.suppressedTags?.length ? new Set<string>() : null
    const claimed = reference.value ? new Set<string>() : null
    const next = new Set(manualTags.value)
    let added = 0, replaced = 0
    for (const input of inputs) {
      const tag = canonicalize(input)
      unmute?.add(normalizeKey(tag))
      if (!tag || (!toggle && next.has(tag))) continue
      claimed?.add(normalizeKey(tag))
      if (toggle && next.delete(tag)) continue
      const incoming = mutualGroupWithCategory(tag)
      if (incoming) {
        const conflicts: string[] = []
        for (const candidate of next) {
          const hit = mutualGroupWithCategory(candidate)
          if (hit?.category === incoming.category && hit.group !== incoming.group) {
            conflicts.push(candidate)
            next.delete(candidate)
          }
        }
        if (conflicts.length) {
          replaced++
          report(tComposablesPrompt('pttReplacedConflict', { tag, conflicts: conflicts.join(', ') }))
        }
      }
      next.add(tag)
      added++
    }
    if (unmute && outfit.value?.suppressedTags) {
      const suppressedTags = outfit.value.suppressedTags.filter(tag => !unmute.has(normalizeKey(tag)))
      if (suppressedTags.length !== outfit.value.suppressedTags.length) outfit.value = { ...outfit.value, suppressedTags }
    }
    if (added || next.size !== manualTags.value.size) manualTags.value = next
    if (claimed?.size && reference.value) reference.value = cloneReferenceInput(reference.value,
      reference.value.tags.filter(tag => !claimed.has(normalizeKey(canonicalize(tag)))))
    return { added, replaced, dup: inputs.length - added }
  }
  function addManualTag(input: string) {
    const { replaced, added } = edit([input])
    return replaced ? 'replaced' : added ? 'added' : 'duplicate'
  }
  const addManualTags = (inputs: readonly string[], report?: (message: string) => void) => edit(inputs, false, report)
  function toggleManualTag(input: string) { edit([input], true) }
  return { manualTags, tagDictionary, addManualTag, addManualTags, toggleManualTag }
}

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>

/**
 * 绘图页「词条工作台」工具簇（2026-08-22 自 PromptBuilderView 下沉）。
 *
 * 手输模型标签回车添加、chip 中文释义（tagMeaning 字典懒加载，
 * 避免把 ~20KB 纯数据钉进路由主块）、权重色彩热力分级与服装词包整包切换。
 * 词条的增删本体走 pb.toggleManualTag / pb.manualTags，这里只做输入归一
 * 与展示辅助。
 */
export function usePromptTagTools(pb: PromptBuilderStore) {
  // Fetch the offline glossary only for a missing/generic label. Keep both
  // dictionaries behind one async import (also works offline in the desktop bundle).
  type TagMeaningFn = typeof import('@/utils/tagGlossary.mts')['glossaryMeaning']
  const tagMeaningLookup = ref<TagMeaningFn | null>(null)
  let tagMeaningRequested = false
  function stripTagWeight(tag: string): string {
    return tag.replace(/^[\(\{\[]+/, '').replace(/[\)\}\]]+$/, '').replace(/:\s*-?\d+(?:\.\d+)?$/, '').trim()
  }

  function tagMeaning(tag: string, catalogLabel = ''): string {
    const baseTag = stripTagWeight(tag)
    if (uiLocale.value !== 'zh-CN') {
      const localized = localizeTagMeaning(baseTag, '') || localizeTagMeaning(tag, '')
      if (localized) return localized
    }
    catalogLabel = pb.tagDictionary.lookup(tag)?.zhLabel || catalogLabel
    const supplied = suppliedTagMeaning(catalogLabel)
    if (supplied) {
      if (uiLocale.value !== 'zh-CN') return localizeTagMeaning(baseTag, supplied)
      return supplied
    }
    if (!tagMeaningRequested) {
      tagMeaningRequested = true
      void import('@/utils/tagGlossary.mts').then(m => { tagMeaningLookup.value = m.glossaryMeaning }).catch(() => { tagMeaningRequested = false })
    }
    const lookup = tagMeaningLookup.value
    if (!lookup) return uiLocale.value === 'zh-CN' ? (catalogLabel || tag) : baseTag.replace(/_/g, ' ')
    const zhMeaning = lookup(tag).meaning
    if (uiLocale.value !== 'zh-CN') {
      const localized = localizeTagMeaning(baseTag, '')
      if (localized) return localized
      return /[\u4e00-\u9fa5]/.test(zhMeaning) ? baseTag.replace(/_/g, ' ') : zhMeaning
    }
    return zhMeaning
  }

  /** chip 里的多语释义；完全未知的词条不占位，en 模式下与英文 tag 同名时不重复占位 */
  function tagLabel(tag: string, meaning = tagMeaning(tag)): string {
    if (!meaning) return ''
    if (uiLocale.value === 'zh-CN') return /[\u4e00-\u9fa5]/.test(meaning) ? meaning : ''
    const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '')
    const baseNorm = norm(stripTagWeight(tag))
    if (uiLocale.value === 'en') {
      if (/[\u4e00-\u9fff]/.test(meaning)) return ''
      return norm(meaning) === baseNorm ? '' : meaning
    }
    return /[\u3040-\u30ff\u4e00-\u9fff]/.test(meaning) || norm(meaning) !== baseNorm ? meaning : ''
  }

  // replaced 可能是被替换的旧服装族；提示始终描述当前 tokens，展示不回写生成词条。
  const outfitOverrideLabel = computed(() => {
    const labels = (pb.outfitOverride?.tokens ?? []).map(tag => tagLabel(tag)).filter(Boolean)
    const sep = uiLocale.value === 'en' ? ', ' : '、'
    return pb.outfitOverride?.label || [...new Set(labels)].slice(0, 3).join(sep) || tComposablesPrompt('pttNewOutfit')
  })

  /** 词条权重色彩热力等级（NovelAI 视觉分级：强增强、增强、弱化、标准） */
  function tagWeightTier(tag: string): 'strong-boost' | 'boost' | 'reduce' | 'normal' {
    const match = tag.match(/:\s*([0-9.]+)\s*\)/)
    if (match) {
      const val = parseFloat(match[1])
      if (val >= 1.25) return 'strong-boost'
      if (val > 1.05) return 'boost'
      if (val < 0.95) return 'reduce'
    }
    if (/^(\({1,3}|\{{1,3})/.test(tag)) return 'boost'
    if (/^\[{1,3}/.test(tag)) return 'reduce'
    return 'normal'
  }

  /**
   * 输入框回车加词（2026-08-30 UX 审计 P0-3 重写）。
   *
   * ① 支持逗号 / 中文逗号 / 顿号 / 换行分隔。从词典复制
   *    `blue_hair, smile, twintails` 一次回车应得到 3 个词条，
   *    而不是 1 个垃圾词条 `blue_hair,_smile,_twintails`——批量粘贴
   *    是「提示词自主权」最高频的动作，这条不通等于自主权打折。
   * ② 支持已登记别名解析（dof、jk、qipao），不推断站点间的同义词。
   * ③ 用幂等 add 而非 toggle：输入已有词条不再把它删掉。
   */
  function addTag(e: Event, report = pb.flash) {
    if ((e as KeyboardEvent).isComposing || (e as KeyboardEvent).keyCode === 229) return
    const input = e.target as HTMLInputElement
    const parts = input.value.split(/[,，、\r\n]+/).map(s => s.trim()).filter(Boolean)
    if (!parts.length) return
    const { canonicalize } = pb.tagDictionary
    const { added, dup, replaced } = pb.addManualTags(parts.map(tag => {
      const resolved = canonicalize(tag)
      return resolved === tag && /^[\w\s-]+$/.test(tag) && tag !== 'BREAK'
        ? tag.replace(/\s+/g, '_').toLowerCase() : resolved
    }), report)
    input.value = ''
    if (replaced && parts.length > 1) report(tComposablesPrompt('pttBatchProcessed', { total: parts.length, replaced, dup, size: pb.manualTags.size }))
    else if (dup) report(tComposablesPrompt('pttAddedWithDup', { added, dup }))
    else if (added > 1) report(tComposablesPrompt('pttAddedCount', { added }))
  }

  function toggleOutfitBundle(tags: string[]) {
    tags = [...new Set(wardrobeTokens(tags.map(pb.tagDictionary.canonicalize)))]
    if (!tags.length) return
    const next = new Set(pb.manualTags)
    const selected = everyNonEmpty(tags, tag => next.has(tag))
    const incomingOutfitGroups = new Set(tags.flatMap(tag => {
      const hit = mutualGroupWithCategory(tag)
      return hit?.category === 'outfit' ? [hit.group] : []
    }))
    if (!selected && incomingOutfitGroups.size) {
      for (const tag of next) {
        const hit = mutualGroupWithCategory(tag)
        if (hit?.category === 'outfit' && !incomingOutfitGroups.has(hit.group)) next.delete(tag)
      }
    }
    tags.forEach(tag => {
      if (selected) next.delete(tag)
      else next.add(tag)
    })
    pb.manualTags = next
    // Re-adding existing tags only unmutes them and preserves reference ownership.
    if (!selected && pb.outfitOverride?.suppressedTags?.length) pb.addManualTags(tags)
  }

  return { addTag, tagMeaning, tagLabel, outfitOverrideLabel, tagWeightTier, toggleOutfitBundle }
}
