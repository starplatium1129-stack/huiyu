<script setup lang="ts">
import { galleryFiltersText as t } from '@/i18n/galleryFilters'
import { computed, onActivated, ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { conditionText, normalizeGalleryFilterSnapshot, recordedCondition, recordedSeed, UNRECORDED_CONDITION, type GalleryFilterSnapshot, type GalleryGenerationConditions, type GenerationFilterField, type GenerationOptions } from '@/application/artwork/galleryGenerationConditions'
import { GALLERY_FILTER_NAME_LIMIT, galleryFilterPreferences, type GalleryFilterPreset } from '@/storage/galleryFilterPreferences'
import { GALLERY_FILTER_PRESETS_KEY } from '@/utils/storageKeys'

const conditions = defineModel<GalleryGenerationConditions>('conditions', { required: true })
const props = defineProps<{
  options: GenerationOptions
  filterCount: number
  snapshot: GalleryFilterSnapshot
  hasActive: boolean
}>()
const emit = defineEmits<{ apply: [filters: GalleryFilterSnapshot]; clear: [] }>()
const presetName = ref('')
const conditionsRevealed = ref(false), presetsRevealed = ref(false)
const fields = computed<{ key: Exclude<GenerationFilterField, 'seed'>; label: string; all: string }[]>(() => [
  { key: 'engine', label: t('engine'), all: t('allEngines') }, { key: 'model', label: t('model'), all: t('allModels') },
  { key: 'outfit', label: t('outfit'), all: t('allOutfits') }, { key: 'size', label: t('imageSize'), all: t('allSizes') },
  { key: 'reviewState', label: t('review'), all: t('allStates') },
])
const seedInput = computed({
  get: () => conditionText(conditions.value.seed),
  set: (value: string) => { conditions.value = { ...conditions.value, seed: value.trim() ? recordedCondition(recordedSeed(value) || value.trim()) : '' } },
})
function updateCondition(field: GenerationFilterField, value: string | number) {
  conditions.value = { ...conditions.value, [field]: String(value) }
}
function toggleMissingSeed() { updateCondition('seed', conditions.value.seed === UNRECORDED_CONDITION ? '' : UNRECORDED_CONDITION) }
const presets = ref<GalleryFilterPreset[]>([]), busy = ref(false), error = ref(''), message = ref('')
const skipped = ref(0)
function reloadPresets() {
  try {
    const state = galleryFilterPreferences.readState()
    presets.value = state.presets
    skipped.value = state.skipped
    error.value = ''
  } catch (cause) {
    presets.value = []
    skipped.value = 0
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}
reloadPresets()
onActivated(reloadPresets)
if (typeof window !== 'undefined') useEventListener(window, 'storage', event => { if (event.key === GALLERY_FILTER_PRESETS_KEY || event.key === null) reloadPresets() })
const matchedPresetId = computed(() => {
  if (!presets.value.length) return ''
  const signature = JSON.stringify(normalizeGalleryFilterSnapshot(props.snapshot))
  return presets.value.find(preset => JSON.stringify(preset.filters) === signature)?.id || ''
})
function applyPreset(id: string) {
  const preset = presets.value.find(value => value.id === id)
  if (preset) { emit('apply', preset.filters); message.value = t('applied', { name: preset.name }) }
}
async function mutatePreset(action: () => Promise<GalleryFilterPreset[]>, success: string) {
  if (busy.value) return false
  busy.value = true; error.value = ''; message.value = ''
  try { presets.value = await action(); message.value = success; return true }
  catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); return false }
  finally { busy.value = false }
}
const savePreset = (name: string) => {
  const snapshot = normalizeGalleryFilterSnapshot(props.snapshot)
  return mutatePreset(() => galleryFilterPreferences.save(name, snapshot), t('saved'))
}
const removePreset = (id: string) => mutatePreset(() => galleryFilterPreferences.remove(id), t('removed'))
const presetOptions = computed(() => [{ value: '', label: t('choose') }, ...presets.value.map(preset => ({ value: preset.id, label: preset.name }))])
async function save() { if (await savePreset(presetName.value)) presetName.value = '' }
</script>

