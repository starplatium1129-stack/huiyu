<template>
  <Teleport to="body"><dialog ref="dialog" class="candidate-compare" aria-labelledby="candidate-title" @click="onDialogClick" @close="onNativeClose" @cancel.prevent="emit('close')">
    <header><div><h2 id="candidate-title">{{ t('title') }}</h2></div><button class="btn btn-ghost btn-sm btn-icon" type="button" :aria-label="t('close')" @click="emit('close')"><ArchiveIcon name="close" /></button></header>
    <p v-if="error || marksMessage" class="candidate-error" role="alert">{{ error ? t('unconfirmed') : marksMessage }}</p>
    <button v-if="marksMessage && !canMark()" class="btn btn-ghost btn-sm" type="button" :disabled="busy || marksReading" @click="retryMarkRead">{{ marksReading ? t('readingMetadata') : t('reloadMetadata') }}</button>
    <div class="candidate-controls" role="group" :aria-label="t('settings')">
      <button class="btn btn-ghost btn-sm" type="button" :aria-pressed="onlyDifferent" @click="onlyDifferent = !onlyDifferent">{{ t('differences') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" :aria-pressed="synchronized" @click="toggleSync(candidates.map(item => item.id))">{{ t('sync') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" @click="reset"><ArchiveIcon name="refresh" />{{ t('reset') }}</button>
      <span>{{ t('navigation') }}</span>
    </div>
    <div class="candidate-grid tw:grid tw:gap-s-3 tw:min-h-0 tw:overflow-auto"><article v-for="(item, index) in candidates" :key="item.id" :data-choice="item.reviewState || 'candidate'" class="candidate-card tw:min-w-0 tw:p-s-3 tw:rounded-lg">
      <CandidateViewport :id="item.id" :src="urls.get(String(item.id)) || ''" :title="title(item)" :viewport="viewport" :active="open"
        :loading="!!reading.get(String(item.id))" :error="errors.has(String(item.id)) ? t('loadFailed') : ''" :revision="revisions.get(String(item.id)) || 0" @retry="retryCandidate(item)" />
      <div class="candidate-info"><h3>{{ title(item) }}</h3><p class="candidate-meta">{{ item.model || item.checkpoint || item.engine || t('noModel') }}<br />{{ item.size || t('noSize') }} · seed {{ item.seed ?? t('random') }}</p><strong class="candidate-verdict tw:text-accent tw:text-label">{{ item.reviewState === 'preferred' ? t('preferred') : item.reviewState === 'rejected' ? t('setAside') : t('candidate') }}</strong>
      <p v-if="item._gallerySummary" class="candidate-meta" role="status">{{ reading.get(String(item.id)) ? t('readingParams') : t('paramsPending') }}</p>
      <dl v-else class="candidate-parameters" :aria-label="t('parameters')"><div v-for="row in parameterRows" :key="row.key"><dt>{{ row.label }}</dt><dd>{{ row.values[index] }}</dd></div></dl>
      <p v-if="!parameterRows.length" class="candidate-meta">{{ t('noDifferences') }}</p>
      <div class="candidate-actions tw:flex tw:flex-wrap tw:gap-s-2 tw:mt-s-3"><button class="btn btn-primary" type="button" :disabled="busy || !canMark()" @click="prefer(item)">{{ t('prefer') }}</button><button class="btn btn-ghost" type="button" :disabled="busy || !canMark()" @click="setAside(item)">{{ item.reviewState === 'rejected' ? t('reinstate') : t('setAside') }}</button><RouterLink v-if="!item._gallerySummary && item.engine !== 'manga-screen'" class="btn btn-ghost" :to="artworkContinueTarget(item, 'remix').to" @click="emit('close')">{{ artworkContinueTarget(item, 'remix', navText).label }}</RouterLink></div></div>
    </article></div>
    <footer>{{ t('footer', { count: candidates.length }) }}</footer>
  </dialog></Teleport>
</template>
<script setup lang="ts">
import { galleryCompareText as t } from '@/i18n/galleryCompare'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { KREA_STYLE_RECIPES, findStyleRecipe } from '@/config/kreaStyleRecipes'
import { readKreaStyles, describeKreaStyles } from '@/utils/kreaStyleSelection'
import { computed, nextTick, onDeactivated, onUnmounted, ref, watch, onScopeDispose, reactive } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import CandidateViewport, { useCandidateViewport } from './CandidateViewport.vue'
import { sameArtworkMedia, safeImageUrl } from '@/composables/gallery/galleryHelpers'
import { galleryText as navText } from '@/i18n/gallery'
import { artworkContinueTarget } from '@/utils/artworkNavigation'

import type { ArtworkRecord } from '@/types/artwork'
import { useFluidDialog, isBackdropClick } from '@/composables/useFluidDialog'

const parameterFields = computed(() => [
  { key: 'engine', label: t('engine') }, { key: 'model', label: t('model') }, { key: 'size', label: t('size') }, { key: 'seed', label: t('seed') },
  { key: 'steps', label: t('steps') }, { key: 'cfg', label: 'CFG' }, { key: 'sampler', label: t('sampler') }, { key: 'scheduler', label: t('scheduler') },
  { key: 'loraId', label: t('characterLora') }, { key: 'loraStrength', label: t('loraStrength') }, { key: 'styleLoraId', label: t('styleLora') }, { key: 'kreaStyleRecipeId', label: t('styleRecipe') },
  { key: 'hiresFix', label: t('hires') }, { key: 'hiresScale', label: t('hiresScale') }, { key: 'hiresDenoise', label: t('hiresDenoise') },
  { key: 'prompt', label: 'Prompt' }, { key: 'negative', label: t('negative') },
])

// Values and display text have separate identities. A localized fallback such as
// “None” must not collide with an actual model, prompt, or custom recipe name.
const marker = { none: Symbol(), on: Symbol(), off: Symbol(), useScene: Symbol(), empty: Symbol() }
function parameterValue(item: ArtworkRecord, key: string): string | symbol | undefined {
  if (key === 'styleLoraId' && ('styleLoras' in item || 'styleLoraId' in item)) return describeKreaStyles(readKreaStyles(item)) || marker.none
  const raw = key === 'model' ? item.model ?? item.checkpoint : item[key]
  if (raw == null) return undefined
  if (typeof raw === 'boolean') return raw ? marker.on : marker.off
  if (key === 'kreaStyleRecipeId') return findStyleRecipe(KREA_STYLE_RECIPES, String(raw))?.name || marker.useScene
  return String(raw) || marker.empty
}
const markerLabels = new Map(Object.entries(marker).map(([key, value]) => [value, key as keyof typeof marker]))
function displayValue(value: string | symbol | undefined): string {
  if (value === undefined) return t('unrecorded')
  return typeof value === 'symbol' ? t(markerLabels.get(value)!) : value
}
function candidateParameterRows(items: readonly ArtworkRecord[], onlyDifferent: boolean) {
  return parameterFields.value.map(field => ({ ...field, values: items.map(item => parameterValue(item, field.key)) }))
    .filter(row => row.values.some(value => value !== undefined) && (!onlyDifferent || new Set(row.values).size > 1))
    .map(row => ({ ...row, values: row.values.map(displayValue) }))
}

/** At most two original reads; only the four current candidates retain URLs. */
function useCandidateMedia() {
  const urls = reactive(new Map<string, string>()), reading = reactive(new Map<string, boolean>())
  const errors = reactive(new Set<string>()), revisions = reactive(new Map<string, number>())
  const details = reactive(new Map<string, ArtworkRecord>())
  const owned = new Set<string>(), records = new Map<string, ArtworkRecord>()
  type Visit = { repository: ArtworkRepository; current: () => boolean }
  type Job = { item: ArtworkRecord; visit: Visit; version: number; controller: AbortController; retry: boolean }
  const requests = new Map<string, Job>()
  let visit: Visit | null = null, disposed = false
  let repository = artworkRepository, mediaSession = imageMediaSession()
  let version = 0, active = 0, enabled = false, queue: Job[] = []
  function cancel() {
    visit = null; enabled = false; version++
    for (const job of requests.values()) job.controller.abort()
    requests.clear(); queue = []
    for (const id of reading.keys()) reading.set(id, false)
  }
  function drop(id: string) {
    const url = urls.get(id)
    if (url && owned.delete(url)) URL.revokeObjectURL(url)
    urls.delete(id); reading.delete(id); errors.delete(id); revisions.delete(id); details.delete(id); records.delete(id)
  }
  function release() {
    cancel()
    for (const id of records.keys()) drop(id)
    owned.clear()
  }
  function refreshSession() {
    const next = imageMediaSession()
    if (next === mediaSession && repository === artworkRepository) return
    release(); mediaSession = next; repository = artworkRepository
  }
  // Admission precedes the dialog's nextTick. A reconnect cannot revive this
  // visit even when the final session fields match the original connection.
  function beginVisit() {
    refreshSession(); cancel()
    if (disposed) return null
    const source = artworkRepository, session = imageMediaSession()
    const owner: Visit = { repository: source, current: () => !disposed && visit === owner
      && source === artworkRepository && session === imageMediaSession() }
    visit = owner
    return owner
  }
  function admit() { return enabled && visit?.current() ? visit : null }
  const current = (job: Job) => enabled && job.visit.current() && job.version === version && !job.controller.signal.aborted
    && requests.get(String(job.item.id)) === job
  function pump() {
    while (active < 2 && queue.length) {
      const job = queue.shift()!, id = String(job.item.id)
      if (!current(job)) continue
      active++
      void (async () => {
        try {
          const item = job.item._gallerySummary ? await job.visit.repository.readArtwork(job.item.id, job.controller.signal) : job.item
          if (!current(job)) return
          if (!item) throw new Error('Artwork no longer in the collection')
          details.set(id, item)
          // A saved remote/data source remains a valid fallback when the local read fails.
          const blob = item.image_id ? await job.visit.repository.getImage(item.image_id, job.controller.signal).catch(() => null) : null
          if (!current(job)) return
          const fallback = String(item.image_data || item.image_url || '')
          const source = blob ? URL.createObjectURL(blob) : /^(data:image\/|blob:)/.test(fallback) ? fallback : safeImageUrl(fallback)
          if (!source) throw new Error('Original image unavailable')
          const previous = urls.get(id)
          if (previous && source !== previous && owned.delete(previous)) URL.revokeObjectURL(previous)
          if (blob) owned.add(source)
          urls.set(id, source)
          if (job.retry) revisions.set(id, Date.now())
        } catch {
          if (current(job)) errors.add(id)
        }
        finally {
          active--
          if (current(job)) { requests.delete(id); reading.set(id, false) }
          pump()
        }
      })()
    }
  }
  function enqueue(item: ArtworkRecord, retry: boolean) {
    const owner = admit()
    const id = String(item.id)
    if (!owner || reading.get(id)) return
    const job = { item: { ...item }, visit: owner, version, controller: new AbortController(), retry }
    errors.delete(id); reading.set(id, true); requests.set(id, job); queue.push(job)
  }
  function load(items: readonly ArtworkRecord[], owner: Visit) {
    if (!owner.current()) return
    const candidates = items.slice(0, 4).map(item => ({ ...item }))
    for (const [id, record] of records) {
      if (!candidates.some(item => sameArtworkMedia(record, item) && item._galleryRevision === record._galleryRevision)) drop(id)
    }
    enabled = true
    for (const item of candidates) {
      const id = String(item.id)
      records.set(id, item)
      if (!urls.get(id)) enqueue(item, false)
    }
    pump()
  }
  function retry(item: ArtworkRecord) {
    const record = records.get(String(item.id))
    if (!admit() || !sameArtworkMedia(record, item) || record?._galleryRevision !== item._galleryRevision) return
    enqueue(item, true); pump()
  }
  function detailFor(item: ArtworkRecord): ArtworkRecord {
    // Web rows already contain the current metadata. Desktop detail bodies do
    // not carry the summary revision and may add legacy image_data, so compare
    // the requested summary, not the hydrated body, with the latest prop.
    if (!item._gallerySummary) return item
    const id = String(item.id), source = records.get(id), detail = details.get(id)
    if (!detail || !sameArtworkMedia(source, item) || source?._galleryRevision !== item._galleryRevision) return item
    return { ...detail, ...item, favorite: item.favorite, reviewState: item.reviewState, _gallerySummary: false }
  }
  const stopRuntime = onRuntimeChange(refreshSession)
  const stopResources = watch(runtimeResourceIdentity, refreshSession, { flush: 'sync' })
  onScopeDispose(() => { disposed = true; stopRuntime(); stopResources(); release() })
  return { urls, reading, errors, revisions, detailFor, beginVisit, admit, load, retry, cancel, release }
}

const props = defineProps<{ open: boolean; items: ArtworkRecord[]; canMark: () => boolean;
  mark: (write: () => Promise<void>) => Promise<void>; retryMarks: () => Promise<void>; marksMessage: string; marksReading: boolean }>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement | null>(null), busy = ref(false), error = ref(false), onlyDifferent = ref(true)
const motion = useFluidDialog(dialog)
const { urls, reading, errors, revisions, detailFor, beginVisit, admit, load, retry, cancel, release } = useCandidateMedia()
const candidates = computed(() => props.items.slice(0, 4).map(detailFor))
const viewport = useCandidateViewport()
const { synchronized, toggleSync, reset } = viewport
const parameterRows = computed(() => candidateParameterRows(candidates.value, onlyDifferent.value))
let version = 0
const title = (item: ArtworkRecord) => item.sceneTitle || item.scene || t('untitled')
function onDialogClick(event: MouseEvent) {
  if (isBackdropClick(event, dialog.value)) emit('close')
}
function onNativeClose() { if (!dialog.value?.open) emit('close') }
watch([() => props.open, () => props.items.slice(0, 4).map(({ id, image_id, image_url, image_data, _galleryRevision }) => ({ id, image_id, image_url, image_data, _galleryRevision }))], async ([open, items], [previousOpen, previousItems]) => {
  if (open === previousOpen && previousItems?.length === items.length
    && items.every((item, index) => sameArtworkMedia(item, previousItems[index]) && item._galleryRevision === previousItems[index]._galleryRevision)) return
  const current = ++version
  if (!open) { cancel(); motion.close(release); return }
  if (!previousOpen || previousItems?.length !== items.length || items.some((item, index) => item.id !== previousItems[index]?.id)) reset()
  error.value = false
  const visit = beginVisit()
  await nextTick()
  if (!props.open || current !== version || !visit?.current()) return
  if (!dialog.value?.open) motion.open()
  load(props.items.slice(0, 4), visit)
}, { immediate: true })
function retryCandidate(item: ArtworkRecord) { const source = props.items.find(entry => entry.id === item.id); if (props.open && source) retry(source) }
function retryMarkRead() { if (props.open && !busy.value && admit()) void props.retryMarks() }
async function save(patches: Array<{ id: string | number; patch: Partial<ArtworkRecord> }>) {
  const visit = admit()
  if (busy.value || !props.open || !visit || !props.canMark()) return
  const current = version
  const isCurrent = () => props.open && current === version && visit.current()
  busy.value = true; error.value = false
  try {
    await props.mark(() => visit.repository.patchArtworks(patches))
    // The completion barrier includes the authoritative read; let its props
    // reach this retained panel before admitting the next choice.
    await nextTick()
  }
  catch { if (isCurrent()) error.value = true }
  finally { busy.value = false }
}
function prefer(item: ArtworkRecord) { return save(candidates.value.map(candidate => ({ id: candidate.id, patch: candidate.id === item.id ? { reviewState: 'preferred', favorite: true } : candidate.reviewState === 'preferred' ? { reviewState: 'candidate' } : {} }))) }
function setAside(item: ArtworkRecord) { return save([{ id: item.id, patch: item.reviewState === 'rejected' ? { reviewState: 'candidate' } : { reviewState: 'rejected', favorite: false } }]) }
onDeactivated(() => { version++; emit('close'); dialog.value?.close(); release() })
onUnmounted(() => { version++; release() })
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.candidate-compare { @apply tw:m-auto; inset:var(--desktop-chrome-height,0px) 0 0; width: min(1680px, calc(100vw - 28px)); max-height: calc(100dvh - var(--desktop-chrome-height,0px) - 36px); @apply tw:p-s-5; border: 1px solid var(--border-soft); @apply tw:rounded-xl; background: var(--bg-surface); @apply tw:text-primary; }
.candidate-compare[open] { @apply tw:flex tw:flex-col tw:gap-s-4; }
.candidate-compare::backdrop { background: var(--art-scrim); }
.candidate-compare header { @apply tw:flex tw:justify-between tw:gap-s-3; }
.candidate-compare h2 { @apply tw:m-0 tw:text-title-xs; }
.candidate-compare p, .candidate-compare footer { @apply tw:text-secondary tw:text-label tw:leading-body; }
.candidate-grid { grid-auto-flow: column; grid-auto-columns: minmax(250px, 1fr); scroll-snap-type: x proximity; }
.candidate-card { border: 1px solid var(--border-soft); background: var(--bg-deep); scroll-snap-align: start; }
.candidate-card[data-choice="preferred"] { @apply tw:border-accent; background: var(--accent-soft); }
.candidate-info h3 { margin: var(--s-3) 0 var(--s-2); @apply tw:text-body-sm; overflow-wrap: anywhere; }
.candidate-meta { overflow-wrap: anywhere; }
.candidate-controls { @apply tw:flex tw:flex-wrap tw:items-center tw:gap-s-2; }
.candidate-controls > span { @apply tw:text-secondary tw:text-label-sm; }
.candidate-controls [aria-pressed="true"] { @apply tw:text-primary tw:border-strong; }
.candidate-parameters { @apply tw:grid tw:gap-s-1 tw:text-label-sm; margin:var(--s-3) 0; }
.candidate-parameters > div { display:grid; grid-template-columns:5.5rem minmax(0,1fr); gap:var(--s-2); }
.candidate-parameters dt { @apply tw:text-secondary; }
.candidate-parameters dd { @apply tw:m-0 tw:text-primary; overflow-wrap:anywhere; max-height:5lh; overflow:auto; }
.candidate-compare .candidate-error { @apply tw:text-warning-text; }
@media (max-width: 600px) { .candidate-compare { @apply tw:p-s-3; } .candidate-grid { grid-auto-columns: minmax(260px, 85vw); } }
@media (prefers-reduced-motion: reduce) { :root:not([data-motion='full']) .candidate-compare[open] { animation: none; } }
</style>
