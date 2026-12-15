<template>
  <div ref="workbench" class="panel step-panel advanced-decision expert-tag-panel" id="stepTags">
    <TagListTooltip :root="workbench" />
    <section class="tag-browser" :aria-label="isOutfitLibrary ? '搜索与选择服装' : '搜索与选择词条'">
      <div class="tag-dictionary-heading">
        <strong v-if="isOutfitLibrary">服装库</strong>
        <strong v-else>{{ gelbooruDictionary ? 'Gelbooru 词库' : '本地词条' }}<small v-if="gelbooruDictionary" class="expert-tag-count">已核验 {{ verifiedTagCount }} 条</small></strong>
        <a v-if="!isOutfitLibrary && usesTagSyntax" class="tag-dictionary-link" href="https://gelbooru.com/index.php?page=tags&amp;s=list" target="_blank" rel="noopener noreferrer" aria-label="打开 Gelbooru 词典，在新窗口打开"><ArchiveIcon name="search" />Gelbooru 查词</a>
      </div>
      <p v-if="!isOutfitLibrary && isAnima" class="tag-dictionary-note">词条 Gelbooru · 画师 Danbooru</p>
      <p v-else-if="!isOutfitLibrary && isMoss" class="tag-dictionary-note">词条 + 自然语言 · 括号权重不生效</p>
      <p v-else-if="!isOutfitLibrary && promptFormat === 'natural-language'" class="tag-dictionary-note">自动编译为自然语言</p>
      <div class="tag-search-row">
        <StudioSearch v-model="tagSearch" class="tag-search" :label="isOutfitLibrary ? '搜索服装' : '搜索词条'"
          :placeholder="isOutfitLibrary ? '搜索服装、角色或词条…' : '搜索中文含义、英文词条或别名…'" />
        <button class="btn btn-quiet btn-sm" type="button" aria-controls="manual-tag-entry" @click="focusTagInput">自选词条</button>
      </div>
      <div class="tag-categories studio-segments studio-segments--compact" data-fluid-glass role="group" aria-label="词条与服装分类">
        <AnimatedSelection />
        <button v-for="cat in tagCategories" :key="cat.id" type="button" :aria-pressed="tagCategory === cat.id" @click="tagCategory = cat.id">{{ cat.label }}</button>
      </div>
      <DirectorOutfitLibrary v-if="isOutfitLibrary" v-content-motion:right :search="tagSearch" :tags="clothingTags"
        :tag-meaning="tagMeaning" :tag-description="tagDescription" :display-tag="displayTag" />
      <div v-else ref="tagResults" v-content-motion:right="tagCategory" class="tag-results">
          <button v-for="tag in visibleTags" :key="tag.en" :data-tag-hint="tagDescription(tag)"
            type="button"
            :class="{ selected: pb.manualTags.has(tag.en) }"
            :aria-pressed="pb.manualTags.has(tag.en)"
            @click="pb.toggleManualTag(tag.en)">
            <ArchiveIcon name="success" class="tag-option-check" />
            <strong>{{ tag.meaning }}</strong><small>{{ tag.label.value }}</small>
          </button>
        <div v-if="hiddenTagCount" :key="visibleTags.length" ref="tagLoadSentinel" class="workbench-load-sentinel" aria-hidden="true"></div>
        <div v-if="!visibleTags.length" class="tag-results-empty" role="status">
          <span>没有匹配的词条，试试其他关键词或分类。</span>
          <button v-if="tagSearch || tagCategory !== 'all'" class="btn btn-ghost btn-sm tw:mt-s-2" type="button" @click="tagSearch = ''; tagCategory = 'all'">重置词条筛选</button>
        </div>
      </div>
      <div v-if="!isOutfitLibrary && matchedTags.length" class="tag-more-hint">
        <span>已显示 {{ visibleTags.length }} / {{ matchedTags.length }} 个词条</span>
        <button v-if="matchedTags.length > TAG_RENDER_LIMIT" class="btn btn-quiet btn-sm" type="button"
          :aria-disabled="!hiddenTagCount" @click="tagLimit += hiddenTagCount ? TAG_RENDER_LIMIT : 0">{{ hiddenTagCount ? '显示更多' : '已显示全部' }}</button>
      </div>
    </section>
    <section class="tag-editor" aria-label="自选词条">
    <div class="tag-editor-entry">
    <div class="panel-title expert-tags-header">
      <label for="manual-tag-entry">自选词条 <small class="expert-tag-count" v-if="pb.manualTags.size">已选 {{ pb.manualTags.size }} 个</small></label>
      <div v-if="pb.manualTags.size || pb.randomVariation" class="expert-tags-actions">
        <button v-if="pb.randomVariation?.generated && pb.inspirationInputs().keepManualTags.length" type="button" class="btn btn-quiet btn-sm" @click="clearInspiration">仅清空灵感</button>
        <button type="button" class="btn btn-quiet btn-sm clear-tags-btn" @click="clearTags">{{ pb.manualTags.size ? '清空词条' : '清空灵感' }}</button>
      </div>
    </div>
    <div class="tag-suggest-wrap">
      <input
        id="manual-tag-entry"
        ref="tagInput"
        v-model="tagInputText"
        class="tag-input"
        type="text"
        role="combobox"
        autocomplete="off"
        aria-label="添加词条"
        aria-autocomplete="list"
        :aria-expanded="suggestionsVisible"
        :aria-controls="suggestionsVisible ? suggestListboxId : undefined"
        :aria-activedescendant="activeSuggestionId"
        placeholder="输入或批量粘贴词条，按回车添加…"
        spellcheck="false"
        autocorrect="off"
        autocapitalize="off"
        @focus="suggestFocused = true"
        @blur="onTagBlur"
        @keydown="onTagKeydown"
      />
      <ul
        v-if="suggestionsVisible"
        :id="suggestListboxId"
        class="tag-suggest-list"
        role="listbox"
        aria-label="词条建议"
      >
        <li
          v-for="(tag, index) in inputSuggestions"
          :id="`${suggestListboxId}-opt-${index}`"
          :key="tag.en"
          class="tag-suggest-option"
          :class="{ 'is-active': index === activeSuggestionIndex, 'is-selected': pb.manualTags.has(tag.en) }"
          role="option"
          :aria-selected="index === activeSuggestionIndex"
          @mousedown.prevent="applySuggestion(tag)"
          @mouseenter="activeSuggestionIndex = index"
        >
          <span class="tag-suggest-copy">
            <strong>{{ tag.cn || tag.label.value }}</strong>
            <small>{{ tag.label.value }}</small>
          </span>
          <ArchiveIcon v-if="pb.manualTags.has(tag.en)" name="success" class="tag-suggest-check" />
        </li>
      </ul>
    </div>
    <div role="status" class="tag-entry-hint" v-if="feedback.length">
      {{ feedback.at(-1) }}
      <details v-if="feedback.length > 1">
        <summary>查看替换记录</summary>
        <div v-for="(line, index) in feedback.slice(0, -1)" :key="index">{{ line }}</div>
      </details>
    </div>
    <small v-else class="tag-entry-hint">支持逗号、顿号或换行分隔，按回车添加；方向键可挑选词库建议。</small>
    </div>
    <div v-if="pb.manualTags.size" class="manual-tags" :class="{ 'manual-tags-long': manualRows.length > 48 }">
        <span v-for="{ tag, meaning, label } in manualRows" :key="tag" :data-tag-hint="meaning" class="manual-tag" :data-weight-tier="isMoss ? 'normal' : tagWeightTier(tag)">
          <span class="manual-tag-text">
            <span class="manual-tag-en">{{ displayTag(tag) }}</span>
            <span v-if="label" class="manual-tag-cn">{{ label }}</span>
            <span v-if="isSuppressed(tag)" class="manual-tag-cn">暂不生效</span>
          </span>
          <button type="button" class="btn btn-quiet btn-sm btn-icon" :aria-label="'移除词条 ' + tag" @click="removeTag(tag, $event)"><ArchiveIcon name="close" /></button>
        </span>
    </div>
    <p v-if="pb.isPopular" class="popular-tags-note">热门角色不加载宁宁/夏目 LoRA 控制词；词库中的词条可用于专家模式微调。</p>
    </section>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, useId, watch } from 'vue'
