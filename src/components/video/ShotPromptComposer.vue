<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watch } from 'vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioSelect, { type StudioSelectOption } from '@/components/ui/StudioSelect.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import {
  matchesVideoPresetRating, presetCategoriesFor, videoPresetRatings,
  type VideoPresetCategory,
} from './videoPromptPresets'
import {
  assembleVideoPrompt, blankVideoPromptFields, videoPromptGuidance, videoPromptPresets,
  type ShotPromptMode, type VideoPromptEdit, type VideoPromptFields,
} from './shotPromptComposer'
import { videoShotEditorText } from '@/i18n/videoShotEditor'

const PRESET_COLLAPSED_LIMIT = 6

const props = withDefaults(defineProps<VideoPromptEdit & {
  mode: ShotPromptMode
  cameraOptions: readonly StudioSelectOption[]
  motionOptions: readonly StudioSelectOption[]
  maxLength?: number
  disabled?: boolean
}>(), { maxLength: 4000 })
const emit = defineEmits<{ apply: [edit: VideoPromptEdit]; draft: [hasDraft: boolean] }>()

const id = useId()
const disclosure = ref<HTMLDetailsElement | null>(null)
const primaryAction = ref<HTMLButtonElement | null>(null)
const revealed = ref(false)
const rating = ref<string | number>('all')
const category = ref<'all' | VideoPresetCategory>('all')
const presetsExpanded = ref(false)
const fields = ref(blankVideoPromptFields())
const camera = ref<VideoPromptEdit['camera'] | ''>('')
const motion = ref<VideoPromptEdit['motion'] | ''>('')
const noticeState = ref<{ key: 'composerLoadedPreset'; title: string } | { key: 'composerAppliedNotice' | 'composerUndoneNotice' } | null>(null)
const notice = computed(() => {
  if (!noticeState.value) return ''
  if (noticeState.value.key === 'composerLoadedPreset') {
    return videoShotEditorText('composerLoadedPreset', { title: noticeState.value.title })
  }
  return videoShotEditorText(noticeState.value.key)
})
const lastEdit = shallowRef<{ before: VideoPromptEdit; after: VideoPromptEdit; replace: boolean } | null>(null)
const cameraOptions = computed(() => [{ value: '', label: videoShotEditorText('composerKeepCurrent') }, ...props.cameraOptions])
const motionOptions = computed(() => [{ value: '', label: videoShotEditorText('composerKeepCurrent') }, ...props.motionOptions])
const categories = computed(() => presetCategoriesFor(props.mode, rating.value))
const ratingPresets = computed(() => videoPromptPresets[props.mode].filter(preset => matchesVideoPresetRating(preset, rating.value)))
const presets = computed(() => category.value === 'all'
  ? ratingPresets.value
  : ratingPresets.value.filter(preset => preset.category === category.value))
const visiblePresets = computed(() => presetsExpanded.value ? presets.value : presets.value.slice(0, PRESET_COLLAPSED_LIMIT))

watch(() => revealed.value && Boolean(camera.value || motion.value || Object.values(fields.value).some(value => value.trim())),
  hasDraft => emit('draft', hasDraft))

watch([() => props.mode, rating, categories], ([, , nextCategories]) => {
  if (!nextCategories.some(item => item.id === category.value)) category.value = 'all'
})

type PromptField = { key: keyof VideoPromptFields; label: string; placeholder: string }
const promptFields = computed<PromptField[]>(() => [
  ...(props.mode === 'text'
    ? [{ key: 'setup' as const, label: videoShotEditorText('composerFieldSetupLabel'), placeholder: videoShotEditorText('composerFieldSetupPlaceholder') }]
    : []),
  { key: 'action', label: videoShotEditorText('composerFieldActionLabel'), placeholder: videoShotEditorText('composerFieldActionPlaceholder') },
  { key: 'atmosphere', label: videoShotEditorText('composerFieldAtmosphereLabel'), placeholder: videoShotEditorText('composerFieldAtmospherePlaceholder') },
  { key: 'ending', label: videoShotEditorText('composerFieldEndingLabel'), placeholder: videoShotEditorText('composerFieldEndingPlaceholder') },
])

function readPrompt(): VideoPromptEdit {
  return { prompt: props.prompt, camera: props.camera, motion: props.motion }
}

function sameEdit(a: VideoPromptEdit, b: VideoPromptEdit): boolean {
  return a.prompt === b.prompt && a.camera === b.camera && a.motion === b.motion
}

function loadPreset(preset: (typeof presets.value)[number]) {
  fields.value = { ...blankVideoPromptFields(), ...preset.fields }
  camera.value = preset.camera
  motion.value = preset.motion
  noticeState.value = { key: 'composerLoadedPreset', title: preset.title }
}

