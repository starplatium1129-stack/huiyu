<template>
  <div ref="workbench" class="panel step-panel advanced-decision expert-tag-panel" id="stepTags">
    <TagListTooltip :root="workbench" />
    <section class="tag-browser" :aria-label="isOutfitLibrary ? t('selectOutfit') : t('selectTag')">
      <div class="tag-dictionary-heading">
        <strong v-if="isOutfitLibrary">{{ t('outfitLibrary') }}</strong>
        <strong v-else>{{ gelbooruDictionary ? t('gelbooruTags') : t('localTags') }}<small v-if="gelbooruDictionary" class="expert-tag-count">{{ t('verified', { verifiedTagCount }) }}</small></strong>
        <a v-if="!isOutfitLibrary && usesTagSyntax" class="tag-dictionary-link" href="https://gelbooru.com/index.php?page=tags&amp;s=list" target="_blank" rel="noopener noreferrer" :aria-label="t('lookupAria')"><ArchiveIcon name="search" />{{ t('lookup') }}</a>
      </div>
      <p v-if="!isOutfitLibrary && isAnima" class="tag-dictionary-note">{{ t('sources') }}</p>
      <p v-else-if="!isOutfitLibrary && isMoss" class="tag-dictionary-note">{{ t('mossSyntax') }}</p>
      <p v-else-if="!isOutfitLibrary && promptFormat === 'natural-language'" class="tag-dictionary-note">{{ t('naturalSyntax') }}</p>
      <div class="tag-search-row">
        <StudioSearch v-model="tagSearch" class="tag-search" :label="isOutfitLibrary ? t('searchOutfits') : t('searchTags')"
          :placeholder="isOutfitLibrary ? t('outfitPlaceholder') : t('tagPlaceholder')" />
        <button class="btn btn-quiet btn-sm" type="button" aria-controls="manual-tag-entry" @click="focusTagInput">{{ t('manualTags') }}</button>
      </div>
      <div class="tag-categories studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="t('categories')">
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
            <strong>{{ tag.meaning }}</strong><small>{{ displayTag(tag.en) }}</small>
          </button>
        <div v-if="hiddenTagCount" :key="visibleTags.length" ref="tagLoadSentinel" class="workbench-load-sentinel" aria-hidden="true"></div>
        <div v-if="!visibleTags.length" class="tag-results-empty" role="status">
          <span>{{ t('noMatches') }}</span>
          <button v-if="tagSearch || tagCategory !== 'all'" class="btn btn-ghost btn-sm tw:mt-s-2" type="button" @click="tagSearch = ''; tagCategory = 'all'">{{ t('resetFilters') }}</button>
        </div>
      </div>
      <div v-if="!isOutfitLibrary && matchedTags.length" class="tag-more-hint">
        <span>{{ t('shown', { count: visibleTags.length, value2: matchedTags.length }) }}</span>
        <button v-if="matchedTags.length > TAG_RENDER_LIMIT" class="btn btn-quiet btn-sm" type="button"
          :aria-disabled="!hiddenTagCount" @click="tagLimit += hiddenTagCount ? TAG_RENDER_LIMIT : 0">{{ hiddenTagCount ? t('more') : t('allShown') }}</button>
      </div>
    </section>
    <section class="tag-editor" :aria-label="t('manualTags')">
    <div class="tag-editor-entry">
    <div class="panel-title expert-tags-header">
      <label for="manual-tag-entry">{{ t('manualTags') }} <small class="expert-tag-count" v-if="pb.manualTags.size">{{ t('selected', { count: pb.manualTags.size }) }}</small></label>
      <div v-if="pb.manualTags.size || pb.randomVariation" class="expert-tags-actions">
        <button v-if="pb.randomVariation?.generated && pb.inspirationInputs().keepManualTags.length" type="button" class="btn btn-quiet btn-sm" @click="clearInspiration">{{ t('clearOnlyInspiration') }}</button>
        <button type="button" class="btn btn-quiet btn-sm clear-tags-btn" @click="clearTags">{{ pb.manualTags.size ? t('clearTags') : t('clearInspiration') }}</button>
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
        :aria-label="t('addTags')"
        aria-autocomplete="list"
        :aria-expanded="suggestionsVisible"
        :aria-controls="suggestionsVisible ? suggestListboxId : undefined"
        :aria-activedescendant="activeSuggestionId"
        :placeholder="t('entryPlaceholder')"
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
        :aria-label="t('suggestions')"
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
            <strong>{{ tag.meaning || displayTag(tag.en) }}</strong>
            <small>{{ displayTag(tag.en) }}</small>
          </span>
          <ArchiveIcon v-if="pb.manualTags.has(tag.en)" name="success" class="tag-suggest-check" />
        </li>
      </ul>
    </div>
    <div role="status" class="tag-entry-hint" v-if="feedback.length">
      {{ feedback.at(-1) }}
      <details v-if="feedback.length > 1">
        <summary>{{ t('replacements') }}</summary>
        <div v-for="(line, index) in feedback.slice(0, -1)" :key="index">{{ line }}</div>
      </details>
    </div>
    <small v-else class="tag-entry-hint">{{ t('entryHelp') }}</small>
    </div>
    <div v-if="pb.manualTags.size" class="manual-tags" :class="{ 'manual-tags-long': manualRows.length > 48 }">
        <span v-for="{ tag, meaning, label } in manualRows" :key="tag" :data-tag-hint="meaning" class="manual-tag" :data-weight-tier="isMoss ? 'normal' : tagWeightTier(tag)">
          <span class="manual-tag-text">
            <span class="manual-tag-en">{{ displayTag(tag) }}</span>
            <span v-if="label" class="manual-tag-cn">{{ label }}</span>
            <span v-if="isSuppressed(tag)" class="manual-tag-cn">{{ t('inactive') }}</span>
          </span>
          <button type="button" class="btn btn-quiet btn-sm btn-icon" :aria-label="t('removeTag', { tag })" @click="removeTag(tag, $event)"><ArchiveIcon name="close" /></button>
        </span>
    </div>
    <p v-if="pb.isPopular" class="popular-tags-note">{{ t('popularHelp') }}</p>
    </section>
  </div>
