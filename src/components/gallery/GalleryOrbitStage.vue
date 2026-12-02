<template>
  <div ref="host" class="gallery-orbit" :class="{ 'is-reduced': reduced, 'is-dragging': dragging }" :style="{ '--orbit-perspective': `${1400 * depthScale}px` }" role="group" aria-label="立体观画" tabindex="0">
    <div class="gallery-orbit-surface">
    <div v-for="entry in cards" :key="entry.item.id" class="gallery-orbit-card" :data-orbit-index="entry.index"
      :class="{ 'is-current': entry.index === index }" :aria-hidden="entry.index !== index">
      <ZoomableImageViewer v-if="entry.index === index && (currentSrc || previewSrc || preview(entry.item) || loadFailed)"
        wheel-on-image-only
        :src="resolveRuntimeUrl(currentSrc || previewSrc || preview(entry.item))"
        :preview-src="resolveRuntimeUrl(previewSrc || preview(entry.item))" :image-key="entry.item.id" :load-failed="loadFailed" :reload="reload" :alt="title(entry.item)" @load="currentReady = true; emit('load')" @error="emit('error')">
        <template #fallback><div class="viewer-fallback"><ArchiveIcon name="image" /></div></template>
      </ZoomableImageViewer>
      <button v-if="entry.index !== index || preview(entry.item)" v-show="entry.index !== index || !currentReady"
        class="gallery-orbit-neighbor" type="button" tabindex="-1" :inert="entry.index === index" :aria-hidden="entry.index === index"
        :aria-label="`查看${title(entry.item)}`" @pointerdown.prevent @click="select(entry.index)">
        <span v-if="preview(entry.item) && !failed.has(preview(entry.item))" class="gallery-orbit-picture" :style="{ '--orbit-image-ratio': imageRatio(entry.item) }">
        <img :src="resolveRuntimeUrl(preview(entry.item))"
          :crossorigin="runtimeResourceCors()" class="gallery-orbit-preview" alt="" decoding="async" draggable="false"
          referrerpolicy="no-referrer" @load="measurePreview(entry.item, $event)" @error="failed.add(preview(entry.item))" />
        <span class="gallery-orbit-shade" aria-hidden="true"></span>
        </span>
        <ArchiveIcon v-else name="image" class="viewer-fallback" />
      </button>
      <div v-if="entry.index === index && !(currentSrc || previewSrc || preview(entry.item) || loadFailed)" class="viewer-fallback"><ArchiveIcon name="image" /></div>
    </div>
    </div>
    <div class="gallery-orbit-caption">
      <p class="gallery-orbit-title">{{ currentTitle }}</p>
      <div class="gallery-orbit-navigation" data-fluid-glass v-glass-optics>
        <span>{{ index + 1 }} / {{ total ?? items.length }}</span>
        <input
          class="studio-slider-input studio-slider-compact gallery-orbit-slider"
          type="range"
          aria-label="选择作品"
          min="0"
          :max="Math.max(0, items.length - 1)"
          step="1"
          :value="index"
          :disabled="items.length < 2"
          :style="{ '--slider-progress': `${sliderProgress}%` }"
          :aria-valuetext="`第 ${index + 1} 幅，共 ${total ?? items.length} 幅：${currentTitle}`"
          @input="select(Number(($event.target as HTMLInputElement).value))"
        />
      </div>
      <div class="gallery-orbit-hints" :aria-label="dragging ? '松开选定作品' : '图上滚轮缩放，图外滚轮切换，方向键逐幅浏览'">
        <span v-if="dragging" class="gallery-orbit-hint is-active"><ArchiveIcon name="spark" /><span>松开选定</span></span>
        <template v-else>
          <span class="gallery-orbit-hint"><ArchiveIcon name="search" /><span>图上缩放</span></span>
          <span class="gallery-orbit-hint"><ArchiveIcon name="gallery" /><span>图外翻页</span></span>
          <span class="gallery-orbit-hint"><ArchiveIcon name="chevron-down" class="hint-arrow" /><span>方向键</span></span>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts" generic="T extends Pick<ArtworkRecord, 'id' | 'width' | 'height' | 'image_width' | 'image_height' | 'actual'>">
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, reactive, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ZoomableImageViewer from '@/components/visual/ZoomableImageViewer.vue'
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'
import { useGalleryCoverFlow } from '@/composables/gallery/useGalleryCoverFlow'
import type { ArtworkRecord } from '@/types/artwork'
import '@/assets/css/components/studio-slider.css'