const appliedEdit = computed(() => lastEdit.value && sameEdit(lastEdit.value.after, props) ? lastEdit.value : null)
const basePrompt = computed(() => appliedEdit.value?.before.prompt ?? props.prompt)
const fragment = computed(() => assembleVideoPrompt(props.mode, fields.value))
const replaceOnApply = computed(() => appliedEdit.value?.replace ?? !basePrompt.value.trim())
const primaryLabel = computed(() => videoShotEditorText(
  appliedEdit.value ? 'composerUpdateApplied' : replaceOnApply.value ? 'composerFillPrompt' : 'composerAppendPrompt',
))

function buildEdit(replace: boolean): VideoPromptEdit {
  const original = basePrompt.value.trimEnd()
  const text = fragment.value
  const alreadyIncluded = original === text || original.endsWith(`\n${text}`)
  const prompt = replace ? text : alreadyIncluded ? original : [original, text].filter(Boolean).join('\n')
  return { prompt, camera: camera.value || props.camera, motion: motion.value || props.motion }
}

function canApply(edit: VideoPromptEdit): boolean {
  return !props.disabled && !!fragment.value && edit.prompt.trim().length >= 8
    && edit.prompt.length <= props.maxLength && !sameEdit(edit, props)
}

const preview = computed(() => buildEdit(replaceOnApply.value))
const canReplace = computed(() => !!basePrompt.value.trim() && !replaceOnApply.value)

function apply(replace: boolean) {
  const edit = buildEdit(replace)
  if (!canApply(edit)) return
  const usedReplaceButton = replace && canReplace.value
  lastEdit.value = { before: appliedEdit.value?.before ?? readPrompt(), after: edit, replace }
  emit('apply', edit)
  noticeState.value = { key: 'composerAppliedNotice' }
  if (usedReplaceButton) void focusPrimaryAction()
}

function undo() {
  if (!appliedEdit.value || props.disabled) return
  emit('apply', appliedEdit.value.before)
  lastEdit.value = null
  noticeState.value = { key: 'composerUndoneNotice' }
  void focusPrimaryAction()
}

async function focusPrimaryAction() {
  await nextTick()
  if (disclosure.value?.open && document.activeElement === document.body) {
    const target = primaryAction.value ?? disclosure.value.querySelector('summary')
    target?.focus({ preventScroll: true })
  }
}
</script>

