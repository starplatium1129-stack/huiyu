<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import type { VideoPromptMode, VideoPromptRecipe, VideoVisualSlot } from '../../../types/videoPrompt'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'
import {
  matchesVideoBlockQuery, videoPromptGroups,
  type VideoPromptBlockOption, type VideoPromptSlotGroup,
} from './videoPromptPresets'

const props = defineProps<{
  idPrefix: string; recipe: VideoPromptRecipe; mode: VideoPromptMode; rating: string | number; disabled: boolean
}>()
const emit = defineEmits<{ toggle: [group: VideoPromptSlotGroup, option: VideoPromptBlockOption]; clear: [group: VideoPromptSlotGroup] }>()
const blockSearch = ref('')
const activeSectionId = ref('all')
const hoveredOption = shallowRef<VideoPromptBlockOption | null>(null)
const slotTabElements = new Map<VideoVisualSlot, HTMLButtonElement>()
const groups = computed(() => videoPromptGroups(props.mode, props.rating, props.rating === 'all' ? undefined : props.recipe))
const activeSlot = ref<VideoVisualSlot>(groups.value[0]?.slot ?? 'action')

const selectedVisualCount = computed(() => groups.value.filter(group => Boolean(props.recipe[group.slot])).length)
const activeGroup = computed<VideoPromptSlotGroup | undefined>(() =>
  groups.value.find(group => group.slot === activeSlot.value) ?? groups.value[0])
const trimmedSearch = computed(() => blockSearch.value.trim())

const visibleSections = computed(() => {
  const group = activeGroup.value
  if (!group) return []
  if (activeSectionId.value === 'all') return group.sections
  return group.sections.filter(section => section.id === activeSectionId.value)
})

const searchMatchesBySlot = computed(() => {
  const query = trimmedSearch.value
  if (!query) return []
  const ordered = [
    ...groups.value.filter(group => group.slot === activeSlot.value),
    ...groups.value.filter(group => group.slot !== activeSlot.value),
  ]
  return ordered
    .map(group => ({
      group,
      options: group.sections.flatMap(section => section.options).filter(option => matchesVideoBlockQuery(option, query)),
    }))
    .filter(entry => entry.options.length > 0)
})

const searchMatchCountMap = computed(() => {
  const counts = new Map<VideoVisualSlot, number>()
  for (const entry of searchMatchesBySlot.value) counts.set(entry.group.slot, entry.options.length)
  return counts
})

const totalSearchMatches = computed(() =>
  searchMatchesBySlot.value.reduce((total, entry) => total + entry.options.length, 0))

const activeSelectedOption = computed(() => {
  const group = activeGroup.value
  if (!group) return undefined
  const value = props.recipe[group.slot]
  if (!value) return undefined
  return group.options.find(option => option.value === value)
})

const previewOption = computed(() => hoveredOption.value ?? activeSelectedOption.value)
watch(() => props.mode, () => {
  blockSearch.value = ''
  activeSectionId.value = 'all'
  hoveredOption.value = null
})

watch(groups, nextGroups => {
  if (!nextGroups.some(group => group.slot === activeSlot.value)) {
    activeSlot.value = nextGroups[0]?.slot ?? 'action'
  }
}, { immediate: true })

watch([activeSlot, activeGroup], ([, group]) => {
  hoveredOption.value = null
  if (!group || !group.sections.some(section => section.id === activeSectionId.value)) {
    activeSectionId.value = 'all'
  }
})
function tabId(slot: VideoVisualSlot) {
  return `${props.idPrefix}-tab-${slot}`
}

function registerSlotTab(slot: VideoVisualSlot, element: unknown) {
  if (element instanceof HTMLButtonElement) slotTabElements.set(slot, element)
  else slotTabElements.delete(slot)
}

function selectSlotTab(slot: VideoVisualSlot, options?: { focus?: boolean; keepSearch?: boolean }) {
  activeSlot.value = slot
  if (!options?.keepSearch && blockSearch.value) blockSearch.value = ''
  void nextTick(() => {
    const tab = slotTabElements.get(slot)
    if (!tab) return
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (options?.focus) tab.focus({ preventScroll: true })
  })
}