const props = defineProps<{
  total?: number; items: T[]; index: number; active: boolean; currentSrc: string; previewSrc: string
  cardUrls: ReadonlyMap<string, string>; thumbUrls: ReadonlyMap<string, string>; neighborUrls: Record<string, string>
  thumbnailFor?: (item: T) => string
  title: (item: T) => string
  loadFailed?: boolean; reload?: () => Promise<void>
}>()
const emit = defineEmits<{ select: [index: number]; load: []; error: [] }>()
const host = ref<HTMLElement | null>(null), failed = ref(new Set<string>())
const currentReady = ref(false)
watch(() => props.items[props.index]?.id, () => { currentReady.value = false }, { flush: 'sync' })
const imageRatios = reactive(new Map<string, number>())
let cardNodes: { card: HTMLElement; index: number; shade: HTMLElement | null }[] = []
function refreshCards() {
  cardNodes = Array.from(host.value?.querySelectorAll<HTMLElement>('.gallery-orbit-card') ?? [], card => ({
    card, index: Number(card.dataset.orbitIndex), shade: card.querySelector<HTMLElement>('.gallery-orbit-shade'),
  }))
}
onMounted(refreshCards)
const { getPosition, windowCenter, width, reduced, dragging, travel, select, reset, startTravel, finishTravel, resumeTravel } = useGalleryCoverFlow(host, {
  index: () => props.index, count: () => props.items.length, active: () => props.active, select: index => emit('select', index),
  present: paint,
})
// Keep the established desktop depth proportions as the stage grows: fixed
// perspective would magnify a rotated cover's near edge on a 4K viewport.
const depthScale = computed(() => Math.max(1, width.value / 1100))
const currentTitle = computed(() => props.items[props.index] ? props.title(props.items[props.index]) : '')
const sliderProgress = computed(() => props.items.length > 1 ? Math.round((props.index / (props.items.length - 1)) * 1000) / 10 : 0)
const cards = computed(() => {
  const motion = travel.value
  // A short native flight retains its finite path. Long jumps and dragging
  // replace only the six neighboring records when the window crosses a cover.
  const first = motion ? Math.floor(Math.min(...motion.samples)) : windowCenter.value
  const last = motion ? Math.ceil(Math.max(...motion.samples)) : windowCenter.value + 1
  const indices = reduced.value ? [props.index] : [...new Set([
    ...Array.from({ length:last - first + 5 }, (_, index) => first - 2 + index), props.index,
  ])]
  return indices.flatMap(index => {
    if(!props.items[index])return []
    return [{ index, item:props.items[index] }]
  })
})
function preview(item: T) { return props.cardUrls.get(String(item.id)) || props.neighborUrls[item.id] || props.thumbUrls.get(String(item.id)) || props.thumbnailFor?.(item) || '' }
function imageRatio(item: T) {
  const width = Number(item.width || item.image_width || item.actual?.width), height = Number(item.height || item.image_height || item.actual?.height)
  return imageRatios.get(String(item.id)) || (width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : .75)
}
function measurePreview(item: T, event: Event) {
  const image = event.target as HTMLImageElement
  if (image.complete && image.naturalWidth && image.naturalHeight) imageRatios.set(String(item.id), image.naturalWidth / image.naturalHeight)
}
function cardStyle(index: number, at: number) {
  if (reduced.value) return { transform: 'none', shade: 0, visibility: 'visible' }
  const distance = index - at, depth = Math.abs(distance)
  return {
    transform: `translateX(${Math.sign(distance) * (Math.min(depth, 1) * width.value * .34 + Math.max(0, depth - 1) * width.value * .12)}px) translateZ(${-Math.min(depth, 3) * 150 * depthScale.value}px) rotateY(${-Math.max(-1, Math.min(1, distance)) * 58}deg) scale(${Math.max(.78, 1 - depth * .045)})`,
    shade: Math.min(.45, depth * .18), visibility: depth > 3 ? 'hidden' : 'visible',
  }
}
function paint(at: number) {
  if (!host.value?.isConnected) return
  for (const { card, index, shade } of cardNodes) {
    const style = cardStyle(index, at)
    card.style.transform = style.transform
    card.style.opacity = style.visibility === 'hidden' ? '0' : '1'
    card.style.visibility = style.visibility
    if (shade) shade.style.opacity = String(style.shade)
  }
}
let animations: Animation[] = []
let focusRevision = 0
watch(() => props.index, async () => {
  const revision = ++focusRevision, root = host.value
  const focused = document.activeElement
  if (!(focused instanceof HTMLElement) || !root?.querySelector('.gallery-orbit-card.is-current .zoomable-image-viewer')?.contains(focused)) return
  await nextTick()
  if (revision !== focusRevision || !props.active || !root.isConnected) return
  const modal = document.querySelector('dialog:modal')
  if (modal && !modal.contains(root)) return
  // Only the departing picture loses its node; navigation and slider controls
  // retain their own focus through selection and native timeline updates.
  ;(root.querySelector<HTMLElement>('.gallery-orbit-card.is-current .zoomable-image-viewer') ?? root).focus({ preventScroll:true })
})
function cancelTravel() { animations.forEach(animation => animation.cancel()); animations = [] }
watch(travel, async motion => {
  cancelTravel()
  if (!motion) return
  await nextTick()
  if (travel.value !== motion || !host.value) return
  paint(motion.to)
  try {
    for (const { card, index, shade } of cardNodes) {
      const styles = motion.samples.map(at => cardStyle(index, at))
      // Discrete visibility follows the same samples as opacity, so transparent
      // edge covers cannot remain pointer targets during a native flight.
      const animation = card.animate(styles.map(style => ({ transform:style.transform, opacity:style.visibility === 'hidden' ? 0 : 1, visibility:style.visibility })), { duration:motion.duration, fill:'both', easing:'linear' })
      animation.id = 'gallery-cover-flow'; animations.push(animation)
      void animation.finished.catch(() => {})
      if (shade) {
        const effect = shade.animate(styles.map(style => ({ opacity:style.shade })), { duration:motion.duration, fill:'both', easing:'linear' })
        animations.push(effect); void effect.finished.catch(() => {})
      }
    }
    if (!animations.length) { finishTravel(motion); return }
    startTravel(motion)
    void animations[0].finished.then(() => finishTravel(motion), () => resumeTravel(motion))
  } catch {
    // The same private spring continues if an optional native timeline fails.
    resumeTravel(motion)
  }
}, { flush:'sync' })
onUpdated(() => { refreshCards(); paint(travel.value?.to ?? getPosition()) })
onBeforeUnmount(() => { focusRevision++; cancelTravel(); cardNodes = [] })
watch(() => props.items.map(item => item.id), (items, previous) => { if (items.length >= previous.length && previous.every((id, index) => id === items[index])) return; failed.value.clear(); imageRatios.clear(); reset() })
</script>

