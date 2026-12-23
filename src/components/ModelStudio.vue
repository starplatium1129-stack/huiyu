<template>
  <div class="model-studio-content">
      <div class="model-studio-scroll">
        <div class="model-studio-grid">
          <section class="model-preview-panel" :aria-label="tModelStudio('previewAria')">
            <div class="model-preview-frame" :class="{ 'is-ready': studio.ready.value }" :aria-busy="studio.previewLoading.value">
              <div :id="hostId" class="model-preview-host" :aria-hidden="!studio.ready.value"></div>
              <div v-if="!studio.ready.value" class="model-preview-feedback" role="status">
                <ArchiveIcon name="model" />
                <strong>{{ studio.previewLoading.value ? tModelStudio('previewLoadingTitle') : studio.previewFailed.value ? tModelStudio('previewFailedTitle') : tModelStudio('previewIdleTitle') }}</strong>
                <span>{{ studio.previewLoading.value ? tModelStudio('previewLoadingHint') : studio.previewFailed.value ? tModelStudio('previewFailedHint') : studio.busy.value ? tModelStudio('previewBusyHint') : tModelStudio('previewIdleHint') }}</span>
              </div>
            </div>
            <div class="model-actions" :aria-label="tModelStudio('previewActionsAria')" role="group">
              <button class="btn" :class="previewOpen ? 'btn-ghost' : 'btn-primary'" type="button" :disabled="previewDisabled" @click="togglePreview">{{ previewLabel }}</button>
              <button v-if="studio.ready.value" class="btn btn-ghost" type="button" @click="resetPreview">{{ tModelStudio('resetPreview') }}</button>
            </div>
            <p role="status" class="model-status">{{ studio.message.value }}</p>
            <p v-if="studio.saved.value && studio.dirty.value">{{ tModelStudio('dirtyNotice') }}</p>
          </section>
          <section class="model-config-panel" :aria-label="tModelStudio('configAria')">
            <section class="model-card-section" aria-labelledby="model-select-heading">
              <div class="model-card-header">
                <h3 id="model-select-heading" class="model-card-title">{{ tModelStudio('sourceTitle') }}</h3>
                <span class="model-card-subtitle">{{ tModelStudio('sourceSubtitle') }}</span>
              </div>
              <div v-if="existing.length" class="model-actions" role="group" :aria-label="tModelStudio('sourceAria')">
                <button v-for="option in sourceOptions" :key="option.id" class="btn btn-ghost model-mode" type="button"
                  :aria-pressed="source === option.id" :disabled="studio.busy.value" @click="source = option.id">{{ option.label }}</button>
              </div>
              <label v-if="source === 'existing'">{{ tModelStudio('importedCharLabel') }}
                <StudioSelect v-model="selected" :placeholder="tModelStudio('importedCharPlaceholder')" :label="tModelStudio('importedCharLabel')"
                  :disabled="studio.busy.value"
                  :options="existing.map(character => ({ value: character.id, label: character.name }))"
                  @update:model-value="(value) => studio.openExisting(String(value))" />
              </label>
              <template v-else>
                <label>{{ tModelStudio('importFolderLabel') }}<input type="file" webkitdirectory multiple :aria-label="tModelStudio('importFolderAria')" :disabled="studio.busy.value" @change="chooseFolder" /></label>
                <p>{{ tModelStudio('importFolderHint') }}</p>
              </template>
            </section>
            <details v-if="studio.inspection.value" open>
              <StudioDisclosureSummary>{{ studio.inspection.value.valid ? tModelStudio('inspectSummaryPassed') : tModelStudio('inspectSummaryNeedsFix') }}</StudioDisclosureSummary><div data-disclosure-content>
              <p>{{ tModelStudio('inspectFileStats', { count: studio.inspection.value.entries.length, size: (studio.inspection.value.totalBytes / 1048576).toFixed(1) }) }}</p>
              <ul><li v-for="(issue, index) in studio.inspection.value.issues" :key="index">{{ issue.message }} {{ issue.path || '' }}</li></ul>
              <p v-if="studio.inspection.value.candidates.parameters.length">{{ tModelStudio('inspectCandidates', { count: studio.inspection.value.candidates.parameters.length }) }}</p>
            </div></details>
            <section v-if="!studio.saved.value && studio.inspection.value?.valid" class="model-card-section" aria-labelledby="model-identity-heading">
              <div class="model-card-header">
                <h3 id="model-identity-heading" class="model-card-title">{{ tModelStudio('identityTitle') }}</h3>
                <span class="model-card-subtitle">{{ tModelStudio('identitySubtitle') }}</span>
              </div>
              <label>{{ tModelStudio('idLabel') }}<input class="input" v-model.trim="studio.identity.id" maxlength="80" placeholder="my_character" :disabled="studio.busy.value" /></label>
              <label>{{ tModelStudio('nameLabel') }}<input class="input" v-model.trim="studio.identity.name" maxlength="80" :disabled="studio.busy.value" /></label>
              <label>{{ tModelStudio('personaLabel') }}<textarea class="input" v-model="studio.identity.persona" rows="3" maxlength="8000" :disabled="studio.busy.value" /></label>
              <label>{{ tModelStudio('authorLabel') }}<input class="input" v-model.trim="studio.identity.author" maxlength="500" :disabled="studio.busy.value" /></label>
              <label>{{ tModelStudio('termsLabel') }}<textarea class="input" v-model="studio.identity.terms" rows="2" maxlength="2000" :placeholder="tModelStudio('termsPlaceholder')" :disabled="studio.busy.value" /></label>
            </section>
            <section v-if="studio.ready.value" class="model-card-section" aria-labelledby="model-tools-heading">
              <div class="model-card-header"><h3 id="model-tools-heading" class="model-card-title">{{ tModelStudio('toolsTitle') }}</h3></div>
              <div class="model-actions model-tool-modes" role="group" :aria-label="tModelStudio('toolsAria')">
                <button v-for="option in toolOptions" :key="option.id" type="button" class="btn btn-ghost model-mode"
                  :aria-pressed="tool === option.id" @click="selectTool(option.id)">{{ option.label }}</button>
              </div>
              <div v-if="tool === 'mouth'">
              <ModelCalibrationFields :title="tModelStudio('toolMouth')" :binding="studio.mouth" :parameters="studio.parameters.value" :disabled="studio.busy.value" @update="(value, select) => updateBinding(studio.mouth, value, select)" />
              <div class="model-slider-field">
                <div class="model-slider-head"><span>{{ tModelStudio('mockVoiceLevel') }}</span><span class="model-slider-val">{{ Math.round(studio.level.value * 100) }}%</span></div>
                <StudioSlider v-model="studio.level.value" :min="0" :max="1" :step="0.02" compact :disabled="!studio.ready.value" :aria-label="tModelStudio('mockVoiceLevel')" @update:model-value="() => studio.test('mouth')" />
              </div>
              </div>
              <div v-else-if="tool === 'blink'">
              <ModelCalibrationFields :title="tModelStudio('calLeftEye')" :binding="studio.leftEye" :parameters="studio.parameters.value" :disabled="studio.busy.value" @update="(value, select) => updateBinding(studio.leftEye, value, select)" />
              <ModelCalibrationFields :title="tModelStudio('calRightEye')" :binding="studio.rightEye" :parameters="studio.parameters.value" :disabled="studio.busy.value" @update="(value, select) => updateBinding(studio.rightEye, value, select)" />
              <div class="model-slider-field">
                <div class="model-slider-head"><span>{{ tModelStudio('blinkOpenClose') }}</span><span class="model-slider-val">{{ Math.round(studio.blinkLevel.value * 100) }}%</span></div>
                <StudioSlider v-model="studio.blinkLevel.value" :min="0" :max="1" :step="0.02" compact :disabled="!studio.ready.value" :aria-label="tModelStudio('blinkOpenClose')" @update:model-value="() => studio.test('blink')" />
              </div>
              </div>
              <div v-else-if="tool === 'motion'">
              <div class="model-expression-grid" role="group" :aria-label="tModelStudio('presetsAria')">
                <button
                  v-for="name in studio.expressions.value"
                  :key="name"
                  type="button"
                  class="model-expression-card"
                  :aria-pressed="activePreset === `exp:${name}`"
                  @click="playExpression(name)"
                >
                  <span class="model-expression-icon"><ArchiveIcon name="spark" /></span>
                  <span class="model-expression-copy">
                    <strong>{{ name }}</strong>
                    <small>{{ tModelStudio('expressionPreset') }}</small>
                  </span>
                </button>
                <button
                  v-for="motion in studio.motions.value"
                  :key="`${motion.group}-${motion.index}`"
                  type="button"
                  class="model-expression-card"
                  :aria-pressed="activePreset === `mot:${motion.group}-${motion.index}`"
                  @click="playMotion(motion.group, motion.index)"
                >
                  <span class="model-expression-icon"><ArchiveIcon name="wand" /></span>
                  <span class="model-expression-copy">
                    <strong>{{ motion.group }} {{ motion.index + 1 }}</strong>
                    <small>{{ tModelStudio('motionClip') }}</small>
                  </span>
                </button>
              </div>
              <p v-if="!studio.expressions.value.length && !studio.motions.value.length">{{ tModelStudio('noMotionNotice') }}</p>
              </div>
              <div v-else>
              <div class="model-slider-field">
                <div class="model-slider-head"><span>{{ tModelStudio('focusX') }}</span><span class="model-slider-val">{{ studio.focusX.value.toFixed(2) }}</span></div>
                <StudioSlider v-model="studio.focusX.value" :min="-1" :max="1" :step="0.05" compact :aria-label="tModelStudio('focusX')" @update:model-value="() => studio.test('focus')" />
              </div>
              <div class="model-slider-field">
                <div class="model-slider-head"><span>{{ tModelStudio('focusY') }}</span><span class="model-slider-val">{{ studio.focusY.value.toFixed(2) }}</span></div>
                <StudioSlider v-model="studio.focusY.value" :min="-1" :max="1" :step="0.05" compact :aria-label="tModelStudio('focusY')" @update:model-value="() => studio.test('focus')" />
              </div>
              </div>
            </section>
            <details v-if="studio.fingerprint.value">
              <StudioDisclosureSummary>{{ tModelStudio('advancedTitle') }}</StudioDisclosureSummary><div data-disclosure-content>
              <div class="model-actions">
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value || studio.draftSaving.value" @click="studio.saveDraft">{{ studio.draftSaving.value ? tModelStudio('savingDraft') : tModelStudio('saveDraft') }}</button>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value" @click="studio.restoreDraft">{{ tModelStudio('restoreDraft') }}</button>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value" @click="studio.undo">{{ tModelStudio('undoChanges') }}</button>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value" @click="studio.exportProfile">{{ tModelStudio('exportProfile') }}</button>
              </div>
              <label>{{ tModelStudio('importProfileLabel') }}<input type="file" accept="application/json,.json" :disabled="studio.busy.value" @change="chooseProfile" /></label>
              <p>{{ tModelStudio('profileFingerprintHint') }}</p>
              <code v-if="studio.fingerprint.value">{{ studio.fingerprint.value }}</code>
              <div class="model-parameter-list"><p v-for="parameter in studio.parameters.value" :key="parameter.id">{{ tModelStudio('paramRangeLine', { id: parameter.id, min: parameter.min, max: parameter.max, default: parameter.default }) }}</p></div>
              <button v-if="studio.saved.value" class="btn btn-ghost" type="button" :disabled="studio.busy.value || studio.saved.value.disabled || studio.saved.value.canRollback === false" @click="studio.rollback">{{ tModelStudio('rollbackBtn') }}</button>
              <template v-if="studio.saved.value">
                <p>{{ tModelStudio('deactivateHint') }}</p>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value || studio.saved.value.disabled" @click="studio.deactivate">{{ studio.saved.value.disabled ? tModelStudio('modelDisabled') : tModelStudio('deactivateBtn') }}</button>
              </template>
            </div></details>
          </section>
        </div>
      </div>
      <footer class="model-studio-footer">
        <button class="btn btn-primary" type="button" :disabled="studio.busy.value || !studio.ready.value || studio.needsReload.value || Boolean(studio.saved.value) && !studio.dirty.value" @click="studio.save">{{ studio.saved.value ? tModelStudio('saveCalibration') : tModelStudio('saveAndAdd') }}</button>
      </footer>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useModelStudio } from '@/composables/useModelStudio'
