<template>
  <section class="runtime-result tw:grid tw:gap-s-3 tw:mt-s-3" :aria-label="t('result')">
    <div class="result-toolbar tw:flex tw:flex-wrap tw:items-center tw:gap-s-2">
      <StudioSelect v-if="task.resultRefs.length > 1" :label="t('selectResult')" size="sm" inline :model-value="index" :options="resultOptions" @update:model-value="index = Number($event)" />
      <button v-if="selected?.mime.startsWith('image/')" class="btn btn-primary" :disabled="busy || selectedSaved || manga && task.resultState !== 'available'" @click="save">{{ selectedSaved ? t('added') : busy ? t('saving') : t('add') }}</button>
      <TaskMediaDownload v-if="selected?.mime.startsWith('video/')" class="btn btn-ghost" :src="runtimeResultPath(task, index)" :filename="t('filename', { id: task.taskId, index })">{{ t('download') }}</TaskMediaDownload>
      <button v-else class="btn btn-ghost" :disabled="!downloadable" @click="download">{{ t('download') }}</button>
    </div>
    <p v-if="manga">{{ t(task.kind === 'manga' && task.resultRefs.length > 1 ? 'mangaVerification' : 'pendingVerification', { type: t(task.kind === 'lineart' || index === 1 ? 'lineArt' : 'manga') }) }}</p>
    <p v-if="message" role="status">{{ toValue(message) }}</p>
    <div ref="preview" class="runtime-result-preview" tabindex="-1" role="region" :aria-label="t('preview')" :aria-busy="loading">
    <div v-if="selected?.mime.startsWith('image/')" class="runtime-result-image">
      <img v-if="url" :src="url" :alt="loading || readFailed ? t('previousImage') : t('generated')" @error="imageFailed" />
      <span v-else>{{ readFailed ? t('imageUnavailable') : t('preparingImage') }}</span>
      <span v-if="loading" class="runtime-result-loading" role="status">{{ url ? t('loadingNext') : t('loadingSaved') }}</span>
    </div>
    <StudioMediaPlayer v-else-if="selected?.mime.startsWith('video/') && local" :src="runtimeResultPath(task, index)" :label="t('generatedVideo')" kind="video" />
    <p v-if="readFailed" role="status">{{ url ? t('keptImage') : t('retryDescription') }}<button class="btn btn-ghost" type="button" @click="retryRead">{{ t('reloadResult') }}</button></p>
    </div>
  </section>
</template>
<script setup lang="ts">
import { taskResultsText as t } from '@/i18n/taskResults'
import { uiNumber } from '@/i18n/uiNumbers'
import { computed, onUnmounted, ref, toValue, watch } from 'vue'
import { fetchRuntimeResult, markRuntimeTask, runtimeResultFilename, runtimeResultPath, type TaskRecord } from '@/api/runtimeTasks'
import TaskMediaDownload from './TaskMediaDownload.vue'
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import { abortableTask } from '@/utils/abortableTask'
import { archiveTaskResult } from '@/composables/tasks/taskArtwork'
import { taskArtworkId } from '@/application/artwork/taskResultIdentity'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { artworkRepository } from '@/storage/artworkRepository'
const props = defineProps<{ task: TaskRecord }>()
const local = isLocalStudioHost()
const index = ref(props.task.resultRefs[0]?.index || 0), url = ref(''), message = ref<string | (() => string)>(''), loading = ref(false), busy = ref(false)
const preview = ref<HTMLElement | null>(null), retry = ref(0), readFailed = ref(false)
const manga = computed(() => props.task.kind === 'manga' || props.task.kind === 'lineart')
const savedIndices = ref<number[]>([])
const selectedSaved = computed(() => props.task.deliveryState === 'saved' || savedIndices.value.includes(index.value))
function retryRead(event: MouseEvent) { if (document.activeElement === event.currentTarget) preview.value?.focus({ preventScroll: true }); retry.value++ }
function imageFailed() { if (!loading.value) { readFailed.value = true; message.value = () => t('expandFailed') } }
const selected = computed(() => props.task.resultRefs.find(output => output.index === index.value))
const resultIdentity = computed(() => JSON.stringify([props.task.taskId, props.task.workspaceId, props.task.principalId,
  props.task.runtimeEpoch, props.task.resultState, index.value, selected.value?.alias, selected.value?.sha256, selected.value?.bytes, selected.value?.mime]))
const previewDownload = ref<{ identity: string; filename: () => string; mime: string } | null>(null)
const downloadable = computed(() => !loading.value && !readFailed.value && Boolean(url.value)
  && previewDownload.value?.identity === resultIdentity.value)
const resultOptions = computed(() => props.task.resultRefs.map(output => ({ value: output.index,
  label:manga.value ? output.index === 1 || props.task.kind === 'lineart' ? t('lineArt') : t('manga') : t('numbered', { index: uiNumber(output.index + 1), type: t(output.mime.startsWith('video/') ? 'video' : 'image') }) })))
