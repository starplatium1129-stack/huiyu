<template>
  <Teleport to="body">
    <dialog ref="dialog" class="manga-dialog" aria-labelledby="manga-title" aria-describedby="manga-description" @cancel.prevent="requestClose" @keydown.stop>
      <header class="manga-heading">
        <div><h2 id="manga-title"><ArchiveIcon name="book" />{{ t('mangaTitle') }}</h2>
          <p id="manga-description">{{ t('mangaSubtitle') }}</p></div>
        <button class="btn btn-quiet btn-icon" type="button" :aria-label="t('closeMangaDialogAria')" @click="requestClose"><ArchiveIcon name="close" /></button>
      </header>
      <div class="manga-body">
        <section class="manga-canvas" :aria-label="t('mangaPreviewAria')">
          <div class="manga-preview-bar">
            <div class="studio-segments" role="group" :aria-label="t('previewModeAria')"><AnimatedSelection />
              <button v-for="view in views" :key="view.value" type="button" :class="{active:preview === view.value}" :aria-pressed="preview === view.value"
                :disabled="view.value === 'original' ? !source : view.value === 'lineart' ? !linePreviewAvailable : view.value === 'compare' ? !source || !resultUrl : !result" @click="preview = view.value">{{ view.label }}</button>
            </div>
            <button ref="importButton" class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="picker?.click()"><ArchiveIcon name="upload" />{{ source ? t('changeImage') : t('importImage') }}</button>
            <input ref="picker" type="file" class="manga-file" accept="image/png,image/jpeg,image/webp" @change="pickImage" />
            <div v-if="preview === 'lineart'" class="manga-line-preview-bar">
              <StudioSelect v-if="lineChoices.length > 1" v-model="lineSelected" :label="t('selectLineartAria')" :options="lineChoices" size="sm" inline />
              <span v-else>{{ lineChoices[0]?.label }}</span>
              <div class="manga-line-actions">
                <button class="btn btn-ghost btn-sm" type="button" :disabled="locked || !linePreviewUrl" @click="lines.download"><ArchiveIcon name="download" />{{ t('exportLineartPng') }}</button>
                <button class="btn btn-ghost btn-sm" type="button" :disabled="lineSaveDisabled" @click="lines.save"><ArchiveIcon name="gallery" />{{ lineSaved ? t('savedToMyWorks') : t('saveToMyWorks') }}</button>
              </div>
            </div>
          </div>
          <div class="manga-stage" :class="{'has-image':!!sourcePreviewUrl}">
            <ImageCompareSlider v-if="preview === 'compare' && resultUrl" :before-src="sourcePreviewUrl" :after-src="resultUrl" :before-label="t('viewOriginal')" :after-label="t('compareAfterLabel')" />
            <template v-else-if="preview === 'lineart'">
              <ZoomableImageViewer v-if="linePreviewUrl" :src="linePreviewUrl" :alt="t('lineartAlt', { caption: lineCaption })" />
              <div v-else class="manga-empty"><ArchiveIcon name="book" /><h3>{{ lineLoading ? t('lineLoadingTitle') : t('lineNotLoadedTitle') }}</h3>
                <p>{{ lineSelected === 'output' ? t('lineOutputReloadHint') : t('lineInputReloadHint') }}</p>
                <button class="btn btn-ghost" type="button" :disabled="locked" @click="lineSelected === 'output' ? lines.readOutput() : retryImportedLine()">{{ t('reloadLineart') }}</button>
              </div>
            </template>
            <ZoomableImageViewer v-else-if="preview === 'result' ? resultUrl : sourcePreviewUrl" :src="preview === 'original' ? sourcePreviewUrl : resultUrl" :alt="preview === 'original' ? t('sourceAlt') : t('resultAlt')" />
            <div v-else class="manga-empty"><ArchiveIcon name="book" /><h3>{{ preview === 'result' && result ? t('resultNotLoadedTitle') : loading ? t('sourceLoadingTitle') : t('emptyStartTitle') }}</h3>
              <p v-if="preview === 'result' && result">{{ t('resultReadyHint') }}</p>
              <p v-else>{{ t('emptyFormatLine1') }}<br />{{ t('emptyFormatLine2') }}</p>
              <button class="btn btn-primary" type="button" :disabled="locked" @click="picker?.click()">{{ t('chooseImage') }}</button>
              <button v-if="error && (props.sourceUrl || props.artwork?.image_id)" class="btn btn-ghost" type="button" :disabled="locked" @click="loadInitialSource">{{ t('reloadSourceImage') }}</button>
            </div>
          </div>
          <div class="manga-caption">
            <span v-if="preview === 'lineart'">{{ t('lineartCaptionSuffix', { caption: lineCaption }) }}</span>
            <span v-else-if="source">{{ source.name }} · {{ source.width }} × {{ source.height }}</span>
            <span v-else>{{ t('singleImageLimitHint') }}</span>
            <span v-if="preview === 'lineart' && lineSelected === 'output' && lineDirty">{{ t('lineDirtyHint') }}</span>
            <span v-else-if="preview !== 'lineart' && dirty">{{ t('resultDirtyHint') }}</span>
          </div>
        </section>
        <aside class="manga-controls" :aria-label="t('mangaControlsAria')">
          <section class="manga-readiness" :aria-busy="checking">
            <div><strong>{{ checking ? t('checkingService') : status?.available ? t('nativeMangaReady') : t('mangaServiceNotReady') }}</strong>
              <button class="btn btn-quiet btn-sm" type="button" :disabled="checking || submitting || pending" @click="refreshStatus">{{ t('recheckStatus') }}</button></div>
            <details v-if="statusError || status?.unavailableReason"><StudioDisclosureSummary>{{ t('viewReason') }}</StudioDisclosureSummary><p data-disclosure-content>{{ statusError || status?.unavailableReason }}</p></details>
          </section>
          <div v-if="inputSize?.resized" class="manga-resize">
            <StudioCheckbox :checked="resize" :disabled="locked" :label="t('downscaleCopy')" @update:checked="resize = $event">{{ t('downscaleCopy') }}</StudioCheckbox>
            <p v-if="resizeInWorker">{{ t('resizeInWorkerHint', { width: rewrite.width, height: rewrite.height }) }}</p>
            <p v-else>{{ t('resizeLimitHint', { width: inputSize.width, height: inputSize.height }) }}</p>
          </div>
          <MangaModels v-model:redraw="redraw" v-model:random-seed="randomSeed" :reuse-redraw="reuseRedraw" :can-redraw="!startIssue" :external-lines="lineMode === 'external'" :rewrite="rewrite" :status="status" :issue="modelIssue" :disabled="locked" @redraw="run('manga', true)" />
          <MangaLineControls v-model:mode="lineMode" v-model:polarity="linePolarity" v-model:stretch="lineStretch" :redraw="redraw" :disabled="locked"
            :status="status" :imported="lineImported" :target-size="inputSize" :mismatch="lineMismatch" :input-ready="lineInputReady" :issue="lineIssue"
            :extraction-issue="extractionIssue" @extract="run('lineart')" @import="importLine" @remove="lines.remove" @preview="showImportedLine" @retry="retryImportedLine" />
          <MangaParameters v-model:operation="operation" :parameters="parameters" :disabled="locked" @reset="resetParameters" />
          <details class="manga-scope"><StudioDisclosureSummary>{{ t('scopeSummary') }}</StudioDisclosureSummary><p data-disclosure-content>{{ t('scopeDescription') }}</p></details>
        </aside>
      </div>
      <footer class="manga-footer">
        <div class="manga-feedback" aria-live="polite">
          <p v-if="exporting">{{ t('savingImage') }}</p>
          <p v-else-if="lineLoading">{{ t('lineLoadingTitle') }}</p>
          <p v-else-if="submitting || pending || observing">{{ notice || (submitting ? t('submittingImage') : job?.progressText || t('readingJob')) }}<span v-if="progress !== null"> · {{ progress }}%</span></p>
          <p v-else-if="lineNotice && preview === 'lineart'">{{ lineNotice }}</p><p v-else-if="notice">{{ notice }}</p>
          <p v-else-if="startIssue && !locked && !statusError && !status?.unavailableReason" id="manga-start-issue">{{ startIssue }}</p>
          <p v-if="error" class="manga-error" role="alert">{{ error }}</p>
          <p v-if="lineError" class="manga-error" role="alert">{{ lineError }}</p>
          <span v-if="job && error" class="manga-job-id">{{ t('jobIdLabel', { id: job.id }) }}</span>
          <span v-if="lineError && lineExpected" class="manga-job-id">{{ t('lineJobIdLabel', { id: lineExpected.id }) }}</span>
        </div>
        <div class="manga-actions">
          <button class="btn btn-ghost" type="button" :disabled="exporting" @click="openTasks">{{ t('taskCenter') }}</button>
          <button v-if="canStartNew" class="btn btn-ghost" type="button" @click="beginNew">{{ t('startNewProcessing') }}</button>
          <button v-if="!observing && !submitting && (acceptanceUnknown || job)" class="btn btn-ghost" type="button" :disabled="loading" @click="observe">{{ acceptanceUnknown ? t('checkAcceptance') : job?.status === 'succeeded' ? t('reloadResult') : t('reconnectOriginalJob') }}</button>
          <button v-if="pending || submitting || acceptanceUnknown" class="btn btn-ghost" type="button" :disabled="cancelling" @click="cancel">{{ cancelling ? t('cancellingRequest') : t('cancelProcessing') }}</button>
          <button v-if="result" class="btn btn-ghost" type="button" :disabled="locked || !resultBlob" @click="exportResult('download')"><ArchiveIcon name="download" />{{ t('exportMangaPng') }}</button>
          <button v-if="result" class="btn btn-ghost" type="button" :disabled="saveLocked || saved" @click="exportResult('save')"><ArchiveIcon name="gallery" />{{ saved ? t('savedToMyWorks') : t('saveAsToMyWorks') }}</button>
          <button class="btn btn-primary" type="button" :disabled="!!startIssue" @click="run('manga')"><ArchiveIcon name="spark" />{{ submitting || pending ? t('processingEllipsis') : reuseRedraw ? t('applyMangaEffects') : result ? t('reprocessManga') : t('processAsManga') }}</button>
        </div>
      </footer>
    </dialog>
  </Teleport>
