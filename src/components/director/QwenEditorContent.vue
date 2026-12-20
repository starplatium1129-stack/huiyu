<template>
  <article class="qwen-studio">
    <div class="qwen-layout">
      <section class="qwen-canvas" :aria-label="t('imagePreview')">
        <div class="qwen-toolbar"><div class="studio-segments" role="group" :aria-label="t('previewSelector')"><AnimatedSelection />
          <button type="button" :class="{ active: preview === 'result' }" :aria-pressed="preview === 'result'" @click="preview = 'result'">{{ t('result') }}</button>
          <button type="button" :class="{ active: preview === 'source' }" :aria-pressed="preview === 'source'" :disabled="!sourceUrl" @click="referencePreview = ''; preview = 'source'">{{ t('input') }}</button>
        </div><span v-if="result && preview === 'result'">{{ result.input.width }} × {{ result.input.height }}</span>
          <button ref="sourceButton" class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="picker?.click()"><ArchiveIcon name="upload" />{{ source ? t('replace') : t('import') }}</button>
          <button v-if="source || restoredInputMissing" class="btn btn-quiet btn-sm" type="button" :disabled="locked" @click="clearSources">{{ t('removeOriginal') }}</button>
          <input ref="picker" type="file" hidden accept="image/png,image/jpeg,image/webp" @change="pick" />
        </div>
        <div class="qwen-stage">
          <AsyncPanel v-if="preview === 'source' ? previewInputUrl : resultUrl" :loader="loadImageViewer" :label="t('viewer')" v-slot="{ component }"><component :is="component" :src="preview === 'source' ? previewInputUrl : resultUrl" :alt="preview === 'source' ? t('inputAlt') : t('resultAlt')" /></AsyncPanel>
          <div v-else class="qwen-empty"><ArchiveIcon name="image" /><h3>{{ result ? t('savedInTask') : t('start') }}</h3><p>{{ result ? t('savedHint') : t('startHint') }}</p></div>
        </div>
        <p v-if="result && task?.taskId !== result.taskId">{{ t('previousResult') }}</p>
        <div class="qwen-toolbar"><button class="btn btn-primary" type="button" :disabled="!resultBlob || locked" @click="editResult"><ArchiveIcon name="inpaint" />{{ t('editResult') }}</button><button class="btn btn-ghost" type="button" :disabled="!result || saving || busy || importing || saved" @click="exportResult('save')"><ArchiveIcon name="gallery" />{{ saved ? t('saved') : t('save') }}</button><button class="btn btn-ghost" type="button" :disabled="!resultBlob || saving || busy || importing" @click="exportResult('download')"><ArchiveIcon name="download" />{{ t('exportPng') }}</button></div>
        <div class="qwen-toolbar" role="group" :aria-label="t('imageTools')">
          <MangaScreenLauncher :source-url="resultUrl || sourceUrl" :disabled="locked" />
        </div>
      </section>
      <form class="qwen-controls" @submit.prevent="runEdit">
        <div class="qwen-field"><label for="qwen-model">{{ t('baseModel') }}</label><StudioSelect id="qwen-model" v-model="form.modelId" :label="t('model')" :options="modelOptions" :disabled="locked" /></div>
        <section class="qwen-readiness" :aria-label="t('readiness')">
          <div class="qwen-toolbar"><strong>{{ selected?.available ? t('filesReady') : t('prepare') }}</strong><button class="btn btn-quiet btn-sm" type="button" :disabled="checking || busy" @click="refresh">{{ checking ? t('checking') : t('recheck') }}</button></div>
          <p>{{ statusError || selected?.unavailableReason || t('referenceHint') }}</p>
          <RouterLink v-if="!selected?.available" class="btn btn-ghost btn-sm" :to="{ path: '/control', query: { engine: 'native', model: form.modelId } }">{{ t('openControl') }}</RouterLink>
        </section>
        <div class="qwen-field"><label for="qwen-prompt">{{ t('instruction') }}</label><textarea class="textarea" id="qwen-prompt" v-model="form.prompt" rows="5" maxlength="12000" :disabled="locked" :placeholder="t('instructionHint')" spellcheck="false" autocorrect="off" autocapitalize="off" /></div>
        <section v-if="props.sourceImage || source || needsResize" class="qwen-source" :aria-label="t('source')">
          <div v-if="props.sourceImage" class="qwen-draft-recovery"><p role="status">{{ t('canvasWaiting') }}</p><button class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="importCanvas">{{ t('resumeImport') }}</button></div>
          <p v-if="source">{{ t('firstImage', { name: source.name, width: source.width, height: source.height }) }}</p>
          <template v-if="source">
            <button ref="referenceButton" class="btn btn-ghost btn-sm" type="button" :disabled="locked || references.length >= 3" @click="referencePicker?.click()"><ArchiveIcon name="upload" />{{ t('addReference', { count: references.length }) }}</button>
            <input ref="referencePicker" type="file" hidden multiple accept="image/png,image/jpeg,image/webp" @change="pickReferences" />
            <TransitionGroup v-if="references.length" tag="ol" name="qwen-reference" class="qwen-references" :aria-label="t('referenceOrder')" start="2" @before-leave="retireReference">
              <li v-for="(value, index) in references" :key="value.id"><button class="btn btn-quiet btn-sm" type="button" :aria-label="t('previewRef', { value1: index + 2, name: value.image.name })" @click="referencePreview = value.id; preview = 'source'">{{ t('referenceName', { value1: index + 2, name: value.image.name }) }}</button><span class="qwen-reference-actions"><button class="btn btn-quiet btn-sm" type="button" :disabled="locked || index === 0" :aria-label="t('moveEarlier', { value1: index + 2 })" @click="reorderReference(value.id, -1, $event)">{{ t('earlier') }}</button><button class="btn btn-quiet btn-sm" type="button" :disabled="locked || index === references.length - 1" :aria-label="t('moveLater', { value1: index + 2 })" @click="reorderReference(value.id, 1, $event)">{{ t('later') }}</button><button class="btn btn-quiet btn-sm" type="button" :disabled="locked" :aria-label="t('removeRef', { value1: index + 2, name: value.image.name })" @click="dropReference(value.id)">{{ t('remove') }}</button></span></li>
            </TransitionGroup>
            <p>{{ t('orderHelp') }}</p>
          </template>
          <StudioCheckbox v-if="needsResize" v-model:checked="resize" :disabled="locked" :label="t('resize')">{{ t('resizeHint') }}</StudioCheckbox>
        </section>
        <div class="qwen-pair"><div class="qwen-field"><label for="qwen-width">{{ t('width') }}</label><input class="input" id="qwen-width" v-model.number="form.width" type="number" min="512" :max="maxSize" :step="alignment" :disabled="locked" aria-describedby="qwen-size-help" /></div><div class="qwen-field"><label for="qwen-height">{{ t('height') }}</label><input class="input" id="qwen-height" v-model.number="form.height" type="number" min="512" :max="maxSize" :step="alignment" :disabled="locked" aria-describedby="qwen-size-help" /></div></div>
        <p id="qwen-size-help" class="qwen-hint">{{ t('sizeHelp', { maxSize, alignment }) }}</p>
        <details class="qwen-advanced"><StudioDisclosureSummary>{{ t('advanced', { value1: turbo ? t('turboSteps') : t('stepsValue', { steps: form.steps }), value2: randomSeed ? t('randomSeed') : t('fixedSeed') }) }}</StudioDisclosureSummary><div class="qwen-advanced-body"><template v-if="!turbo">
          <div class="qwen-field"><label for="qwen-negative">{{ t('negative') }}</label><textarea class="textarea" id="qwen-negative" v-model="form.negative" rows="2" maxlength="8000" :disabled="locked" spellcheck="false" autocorrect="off" autocapitalize="off" /></div>
          <div class="qwen-pair"><div class="qwen-field"><label for="qwen-steps">{{ t('steps') }}</label><input class="input" id="qwen-steps" v-model.number="form.steps" type="number" :min="engineLimits.steps.min" :max="engineLimits.steps.max" :disabled="locked" /></div><div v-if="form.negative.trim()" class="qwen-field"><label for="qwen-cfg">CFG</label><input class="input" id="qwen-cfg" v-model.number="form.cfg" type="number" :min="engineLimits.controls.qwenNegativeCfgMin" :max="engineLimits.cfg.max" step="0.1" :disabled="locked" /></div></div>
        </template>
        <p v-else class="qwen-hint">{{ t('turboHelp') }}</p>
        <StudioCheckbox v-model:checked="randomSeed" :disabled="locked" :label="t('randomize')">{{ t('randomize') }}</StudioCheckbox>
        <div v-if="!randomSeed" class="qwen-field"><label for="qwen-seed">{{ t('seed') }}</label><input class="input" id="qwen-seed" v-model.number="form.seed" type="number" min="0" max="2147483647" step="1" :disabled="locked" spellcheck="false" autocorrect="off" /></div>
        </div></details><p v-if="selected?.licenseUrl" class="qwen-hint"><a :href="selected.licenseUrl" target="_blank" rel="noopener noreferrer">{{ t('license') }}</a></p>
        <div class="qwen-feedback" aria-live="polite"><p v-if="!ready">{{ initializing ? t('restoring') : t('notRestored') }}</p><button v-if="!ready && !initializing" class="btn btn-ghost btn-sm" type="button" @click="restore">{{ t('retryRestore') }}</button><div v-if="draftRecoveryNeeded" class="qwen-draft-recovery"><p role="alert">{{ t('restoreFailed', { draftRecoveryError }) }}</p><p>{{ t('recoveryHint') }}</p><div class="qwen-toolbar"><button class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="recoverDraft">{{ t('retryPrevious') }}</button><button class="btn btn-ghost btn-sm" type="button" :disabled="locked || restoredInputMissing" @click="saveRecoveredDraft">{{ t('keepPrevious') }}</button></div></div><p>{{ draftStatus }}</p><button v-if="draftFailed" class="btn btn-ghost btn-sm" type="button" @click="persistDraft">{{ t('retrySave') }}</button><button v-if="restoredInputMissing && task" class="btn btn-ghost btn-sm" type="button" :disabled="importing || busy" @click="retrySourceInputs">{{ t('reloadInputs') }}</button><p v-if="importing">{{ t('reading') }}</p><p v-if="taskText">{{ taskText }}{{ progress === null || !unresolved ? '' : ` · ${progress}%` }}</p><p v-if="notice">{{ notice }}</p><p v-if="error" class="qwen-error" role="alert">{{ error }}</p><p v-if="!locked && issue">{{ issue }}</p></div>
        <div class="qwen-actions"><button v-if="task || request || pendingDraftResult" class="btn btn-ghost" type="button" :disabled="observing || busy || importing || cancelling" @click="observe">{{ t('checkOriginal') }}</button><button v-if="busy || unresolved" class="btn btn-ghost" type="button" :disabled="cancelling" @click="cancel">{{ cancelling ? t('cancelling') : t('cancel') }}</button><button class="btn btn-primary" type="submit" :disabled="!source || !canRun"><ArchiveIcon name="spark" />{{ busy || unresolved ? t('editing') : t('run') }}</button></div>

      </form>
    </div>
  </article>
