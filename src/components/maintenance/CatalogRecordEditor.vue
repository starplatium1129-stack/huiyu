<template>
  <section class="catalog-editor" :aria-label="recordEditorText('editor')">
    <header class="catalog-editor-head">
      <span class="catalog-editor-thumb">
        <RuntimeImage v-if="previewImage" :src="previewImage" v-slot="{ image, failed }">
          <img v-if="image.src && !failed" v-bind="image" alt="" :class="{ 'is-mature': previewAdult }" />
          <ArchiveIcon v-else :name="icon" />
        </RuntimeImage>
        <ArchiveIcon v-else :name="icon" />
      </span>
      <div class="catalog-editor-head-copy">
        <div class="catalog-editor-meta">
          <span class="catalog-preview-badge">{{ CATALOG_LABELS[record.kind] }}</span>
          <span v-if="characterLabel" class="catalog-preview-badge is-character">{{ characterLabel }}</span>
          <span v-if="categoryLabel" class="catalog-preview-badge">{{ categoryLabel }}</span>
          <span v-if="previewAdult && adultLabel" class="catalog-preview-badge is-adult">{{ adultLabel }}</span>
          <code v-if="record.id" class="catalog-editor-id">{{ record.id }}</code>
        </div>
        <h2>{{ title }}</h2>
      </div>
      <small class="catalog-revision">{{ record.revision ? recordEditorText('revision', { revision: record.revision }) : recordEditorText('newItem') }}</small>
    </header>
    <template v-if="record.kind !== 'document'">
      <details v-for="section in sections" :key="section" class="catalog-writing-section" :open="defaultOpen(section) || forcedOpen.has(section)" @toggle="toggleSection(section, $event)">
        <StudioDisclosureSummary>{{ sectionLabel(section) }}</StudioDisclosureSummary>
        <div data-disclosure-content class="form-grid">
          <template v-if="defaultOpen(section) || revealedSections.has(section) || forcedOpen.has(section)">
          <label v-for="field in sectionFields(section)" :key="field.path" class="form-group" :class="{ 'form-group-full': isFullWidthField(field, sectionFields(section)) }" :data-catalog-field="field.path">
            <span class="field-label">{{ field.label }}</span>
            <ToggleSwitch v-if="field.type === 'boolean'" :model-value="Boolean(fieldValue(record.data, field.path))" :label="field.label" :disabled="fieldsDisabled || locked(field.path)" @update:model-value="update(field, $event)" />
            <StudioSelect v-else-if="fieldOptions.get(field.path)?.length" :model-value="String(fieldValue(record.data, field.path) ?? '')" :label="field.label" :disabled="fieldsDisabled || locked(field.path)" :options="fieldOptions.get(field.path)" :aria-invalid="fieldError?.field === field.path || undefined" :aria-describedby="fieldError?.field === field.path ? fieldErrorId : undefined" @update:model-value="update(field, String($event))" />
            <textarea v-else-if="field.type === 'long' || field.type === 'list'" class="input" :value="text(field)" :rows="field.path === 'profile.bg_story' ? 4 : 3" :disabled="fieldsDisabled || locked(field.path)" :placeholder="placeholder(field)" :aria-invalid="fieldError?.field === field.path || undefined" :aria-describedby="fieldError?.field === field.path ? fieldErrorId : undefined" @input="update(field, ($event.target as HTMLTextAreaElement).value)"></textarea>
            <input v-else class="input" :value="text(field)" :disabled="fieldsDisabled || locked(field.path)" :placeholder="placeholder(field)" :aria-invalid="fieldError?.field === field.path || undefined" :aria-describedby="fieldError?.field === field.path ? fieldErrorId : undefined" @input="update(field, ($event.target as HTMLInputElement).value)" />
            <span v-if="field.type === 'list'" class="catalog-field-note">{{ recordEditorText('perLine') }}</span>
            <span v-if="field.path === 'rating'" class="catalog-field-note">{{ recordEditorText('ratingSync') }}</span>
            <span v-if="field.path === 'sampleRating'" class="catalog-field-note">{{ recordEditorText('sampleRating') }}</span>
            <span v-if="field.path === 'outfitId' && outfitReadError" class="catalog-error" role="alert">{{ recordEditorText('outfitsError', { outfitReadError }) }}</span>
            <span v-if="fieldError?.field === field.path" :id="fieldErrorId" class="catalog-error" role="alert">{{ fieldError.message }}</span>
          </label>
          </template>
        </div>
      </details>
    </template>
    <CatalogDocumentEditor v-else v-model:record="record" :disabled="fieldsDisabled" />
    <CatalogPromptPreview v-if="record.kind !== 'document' && !fieldValue(record.data, 'draftDefaultOutfit') && advanced === null" :record="record" :pending="pending" :dirty="dirty" />
    <details class="catalog-advanced catalog-management-info" :open="!record.revision">
      <StudioDisclosureSummary>{{ recordEditorText('management') }}</StudioDisclosureSummary>
      <div data-disclosure-content class="form-grid">
        <label class="form-group" data-catalog-field="id"><span class="field-label">{{ recordEditorText('id') }}</span><input v-model="record.id" class="input" :aria-invalid="fieldError?.field === 'id' || undefined" :aria-describedby="fieldError?.field === 'id' ? fieldErrorId : undefined" :disabled="!!record.revision || fieldsDisabled || record.kind === 'outfit'" /><span v-if="fieldError?.field === 'id'" :id="fieldErrorId" class="catalog-error" role="alert">{{ fieldError.message }}</span></label>
        <label class="form-group" data-catalog-field="sortOrder"><span class="field-label">{{ record.revision ? recordEditorText('order') : recordEditorText('autoOrder') }}</span><input v-model.number="record.sortOrder" class="input" type="number" step="1" :aria-invalid="fieldError?.field === 'sortOrder' || undefined" :aria-describedby="fieldError?.field === 'sortOrder' ? fieldErrorId : undefined" :disabled="fieldsDisabled" /><span v-if="fieldError?.field === 'sortOrder'" :id="fieldErrorId" class="catalog-error" role="alert">{{ fieldError.message }}</span></label>
        <label v-for="field in fields.filter(f => technicalPaths.has(f.path))" :key="field.path" class="form-group"><span class="field-label">{{ field.label }}</span><textarea v-if="field.type === 'list'" class="input" rows="2" :value="text(field)" :disabled="fieldsDisabled || locked(field.path)" @input="update(field, ($event.target as HTMLTextAreaElement).value)"></textarea><input v-else class="input" :value="text(field)" :disabled="fieldsDisabled || locked(field.path)" @input="update(field, ($event.target as HTMLInputElement).value)" /></label>
      </div>
    </details>
    <details v-if="!systemDocument" class="catalog-advanced" data-catalog-field="advanced" :open="advancedOpen" @toggle="toggleAdvanced">
      <StudioDisclosureSummary>{{ recordEditorText('advanced') }}</StudioDisclosureSummary><div data-disclosure-content>
      <p v-if="advanced !== null" class="catalog-note" role="status">{{ recordEditorText('changesHint') }}</p>
      <textarea v-if="advancedRevealed" :value="advancedText" class="input" rows="12" :aria-label="recordEditorText('data')" :aria-invalid="!!completeDataError" :aria-describedby="completeDataError ? 'catalog-advanced-error' : undefined" :disabled="disabled" @input="updateAdvanced"></textarea>
      <button v-if="advancedRevealed" class="btn btn-ghost btn-sm" type="button" :disabled="disabled || advanced === null" @click="emit('applyAdvanced', owner)">{{ recordEditorText('apply') }}</button>
      <button v-if="advanced !== null" class="btn btn-quiet btn-sm" type="button" :disabled="disabled" @click="emit('discardAdvanced', owner)">{{ recordEditorText('discard') }}</button>
      <p v-if="completeDataError" id="catalog-advanced-error" role="alert" class="catalog-error">{{ completeDataError }}</p></div>
    </details>
    <p v-if="error" role="alert" class="catalog-error">{{ error }}</p>
    <p v-if="generated" class="catalog-note">{{ recordEditorText('generatedHint') }}</p>
    <footer class="catalog-editor-footer">
      <span v-if="systemDocument">{{ recordEditorText('readonly') }}</span>
      <div class="catalog-actions">
        <button v-if="record.revision && record.kind !== 'document'" class="catalog-text-button" type="button" :disabled="fieldsDisabled" @click="$emit('remove')">{{ recordEditorText('archive') }}</button>
        <button v-if="record.kind !== 'document' && !(record.kind === 'character' && fieldValue(record.data, 'popular'))" class="btn btn-ghost" type="button" :disabled="fieldsDisabled" @click="$emit('duplicate')">{{ recordEditorText('duplicate') }}</button>
        <button class="btn btn-primary" type="button" :disabled="disabled || systemDocument || (!!error && advanced === null)" @click="$emit('stage')">{{ recordEditorText('stage') }}</button>
      </div>
    </footer>
  </section>