<template>
  <details ref="disclosure" class="video-prompt-workbench" @toggle="revealed ||= !!disclosure?.open">
    <StudioDisclosureSummary class="workbench-summary">
      <ArchiveIcon name="wand" />{{ videoShotEditorText('composerSummary') }}
    </StudioDisclosureSummary>
    <div class="workbench-body" data-disclosure-content>
      <template v-if="revealed">
        <fieldset class="workbench-group" :disabled="disabled">
          <legend class="field-label">{{ videoShotEditorText('composerPresetsLegend') }}</legend>
          <p class="field-hint">{{ videoPromptGuidance[mode] }}</p>
          <StudioSelect v-model="rating" class="workbench-rating" :label="videoShotEditorText('composerRatingLabel')" size="sm" inline :options="videoPresetRatings" :disabled="disabled" />
          <div v-if="categories.length > 2" class="workbench-categories studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="videoShotEditorText('composerCategoryAria')">
            <AnimatedSelection />
            <button v-for="cat in categories" :key="cat.id" type="button" :aria-pressed="category === cat.id" :disabled="disabled" @click="category = cat.id">
              {{ cat.label }}
            </button>
          </div>
          <div class="workbench-presets">
            <button v-for="preset in visiblePresets" :key="preset.id" class="btn btn-ghost btn-sm" type="button"
              :disabled="disabled" @click="loadPreset(preset)">
              <ArchiveIcon :name="preset.icon" />{{ preset.title }}{{ preset.rating && preset.rating !== 'All' ? ' · ' + preset.rating : '' }}
            </button>
          </div>
          <div v-if="presets.length > PRESET_COLLAPSED_LIMIT" class="workbench-preset-more">
            <button class="btn btn-quiet btn-sm" type="button" :aria-expanded="presetsExpanded" @click="presetsExpanded = !presetsExpanded">
              {{ presetsExpanded ? videoShotEditorText('composerCollapsePresets') : videoShotEditorText('composerExpandPresets', { count: presets.length }) }}
            </button>
          </div>
        </fieldset>

        <fieldset class="workbench-group" :disabled="disabled">
          <legend class="field-label">{{ videoShotEditorText('composerAssembleLegend') }}</legend>
          <div class="workbench-fields">
            <label v-for="field in promptFields" :key="field.key" class="field">
              <span class="field-label">{{ field.label }}</span>
              <textarea v-model="fields[field.key]" class="textarea" rows="3" maxlength="4000"
                :placeholder="field.placeholder" spellcheck="false" autocorrect="off" autocapitalize="off" />
            </label>
          </div>
          <div class="workbench-parameters">
            <div class="field">
              <label :for="`${id}-camera`" class="field-label">{{ videoShotEditorText('cameraMotionLabel') }}</label>
              <StudioSelect :id="`${id}-camera`" v-model="camera" :label="videoShotEditorText('cameraMotionLabel')" :options="cameraOptions" :disabled="disabled" />
            </div>
            <div class="field">
              <label :for="`${id}-motion`" class="field-label">{{ videoShotEditorText('subjectMotionLabel') }}</label>
              <StudioSelect :id="`${id}-motion`" v-model="motion" :label="videoShotEditorText('subjectMotionLabel')" :options="motionOptions" :disabled="disabled" />
            </div>
          </div>
          <p class="field-hint workbench-parameter-hint">{{ videoShotEditorText('composerParameterHint') }}</p>
        </fieldset>

        <div v-if="fragment" class="workbench-preview">
          <div class="workbench-preview-heading">
            <label :for="`${id}-preview`" class="field-label">{{ videoShotEditorText(replaceOnApply ? 'composerPreviewLabel' : 'composerAppendedPreviewLabel') }}</label>
            <span class="field-hint" :class="{ 'workbench-limit': preview.prompt.length > maxLength }">{{ preview.prompt.length }} / {{ maxLength }}</span>
          </div>
          <textarea :id="`${id}-preview`" class="textarea" rows="4" readonly :value="preview.prompt" />
          <p v-if="preview.prompt.length > maxLength" class="field-hint workbench-limit">{{ videoShotEditorText(canReplace ? 'composerTooLongOrReplace' : 'composerTooLong') }}</p>
        </div>
        <div v-if="fragment || appliedEdit" class="workbench-actions">
          <button v-if="fragment" ref="primaryAction" class="btn btn-primary btn-sm" type="button"
            :aria-disabled="!canApply(preview)" @click="apply(replaceOnApply)">{{ primaryLabel }}</button>
          <button v-if="fragment && canReplace" class="btn btn-ghost btn-sm" type="button" :disabled="!canApply(buildEdit(true))" @click="apply(true)">{{ videoShotEditorText('composerReplaceBtn') }}</button>
          <button v-if="appliedEdit" class="btn btn-ghost btn-sm" type="button" :disabled="disabled" @click="undo">{{ videoShotEditorText('composerUndoBtn') }}</button>
        </div>
        <p class="field-hint workbench-notice" role="status">{{ notice }}</p>
      </template>
    </div>
  </details>
</template>

<style scoped>
.video-prompt-workbench { container:video-prompt / inline-size; min-inline-size:0; border-block-start:1px solid var(--border-soft); padding-block-start:var(--s-2); }
.workbench-summary { padding:var(--s-2); margin-inline:calc(-1 * var(--s-2)); color:var(--text-primary); font-size:var(--fs-label); font-weight:600; cursor:pointer; }
.workbench-summary:focus-visible { outline:2px solid var(--text-secondary); outline-offset:2px; }
.workbench-summary > .archive-icon { color:var(--accent); }
.workbench-body, .workbench-preview { display:grid; gap:var(--s-3); }
.workbench-body { padding-block:var(--s-2); }
.workbench-group { min-inline-size:0; margin:0; padding:0; border:0; }
.workbench-group legend { padding:0; margin-block-end:var(--s-2); }
.workbench-group p, .workbench-preview p, .workbench-notice { margin:0; }
.workbench-group .workbench-parameter-hint { margin-block-start:var(--s-2); }
.workbench-presets { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,8.5rem),1fr)); gap:var(--s-2); margin-block-start:var(--s-2); }
.workbench-rating { margin-block-start:var(--s-2); }
.workbench-categories { flex-wrap:wrap; margin-block-start:var(--s-2); }
.workbench-preset-more { display:flex; justify-content:flex-start; margin-block-start:var(--s-2); }
.workbench-presets .btn { justify-content:flex-start; white-space:normal; text-align:start; }
.workbench-fields, .workbench-parameters { display:grid; gap:var(--s-3); }
.workbench-parameters { margin-block-start:var(--s-3); }
.workbench-fields textarea { min-block-size:4.75rem; }
.workbench-preview { gap:var(--s-2); }
.workbench-preview-heading, .workbench-actions { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.workbench-preview-heading { justify-content:space-between; }
.workbench-preview textarea { background:var(--bg-base); }
.workbench-limit { color:var(--warning-text); }
@container video-prompt (min-width:26rem) {
  .workbench-fields, .workbench-parameters { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .workbench-fields > :last-child:nth-child(odd) { grid-column:1 / -1; }
}
</style>
