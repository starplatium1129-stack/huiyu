<template>
  <Teleport to="body">
    <dialog ref="dialog" class="art-viewer" :class="{ 'info-open': infoOpen }" data-image-transition :aria-label="t('batchPreview')"
      @cancel.prevent="infoOpen ? closeInfo() : close()" @keydown="onKey">
      <ArtworkViewerStage :items="items" :index="index" :active="!closing" :original="original" :src="originalUrl"
        :load-failed="!!imageError" :reload="retryImage"
        :preview-src="surface.previewSrc.value || thumbUrls.get(String(current?.id || '')) || ''" :thumb-urls="neighborThumbs" :title="job => job.sceneTitle" @select="select" @close="close"
        @toggle-original="toggleOriginal" @dismiss-info="closeInfo" @close-button="viewerClose = $event">
        <template #tools><button ref="infoTrigger" class="viewer-info-toggle" data-fluid-glass="clear" data-liquid-only v-glass-optics type="button" :aria-label="t('artworkInfo')" :aria-controls="infoId" :aria-expanded="infoOpen" @click="openInfo"><ArchiveIcon name="info" /></button></template>
      </ArtworkViewerStage>
      <aside :id="infoId" ref="infoPanel" class="viewer-info" :inert="infoHidden" :aria-hidden="infoHidden ? true : undefined" :aria-labelledby="`${infoId}-title`">
        <header class="viewer-info-header"><span class="viewer-kicker">{{ t('batchWorks') }}</span><button ref="infoClose" class="viewer-info-close" type="button" @click="closeInfo"><ArchiveIcon name="close" />{{ t('closeInfo') }}</button></header>
        <div class="viewer-info-body">
        <h2 :id="`${infoId}-title`" class="viewer-title">{{ current?.sceneTitle }}</h2>
        <p class="viewer-meta">{{ current?.subtitle }}</p>
        <p v-if="imageError" class="viewer-meta" role="status">{{ imageError }}</p>
        <dl v-if="current" class="viewer-record"><div><dt>{{ t('candidate') }}</dt><dd>{{ current.variant + 1 }}</dd></div><div><dt>Seed</dt><dd>{{ current.seed >= 0 ? current.seed : t('random') }}</dd></div></dl>
        </div>
      </aside>
    </dialog>
  </Teleport>
</template>
<script setup lang="ts">
import { galleryPreviewsText as t } from '@/i18n/galleryPreviews'
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue'
import { hasBatchArtwork, useBatchArtworkOriginal, type BatchArtworkJob } from '@/composables/generation/useBatchArtworkMedia'
import { useFluidDialog } from '@/composables/useFluidDialog'
import { useArtworkViewerSurface, useArtworkInfoDrawer } from '@/composables/useArtworkViewerSurface'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArtworkViewerStage from './ArtworkViewerStage.vue'

const props = defineProps<{ jobs: readonly BatchArtworkJob[]; selectedId: string; source: HTMLImageElement | null;
  thumbUrls: ReadonlyMap<string, string>; pendingImage: (requestKey: string) => Blob | null }>()
const emit = defineEmits<{ close: []; select: [id: string] }>()
const items = computed(() => props.jobs.filter(hasBatchArtwork))
const selected = ref(props.selectedId), original = ref(false), closing = ref(false), infoOpen = ref(false)
const index = computed(() => Math.max(0, items.value.findIndex(job => job.id === selected.value)))
const current = computed(() => items.value[index.value])
const neighborThumbs = computed(() => new Map(items.value.map(job => [job.id, props.thumbUrls.get(String(job.id)) || ''])))
const { url: originalUrl, error: imageError, retry: retryImage } = useBatchArtworkOriginal({ current, active: computed(() => !closing.value), pendingImage: props.pendingImage })
const dialog = ref<HTMLDialogElement | null>(null)
const infoId = useId(), infoPanel = ref<HTMLElement | null>(null), infoTrigger = ref<HTMLElement | null>(null)
const infoClose = ref<HTMLElement | null>(null), viewerClose = ref<HTMLElement | null>(null)
const { compact, hidden: infoHidden, toggle: openInfo, close: closeInfo } = useArtworkInfoDrawer({
  viewer: dialog, panel: infoPanel, trigger: infoTrigger, closeButton: infoClose,
  viewerCloseButton: viewerClose, open: infoOpen, active: () => !closing.value,
})
const surface = useArtworkViewerSurface({
  active: () => !closing.value, imageKey: () => selected.value, mode: () => original.value,
  source: id => props.source?.closest('.batch-result-grid')
    ?.querySelector<HTMLImageElement>(`.batch-thumb-btn[data-preview-id="${CSS.escape(String(id))}"] .batch-thumb`) ?? null,
})
surface.captureOrigin(props.source, selected.value)
const motion = useFluidDialog(dialog, surface)
onMounted(() => motion.open(props.source?.closest('button') ?? undefined))
function close() { if (!closing.value) { closing.value = true; motion.close(() => emit('close')) } }
function select(value: number) {
  if (!items.value[value]) return
  selected.value = items.value[value].id; emit('select', selected.value)
}
watch(() => props.selectedId, id => { selected.value = id })
watch(selected, () => { dialog.value?.querySelector('.viewer-info-body')?.scrollTo(0, 0) }, { flush: 'post' })
async function toggleOriginal() {
  original.value = !original.value
  await nextTick(); dialog.value?.querySelector<HTMLElement>('.zoomable-image-viewer')?.focus({ preventScroll: true })
}
function onKey(event: KeyboardEvent) {
  if (compact.value && infoOpen.value) return
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || (event.target instanceof Element && event.target.closest('input'))) return
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); select(index.value + (event.key === 'ArrowLeft' ? -1 : 1)) }
}
</script>