</template>
<script setup lang="ts">
import { catalogFieldsText, type CatalogFieldsMessageKey } from '@/i18n/catalogFields'
import { portraitNames } from '@/utils/curatedCatalogExamples'
import { recordEditorText } from '@/i18n/recordEditor'

import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import ArchiveIcon, { type ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import CatalogDocumentEditor from './CatalogDocumentEditor.vue'
import CatalogPromptPreview from './CatalogPromptPreview.vue'
import type { CatalogChange, CatalogRecord } from '@/api/catalogApi'
import { catalogApi } from '@/api/catalogApi'
import { CATALOG_FIELDS, fieldValue, setField, type CatalogField } from '@/composables/scene/catalogFields'
import { CATALOG_LABELS, recordTitle } from '@/composables/scene/catalogFields'
import type { CatalogFieldError } from '@/composables/scene/useCatalogMaintenance'
const props = defineProps<{ disabled: boolean; characterNames: Record<string, string>; pending: CatalogChange[]; dirty: boolean; advanced: string | null; advancedError: string; fieldError: CatalogFieldError | null; editorSession: number; previewImage?: string; previewAdult?: boolean; characterLabel?: string; categoryLabel?: string; adultLabel?: string }>()
const fieldErrorId = `catalog-field-error-${useId()}`
const record = defineModel<CatalogRecord>('record', { required: true })
const emit = defineEmits<{ stage: []; duplicate: []; remove: []; fieldInput: []; advanced: [text: string, owner: number]; applyAdvanced: [owner: number]; discardAdvanced: [owner: number] }>()
const fields = computed(() => CATALOG_FIELDS[record.value.kind].filter(field => !field.path.startsWith('draftDefaultOutfit.') || !!fieldValue(record.value.data, 'draftDefaultOutfit'))), sections = computed(() => [...new Set(fields.value.map(f => f.section))])
const title = computed(() => recordTitle(record.value, recordEditorText('start')))
const icon = computed<ArchiveIconName>(() => ({ character: 'character', outfit: 'wardrobe', scene: 'scene', blueprint: 'spark', document: 'manager' } as const)[record.value.kind])
const technicalPaths = new Set(['outfit.id', 'popular.exactTokens', 'popular.exactPrefixes', 'popular.supportedEngines', 'profile.portrait', 'compositionIntent', 'coverageTags'])
const derivedPaths = new Set(['mature'])
const pairedLongPaths = new Set(['story', 'storyJa', 'prompt', 'negative', 'animaCaption', 'promptProse', 'promptTokens', 'negativeTokens', 'nsfwProse', 'nsfwTokens'])
function sectionFields(section: CatalogFieldsMessageKey) {
  return fields.value.filter(f => f.section === section && !technicalPaths.has(f.path) && !derivedPaths.has(f.path))
}
function isFullWidthField(field: CatalogField, list: CatalogField[]) {
  if (field.type === 'long' || field.type === 'list') return !pairedLongPaths.has(field.path)
  if (field.path === 'title') {
    const shortCount = list.filter(f => f.type !== 'long' && f.type !== 'list').length
    return shortCount % 2 === 1
  }
  return false
}
const error = ref(''), advancedRevealed = ref(props.advanced !== null), advancedOpen = ref(props.advanced !== null)
const owner = props.editorSession
let disposed = false
onBeforeUnmount(() => { disposed = true })
const fieldsDisabled = computed(() => props.disabled || props.advanced !== null)
const outfitChoices = ref<Array<{ value: string; label: string }>>([])
const outfitLoading = ref(false)
const outfitReadError = ref('')
watch(() => record.value.kind === 'blueprint' ? String(fieldValue(record.value.data, 'characterId') ?? '') : '', async (characterId, _previous, onCleanup) => {
  outfitChoices.value = []; outfitReadError.value = ''
  if (!characterId) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  outfitLoading.value = true
  try {
    const first = await catalogApi.query({ kind: 'outfit', character: characterId, pageSize: 100 }, controller.signal)
    const rest = await Promise.all(Array.from({ length: Math.max(0, Math.ceil(first.total / 100) - 1) }, (_, index) =>
      catalogApi.query({ kind: 'outfit', character: characterId, page: index + 2, pageSize: 100 }, controller.signal)))
    if (!controller.signal.aborted) outfitChoices.value = [first, ...rest].flatMap(page => page.items).map(item => ({ value: item.id.split('/').slice(1).join('/'), label: item.title }))
  } catch (e) { if (!controller.signal.aborted) outfitReadError.value = (e as Error).message }
  finally { if (!controller.signal.aborted) outfitLoading.value = false }
}, { immediate: true })
const advancedText = computed(() => props.advanced ?? JSON.stringify(record.value.data, null, 2))
const completeDataError = computed(() => props.advancedError || (props.fieldError?.field === 'advanced' ? props.fieldError.message : ''))
function toggleAdvanced(event: Event) {
  advancedOpen.value = (event.target as HTMLDetailsElement).open
  if (advancedOpen.value) advancedRevealed.value = true
}
watch(() => [props.advanced, completeDataError.value], () => {
  if (props.advanced !== null || completeDataError.value) { advancedOpen.value = true; advancedRevealed.value = true }
})
function updateAdvanced(event: Event) {
  if (!disposed && !props.disabled) emit('advanced', (event.target as HTMLTextAreaElement).value, owner)
}
const revealedSections = ref(new Set<string>())
const forcedOpen = ref(new Set<string>())
watch(() => props.fieldError?.field, async path => {
  if (!path) return
  const section = fields.value.find(field => field.path === path)?.section
  if (section) { revealedSections.value.add(section); forcedOpen.value.add(section) }
  await nextTick()
  const el = document.querySelector<HTMLElement>(`[data-catalog-field="${path}"]`)
  if (el) {
    el.scrollIntoView({ behavior: 'instant', block: 'nearest' })
    const focusable = el.querySelector<HTMLElement>('input:not(:disabled), textarea:not(:disabled), [role="combobox"]:not(:disabled), button:not(:disabled)') ?? el
    focusable.focus({ preventScroll: true })
  }
}, { immediate: true })
function toggleSection(section: string, event: Event) {
  if ((event.target as HTMLDetailsElement).open) revealedSections.value.add(section)
  else forcedOpen.value.delete(section)
}
const generated = computed(() => !!fieldValue(record.value.data, 'generatedRecipe'))
const systemDocument = computed(() => record.value.kind === 'document' && !['curation', 'tags', 'tag-dictionary-policy'].includes(record.value.id))
const locked = (path: string) => (record.value.kind === 'outfit' && record.value.revision > 0 && ['characterId', 'outfit.id'].includes(path))
  || (generated.value && !['title', 'description', 'story', 'storyJa', 'category'].includes(path))
const sectionLabel = (section: CatalogFieldsMessageKey) => ({ profile: recordEditorText('story'), visual: recordEditorText('appearance'), identity: recordEditorText('identity'), outfitBinding: recordEditorText('outfit'), outfitContents: recordEditorText('outfitDescription'), basics: recordEditorText('storyDescription'), facts: recordEditorText('details'), prompts: recordEditorText('imageDescription') } as Record<string, string>)[section] || catalogFieldsText(section)
const defaultOpen = (section: string) => ['profile', 'visual', 'outfitBinding', 'basics', 'firstOutfit'].includes(section)
  || section === 'identity' && !!fieldValue(record.value.data, 'draftDefaultOutfit')
function selectionOptions(field: CatalogField) {
  let options: Array<{ value: string; label: string }> = []
  if (['characterId', 'char'].includes(field.path)) options = field.path === 'char'
    ? [{ value: 'nene', label: portraitNames.nene }, { value: 'natsume', label: portraitNames.natsume }, { value: 'triad', label: portraitNames.triad }]
    : Object.entries(props.characterNames).map(([value, label]) => ({ value, label }))
  else if (['rating', 'sampleRating'].includes(field.path)) options = [{ value: 'All', label: recordEditorText('allAges') }, { value: 'R15', label: recordEditorText('r15') }, { value: 'R18', label: recordEditorText('adult') }]
  else if (field.path === 'outfitId' && record.value.kind === 'blueprint') options = [{ value: '', label: outfitLoading.value ? recordEditorText('loadingOutfits') : outfitReadError.value ? recordEditorText('outfitsUnavailable') : recordEditorText('chooseOutfit') }, ...outfitChoices.value]
  else if (field.path === 'popular.adultEligibility') options = [{ value: 'adult', label: recordEditorText('adultAge') }, { value: 'unknown', label: recordEditorText('unconfirmed') }, { value: 'underage', label: recordEditorText('minor') }]
  else if (field.path === 'popular.recommendedEngine') options = [{ value: 'anima-miaomiao-v1.6', label: recordEditorText('animeEngine') }, { value: 'krea2-turbo-fp8', label: recordEditorText('generalEngine') }]
  if (!options.length) return options
  const value = String(fieldValue(record.value.data, field.path) ?? '')
  if (value && !options.some(o => o.value === value)) options.unshift({ value, label: recordEditorText('current') })
  return options
}
const fieldOptions = computed(() => new Map(fields.value.map(field => [field.path, selectionOptions(field)])))
function text(field: CatalogField) {
  const value = fieldValue(record.value.data, field.path)
  return field.type === 'list' && Array.isArray(value) ? value.join('\n') : value && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value ?? '')
}
function placeholder(field: CatalogField) {
  return ({ title: recordEditorText('nameMoment'), story: recordEditorText('storyHint'), description: recordEditorText('ideaHint'), 'profile.bg_story': recordEditorText('backgroundHint'), 'profile.name': recordEditorText('nameHint'), 'outfit.name': recordEditorText('outfitHint'), location: recordEditorText('placeHint'), action: recordEditorText('actionHint') } as Record<string, string>)[field.path] || ''
}
function update(field: CatalogField, input: string | boolean) {
  if (disposed || fieldsDisabled.value) return
  emit('fieldInput')
  error.value = ''
  try {
    const before = fieldValue(record.value.data, field.path)
    if (before && typeof before === 'object' && field.type !== 'list') {
      const value: unknown = JSON.parse(String(input))
      if (!value || typeof value !== 'object') throw new Error(recordEditorText('structured'))
      const paths = field.path.split('.'), leaf = paths.pop()!
      const target = fieldValue(record.value.data, paths.join('.')) as Record<string, unknown>
      target[leaf] = value
    } else setField(record.value.data, field, input)
    if (record.value.kind === 'blueprint' && field.path === 'characterId' && before !== input) (record.value.data as Record<string, unknown>).outfitId = ''
    if (record.value.kind === 'scene' && field.path === 'char') (record.value.data as Record<string, unknown>).character = input === 'triad' ? ['nene', 'natsume'] : [String(input)]
    if (record.value.kind === 'character' && field.path === 'popular.recommendedEngine') {
      const popular = fieldValue(record.value.data, 'popular') as Record<string, unknown>
      const supported = Array.isArray(popular.supportedEngines) ? popular.supportedEngines as string[] : []
      if (!supported.includes(String(input))) popular.supportedEngines = [...supported, String(input)]
    }
    if (record.value.kind === 'scene' && field.path === 'rating') (record.value.data as Record<string, unknown>).mature = input === 'R18'
    if (record.value.kind === 'outfit' && !record.value.revision) record.value.id = String(fieldValue(record.value.data, 'characterId') ?? '') + '/' + String(fieldValue(record.value.data, 'outfit.id') ?? '')
  } catch (e) { error.value = (e as Error).message }
}
// Staging or applying complete data supersedes this session's structured-field error.
watch([record, () => record.value.data], () => { error.value = '' })
</script>
