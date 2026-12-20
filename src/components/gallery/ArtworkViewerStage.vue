<template>
  <section ref="stage" class="viewer-stage" tabindex="-1" @click.self="emit('dismiss-info')">
    <button :ref="element => emit('close-button', element as HTMLButtonElement | null)" class="viewer-close" data-fluid-glass="clear" v-glass-optics type="button" :aria-label="labels?.close ?? t('close')" @click="emit('close')"><ArchiveIcon name="close" /></button>
    <button class="viewer-nav viewer-prev" data-fluid-glass="clear" v-glass-optics="hasPrevious" type="button" :aria-label="labels?.previous ?? t('previous')" :disabled="!hasPrevious" @click="emit('select', index - 1)"><ArchiveIcon name="chevron-down" /></button>
    <slot name="image">
      <component :is="orbitStageComp" v-if="!original && items[index] && orbitStageComp" :total="total" :items="items" :index="index" :active="active"
        :current-src="src" :preview-src="currentPreview" :card-urls="cardUrls" :thumb-urls="thumbUrls" :neighbor-urls="neighborUrls" :thumbnail-for="thumbnailFor" :request-covers="requestCovers" :load-failed="loadFailed" :reload="reload"
        :title="title" @select="emit('select', $event)" @load="emit('load')" @error="emit('error')" />
      <component :is="zoomableViewerComp" v-else-if="(src || currentPreview || loadFailed || items[index]) && zoomableViewerComp" :src="src || currentPreview" :preview-src="currentPreview" :image-key="items[index]?.id" :load-failed="loadFailed" :reload="reload"
        :alt="items[index] ? title(items[index]) : ''" @load="emit('load', $event)" @error="emit('error')">
        <template #fallback><div class="viewer-fallback"><ArchiveIcon name="image" /><span>{{ labels?.imageFailed ?? t('viewerImageFailed') }}</span></div></template>
      </component>
      <div v-else class="viewer-fallback"><ArchiveIcon name="image" /></div>
    </slot>
    <button class="viewer-nav viewer-next" data-fluid-glass="clear" v-glass-optics="hasNext" type="button" :aria-label="labels?.next ?? t('next')" :disabled="!hasNext" @click="emit('select', index + 1)"><ArchiveIcon name="chevron-down" /></button>
    <button class="viewer-mode-switch" data-fluid-glass="clear" v-glass-optics type="button" :aria-pressed="original" @click="emit('toggle-original')"><ArchiveIcon name="image" />{{ original ? labels?.orbit ?? t('orbitView') : labels?.zoom ?? t('zoomOriginal') }}</button>
    <slot name="tools" />
    <div v-if="original || !items[index]" class="viewer-position">{{ index + 1 }} / {{ total ?? items.length }}</div>
  </section>
</template>

<script lang="ts">
import type { Component } from 'vue'
import { loadAsyncPanel, peekAsyncPanel, prefetchAsyncPanel } from '@/utils/asyncPanelCache'

const loadGalleryOrbitStage = () => import('./GalleryOrbitStage.vue') as Promise<{ default: Component }>
const loadZoomableImageViewer = () => import('@/components/visual/ZoomableImageViewer.vue') as Promise<{ default: Component }>

export function prewarmArtworkViewer() {
  prefetchAsyncPanel(loadGalleryOrbitStage, 'gallery:orbit-stage')
  prefetchAsyncPanel(loadZoomableImageViewer, 'gallery:zoomable-viewer')
}
</script>

<script setup lang="ts" generic="T extends Pick<ArtworkRecord, 'id' | 'width' | 'height' | 'image_width' | 'image_height' | 'actual'>">
import { galleryViewerText as t } from '@/i18n/galleryViewer'
import { computed, nextTick, shallowRef, watch } from 'vue'
import type { ArtworkRecord } from '@/types/artwork'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import '@/assets/css/viewer.css'
import '@/assets/css/gallery-viewer.css'

const initialOrbitStage = peekAsyncPanel(loadGalleryOrbitStage, 'gallery:orbit-stage')
const initialZoomableViewer = peekAsyncPanel(loadZoomableImageViewer, 'gallery:zoomable-viewer')
const orbitStageComp = shallowRef<Component | null>(initialOrbitStage)
const zoomableViewerComp = shallowRef<Component | null>(initialZoomableViewer)
if (!initialOrbitStage) {
  void loadAsyncPanel(loadGalleryOrbitStage, 'gallery:orbit-stage').then(m => { orbitStageComp.value = m.default }).catch(() => {})
}
if (!initialZoomableViewer) {
  void loadAsyncPanel(loadZoomableImageViewer, 'gallery:zoomable-viewer').then(m => { zoomableViewerComp.value = m.default }).catch(() => {})
}

const props = withDefaults(defineProps<{
  total?: number; items: T[]; index: number; active: boolean; original: boolean; src: string; previewSrc?: string;
  cardUrls?: ReadonlyMap<string, string>; thumbUrls?: ReadonlyMap<string, string>; neighborUrls?: Record<string, string>;
  thumbnailFor?: (item: T) => string; requestCovers?: (ids: string[]) => void;
  title: (item: T) => string;
  loadFailed?: boolean; reload?: () => Promise<void>;
  labels?: { close: string; previous: string; next: string; imageFailed: string; orbit: string; zoom: string };
}>(), { previewSrc: '', cardUrls: () => new Map(), thumbUrls: () => new Map(), neighborUrls: () => Object.create(null) })
const hasPrevious = computed(() => props.index > 0)
const hasNext = computed(() => props.index + 1 < (props.total ?? props.items.length))
const stage = shallowRef<HTMLElement | null>(null)
watch([hasPrevious, hasNext], async () => {
  const root = stage.value, button = document.activeElement
  if (!props.active || !root || button?.parentElement !== root || !button.matches('.viewer-nav')) return
  // An end-of-list button loses native focus when disabled. Keep keyboard
  // navigation inside the viewer without sending a held Enter to another action.
  await nextTick()
  if (!props.active || !root.isConnected || !button.matches(':disabled')
    || (document.activeElement !== document.body && document.activeElement !== button)) return
  const picture = root.querySelector<HTMLElement>('.zoomable-image-viewer') ?? root
  picture.focus({ preventScroll: true })
})
const currentPreview = computed(() => {
  const item = props.items[props.index]
  return props.previewSrc || (item ? props.cardUrls.get(String(item.id)) || props.neighborUrls[item.id] || props.thumbUrls.get(String(item.id)) || props.thumbnailFor?.(item) || '' : '')
})
const emit = defineEmits<{
  close: []; select: [index: number]; 'toggle-original': []; 'dismiss-info': [];
  'close-button': [element: HTMLButtonElement | null]; load: [event?: Event]; error: [];
}>()
</script>