import { useBrowseSearch } from '@/composables/useBrowseSearch'
import { useIntersectionObserver } from '@vueuse/core'
import { lookupKey, type PromptTagSource as TagEntry } from '@/utils/promptTagDictionary'
import { formatPromptForEngine, type DrawCapabilities, type ModelProfile } from '@/utils/promptPolicy'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { usePromptTagTools } from '@/composables/prompt/usePromptTagTools'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import TagListTooltip from './TagListTooltip.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import DirectorOutfitLibrary from '@/components/director/DirectorOutfitLibrary.vue'
import { confirmAction } from '@/composables/useConfirm'
import {
  R18_CONTROLS,
  TAG_CATEGORY_LABELS,
  NON_MANUAL_TAGS,
  normalizeCatalogKey,
} from '@/composables/scene/useDirectorCatalog'
import '@/assets/css/director/components/DirectorTagWorkbench.css'

const workbench = ref<HTMLElement | null>(null)
const pb = usePromptBuilderStore()
const props = defineProps<{ promptFormat: DrawCapabilities['promptFormat'] | 'moss-layout'; modelProfile: ModelProfile | null }>()
const isAnima = computed(() => props.promptFormat === 'anima-tags')
const isMoss = computed(() => props.promptFormat === 'moss-layout')
const usesTagSyntax = computed(() => isAnima.value || isMoss.value)
// Format only the visible label. Selection keeps the catalogue key; site-specific
// synonym changes require evidence and never rewrite exact LoRA control tokens.
function displayTag(tag: string): string {
  if (isMoss.value) return tag.replace(/^\((.*):\s*-?\d+(?:\.\d+)?\)$/, '$1').replace(/_/g, ' ')
  return isAnima.value ? formatPromptForEngine(tag, 'anima', props.modelProfile?.exact_tokens || [], props.modelProfile?.exact_prefixes || []) : tag
}
const { tagMeaning, tagLabel, tagWeightTier, addTag } = usePromptTagTools(pb)
const manualRows = computed(() => Array.from(pb.manualTags, tag => {
  const meaning = tagMeaning(tag)
  return { tag, meaning, label: tagLabel(tag, meaning) }
}))
const dictionaryTags = computed(() => pb.tagDictionary.entries.map(tag => {
  const meaning = tag.zhLabel || tag.canonicalTag.replace(/_/g, ' ')
  const searchKeys = [tag.canonicalTag, tag.zhLabel, ...tag.aliases, tag.description].map(lookupKey)
  return {
    en: tag.canonicalTag, cn: tag.zhLabel, cat: tag.category, desc: tag.description,
    aliases: tag.aliases, source: tag.source, verification: tag.verification,
    meaning, searchKeys, label: computed(() => displayTag(tag.canonicalTag)),
  }
}))
const verifiedTagCount = computed(() => dictionaryTags.value.filter(tag => tag.source === 'gelbooru' && tag.verification?.canonicalTag === tag.en).length)
const gelbooruDictionary = computed(() => verifiedTagCount.value > 0 && dictionaryTags.value.every(tag =>
  tag.source === 'huiyu/lora' || tag.source === 'gelbooru' && tag.verification?.canonicalTag === tag.en))