import type { CalibrationBinding } from '@/live2d/modelInspector'
import { listCompanionUiCharacters } from '@/utils/companionRegistry'
import ModelCalibrationFields from './ModelCalibrationFields.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { tModelStudio } from '@/i18n/modelStudio'
const hostId = `model-preview-${crypto.randomUUID()}`
const studio = useModelStudio(hostId)
const selected = ref('')
const activePreset = ref('')
const existing = listCompanionUiCharacters().filter(character => character.tags?.includes('local-import'))
const sourceOptions = computed(() => [
  { id: 'new' as const, label: tModelStudio('sourceNew') },
  { id: 'existing' as const, label: tModelStudio('sourceExisting') },
])
const source = ref<'new' | 'existing'>(existing.length ? 'existing' : 'new')
const toolOptions = computed(() => [
  { id: 'mouth' as const, label: tModelStudio('toolMouth') },
  { id: 'blink' as const, label: tModelStudio('toolBlink') },
  { id: 'motion' as const, label: tModelStudio('toolMotion') },
  { id: 'focus' as const, label: tModelStudio('toolFocus') },
])
type PreviewTool = 'mouth' | 'blink' | 'motion' | 'focus'
const tool = ref<PreviewTool>('mouth')
const previewOpen = computed(() => studio.ready.value || studio.previewLoading.value)
const previewDisabled = computed(() => previewOpen.value
  ? studio.busy.value && !studio.previewLoading.value
  : studio.busy.value || !!studio.saved.value?.disabled || (!studio.inspection.value?.valid && !studio.saved.value))