</template>
<script setup lang="ts">
import { drawingQwenText as t } from '@/i18n/drawingQwen'
import { engineParameters } from '../../../types/engine-manifest.mts'
const engineLimits = engineParameters.nativeImage
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue'
import { isNavigationFailure, NavigationFailureType, onBeforeRouteLeave, useRoute, useRouter, RouterLink, type RouteLocationNormalized } from 'vue-router'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import { useQwenStudio } from '@/composables/generation/useQwenStudio'
import MangaScreenLauncher from '@/components/manga/MangaScreenLauncher.vue'
const props = defineProps<{ sourceImage?: File | null }>()
const emit = defineEmits<{ sourceConsumed: [] }>()
const loadImageViewer = () => import('@/components/visual/ZoomableImageViewer.vue')
const { modelOptions, alignment, maxSize, form, randomSeed, resize, source, sourceUrl, references, needsResize, restoredInputMissing, selected, turbo, checking, statusError, task, request, result, resultUrl, resultBlob,
  busy, importing, observing, cancelling, saving, saved, error, notice, locked, unresolved, issue, canRun, progress, taskText,
  ready, initializing, pendingDraftResult, draftRecoveryNeeded, draftRecoveryError, recoverDraft, preserveAndSaveDraft, draftStatus, draftSaved, draftFailed, persistDraft,
  continueResult, retryInputs, moveReference, refresh, loadSource, removeSource, addReferences, removeReference, run, cancel, observe, exportResult, initialize } = useQwenStudio('qwen', true)