function tagDescription(tag: TagEntry): string {
  const meaning = tagMeaning(tag.en, tag.cn)
  return tag.source === 'gelbooru' && tag.verification?.canonicalTag === tag.en
    ? `${meaning}\nGelbooru · ${tag.verification.canonicalTag} · ${tag.verification.checkedAt.slice(0, 10)}`
    : tag.source === 'huiyu/lora' ? `${meaning}\n项目 LoRA 控制词` : meaning
}

const { query: tagSearch, settledQuery: debouncedTagSearch } = useBrowseSearch('', 100)
const tagInputText = ref('')
const feedback = ref<string[]>([])
watch([tagInputText, () => pb.manualTags], () => { feedback.value = [] }, { flush: 'sync' })
const tagInput = ref<HTMLInputElement | null>(null)
const suggestListboxId = useId()
const suggestFocused = ref(false)
const suggestDismissed = ref(false)
const activeSuggestionIndex = ref(-1)
function focusTagInput() {
  const input = tagInput.value
  const editor = input?.closest<HTMLElement>('.tag-editor'), body = input?.closest<HTMLElement>('.prompt-workbench-body')
  if (!input || !editor || !body) return
  input.focus({ preventScroll: true })
  const container = /auto|scroll/.test(getComputedStyle(editor).overflowY) ? editor : body
  const entry = editor.querySelector<HTMLElement>('.tag-editor-entry') || input
  const bounds = container.getBoundingClientRect(), target = entry.getBoundingClientRect()
  const padding = parseFloat(getComputedStyle(container).scrollPaddingTop) || 0
  const top = bounds.top + container.clientTop + padding, bottom = bounds.top + container.clientTop + container.clientHeight - padding
  const delta = target.top < top ? target.top - top : Math.max(0, target.bottom - bottom)
  if (delta) container.scrollBy({ top: delta, behavior: 'instant' })
}
function removeTag(tag: string, event: MouseEvent) {
  if (event.currentTarget === document.activeElement) focusTagInput()
  pb.toggleManualTag(tag)
}
type IndexedTag = (typeof dictionaryTags.value)[number]
function tagMatcher(query: string) {
  const words = query.trim().split(/\s+/).filter(Boolean).map(lookupKey)
  return (tag: IndexedTag) => words.every(word => tag.searchKeys.some(key => key.includes(word)))
}
const inputSuggestions = computed(() => {
  const query = tagInputText.value.trim(), suggestions: IndexedTag[] = []
  if (!query || /[,，、\r\n]/.test(tagInputText.value)) return suggestions
  const matches = tagMatcher(query)
  for (const tag of dictionaryTags.value) {
    if (isMoss.value && tag.source === 'huiyu/lora') continue
    if (matches(tag)) suggestions.push(tag)
    if (suggestions.length === 12) break
  }
  return suggestions
})
const suggestionsVisible = computed(() =>
  suggestFocused.value && !suggestDismissed.value && inputSuggestions.value.length > 0)