</template>

<script setup lang="ts">
import { localizeTagCategory, localizeTagMeaning } from '@/i18n/dataDisplay'
import { drawingTagsText as t } from '@/i18n/drawingTags'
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
  const localized = localizeTagMeaning(tag.canonicalTag, tag.zhLabel || '')
  const meaning = localized || tag.zhLabel || tag.canonicalTag.replace(/_/g, ' ')
  const searchKeys = [tag.canonicalTag, tag.zhLabel, localized, ...tag.aliases, tag.description].filter(Boolean).map(lookupKey)
  return {
    en: tag.canonicalTag, cn: tag.zhLabel, cat: tag.category, desc: tag.description,
    aliases: tag.aliases, source: tag.source, verification: tag.verification,
    meaning, searchKeys,
  }
}))
const verifiedTagCount = computed(() => dictionaryTags.value.filter(tag => tag.source === 'gelbooru' && tag.verification?.canonicalTag === tag.en).length)
const gelbooruDictionary = computed(() => verifiedTagCount.value > 0 && dictionaryTags.value.every(tag =>
  tag.source === 'huiyu/lora' || tag.source === 'gelbooru' && tag.verification?.canonicalTag === tag.en))
function tagDescription(tag: TagEntry): string {
  const meaning = tagMeaning(tag.en, tag.cn)
  return tag.source === 'gelbooru' && tag.verification?.canonicalTag === tag.en
    ? `${meaning}\nGelbooru · ${tag.verification.canonicalTag} · ${tag.verification.checkedAt.slice(0, 10)}`
    : tag.source === 'huiyu/lora' ? t('loraControl', { meaning }) : meaning
}

const { query: tagSearch, settledQuery: debouncedTagSearch } = useBrowseSearch('', 100)
const { query: tagInputText, settledQuery: debouncedTagInput } = useBrowseSearch('', 80)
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
  const raw = debouncedTagInput.value, query = raw.trim(), suggestions: IndexedTag[] = []
  if (!query || /[,，、\r\n]/.test(raw)) return suggestions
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
  if (pb.addManualTag(tag.en) === 'duplicate') pb.flash(t('alreadyPresent', { value1: tag.meaning || displayTag(tag.en) }))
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
  pb.flash(t('clearedInspiration'))
}

// A confirmed full clear must retire every layer created by the roll, even
// when none of its additions are visible as chips (e.g. camera-only rolls).
async function clearTags() {
  const count = pb.manualTags.size
  const variation = pb.randomVariation
  if (!count && !variation) return
  const before = JSON.stringify(pb.snapshotStyleLayers())
  const ok = await confirmAction({
    title: () => count ? t('confirmTags', { count }) : t('confirmInspiration'),
    message: () => !variation ? t('clearManualWarning')
      : variation.generated
        ? t('clearGeneratedWarning')
        : t('clearLegacyWarning'),
    confirmLabel: () => count ? t('clearTags') : t('clearInspiration'),
    danger: true,
  })
  if (!ok) return
  if (JSON.stringify(pb.snapshotStyleLayers()) !== before) {
    pb.flash(t('promptChanged'))
    return
  }
  pb.clearRandomVariation(true)
  pb.manualTags = new Set()
  focusTagInput()
  pb.flash(variation ? t('clearedBoth') : t('clearedTags'))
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
  const labels: Record<string, string> = {
    Character: t('character'),
    Clothing: t('clothing'),
    Action: t('action'),
    Emotion: t('emotion'),
    Scene: t('scene'),
    Lighting: t('lighting'),
    Appearance: t('appearance'),
    Body: t('body'),
    Camera: t('camera'),
    Style: t('style'),
    Mature: t('mature'),
  }
  const found = new Set(tagCatalog.value.map(categoryForTag).filter(Boolean))
  found.add('Clothing')
  const ordered = categoryOrder.filter(id => found.delete(id))
  return ['all', ...ordered, ...found].map(id => ({ id, label: id === 'all' ? t('allTags') : labels[id] || localizeTagCategory(id) }))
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