<style>
@reference "../../assets/css/tailwind.css";
/* Shared by the artwork and reference viewers; the image stage owns its own styles. */
:is(.art-viewer,.showcase-viewer) .gallery-orbit { position:relative; display:grid; grid-template-rows:minmax(0,1fr) auto; gap:var(--s-2); width:100%; height:100%; min-width:0; min-height:0; outline:none; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit:focus-visible { outline:none; box-shadow:var(--focus-shadow); border-radius:var(--r-md); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-surface { position:relative; min-height:0; container-type:size; perspective:var(--orbit-perspective,1400px); transform-style:preserve-3d; touch-action:pan-y; pointer-events:none; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-card { position:absolute; inset:0; display:grid; grid-template-rows:minmax(0,1fr); justify-items:center; min-height:0; max-height:100%; transform-style:preserve-3d; opacity:0; visibility:hidden; backface-visibility:hidden; pointer-events:none; }
/* Use the stage for wide artwork while leaving neighboring covers visible.
   Current and neighboring cards share their fit so selection keeps its size. */
:is(.art-viewer,.showcase-viewer) .gallery-orbit-card > :is(.zoomable-image-viewer,.gallery-orbit-neighbor) { grid-area:1/1; width:78%; height:100%; max-height:100%; min-width:0; min-height:0; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-card > .zoomable-image-viewer { z-index:1; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-card.is-current > .zoomable-image-viewer { pointer-events:none; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit .zoomable-img { pointer-events:auto; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit :is(.zoom-toolbar,.zoom-recovery,.viewer-fallback) { pointer-events:auto; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-neighbor { display:flex; align-items:center; justify-content:center; padding:0 0 56px; border:0; background:transparent; cursor:pointer; pointer-events:none; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-picture { position:relative; display:block; width:min(100%,calc((100cqh - 56px) * var(--orbit-image-ratio))); aspect-ratio:var(--orbit-image-ratio); max-height:100%; min-width:0; overflow:hidden; border:1px solid var(--art-frame-line); border-radius:var(--r-md); box-shadow:var(--art-frame-shadow); background:var(--art-stage); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-shade { position:absolute; inset:0; border-radius:inherit; pointer-events:none; background:var(--art-stage); opacity:0; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-preview { display:block; width:100%; height:100%; min-width:0; min-height:0; object-fit:contain; pointer-events:auto; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-card.is-current { z-index:var(--z-raised); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit :is(.gallery-orbit-neighbor,.zoomable-image-viewer:not(.is-zoomed)) { cursor:var(--cursor-grab, grab); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit.is-dragging :is(.gallery-orbit-surface,.gallery-orbit-neighbor,.zoomable-image-viewer) { cursor:var(--cursor-grabbing, grabbing); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-caption { display:grid; justify-items:center; gap:var(--s-1); min-width:0; padding-inline:var(--s-2); color:var(--text-secondary); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-title { width:min(100%,560px); margin:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:center; color:var(--text-primary); font:600 var(--fs-body)/var(--lh-tight) var(--font-serif); }
:root[data-theme-style='terraria'] :is(.art-viewer,.showcase-viewer) .gallery-orbit-title { font-family:var(--font-display); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-navigation { display:flex; align-items:center; gap:var(--s-3); width:min(100%,480px); box-sizing:border-box; padding:var(--s-1) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-navigation span { flex:0 0 auto; font:500 var(--fs-mono-xs)/var(--lh-label) var(--font-mono); font-variant-numeric:tabular-nums; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-navigation input.gallery-orbit-slider { flex:1; min-width:0; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hints { display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:var(--s-3); color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint { display:inline-flex; align-items:center; gap:var(--s-1); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint .archive-icon { width:13px; height:13px; color:var(--text-muted); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint .hint-arrow { transform:rotate(-90deg); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint.is-active { color:var(--text-primary); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint.is-active .archive-icon { color:var(--accent); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit.is-reduced .gallery-orbit-surface { perspective:none; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit.is-reduced .gallery-orbit-card > .zoomable-image-viewer { width:100%; }
</style>