</template>
<script setup lang="ts">
import { mangaToolsText as t } from '@/i18n/mangaTools'
import { computed, nextTick, onMounted, ref } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ZoomableImageViewer from '@/components/visual/ZoomableImageViewer.vue'
import ImageCompareSlider from '@/components/visual/ImageCompareSlider.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import MangaParameters from './MangaParameters.vue'
import MangaModels from './MangaModels.vue'
import MangaLineControls from './MangaLineControls.vue'
import { useFluidDialog } from '@/composables/useFluidDialog'
import { useTaskCenter } from '@/composables/useTaskCenter'
import { useMangaScreen } from '@/composables/manga/useMangaScreen'
import { confirmAction } from '@/composables/useConfirm'
import { defaultMangaParameters } from '@/api/mangaApi'
import type { ArtworkRecord } from '@/types/artwork'

const props = defineProps<{ sourceUrl?: string; artwork?: ArtworkRecord; opener: HTMLElement | null }>()
const emit = defineEmits<{ closed: []; saved: [] }>()
const dialog = ref<HTMLDialogElement | null>(null), picker = ref<HTMLInputElement | null>(null)
const importButton = ref<HTMLButtonElement | null>(null)
const fluid = useFluidDialog(dialog)
const taskCenter = useTaskCenter()
const { parameters, operation, redraw, randomSeed, rewrite, reuseRedraw, modelIssue, lines, lineLoading, lineMismatch, lineIssue, lineDirty, extractionIssue, importLine, source, sourceUrl: sourcePreviewUrl, resize, resizeInWorker, inputSize, result, resultBlob, resultUrl, status, statusError, checking,
  error, notice, loading, submitting, observing, cancelling, exporting, saved, acceptanceUnknown, job, preview,
  pending, locked, saveLocked, dirty, progress, startIssue, refreshStatus, loadSource, restoreRequest, canStartNew, startNew, observe, cancel, run, exportResult } = useMangaScreen(() => emit('saved'))