const previewLabel = computed(() => studio.previewLoading.value ? tModelStudio('previewCancel')
  : studio.ready.value ? tModelStudio('previewRelease') : studio.previewFailed.value ? tModelStudio('previewRetry') : tModelStudio('previewLoad'))
function playExpression(name: string) {
  activePreset.value = `exp:${name}`
  studio.play('expression', name)
}
function playMotion(group: string, index: number) {
  activePreset.value = `mot:${group}-${index}`
  studio.play('motion', group, index)
}
function resetPreview() {
  activePreset.value = ''
  studio.stopTest()
}
function selectTool(mode: PreviewTool) {
  if (tool.value === mode) return
  resetPreview()
  tool.value = mode
}
function togglePreview() {
  activePreset.value = ''
  if (previewOpen.value) studio.releasePreview()
  else void studio.preview()
}
function updateBinding(target: CalibrationBinding, value: CalibrationBinding, select: boolean) {
  studio.stopTest(); Object.assign(target, value)
  if (select) studio.selectBinding(target)
}
function chooseFolder(event: Event) {
  selected.value = ''
  const input = event.target as HTMLInputElement
  if (input.files?.length) void studio.selectFiles(Array.from(input.files))
  input.value = ''
}
function chooseProfile(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.[0]) void studio.importProfile(input.files[0])
  input.value = ''
}
</script>