const route = useRoute(), router = useRouter(), picker = ref<HTMLInputElement | null>(null), preview = ref<'result' | 'source'>('result')
const referencePicker = ref<HTMLInputElement | null>(null), referenceButton = ref<HTMLButtonElement | null>(null), sourceButton = ref<HTMLButtonElement | null>(null), referencePreview = ref('')
const previewInputUrl = computed(() => references.value.find(value => value.id === referencePreview.value)?.url || sourceUrl.value)
let leaving: RouteLocationNormalized | null = null, disposed = false
let consumingEntry = false, retryEntryAfterLeave = false
// A save receipt can wake entry cleanup while a route guard is still waiting.
// Leave without publishing a competing query update; an aborted exit keeps the editor open.
onBeforeRouteLeave(to => { leaving = to; return mayClose() })
const stopAfterNavigation = router.afterEach((to, _from, failure) => {
  if (!failure || leaving !== to) return
  leaving = null
  // A rejected guard leaves this editor in place. A superseded navigation
  // instead belongs to its newer destination; don't start a third one.
  if (isNavigationFailure(failure, NavigationFailureType.aborted)) {
    if (consumingEntry) retryEntryAfterLeave = true
    else void consumeEntry()
  }
})
const stopNavigationError = router.onError((_error, to) => { if (leaving === to) leaving = null })
onScopeDispose(() => { disposed = true; stopAfterNavigation(); stopNavigationError() })
async function mayClose() {
  if (busy.value || saving.value || importing.value || initializing.value) { error.value = t('busyClose'); return false }
  if (!ready.value) return true
  if (draftRecoveryNeeded.value) { error.value = t('recoverClose'); return false }
  return persistDraft()
}
async function runEdit() { if (!source.value) { error.value = t('needSource'); return }; await run() }
defineExpose({ mayClose })
function retireReference(element: Element) { if (element instanceof HTMLElement) { element.inert = true; element.setAttribute('aria-hidden', 'true') } }
async function reorderReference(id: string, offset: -1 | 1, event: Event) {
  const button = event.currentTarget as HTMLButtonElement, focused = document.activeElement === button
  moveReference(id, offset); await nextTick()
  if (focused && button.disabled) button.closest('li')?.querySelector<HTMLButtonElement>('button')?.focus()
}
async function saveRecoveredDraft() { await preserveAndSaveDraft(); await consumeEntry() }
async function retrySourceInputs() { await retryInputs(); await consumeEntry() }
async function editResult() { await continueResult(); await consumeEntry(); await nextTick(); document.getElementById('qwen-prompt')?.focus() }
async function pick(event: Event) { const input = event.target as HTMLInputElement, file = input.files?.[0]; input.value = ''; if (file) { await loadSource(file); if (sourceUrl.value) { referencePreview.value = ''; preview.value = 'source'; await consumeEntry() } } }
async function pickReferences(event: Event) { const input = event.target as HTMLInputElement, files = Array.from(input.files ?? []); input.value = ''; await addReferences(files) }
async function dropReference(id: string) { removeReference(id); await nextTick(); referenceButton.value?.focus() }
async function clearSources() { removeSource(); await consumeEntry(); preview.value = 'result'; referencePreview.value = ''; await nextTick(); sourceButton.value?.focus() }
watch(resultUrl, value => { if (value) preview.value = 'result' })
watch(sourceUrl, value => { if (value) preview.value = 'source' })
watch(draftSaved, saved => { if (saved) void consumeEntry() })
async function restore() {
  await initialize(typeof route.query.preparedModel === 'string' ? route.query.preparedModel : undefined,
    typeof route.query.job === 'string' ? route.query.job : undefined, typeof route.query.artwork === 'string' ? route.query.artwork : undefined)
  await importCanvas()
  await consumeEntry()
}
async function importCanvas() {
  const file = props.sourceImage
  if (!file || !ready.value || locked.value) return
  await loadSource(file)
  if (source.value?.blob === file && await persistDraft()) { emit('sourceConsumed'); await nextTick(); document.getElementById('qwen-prompt')?.focus() }
}
watch(() => props.sourceImage, () => { void importCanvas() })
const entryKey = () => JSON.stringify([route.path, route.query.editor, route.query.job, route.query.artwork, route.query.preparedModel])
async function consumeEntry() {
  if (disposed || leaving || consumingEntry || error.value || draftRecoveryNeeded.value || !ready.value || restoredInputMissing.value || !(route.query.job || route.query.artwork || route.query.preparedModel)) return
  const entry = entryKey()
  consumingEntry = true
  try {
    if (!await persistDraft() || disposed || leaving || error.value || entryKey() !== entry) return
    const query = { ...route.query }; delete query.job; delete query.artwork; delete query.preparedModel
    await router.replace({ query, hash: route.hash })
  } finally {
    consumingEntry = false
    if (retryEntryAfterLeave) {
      retryEntryAfterLeave = false
      void consumeEntry()
    }
  }
}
onMounted(restore)
</script>
<style scoped>
.qwen-studio { display:grid; align-content:start; width:100%; padding:var(--s-5); }
.qwen-toolbar, .qwen-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-3); }
.qwen-studio p { margin:0; line-height:var(--lh-body); color:var(--text-secondary); overflow-wrap:anywhere; }
.qwen-layout { display:grid; grid-template-columns:minmax(0,1fr) minmax(320px,400px); gap:var(--s-5); align-items:start; }
.qwen-canvas { display:grid; gap:var(--s-3); min-width:0; position:sticky; top:0; }
.qwen-stage { display:grid; grid-template:minmax(0,1fr)/minmax(0,1fr); height:clamp(320px,62vh,1000px); overflow:hidden; background:var(--bg-base); border:1px solid var(--border-soft); border-radius:var(--r-lg); }
.qwen-stage > * { grid-area:1/1; min-width:0; min-height:0; }
.qwen-empty { display:grid; place-content:center; justify-items:center; gap:var(--s-3); padding:var(--s-6); text-align:center; background:var(--bg-surface); }
.qwen-empty > .archive-icon { width:48px; height:48px; color:var(--text-secondary); --icon-stroke:var(--icon-stroke-xl); }
.qwen-empty h3 { margin:0; font-size:var(--fs-title-sm); color:var(--text-primary); }
.qwen-controls { display:grid; gap:var(--s-4); padding:var(--s-5); background:var(--bg-surface); border:1px solid var(--border-soft); border-radius:var(--r-lg); }
.qwen-readiness, .qwen-source, .qwen-feedback { display:grid; gap:var(--s-2); }
.qwen-references { list-style:none; margin:0; padding:0; display:grid; gap:var(--s-2); }
.qwen-references li { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); min-width:0; }
.qwen-references li > button:first-child { min-width:0; white-space:normal; overflow-wrap:anywhere; text-align:start; }
.qwen-readiness { padding-bottom:var(--s-3); border-bottom:1px solid var(--border-soft); }
.qwen-readiness .qwen-toolbar { justify-content:space-between; }
.qwen-field { display:grid; gap:var(--s-2); min-width:0; }
.qwen-field label { color:var(--text-primary); font-size:var(--fs-label); }
.qwen-pair { display:grid; grid-template-columns:1fr 1fr; gap:var(--s-3); }
.qwen-hint, .qwen-readiness p, .qwen-source p { font-size:var(--fs-label-sm); }
.qwen-studio .qwen-error { color:var(--danger-text); }
.qwen-actions { justify-content:flex-end; }
.qwen-advanced-body { display:grid; gap:var(--s-4); padding-top:var(--s-3); }
.qwen-reference-actions { display:flex; flex-wrap:wrap; gap:var(--s-1); }
.qwen-reference-move, .qwen-reference-enter-active, .qwen-reference-leave-active { transition:transform var(--spring-gentle-duration) var(--spring-gentle-ease), opacity var(--spring-gentle-duration) var(--spring-gentle-ease); }
.qwen-reference-enter-from, .qwen-reference-leave-to { opacity:0; transform:translateY(var(--s-2)); }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) .qwen-references > li { transition:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .qwen-references > li { transition:none; }
/* Below 980px the 320px control rail crowds the complete-image canvas. */
@media (max-width:980px) { .qwen-layout { grid-template-columns:minmax(0,1fr); } .qwen-canvas { position:static; } .qwen-stage { height:clamp(320px,55vh,720px); } }

</style>
