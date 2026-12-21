<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { videoVisualSlots, type VideoPromptMode, type VideoPromptRecipe } from '../../../types/videoPrompt'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'
import {
  matchesVideoPresetRating, pickRandomVideoPreset, presetCategoriesFor, videoPresetRatings, videoPromptPresets,
  type VideoPresetCategory, type VideoPromptPreset,
} from './videoPromptPresets'

const props = defineProps<{ mode: VideoPromptMode; recipe: VideoPromptRecipe; ratingId: string; disabled: boolean }>()
const rating = defineModel<string | number>('rating', { required: true })
const emit = defineEmits<{ apply: [preset: VideoPromptPreset, button: HTMLElement | null] }>()
const PRESET_COLLAPSED_LIMIT = 6
const category = ref<'all' | VideoPresetCategory>('all')
const presetsExpanded = ref(false)
const categories = computed(() => presetCategoriesFor(props.mode, rating.value))
const ratingPresets = computed(() => videoPromptPresets[props.mode].filter(preset => matchesVideoPresetRating(preset, rating.value)))
const filteredPresets = computed(() => category.value === 'all'
  ? ratingPresets.value
  : ratingPresets.value.filter(preset => preset.category === category.value))
const visiblePresets = computed(() => presetsExpanded.value
  ? filteredPresets.value
  : filteredPresets.value.slice(0, PRESET_COLLAPSED_LIMIT))
const hasMorePresets = computed(() => filteredPresets.value.length > PRESET_COLLAPSED_LIMIT)

watch([() => props.mode, rating, categories], ([, , nextCategories]) => {
  if (!nextCategories.some(item => item.id === category.value)) category.value = 'all'
})
watch([() => props.mode, rating, category], () => {
  const index = filteredPresets.value.findIndex(preset => isSelected(preset))
  if (index >= PRESET_COLLAPSED_LIMIT) presetsExpanded.value = true
}, { immediate: true })

function isSelected(preset: VideoPromptPreset) {
  return videoVisualSlots.every(slot => props.recipe[slot] === preset.recipe[slot])
    && props.recipe.audio?.sound === preset.recipe.audio?.sound
    && props.recipe.audio?.music === preset.recipe.audio?.music
}

function applyPreset(preset: VideoPromptPreset, button: HTMLElement | null) {
  if (isSelected(preset)) return
  emit('apply', preset, button)
  const index = filteredPresets.value.findIndex(item => item.id === preset.id)
  if (index >= PRESET_COLLAPSED_LIMIT) presetsExpanded.value = true
}

function choosePreset(preset: VideoPromptPreset, event: MouseEvent) {
  applyPreset(preset, event.currentTarget as HTMLButtonElement)
}

function pickRandomPreset(event: MouseEvent) {
  const current = filteredPresets.value.find(preset => isSelected(preset))
  const next = pickRandomVideoPreset(props.mode, rating.value, category.value, current?.id)
  if (!next) return
  if (category.value !== 'all' && next.category !== category.value) category.value = 'all'
  applyPreset(next, event.currentTarget as HTMLButtonElement)
}
</script>

<template>
  <fieldset class="workbench-group" :disabled="disabled">
    <div class="workbench-preset-bar">
      <legend class="field-label">{{ t('presetsHeading') }}</legend>
      <div class="workbench-preset-controls">
        <button class="btn btn-quiet btn-sm" type="button" :disabled="disabled || !filteredPresets.length" @click="pickRandomPreset">
          <ArchiveIcon name="dice" />{{ t('presetsRandom') }}
        </button>
        <StudioSelect :id="ratingId" v-model="rating" :label="t('presetsRatingLabel')" size="sm" inline :options="videoPresetRatings" :disabled="disabled" />
      </div>
    </div>

    <div v-if="categories.length > 2" class="workbench-categories studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="t('presetsCategoryAria')">
      <AnimatedSelection />
      <button v-for="cat in categories" :key="cat.id" type="button" :aria-pressed="category === cat.id" :disabled="disabled" @click="category = cat.id">
        {{ cat.label }}
      </button>
    </div>

    <div v-if="visiblePresets.length" class="workbench-presets">
      <button v-for="preset in visiblePresets" :key="preset.id" class="btn btn-ghost workbench-preset" type="button"
        :aria-pressed="isSelected(preset)" @click="choosePreset(preset, $event)">
        <span class="workbench-preset-icon"><ArchiveIcon :name="preset.icon" /></span>
        <span class="workbench-preset-text">
          <strong>{{ preset.title }} <span v-if="preset.rating && preset.rating !== 'All'" class="workbench-grade" :data-rating="preset.rating">{{ preset.rating }}</span></strong>
          <small>{{ preset.summary }}</small>
        </span>
        <ArchiveIcon class="workbench-check" name="success" />
      </button>
    </div>
    <p v-else class="field-hint workbench-empty-hint">{{ t('presetsEmptyHint') }}</p>

    <div v-if="hasMorePresets" class="workbench-preset-more">
      <button class="btn btn-quiet btn-sm" type="button" :aria-expanded="presetsExpanded" @click="presetsExpanded = !presetsExpanded">
        {{ presetsExpanded ? t('presetsCollapse') : t('presetsExpandAll', { count: filteredPresets.length }) }}
      </button>
    </div>
  </fieldset>
</template>

<style scoped>
.workbench-preset-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  margin-block-end: var(--s-2);
}
.workbench-preset-bar legend { margin: 0; padding: 0; }
.workbench-preset-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.workbench-categories {
  flex-wrap: wrap;
  margin-block-end: var(--s-2);
}
.workbench-categories button {
  white-space: normal;
  text-align: center;
  line-height: 1.3;
}
.workbench-presets {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-2);
}
@container video-prompt-workbench (min-width: 30rem) {
  .workbench-presets { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.workbench-preset {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--s-2);
  min-block-size: 4rem;
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  text-align: start;
  white-space: normal;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.workbench-preset-icon {
  display: grid;
  place-items: center;
  inline-size: 2rem;
  block-size: 2rem;
  border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.workbench-preset-text { display: grid; gap: var(--s-1); min-inline-size: 0; }
.workbench-preset-text strong, .workbench-preset-text small { overflow-wrap: anywhere; }
.workbench-preset-text small { color: var(--text-secondary); }
.workbench-check { inline-size: 1rem; block-size: 1rem; visibility: hidden; flex: none; }
.workbench-preset[aria-pressed="true"] {
  color: var(--text-primary);
  background: var(--bg-elevated);
  border-color: var(--text-secondary);
}
.workbench-preset[aria-pressed="true"] .workbench-check { visibility: visible; }
.workbench-empty-hint { margin: 0; }
.workbench-preset-more { display: flex; justify-content: flex-start; margin-block-start: var(--s-2); }

.workbench-group:disabled .workbench-preset,
.workbench-group:disabled small {
  color: var(--text-disabled);
  cursor: not-allowed;
}

.workbench-preset:focus-visible {
  outline: 2px solid var(--text-primary);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion='full']) .workbench-preset { transition: none; }
}
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .workbench-preset { transition: none; }

@media (forced-colors: active) {
  .workbench-preset[aria-pressed="true"] { border-color: Highlight; }
  .workbench-preset:focus-visible { outline-color: Highlight; }
}
</style>