let controller: AbortController | undefined
function release() { if (url.value) URL.revokeObjectURL(url.value); url.value = ''; previewDownload.value = null }
// Metadata revisions keep the decoded preview; changed media credentials still reread it.
watch([() => props.task.taskId, () => props.task.workspaceId, () => props.task.principalId, () => props.task.runtimeEpoch,
  index, retry, () => props.task.resultState,
  () => selected.value?.alias, () => selected.value?.sha256, () => selected.value?.bytes, () => selected.value?.mime], async (next, previous) => {
  controller?.abort(); controller = new AbortController(); const signal = controller.signal
  const sessionChanged = next[0] !== previous?.[0] || next[1] !== previous?.[1] || next[2] !== previous?.[2] || next[3] !== previous?.[3]
  if (sessionChanged || !selected.value?.mime.startsWith('image/')) release()
  if (sessionChanged) savedIndices.value = []
  message.value = ''; readFailed.value = false; loading.value = true
  let candidateUrl = ''
  const image = new Image()
  const abortImage = () => image.removeAttribute('src')
  signal.addEventListener('abort', abortImage, { once: true })
  try {
    if (!isLocalStudioHost()) { readFailed.value = true; message.value = () => t('privateOnly'); return }
    if (selected.value?.mime.startsWith('video/')) return
    const task = props.task, outputIndex = index.value, identity = resultIdentity.value
    const filename = () => t('filename', { id: task.taskId, index: outputIndex })
    const blob = await fetchRuntimeResult(runtimeResultPath(task, outputIndex), signal, task)
    signal.throwIfAborted()
    candidateUrl = URL.createObjectURL(blob); image.src = candidateUrl
    // Publish only paintable pixels; the previous image owns the frame until this request is ready.
    await abortableTask(() => image.decode(), signal)
    signal.throwIfAborted()
    if (identity !== resultIdentity.value) return
    release(); url.value = candidateUrl; candidateUrl = ''
    previewDownload.value = { identity, filename, mime: blob.type }
    if (manga.value) {
      const saved = await artworkRepository.readArtwork(taskArtworkId(task.taskId, outputIndex))
      signal.throwIfAborted()
      if (saved?.image_id === selected.value?.alias && !savedIndices.value.includes(outputIndex)) savedIndices.value.push(outputIndex)
    }
    if (props.task.deliveryState === 'unseen') void markRuntimeTask(props.task.taskId, 'seen').catch(() => {})
  } catch (error) { if (!signal.aborted) { readFailed.value = true; message.value = error instanceof Error ? error.message : () => t('resultFailed') } }
  finally { signal.removeEventListener('abort', abortImage); abortImage(); if (candidateUrl) URL.revokeObjectURL(candidateUrl); if (!signal.aborted) loading.value = false }
}, { immediate: true })
async function save() {
  const taskId = props.task.taskId, outputIndex = index.value, signal = controller?.signal
  const current = () => !signal?.aborted && props.task.taskId === taskId && index.value === outputIndex
  busy.value = true
  try {
    await archiveTaskResult(taskId, outputIndex)
    if (current()) { savedIndices.value.push(outputIndex); message.value = () => t('saved') }
  } catch (error) {
    if (current()) message.value = error instanceof Error ? error.message : () => t('saveUnconfirmed')
  } finally { busy.value = false }
}
function download() {
  const owned = previewDownload.value
  if (!downloadable.value || !owned) return
  try {
    const filename = runtimeResultFilename(owned.filename(), owned.mime)
    const anchor = document.createElement('a'); anchor.href = url.value; anchor.download = filename; anchor.click()
  } catch (error) { message.value = error instanceof Error ? error.message : () => t('downloadFailed') }
}
onUnmounted(() => { controller?.abort(); release() })
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.runtime-result-preview { min-width:0; }
.runtime-result-preview:focus-visible { outline:none; border-radius:var(--r-md); box-shadow:var(--focus-shadow); }
.runtime-result-image { display:grid; grid-template:minmax(0,1fr)/minmax(0,1fr); place-items:center; height:clamp(180px,36vh,460px); overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--art-stage); }
.runtime-result-image>* { grid-area:1/1; }
.runtime-result-image img { width:100%; height:100%; min-height:0; object-fit:contain; }
.runtime-result-image>span { padding:var(--s-4); color:var(--on-art-primary); font-size:var(--fs-label); text-align:center; }
.runtime-result-image>.runtime-result-loading { align-self:end; width:100%; background:var(--bg-surface); color:var(--text-secondary); }
.runtime-result p, .runtime-result label { @apply tw:text-secondary tw:text-label; }
.runtime-result :disabled { @apply tw:text-disabled; }
.runtime-result { padding-top:var(--s-3); border-top:1px solid var(--border-soft); }
.runtime-result .result-toolbar { gap:var(--s-2); }
@media (forced-colors:active) { .runtime-result-preview:focus-visible { outline:2px solid Highlight; box-shadow:none; } }
</style>