<template>
  <section class="gallery-generation-filters" :aria-label="t('region')">
    <details class="generation-conditions" @toggle="($event.target as HTMLDetailsElement).open && (conditionsRevealed = true)">
      <StudioDisclosureSummary><span>{{ t('generationFilters') }}</span><span class="generation-summary">{{ filterCount ? t('selected', { filterCount }) : t('summary') }}</span></StudioDisclosureSummary>
      <div data-disclosure-content>
      <template v-if="conditionsRevealed">
      <div class="generation-heading"><button class="btn btn-quiet btn-sm" type="button" :disabled="!filterCount" @click="emit('clear')">{{ t('clear') }}</button></div>
      <div class="generation-fields">
        <template v-for="field in fields" :key="field.key">
          <div v-if="options[field.key].length > 0 && options[field.key].length <= 4" class="generation-field generation-field--pills">
            <span>{{ field.label }}</span>
            <div class="generation-segments studio-segments studio-segments--compact" role="group" :aria-label="t('byField', { label: field.label })">
              <AnimatedSelection />
              <button type="button" :aria-pressed="conditions[field.key] === ''" @click="updateCondition(field.key, '')">{{ t('all') }}</button>
              <button v-for="opt in options[field.key]" :key="opt.value" type="button" :aria-pressed="conditions[field.key] === opt.value" @click="updateCondition(field.key, opt.value)">{{ opt.label }}</button>
            </div>
          </div>
          <label v-else class="generation-field"><span>{{ field.label }}</span>
            <StudioSelect :model-value="conditions[field.key]" :label="t('byField', { label: field.label })" :options="[{ value: '', label: field.all }, ...options[field.key]]" @update:model-value="updateCondition(field.key, $event)" />
          </label>
        </template>
        <div class="generation-field">
          <label for="gallery-seed-filter">{{ t('seed') }}</label>
          <div class="generation-seed"><input id="gallery-seed-filter" v-model="seedInput" class="input input-mono" inputmode="numeric" autocomplete="off" :placeholder="t('enterSeed')" :disabled="conditions.seed === UNRECORDED_CONDITION" />
            <button class="btn btn-ghost" type="button" :aria-pressed="conditions.seed === UNRECORDED_CONDITION" @click="toggleMissingSeed">{{ conditions.seed === UNRECORDED_CONDITION ? t('clearUnrecorded') : t('unrecorded') }}</button>
          </div>
        </div>
      </div>
      </template>
      </div>
    </details>
    <details class="generation-presets" @toggle="($event.target as HTMLDetailsElement).open && (presetsRevealed = true)">
      <StudioDisclosureSummary><ArchiveIcon name="book" /><span>{{ t('presets') }}</span><span v-if="presets.length" class="generation-summary">{{ t('presetsCount', { count: presets.length }) }}</span></StudioDisclosureSummary>
      <div data-disclosure-content>
      <template v-if="presetsRevealed">
      <div class="generation-actions">
        <StudioSelect v-if="presets.length" :model-value="matchedPresetId" :label="t('applyPreset')" :options="presetOptions" :disabled="busy" @update:model-value="applyPreset(String($event))" />
        <button v-if="matchedPresetId" class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="removePreset(matchedPresetId)">{{ t('removePreset') }}</button>
      </div>
      <form class="generation-save" @submit.prevent="save">
        <label for="gallery-filter-name">{{ t('presetName') }}</label>
        <input id="gallery-filter-name" v-model="presetName" class="input" :maxlength="GALLERY_FILTER_NAME_LIMIT" :disabled="busy" autocomplete="off" :placeholder="t('presetExample')" required />
        <button class="btn btn-ghost" type="submit" :disabled="busy || !hasActive || !presetName.trim()">{{ busy ? t('saving') : t('save') }}</button>
      </form>
      <p v-if="skipped" class="generation-note" role="status">{{ t('unreadable', { skipped }) }}</p>
      <p v-if="message" class="generation-note" role="status">{{ message }}</p>
      <p v-if="error" class="generation-error" role="alert">{{ error }}</p>
      </template>
      </div>
    </details>
  </section>
</template>

<style scoped>
@reference "../../assets/css/tailwind.css";
.gallery-generation-filters { @apply tw:min-w-0 tw:text-primary tw:text-label-sm; }
.generation-heading { display:flex; justify-content:flex-end; margin-top:var(--s-2); }
details { border:0; border-top:1px solid var(--border-soft); background:transparent; }
.generation-presets { margin-top:var(--s-2); }
.generation-summary { margin-inline-start:auto; color:var(--text-secondary); font-size:var(--fs-label-xs); font-weight:400; font-variant-numeric:tabular-nums; }
.generation-summary + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
.generation-field--pills { grid-column:1 / -1; }
.generation-field--pills .generation-segments.studio-segments[role] { display:flex; flex-wrap:wrap; width:fit-content; max-width:100%; }
:deep(summary) { min-height:44px; padding-inline:var(--s-1); }
:deep(summary:focus-visible) { outline:none; box-shadow:var(--focus-shadow); }
.generation-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(14rem,100%),1fr)); gap:var(--s-3); margin-top:var(--s-3); }
.generation-field { @apply tw:grid tw:min-w-0 tw:gap-s-1; align-content:start; color:var(--text-secondary); }
.generation-seed,.generation-actions,.generation-save { @apply tw:flex tw:items-center tw:flex-wrap tw:gap-s-2; }
.generation-seed input { flex:1; min-width:0; width:0; }
.generation-seed button,.generation-save button { flex-shrink:0; white-space:nowrap; }
.generation-actions { margin-top:var(--s-3); }
.generation-actions :deep(.studio-select-wrapper) { flex:1; max-width:24rem; min-width:min(14rem,100%); }
.generation-save { margin-top:var(--s-3); }
.generation-save input { flex:1; min-width:min(14rem,100%); }
.generation-note { color:var(--text-secondary); }
.generation-note,.generation-error { margin:var(--s-2) 0 0; line-height:var(--lh-body); }
.generation-error { color:var(--warning-text); }
</style>