function onSlotTabKeydown(event: KeyboardEvent, index: number) {
  const list = groups.value
  if (!list.length) return
  let nextIndex: number | null = null
  if (event.key === 'ArrowRight') nextIndex = (index + 1) % list.length
  else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + list.length) % list.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = list.length - 1
  if (nextIndex === null) return
  event.preventDefault()
  const target = list[nextIndex]
  if (target) selectSlotTab(target.slot, { focus: true, keepSearch: true })
}
function selectedSlotLabel(group: VideoPromptSlotGroup) {
  const current = props.recipe[group.slot]
  if (!current) return ''
  return group.options.find(option => option.value === current)?.label ?? ''
}
</script>

<template>
  <details class="workbench-details" open>
    <StudioDisclosureSummary class="workbench-summary">
      <span>{{ t('blocksTitle') }}</span>
      <small v-if="selectedVisualCount" class="workbench-disclosure-meta">{{ t('blocksSelectedCount', { selected: selectedVisualCount, total: groups.length }) }}</small>
    </StudioDisclosureSummary>

    <fieldset class="workbench-group workbench-builder" :disabled="disabled" data-disclosure-content>
      <div class="workbench-builder-toolbar">
        <StudioSearch :id="`${idPrefix}-block-search`" v-model="blockSearch" class="workbench-search" size="sm"
          :label="t('blocksSearchLabel')" :placeholder="t('blocksSearchPlaceholder')" />
      </div>

      <div class="workbench-slot-tabs" role="tablist" :aria-label="t('blocksDimensionTabsAria')">
        <button
          v-for="(group, index) in groups"
          :key="group.slot"
          :id="tabId(group.slot)"
          :ref="el => registerSlotTab(group.slot, el)"
          type="button"
          role="tab"
          class="workbench-slot-tab"
          :class="{ 'has-value': Boolean(selectedSlotLabel(group)) }"
          :aria-selected="!trimmedSearch && activeSlot === group.slot"
          :tabindex="activeSlot === group.slot ? 0 : -1"
          @click="selectSlotTab(group.slot)"
          @keydown="onSlotTabKeydown($event, index)"
        >
          <span class="workbench-slot-tab-head">
            <span class="workbench-slot-tab-name">{{ group.label }}</span>
            <span v-if="trimmedSearch && searchMatchCountMap.get(group.slot)" class="workbench-slot-tab-count">
              {{ searchMatchCountMap.get(group.slot) }}
            </span>
            <span v-else-if="selectedSlotLabel(group)" class="workbench-slot-tab-dot" aria-hidden="true"></span>
          </span>
          <span class="workbench-slot-tab-value">{{ selectedSlotLabel(group) || group.emptyLabel }}</span>
        </button>
      </div>

      <div v-if="trimmedSearch" class="workbench-panel workbench-search-panel" role="region" :aria-label="t('blocksSearchResultsAria')">
        <div class="workbench-panel-head">
          <span class="workbench-panel-title">{{ t('blocksSearchHeading', { query: trimmedSearch }) }}</span>
          <small class="workbench-panel-count">{{ t('blocksSearchMatchCount', { count: totalSearchMatches }) }}</small>
          <button class="btn btn-quiet btn-sm workbench-panel-reset" type="button" @click="blockSearch = ''">{{ t('blocksBackToSlots') }}</button>
        </div>

        <div v-if="searchMatchesBySlot.length" class="workbench-sections">
          <section v-for="entry in searchMatchesBySlot" :key="entry.group.slot" class="workbench-section">
            <header class="workbench-section-head">
              <span class="workbench-section-label">{{ entry.group.label }}</span>
              <small class="workbench-section-count">{{ entry.options.length }}</small>
              <button v-if="recipe[entry.group.slot]" class="btn btn-quiet btn-sm workbench-section-clear" type="button"
                @click="emit('clear', entry.group)">{{ t('resetToEmpty', { target: entry.group.emptyLabel }) }}</button>
            </header>
            <div class="workbench-search-grid">
              <button
                v-for="option in entry.options"
                :key="option.value"
                type="button"
                class="workbench-search-item"
                :aria-pressed="(recipe[entry.group.slot] ?? '') === option.value"
                @click="emit('toggle', entry.group, option)"
              >
                <span class="workbench-search-item-head">
                  <ArchiveIcon v-if="(recipe[entry.group.slot] ?? '') === option.value" class="workbench-chip-check" name="success" />
                  <span class="workbench-search-item-title">{{ option.label }}</span>
                  <span v-if="option.rating && option.rating !== 'All'" class="workbench-grade" :data-rating="option.rating">{{ option.rating }}</span>
                </span>
                <small v-if="option.text" class="workbench-search-item-desc">{{ option.text }}</small>
              </button>
            </div>
          </section>
        </div>

        <div v-else class="workbench-empty-search" role="status">
          <span>{{ t('blocksSearchEmpty', { query: trimmedSearch }) }}</span>
          <button class="btn btn-ghost btn-sm" type="button" @click="blockSearch = ''">{{ t('blocksClearSearch') }}</button>
        </div>
      </div>

      <div
        v-else-if="activeGroup"
        role="tabpanel"
        :aria-labelledby="tabId(activeGroup.slot)"
        class="workbench-panel"
      >
        <div class="workbench-panel-head">
          <span class="workbench-panel-title">{{ activeGroup.label }}</span>
          <small class="workbench-panel-count">{{ t('blocksOptionCount', { count: activeGroup.options.length - 1 }) }}</small>
          <button
            v-if="activeSelectedOption"
            class="btn btn-quiet btn-sm workbench-panel-reset"
            type="button"
            @click="emit('clear', activeGroup)"
          >
            {{ t('resetToEmpty', { target: activeGroup.emptyLabel }) }}
          </button>
        </div>

        <div v-if="activeGroup.sections.length > 1" class="workbench-theme-pills" role="group" :aria-label="t('blocksThemeFilterAria', { group: activeGroup.label })">
          <button
            type="button"
            class="workbench-theme-pill"
            :aria-pressed="activeSectionId === 'all'"
            @click="activeSectionId = 'all'"
          >
            {{ t('categoryAll') }}
          </button>
          <button
            v-for="section in activeGroup.sections"
            :key="section.id"
            type="button"
            class="workbench-theme-pill"
            :aria-pressed="activeSectionId === section.id"
            @click="activeSectionId = section.id"
          >
            <span>{{ section.label }}</span>
            <small>{{ section.options.length }}</small>
          </button>
        </div>

        <div class="workbench-sections">
          <section v-for="section in visibleSections" :key="section.id" class="workbench-section">
            <header v-if="activeSectionId === 'all' && activeGroup.sections.length > 1" class="workbench-section-head">
              <span class="workbench-section-label">{{ section.label }}</span>
              <small class="workbench-section-count">{{ section.options.length }}</small>
            </header>
            <div class="workbench-options">
              <button
                v-for="option in section.options"
                :key="option.value"
                type="button"
                class="workbench-chip"
                :aria-pressed="(recipe[activeGroup.slot] ?? '') === option.value"
                :title="option.text || undefined"
                @click="emit('toggle', activeGroup, option)"
                @pointerenter="hoveredOption = option"
                @pointerleave="hoveredOption = null"
                @focus="hoveredOption = option"
                @blur="hoveredOption = null"
              >
                <ArchiveIcon v-if="(recipe[activeGroup.slot] ?? '') === option.value" class="workbench-chip-check" name="success" />
                <span>{{ option.label }}</span>
                <span v-if="option.rating && option.rating !== 'All'" class="workbench-grade" :data-rating="option.rating">{{ option.rating }}</span>
              </button>
            </div>
          </section>
        </div>

        <p class="workbench-effect-strip" :class="{ 'is-active': Boolean(previewOption) }">
          <template v-if="previewOption">
            <span class="workbench-effect-tag">{{ hoveredOption && hoveredOption.value !== activeSelectedOption?.value ? t('blocksEffectPreview') : t('blocksEffectSelected') }} · {{ previewOption.label }}</span>
            <span>{{ previewOption.text }}</span>
          </template>
          <span v-else>{{ activeGroup.hint }}</span>
        </p>
      </div>
    </fieldset>
  </details>
</template>

<style scoped src="./videoPromptBlockBrowser.css"></style>
<style scoped>
.workbench-slot-tab {
  max-inline-size: 12rem;
}
.workbench-slot-tab-name {
  white-space: normal;
  line-height: 1.3;
}
.workbench-theme-pill {
  white-space: normal;
  text-align: center;
  line-height: 1.3;
}
</style>