const activeSuggestionId = computed(() =>
  suggestionsVisible.value && activeSuggestionIndex.value >= 0
    ? `${suggestListboxId}-opt-${activeSuggestionIndex.value}`
    : undefined)
watch(tagInputText, () => {
  suggestDismissed.value = false
  activeSuggestionIndex.value = -1
})
const tagCategory = ref('all')
const isOutfitLibrary = computed(() => tagCategory.value === 'Clothing')

function applySuggestion(tag: IndexedTag) {
  if (pb.addManualTag(tag.en) === 'duplicate') pb.flash(`词条「${tag.cn || tag.label.value}」已存在`)
  tagInputText.value = ''
  activeSuggestionIndex.value = -1
  suggestDismissed.value = false
  tagInput.value?.focus({ preventScroll: true })
}

function onTagBlur() {
  suggestFocused.value = false
  activeSuggestionIndex.value = -1
}

function onTagKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && inputSuggestions.value.length) {
    event.preventDefault()
    suggestDismissed.value = false
    const index = activeSuggestionIndex.value, count = inputSuggestions.value.length
    activeSuggestionIndex.value = event.key === 'ArrowDown' ? (index + 1) % count : index <= 0 ? count - 1 : index - 1
    return
  }
  if (event.key === 'Escape' && suggestionsVisible.value) {
    event.preventDefault()
    event.stopPropagation()
    suggestDismissed.value = true
    activeSuggestionIndex.value = -1
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    const picked = suggestionsVisible.value && inputSuggestions.value[activeSuggestionIndex.value]
    if (picked) return applySuggestion(picked)
    const messages: string[] = []
    addTag(event, message => { messages.push(message) })
    tagInputText.value = ''
    feedback.value = messages
    activeSuggestionIndex.value = -1
  }
}

function clearInspiration() {
  if (!pb.randomVariation?.generated) return
  pb.clearRandomVariation()
  focusTagInput()
  pb.flash('已清空灵感，保留手选内容')
}