<style>
@reference "../assets/css/tailwind.css";
.model-studio { @apply tw:box-border; width: min(1080px, calc(100vw - 24px)); max-width: none; max-height: calc(100dvh - 24px); @apply tw:m-auto tw:p-0 tw:text-primary; background: var(--bg-elevated); border: 1px solid var(--border-soft); @apply tw:rounded-lg; box-shadow: var(--shadow-lg); }
.model-studio[open] { @apply tw:flex tw:flex-col; }
.model-studio::backdrop { background: var(--art-backdrop); }
.model-studio-heading, .model-studio-footer { @apply tw:flex tw:items-center tw:justify-between tw:gap-s-3 tw:p-s-4; flex: 0 0 auto; }
.model-studio-footer { justify-content:flex-end; }
.model-studio-heading { border-bottom: 1px solid var(--border-soft); }
.model-studio-heading h2 { @apply tw:m-0 tw:text-title-sm; font-family: var(--font-serif); }
.model-studio-heading small { @apply tw:text-secondary; }
.model-studio-heading svg { @apply tw:w-[20px] tw:h-[20px]; }
.model-studio-scroll { @apply tw:overflow-auto; overscroll-behavior: contain; @apply tw:min-h-0 tw:p-s-4; }
.model-studio-grid { @apply tw:grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); @apply tw:gap-s-5; }
.model-studio label { @apply tw:grid tw:gap-s-2; margin: var(--s-2) 0; @apply tw:text-primary tw:text-body; }
.model-studio input[type=file] { width:100%; }
.model-studio :disabled { @apply tw:text-disabled; opacity: 1; @apply tw:cursor-not-allowed; }
.model-card-section { min-width: 0; margin: 0 0 var(--s-4); padding: var(--s-4); border: 1px solid var(--border-soft); border-radius: var(--r-lg); background: var(--bg-surface); box-shadow: inset 0 1px 0 var(--glass-highlight); }
.model-card-header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--s-2); margin-bottom: var(--s-3); padding-bottom: var(--s-2); border-bottom: 1px solid color-mix(in srgb, var(--border-soft) 70%, transparent); }
.model-card-title { margin: 0; font: 500 var(--fs-title-sm)/var(--lh-tight) var(--font-serif); color: var(--text-primary); }
.model-card-subtitle { color: var(--text-muted); font: 400 var(--fs-label-xs)/var(--lh-label) var(--font-mono); }
.model-slider-field { display: grid; gap: var(--s-1); margin: var(--s-3) 0; }
.model-slider-head { display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); font-size: var(--fs-label-sm); color: var(--text-secondary); }
.model-slider-val { color: var(--text-primary); font: 500 var(--fs-mono-xs)/1 var(--font-mono); font-variant-numeric: tabular-nums; }
.model-expression-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(148px, 1fr)); gap: var(--s-2); margin: var(--s-2) 0 var(--s-3); }
.model-expression-card { display: flex; align-items: center; gap: var(--s-2); padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-surface); color: var(--text-primary); text-align: left; cursor: pointer; }
.model-expression-card:hover { border-color: var(--border-strong); background: var(--bg-elevated); }
.model-expression-card[aria-pressed='true'] { border-color: var(--border-strong); background: var(--bg-elevated); box-shadow: var(--shadow-sm); }
.model-expression-icon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: var(--r-sm); background: color-mix(in srgb, var(--accent) 12%, var(--bg-elevated)); color: var(--accent); flex-shrink: 0; }
.model-studio .model-mode[aria-pressed='true'] { border-color:var(--border-strong); background:var(--bg-elevated); color:var(--text-primary); }
.model-tool-modes { margin-bottom:var(--s-3); }
.model-expression-icon .archive-icon { width: 15px; height: 15px; }
.model-expression-copy { display: grid; min-width: 0; }
.model-expression-copy strong { font-size: var(--fs-label-sm); font-weight: 600; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.model-expression-copy small { font-size: var(--fs-label-xs); color: var(--text-muted); }
.model-studio p, .model-studio li { @apply tw:text-secondary tw:leading-body tw:text-body; overflow-wrap: anywhere; }
.model-studio details { padding: var(--s-3) 0; border-bottom: 1px solid var(--border-soft); }
.model-studio summary { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); min-height:var(--control-height-sm); padding:var(--s-2); margin-inline:calc(-1 * var(--s-2)); border-radius:var(--r-sm); @apply tw:cursor-pointer tw:text-body tw:text-primary; }
.model-actions { @apply tw:flex tw:flex-wrap tw:gap-s-2; }
.model-actions .btn { @apply tw:whitespace-normal; overflow-wrap: anywhere; }
.model-endpoints { @apply tw:grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); @apply tw:gap-s-3; }
.model-preview-panel, .model-config-panel { @apply tw:min-w-0; }
.model-preview-frame { @apply tw:relative tw:h-[480px] tw:overflow-hidden tw:rounded-md; isolation:isolate; border:1px solid var(--border-soft); background:var(--bg-surface); }
.model-preview-host { position:absolute; inset:0; overflow:hidden; opacity:0; transition:opacity var(--motion-surface) var(--ease-out); }
.model-preview-frame.is-ready .model-preview-host { opacity:1; }
.model-preview-host canvas { @apply tw:max-w-full; }
.model-preview-feedback { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:safe center; gap:var(--s-3); padding:var(--s-5); overflow:auto; overscroll-behavior:contain; text-align:center; color:var(--text-secondary); }
.model-preview-feedback::before { content:''; position:absolute; inset:var(--s-3); border:1px dashed var(--border-soft); border-radius:var(--r-sm); pointer-events:none; }
.model-preview-feedback > * { flex-shrink:0; }
.model-preview-feedback > .archive-icon { width:56px; height:56px; color:var(--accent); --icon-stroke:var(--icon-stroke-xl); }
.model-preview-feedback strong { color:var(--text-primary); font:600 var(--fs-title-sm)/var(--lh-tight) var(--font-serif); }
.model-preview-feedback span { max-width:28ch; font-size:var(--fs-body-sm); line-height:var(--lh-body); }
.model-preview-panel > .model-actions { margin-top:var(--s-3); }
.model-status { @apply tw:p-s-3; background: var(--bg-surface); @apply tw:rounded-md; }
.model-studio code { @apply tw:block; overflow-wrap: anywhere; @apply tw:text-secondary; }
.model-parameter-list { @apply tw:max-h-[220px] tw:overflow-auto; }
.model-studio-footer { border-top: 1px solid var(--border-soft); }
.model-studio-footer .btn { @apply tw:shrink-0; }
.model-studio :focus-visible { outline: none; box-shadow: var(--focus-shadow); }
/* Calibrating a long form must not scroll the model out of its neighboring viewport. */
@media (min-width:721px) {
  .model-studio-scroll { display:flex; flex:1; overflow:hidden; }
  .model-studio-grid { flex:1; min-height:0; grid-template-rows:minmax(0,1fr); }
  .model-preview-panel, .model-config-panel { min-height:0; overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; padding:var(--s-1); scroll-padding-block:var(--s-2); }
}
@media (max-width: 720px) {
  .model-studio-grid { grid-template-columns: minmax(0, 1fr); }
  .model-preview-frame { height:clamp(140px, 28dvh, 300px); }
  /* Keep the live model in sight when scrolling the calibration pane. */
  .model-preview-panel:has(.model-preview-frame.is-ready) { position:sticky; top:0; z-index:1; align-self:start; background:var(--bg-elevated); }
  .model-studio-footer { @apply tw:flex-wrap; }
  .model-studio-footer .btn { @apply tw:w-full; }
}
/* A short desktop keeps the preview actions near the frame instead of below 480px of canvas. */
@media (min-width:721px) and (max-height:680px) { .model-preview-frame { height:clamp(180px,calc(100dvh - var(--desktop-chrome-height,0px) - 270px),320px); } }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .model-preview-host { transition:none; }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) .model-preview-host { transition:none; } }
</style>