const {mode:lineMode, polarity:linePolarity, stretch:lineStretch, imported:lineImported, inputReady:lineInputReady,
  selected:lineSelected, previewUrl:linePreviewUrl, previewAvailable:linePreviewAvailable, caption:lineCaption,
  choices:lineChoices, error:lineError, notice:lineNotice, saved:lineSaved, saveDisabled:lineSaveDisabled, expected:lineExpected} = lines
const views = computed(() => [
  { value: 'original' as const, label: t('viewOriginal') },
  { value: 'lineart' as const, label: t('viewLineart') },
  { value: 'result' as const, label: t('viewResult') },
  { value: 'compare' as const, label: t('viewCompare') },
])
async function beginNew(event: MouseEvent) {
  const origin = event.currentTarget as HTMLButtonElement
  const ownedFocus = document.activeElement === origin
  await startNew()
  await nextTick()
  if (ownedFocus && !origin.isConnected && dialog.value?.open
    && (document.activeElement === document.body || document.activeElement === dialog.value))
    importButton.value?.focus({ preventScroll: true })
}
function showImportedLine() { lineSelected.value = 'input'; preview.value = 'lineart' }
async function retryImportedLine() { if (await lines.prepare()) showImportedLine() }
let closing = false
async function mayClose() {
  if (exporting.value) { error.value = t('savingWaitCloseError'); return false }
  if (lines.unsaved.value) return confirmAction({title:t('unsavedLineartCloseTitle'),message:t('unsavedLineartCloseMessage'),confirmLabel:t('closeButton'),cancelLabel:t('keepViewing')})
  return true
}
async function openTasks() {
  if (closing) return
  closing = true
  try { if (await mayClose()) fluid.close(() => { emit('closed'); taskCenter.openRuntimeTasks() }) }
  finally { closing = false }
}
async function requestClose() {
  if (closing) return
  closing = true
  try { if (await mayClose()) fluid.close(() => emit('closed')) } finally { closing = false }
}
onBeforeRouteLeave(async () => { const allowed = await mayClose(); if (allowed) fluid.close(() => emit('closed')); return allowed })
function resetParameters() { Object.assign(parameters, defaultMangaParameters()) }
async function pickImage(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0]; input.value = ''
  if (!file || locked.value) return
  if (lines.unsaved.value && !await confirmAction({title:t('replaceImageConfirmTitle'),message:t('replaceImageConfirmMessage'),confirmLabel:t('replaceImageConfirmButton'),cancelLabel:t('keepCurrentImage')})) return
  await loadSource(file)
}
onMounted(() => {
  fluid.open(props.opener)
  void refreshStatus()
  if (restoreRequest()) { void observe(); return }
  if (props.sourceUrl || props.artwork?.image_id) void loadInitialSource()
})
function loadInitialSource() { return loadSource({url:props.sourceUrl || '', artwork:props.artwork}) }
</script>
<style>
.manga-dialog { width:min(1184px,calc(100vw - 2 * var(--s-4))); height:min(840px,calc(100dvh - var(--desktop-chrome-height,0px) - 2 * var(--s-4))); max-width:none; max-height:none; margin:auto; padding:0; inset:var(--desktop-chrome-height,0px) 0 0; overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-xl); background:var(--bg-surface); color:var(--text-primary); box-shadow:var(--shadow-lg); }
.manga-dialog[open] { display:grid; grid-template-rows:auto minmax(0,1fr) auto; }
.manga-dialog::backdrop { background:var(--art-scrim); }
.manga-heading { display:flex; align-items:start; justify-content:space-between; gap:var(--s-4); padding:var(--s-4) var(--s-5); border-bottom:1px solid var(--border-soft); }
.manga-heading h2 { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); margin:0; font:600 var(--fs-title-sm)/var(--lh-tight) var(--font-sans); }
.manga-heading p { margin:var(--s-2) 0 0; color:var(--text-secondary); font-size:var(--fs-label); }
.manga-heading > button { flex:none; }
.manga-body { display:grid; grid-template-columns:minmax(0,1fr) 320px; min-height:0; }
.manga-canvas { display:grid; grid-template-rows:auto minmax(0,1fr) auto; gap:var(--s-3); min-width:0; min-height:0; padding:var(--s-4); background:var(--bg-base); }
.manga-preview-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.manga-line-preview-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); width:100%; font-size:var(--fs-label); color:var(--text-secondary); }
.manga-line-controls { display:grid; gap:var(--s-2); padding-bottom:var(--s-4); margin-bottom:var(--s-4); border-bottom:1px solid var(--border-soft); }
.manga-line-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.manga-stage { min-width:0; min-height:0; border:1px solid var(--border-soft); border-radius:var(--r-lg); overflow:hidden; background:var(--bg-surface); }
.manga-stage.has-image { background:var(--art-stage); }
.manga-stage .zoomable-image-viewer { min-height:0; }
.manga-empty { height:100%; min-height:280px; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:var(--s-3); padding:var(--s-4); text-align:center; }
.manga-empty > .archive-icon { width:48px; height:48px; color:var(--accent); --icon-stroke:var(--icon-stroke-xl); }
.manga-empty h3 { margin:0; font:600 var(--fs-title-sm)/var(--lh-tight) var(--font-sans); }
.manga-empty p { margin:0 0 var(--s-2); color:var(--text-secondary); font-size:var(--fs-body-sm); line-height:var(--lh-body); }
.manga-caption { display:flex; flex-wrap:wrap; justify-content:space-between; gap:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label-sm); overflow-wrap:anywhere; }
.manga-controls { min-width:0; overflow:auto; overscroll-behavior:contain; padding:var(--s-4); border-left:1px solid var(--border-soft); }
.manga-readiness { padding-bottom:var(--s-3); margin-bottom:var(--s-3); border-bottom:1px solid var(--border-soft); }
.manga-readiness > div { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); }
.manga-readiness strong { font-size:var(--fs-label); }
.manga-readiness p,.manga-hint,.manga-scope p,.manga-resize p { margin:var(--s-2) 0; font-size:var(--fs-label-sm); line-height:var(--lh-body); color:var(--text-secondary); overflow-wrap:anywhere; }
.manga-parameters,.manga-fields { display:grid; gap:var(--s-3); }
.manga-parameter-group,.manga-scope { border-top:1px solid var(--border-soft); padding-top:var(--s-3); }
.manga-dialog summary { color:var(--text-primary); font-size:var(--fs-label); cursor:pointer; }
.manga-fields { padding-top:var(--s-3); }
.manga-field { display:grid; gap:var(--s-2); min-width:0; }
.manga-field > span { display:flex; justify-content:space-between; gap:var(--s-2); font-size:var(--fs-label); color:var(--text-primary); }
.manga-field output { font-family:var(--font-mono); color:var(--text-secondary); }
.manga-scope { margin-top:var(--s-4); }
.manga-resize { margin-bottom:var(--s-4); }
.manga-models { display:grid; gap:var(--s-2); padding-bottom:var(--s-4); margin-bottom:var(--s-4); border-bottom:1px solid var(--border-soft); }
.manga-models > .manga-fields { padding:0 0 var(--s-4); }
.manga-dimensions { display:grid; grid-template-columns:1fr 1fr; gap:var(--s-3); }
.manga-models a { color:var(--text-primary); text-decoration:underline; text-underline-offset:3px; }
.manga-models .manga-error { font-size:var(--fs-label-sm); color:var(--text-primary); margin:0; border-left:2px solid var(--accent); padding-left:var(--s-2); }
.manga-footer { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-3); padding:var(--s-3) var(--s-4); border-top:1px solid var(--border-soft); }
.manga-feedback { flex:1 1 240px; min-width:0; font-size:var(--fs-label); overflow-wrap:anywhere; }
.manga-feedback p { margin:0; line-height:var(--lh-body); }
.manga-feedback .manga-error { color:var(--text-primary); border-left:2px solid var(--accent); padding-left:var(--s-2); margin-top:var(--s-2); }
.manga-job-id { font-size:var(--fs-label-sm); color:var(--text-secondary); }
.manga-actions { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:var(--s-2); }
.manga-file { display:none; }
@media (max-width:768px) {
  .manga-body { display:flex; flex-direction:column; overflow:auto; }
  .manga-canvas { min-height:400px; flex:none; }
  .manga-stage { height:300px; }
  .manga-controls { overflow:visible; border-left:0; border-top:1px solid var(--border-soft); }
  .manga-heading { padding:var(--s-3); }
  .manga-footer { max-height:40dvh; overflow:auto; }
}
</style>