// A confirmed full clear must retire every layer created by the roll, even
// when none of its additions are visible as chips (e.g. camera-only rolls).
async function clearTags() {
  const count = pb.manualTags.size
  const variation = pb.randomVariation
  if (!count && !variation) return
  const before = JSON.stringify(pb.snapshotStyleLayers())
  const ok = await confirmAction({
    title: count ? `清空已激活的 ${count} 个词条？` : '清空本次灵感？',
    message: !variation ? '将移除当前全部自选词条与反推标签，此操作无法撤销。'
      : variation.generated
        ? '将移除全部自选词条、反推标签和随机灵感。手选画师和场景设置会保留。'
        : '旧版灵感未区分手选来源。将清空全部词条和画师，重置情绪、镜头、光照、构图和色调。',
    confirmLabel: count ? '清空词条' : '清空灵感',
    danger: true,
  })
  if (!ok) return
  if (JSON.stringify(pb.snapshotStyleLayers()) !== before) {
    pb.flash('提示词已更新，请重新确认清空范围')
    return
  }
  pb.clearRandomVariation(true)
  pb.manualTags = new Set()
  focusTagInput()
  pb.flash(variation ? '已清空词条和随机灵感' : '已清空词条')
}

// The catalog is the only vocabulary authority, including registered LoRA
// controls. Preset contents and scene prose cannot silently expand the dictionary.
const tagCatalog = computed(() => dictionaryTags.value.filter(tag =>
  tag.cat !== 'Quality' && !NON_MANUAL_TAGS.has(normalizeCatalogKey(tag.en))
  && (!isMoss.value || tag.source !== 'huiyu/lora')))

const r18Tags = new Set<string>(R18_CONTROLS.map(control => control.tag))
const categoryForTag = (tag: TagEntry) => r18Tags.has(tag.en) ? 'Mature' : tag.cat === 'Official Outfit' ? 'Clothing' : tag.cat
const clothingTags = computed(() => tagCatalog.value.filter(tag => categoryForTag(tag) === 'Clothing'))
const categoryOrder = ['Character', 'Clothing', 'Action', 'Emotion', 'Scene', 'Lighting', 'Appearance', 'Body', 'Camera', 'Style', 'Mature']
const tagCategories = computed(() => {
  const found = new Set(tagCatalog.value.map(categoryForTag).filter(Boolean))
  found.add('Clothing')
  const ordered = categoryOrder.filter(id => found.delete(id))
  return ['all', ...ordered, ...found].map(id => ({ id, label: id === 'all' ? '全部词条' : TAG_CATEGORY_LABELS[id] || id }))
})

/** 一次最多渲染多少条：目录基数远大于此，硬截断必须如实告知（见 hiddenTagCount）。 */
const TAG_RENDER_LIMIT = 72
const tagLimit = ref(TAG_RENDER_LIMIT)
const tagResults = ref<HTMLElement | null>(null)
watch([tagSearch, tagCategory], () => {
  tagLimit.value = TAG_RENDER_LIMIT
  if (tagResults.value) tagResults.value.scrollTop = 0
})

const matchedTags = computed(() => {
  const category = tagCategory.value, query = debouncedTagSearch.value.trim()
  if (category === 'all' && !query) return tagCatalog.value
  const matches = tagMatcher(query)
  return tagCatalog.value.filter(tag => (category === 'all' || categoryForTag(tag) === category) && matches(tag))
})

const visibleTags = computed(() => {
  // Selection changes only reorder the visible slice; they never repeat the search.
  const manual = pb.manualTags, limit = tagLimit.value, tags = matchedTags.value
  if (!manual.size) return tags.slice(0, limit)
  const selected: IndexedTag[] = [], others: IndexedTag[] = []
  for (const tag of tags) {
    if (manual.has(tag.en)) selected.push(tag)
    else if (others.length < limit) others.push(tag)
    if (selected.length === limit || (selected.length === manual.size && selected.length + others.length >= limit)) break
  }
  return selected.concat(others.slice(0, limit - selected.length))
})

/** The rest remains reachable through the incremental display control. */
const hiddenTagCount = computed(() => Math.max(0, matchedTags.value.length - visibleTags.value.length))
const tagLoadSentinel = ref<HTMLElement | null>(null)
useIntersectionObserver(tagLoadSentinel, entries => {
  if (entries.some(entry => entry.target === tagLoadSentinel.value && entry.isIntersecting) && hiddenTagCount.value) tagLimit.value += TAG_RENDER_LIMIT
}, { rootMargin: '160px 0px' })

const suppressedKeys = computed(() => new Set((pb.outfitOverride?.suppressedTags || []).map(pb.tagDictionary.canonicalize)))
const isSuppressed = (tag: string) => suppressedKeys.value.has(pb.tagDictionary.canonicalize(tag))
</script>
