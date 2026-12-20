<template>
  <Teleport to="body">
    <FluidTransition :surface="surface" @after-leave="finishClose">
      <div v-if="selectedId" ref="viewerEl" class="art-viewer scene-artwork-viewer"
        :class="{ 'info-open': infoOpen }" data-image-transition
        role="dialog" aria-modal="true" :aria-label="t('sceneViewer')"
        @keydown="navigate">
        <template v-if="current">
          <ArtworkViewerStage :items="displayedItems" :index="displayedIndex" :active="!!selectedId" :original="original"
            :src="current.src" :preview-src="surface.previewSrc.value || current.previewSrc" :thumbnail-for="item => item.previewSrc"
            :title="item => item.title" @close="selectedId = null" @select="select"
            @close-button="closeButton = $event" @toggle-original="original = !original"
            @dismiss-info="closeInfo">
            <template #tools>
              <button ref="infoToggle" class="viewer-info-toggle" data-fluid-glass="clear" v-glass-optics type="button" :aria-label="t('sceneInfo')"
                :aria-controls="infoId" :aria-expanded="infoOpen" @click="toggleInfo"><ArchiveIcon name="info" /></button>
            </template>
          </ArtworkViewerStage>
          <aside :id="infoId" ref="infoEl" class="viewer-info" :inert="compact && !infoOpen"
            :aria-hidden="compact && !infoOpen ? 'true' : undefined" :aria-labelledby="titleId">
            <header class="viewer-info-header">
              <div class="viewer-kicker">{{ t('sceneKicker') }}</div>
              <button ref="infoClose" class="viewer-info-close" type="button" @click="closeInfo"><ArchiveIcon name="close" /><span>{{ t('closeInfo') }}</span></button>
            </header>
            <div class="viewer-info-body">
              <h2 :id="titleId" class="viewer-title">{{ current.title }}</h2>
              <slot name="info" :item="current" />
            </div>
          </aside>
        </template>
      </div>
    </FluidTransition>
  </Teleport>
</template>

<script lang="ts">
export interface SceneArtworkPreview {
  id: string
  title: string
  src: string
  previewSrc: string
  width?: number
  height?: number
}
</script>

<script setup lang="ts">
import { sceneExplorerText as t } from '@/i18n/sceneExplorer'
import { computed, onDeactivated, ref, shallowRef, useId, watch } from 'vue'
import ArtworkViewerStage from '@/components/gallery/ArtworkViewerStage.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import FluidTransition from '@/components/visual/FluidTransition.vue'
import { useFocusTrap } from '@/composables/useFocusTrap'
import { useArtworkInfoDrawer, useArtworkViewerSurface } from '@/composables/useArtworkViewerSurface'

const props = defineProps<{ items: SceneArtworkPreview[]; sourceImage?: (id: string) => HTMLImageElement | null }>()
const selectedId = defineModel<string | null>({ required: true })
const emit = defineEmits<{ 'after-close': [] }>()
const viewerEl = ref<HTMLElement | null>(null), closeButton = ref<HTMLElement | null>(null), infoEl = ref<HTMLElement | null>(null)
const infoToggle = ref<HTMLElement | null>(null), infoClose = ref<HTMLElement | null>(null)
const infoId = useId(), titleId = useId()
const infoOpen = ref(false), original = ref(false)
const displayedItems = shallowRef<SceneArtworkPreview[]>([]), displayedIndex = ref(0)
const current = computed(() => displayedItems.value[displayedIndex.value] ?? null)
const surface = useArtworkViewerSurface({
  active: () => !!selectedId.value, imageKey: () => selectedId.value, mode: () => original.value,
  source: id => props.sourceImage?.(String(id)) ?? null,
})
function capture(image: HTMLImageElement | null, id: string) { surface.captureOrigin(image, id) }
function finishClose() {
  if (selectedId.value) return
  displayedItems.value = []; infoOpen.value = false
  emit('after-close')
}
function select(index: number) {
  const item = displayedItems.value[index]
  if (!item || item.id === selectedId.value) return
  selectedId.value = item.id
}
function navigate(event: KeyboardEvent) {
  if ((compact.value && infoOpen.value) || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey
    || (event.target as HTMLElement).closest('input, textarea, select, .zoomable-image-viewer.is-zoomed')) return
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  event.preventDefault(); select(displayedIndex.value + (event.key === 'ArrowLeft' ? -1 : 1))
}
watch(() => [selectedId.value, props.items] as const, ([id, items], previous) => {
  if (!id) return
  const index = items.findIndex(item => item.id === id)
  if (index < 0) { selectedId.value = null; return }
  if (!previous?.[0]) { original.value = false; infoOpen.value = false }
  displayedItems.value = items; displayedIndex.value = index
  if (id !== previous?.[0]) infoEl.value?.querySelector('.viewer-info-body')?.scrollTo(0, 0)
}, { immediate: true, flush: 'post' })
useFocusTrap(viewerEl, () => !!selectedId.value, { initialFocus: closeButton, onEscape: () => { selectedId.value = null } })
const { compact, toggle: toggleInfo, close: closeInfo } = useArtworkInfoDrawer({
  viewer: viewerEl, panel: infoEl, trigger: infoToggle, closeButton: infoClose,
  viewerCloseButton: closeButton, open: infoOpen, active: () => !!selectedId.value,
})
onDeactivated(() => { selectedId.value = null })
defineExpose({ capture })
</script>
