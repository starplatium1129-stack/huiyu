import { createPromptTagDictionary, type PromptTagSource } from '@/utils/promptTagDictionary'
import { computed, ref, watch } from 'vue'
import type { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { mutualGroupWithCategory } from '@/utils/promptPolicy'
import { wardrobeTokens } from '@/utils/wardrobeContent'
import { everyNonEmpty } from '@/utils/concurrencyContract'

/** All import paths (typing, random, WD14, drafts and Remix) share this state. */
export function usePromptTags(catalog: () => readonly PromptTagSource[], flash: (message: string) => void) {
  const manualTags = ref(new Set<string>())
  const tagDictionary = computed(() => createPromptTagDictionary(catalog()))
  watch([() => [...manualTags.value], tagDictionary], () => {
    const next = new Set([...manualTags.value].map(tagDictionary.value.canonicalize).filter(Boolean))
    if (next.size !== manualTags.value.size || [...next].some(tag => !manualTags.value.has(tag))) manualTags.value = next
  }, { flush: 'sync' })

  function addManualTag(input: string): 'added' | 'replaced' | 'duplicate' {
    const tag = tagDictionary.value.canonicalize(input)
    const next = new Set(manualTags.value)
    if (!tag || next.has(tag)) return 'duplicate'
    const incoming = mutualGroupWithCategory(tag)
    const replaced = incoming ? [...next].filter(candidate => {
      const existing = mutualGroupWithCategory(candidate)
      return existing?.category === incoming.category && existing.group !== incoming.group
    }) : []
    replaced.forEach(candidate => next.delete(candidate))
    next.add(tag)
    manualTags.value = next
    if (replaced.length) flash(`已用「${tag}」替换冲突词条「${replaced.join('、')}」`)
    return replaced.length ? 'replaced' : 'added'
  }
  function toggleManualTag(input: string) {
    const tag = tagDictionary.value.canonicalize(input)
    if (!manualTags.value.has(tag)) { addManualTag(tag); return }
    manualTags.value = new Set([...manualTags.value].filter(value => value !== tag))
  }
  return { manualTags, tagDictionary, addManualTag, toggleManualTag }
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
  /* ── 词条释义字典（懒加载）───────────────────────────────────────────
   * tagMeaning.mts 是 ~20KB 纯数据字典，只服务词条 chip 的 tooltip 与中文
   * 副标题，静态导入会把它钉进路由主块（当时 146KiB 预算只剩 0.6KiB）。
   * 改为首次调用时动态拉取：字典到位前退回目录中文标签或词条本身，
   * 到位后 ref 触发重渲染补齐释义。 */
  type TagMeaningFn = typeof import('@/utils/tagMeaning.mts')['tagMeaning']
  const tagMeaningLookup = ref<TagMeaningFn | null>(null)
  let tagMeaningRequested = false
  function tagMeaning(tag: string, catalogLabel = ''): string {
    if (!tagMeaningRequested) {
      tagMeaningRequested = true
      void import('@/utils/tagMeaning.mts').then(m => { tagMeaningLookup.value = m.tagMeaning }).catch(() => { tagMeaningRequested = false })
    }
    catalogLabel = pb.tagDictionary.lookup(tag)?.zhLabel || catalogLabel
    const lookup = tagMeaningLookup.value
    if (!lookup) return catalogLabel || tag
    return lookup(tag, catalogLabel)
  }

  /** chip 里的中文释义；完全未知的词条不占位（字典未就绪时同样不占位） */
  function tagLabel(tag: string): string {
    const meaning = tagMeaning(tag)
    if (!/[\u4e00-\u9fa5]/.test(meaning)) return ''
    return meaning
  }

  // replaced 可能是被替换的旧服装族；提示始终描述当前 tokens，展示不回写生成词条。
  const outfitOverrideLabel = computed(() => {
    const labels = (pb.outfitOverride?.tokens ?? []).map(tagLabel).filter(label => label && !/[a-z_]/i.test(label))
    return pb.outfitOverride?.label || [...new Set(labels)].slice(0, 3).join('、') || '新服装'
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
  function addTag(e: Event) {
    if ((e as KeyboardEvent).isComposing || (e as KeyboardEvent).keyCode === 229) return
    const input = e.target as HTMLInputElement
    const parts = input.value
      .split(/[,，、\r\n]+/)
      .map(s => s.trim())
      .filter(Boolean)
    if (!parts.length) return
    let added = 0
    let dup = 0
    let replaced = 0
    for (const tag of parts) {
      const resolved = pb.tagDictionary.canonicalize(tag)
      const canonicalTag = resolved === tag && /^[\w\s-]+$/.test(tag) && tag !== 'BREAK'
        ? tag.replace(/\s+/g, '_').toLowerCase() : resolved
      const outcome = pb.addManualTag(canonicalTag)
      if (outcome === 'duplicate') dup++
      else {
        added++
        if (outcome === 'replaced') replaced++
      }
    }
    input.value = ''
    if (replaced && parts.length > 1) pb.flash(`已处理 ${parts.length} 个输入，其中 ${replaced} 项替换了冲突词条，跳过重复 ${dup} 项；当前共 ${pb.manualTags.size} 个词条`)
    else if (dup) pb.flash(`已添加 ${added} 个，跳过 ${dup} 个已存在`)
    else if (added > 1) pb.flash(`已添加 ${added} 个词条`)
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
    // Claim reference overlaps only after the atomic bundle update: these adds
    // are duplicates, so they release ownership without per-tag conflicts.
    if (!selected) tags.forEach(tag => pb.addManualTag(tag))
  }

  return { addTag, tagMeaning, tagLabel, outfitOverrideLabel, tagWeightTier, toggleOutfitBundle }
}
