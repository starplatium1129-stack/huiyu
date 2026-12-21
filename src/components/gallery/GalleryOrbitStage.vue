<template>
  <div ref="host" class="gallery-orbit" :class="{ 'is-reduced': reduced, 'is-dragging': dragging }" :style="{ '--orbit-perspective': `${1400 * depthScale}px` }" role="group" :aria-label="t('orbitView')" tabindex="0">
    <div class="gallery-orbit-surface">
    <div v-for="entry in cards" :key="entry.item.id" class="gallery-orbit-card" :data-orbit-index="entry.index"
      :class="{ 'is-current': entry.index === index }" :aria-hidden="entry.index !== index">
      <ZoomableImageViewer v-if="entry.index === index && (currentSrc || previewSrc || preview(entry.item) || loadFailed)"
        wheel-on-image-only
        :src="resolveRuntimeUrl(currentSrc)"
        :preview-src="resolveRuntimeUrl(previewSrc || preview(entry.item))" :image-key="entry.item.id" :load-failed="loadFailed" :reload="reload" :alt="title(entry.item)" @load="onCurrentLoad(entry.item)" @error="emit('error')">
        <template #fallback><div class="viewer-fallback"><ArchiveIcon name="image" /></div></template>
      </ZoomableImageViewer>
      <button v-if="entry.index !== index || preview(entry.item)" :class="{ 'is-covered': entry.index === index && currentReady }"
        class="gallery-orbit-neighbor" type="button" tabindex="-1" :inert="entry.index === index" :aria-hidden="entry.index === index"
        :aria-label="t('openNamed', { title: title(entry.item) })" @pointerdown.prevent @click="select(entry.index)">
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
      <div class="gallery-orbit-navigation" data-fluid-glass="clear" v-glass-optics>
        <span>{{ index + 1 }} / {{ total ?? items.length }}</span>
        <StudioSlider
          class="gallery-orbit-slider"
          compact
          :show-value="false"
          :aria-label="t('chooseArtwork')"
          :min="0"
          :max="Math.max(0, items.length - 1)"
          :step="1"
          :model-value="index"
          :disabled="items.length < 2"
          :value-text="t('position', { index: index + 1, count: total ?? items.length, title: currentTitle })"
          @update:model-value="select($event)"
        />
      </div>
      <div class="gallery-orbit-hints" :aria-label="dragging ? t('releaseAria') : t('orbitHelp')">
        <span v-if="dragging" class="gallery-orbit-hint is-active"><ArchiveIcon name="spark" /><span>{{ t('releaseHint') }}</span></span>
        <template v-else>
          <span class="gallery-orbit-hint"><ArchiveIcon name="search" /><span>{{ t('zoomHint') }}</span></span>
          <span class="gallery-orbit-hint"><ArchiveIcon name="gallery" /><span>{{ t('browseHint') }}</span></span>
          <span class="gallery-orbit-hint"><ArchiveIcon name="chevron-down" class="hint-arrow" /><span>{{ t('arrows') }}</span></span>
        </template>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import {
  computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch,
  type Ref, nextTick, onUpdated, reactive,
} from 'vue'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { FluidSpring, GALLERY_SPRING } from '@/utils/fluidSpring'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

interface CoverFlowTravel { readonly from:number; readonly to:number; readonly velocity:number; readonly coast:number; readonly duration:number; readonly samples:readonly number[] }
const COAST_DECAY = 7
const COAST_SECONDS = .16
const coverSpring = (value: number) => new FluidSpring(value, GALLERY_SPRING.frequency, GALLERY_SPRING.damping)

function drift(spring: FluidSpring, seconds: number) {
  const decay = Math.exp(-COAST_DECAY * seconds)
  spring.value += spring.velocity * (1 - decay) / COAST_DECAY
  spring.velocity *= decay
}
function advance(spring: FluidSpring, seconds: number, coast: number) {
  const free = Math.min(seconds, coast)
  if (free > 0) drift(spring, free)
  if (seconds > free) spring.step(seconds - free)
}

/** One bounded axis for this viewer; image reads remain owned by useGalleryViewer. */
function useGalleryCoverFlow(host: Ref<HTMLElement | null>, options: {
  index: () => number; count: () => number; active: () => boolean; select: (index: number) => void
  present: (position: number) => void
}) {
  let position = options.index()
  const windowCenter = ref(Math.floor(position)), width = ref(800), reduced = ref(prefersReducedMotion()), dragging = ref(false)
  const spring = coverSpring(position)
  const travel = shallowRef<CoverFlowTravel | null>(null)
  let activeMotion: CoverFlowTravel | null = null
  let travelAnimation: Animation | null = null
  const stepWidth = computed(() => Math.max(96, Math.min(220, width.value * .18)))
  let frame = 0, lastFrame = 0, coasting = 0
  let dragFrame = 0, pendingDrag: number | undefined
  let wheelPosition: number | null = null, wheelTimer: ReturnType<typeof setTimeout> | undefined
  let requestedIndex = options.index(), suppressClick = false
  let clickTimer: ReturnType<typeof setTimeout> | undefined
  let stopPreference: (() => void) | undefined
  let drag: { id: number; capture: Element | null; x: number; position: number; last: number; time: number; velocity: number } | null = null
  const clamp = (value: number) => Math.max(0, Math.min(Math.max(0, options.count() - 1), value))
  function present(value: number) {
    position = value
    // Only crossing a record boundary changes the bounded media window. The
    // continuous axis never becomes a Vue rendering dependency.
    const center = Math.floor(clamp(value))
    if (center !== windowCenter.value) windowCenter.value = center
    options.present(value)
  }
  function stopFrame() { cancelAnimationFrame(frame); frame = 0; lastFrame = 0 }
  function cancelDragPaint() { cancelAnimationFrame(dragFrame); dragFrame = 0; pendingDrag = undefined }
  function flushDragPaint() {
    const value = pendingDrag
    if (value === undefined) return false
    cancelDragPaint()
    present(value)
    return true
  }
  function travelTime(motion: CoverFlowTravel) {
    if (activeMotion !== motion) return null
    const time = travelAnimation?.currentTime
    return typeof time === 'number' ? Math.max(0, Math.min(time, motion.duration)) : 0
  }
  function travelSpring(current: CoverFlowTravel, elapsed: number) {
    const live = coverSpring(current.from)
    live.velocity = current.velocity; live.to(current.to); advance(live, elapsed, current.coast)
    return live
  }
  function liveAt() {
    const current = travel.value
    if (!current) return position
    const time = travelTime(current)
    return time === null ? current.from : travelSpring(current, time / 1000).value
  }
  function captureTravel() {
    const current = travel.value
    if (!current) return
    const elapsed = (travelTime(current) ?? 0) / 1000
    const live = travelSpring(current, elapsed)
    spring.value = live.value; spring.velocity = live.velocity
    // Paint the captured value before cancelling native effects so a reversal
    // cannot expose their underlying destination frame.
    present(live.value)
    clearTravel(); coasting = Math.max(0, current.coast - elapsed)
  }
  function tick(time: number) {
    frame = 0
    const elapsed = lastFrame ? (time - lastFrame) / 1000 : 1 / 60
    lastFrame = time
    advance(spring, elapsed, coasting); coasting = Math.max(0, coasting - elapsed)
    present(spring.value)
    if (!spring.settled && options.active()) frame = requestAnimationFrame(tick)
    else lastFrame = 0
  }
  function moveTo(value: number, compose = true, coast = 0) {
    if (travel.value?.to===clamp(value)) return
    captureTravel()
    spring.to(clamp(value))
    coasting = coast
    if (reduced.value || document.hidden) { stopFrame(); spring.snap(); present(spring.value) }
    else if (compose && typeof host.value?.animate==='function' && Math.abs(spring.target-spring.value)<=3) {
      stopFrame()
      const curve=coverSpring(spring.value);curve.velocity=spring.velocity;curve.to(spring.target)
      const samples=[curve.value]
      for(let index=0;index<90&&(!curve.settled||index/60<coast);index++) {
        advance(curve, 1/60, Math.max(0, coast-index/60)); samples.push(curve.value)
      }
      if(samples.length===1){spring.snap();present(spring.value);return}
      samples[samples.length-1]=spring.target
      // A fast reversal during a long jump can retain substantial velocity.
      // Keep that live spring without mounting its whole overshoot as media.
      if (Math.ceil(Math.max(...samples)) - Math.floor(Math.min(...samples)) > 4) {
        frame = requestAnimationFrame(tick)
        return
      }
      travel.value = { from:spring.value, to:spring.target, velocity:spring.velocity, coast, duration:(samples.length-1)/60*1000, samples }
    }
    // Long jumps cross the virtualized cover window and keep its live path.
    else if (!frame) frame = requestAnimationFrame(tick)
  }
  function startTravel(motion: CoverFlowTravel, animation: Animation) {
    activeMotion = motion; travelAnimation = animation
  }
  function clearTravel() {
    activeMotion = null; travelAnimation = null; travel.value = null
  }
  function finishTravel(motion: CoverFlowTravel) {
    if (travel.value !== motion) return
    spring.snap(motion.to); present(spring.value)
    clearTravel(); coasting = 0
  }
  function resumeTravel(motion: CoverFlowTravel) {
    if (travel.value !== motion) return
    captureTravel()
    if (!frame && options.active() && !document.hidden) frame = requestAnimationFrame(tick)
  }
  function clearWheel() { clearTimeout(wheelTimer); wheelPosition = null }
  function releasePointer() {
    flushDragPaint()
    const previous = drag, id = previous?.id
    drag = null; dragging.value = false
    if (id !== undefined) {
      const capture = host.value?.hasPointerCapture(id) ? host.value : previous?.capture
      if (capture?.hasPointerCapture(id)) capture.releasePointerCapture(id)
    }
  }
  function stop() {
    cancelDragPaint()
    captureTravel()
    stopFrame(); clearWheel(); releasePointer(); coasting = 0
    clearTimeout(clickTimer); suppressClick = false
  }
  function reset() {
    stop(); requestedIndex = options.index()
    spring.snap(options.index()); present(spring.value)
  }
  function commit(index: number) {
    requestedIndex = clamp(Math.round(index))
    if (requestedIndex !== options.index()) options.select(requestedIndex)
  }
  function select(index: number) {
    if (!options.active()) return
    clearWheel(); releasePointer(); moveTo(index); commit(index)
  }
  function blocked(target: EventTarget | null) {
    return target instanceof Element && !!target.closest('.zoom-toolbar, .zoom-recovery, .gallery-orbit-caption, .zoomable-image-viewer.is-zoomed')
  }
  function pointerDown(event: PointerEvent) {
    if (!options.active() || options.count() < 2 || !event.isPrimary || drag || event.button !== 0 || blocked(event.target)) return
    clearWheel()
    captureTravel()
    stopFrame(); coasting = 0
    // Capture the pressed image/button first: fast input may leave the stage
    // before the first move. Its original click still belongs to that control.
    const capture = event.target instanceof Element ? event.target : host.value
    drag = { id: event.pointerId, capture, x: event.clientX, position, last: position, time: event.timeStamp, velocity: 0 }
    capture?.setPointerCapture(event.pointerId)
  }
  function pointerMove(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return
    const distance = drag.x - event.clientX
    if (!dragging.value && Math.abs(distance) < 6) return
    if (!dragging.value) {
      dragging.value = true; stopFrame()
      host.value?.setPointerCapture(event.pointerId)
      host.value?.focus({ preventScroll: true })
    }
    event.preventDefault()
    const raw = drag.position + distance / stepWidth.value, bounded = clamp(raw), extra = raw - bounded
    const value = bounded + extra * .18 / (1 + Math.abs(extra))
    const elapsed = event.timeStamp - drag.time
    if (elapsed > 0) {
      const sample = Math.max(-12, Math.min(12, (value - drag.last) / elapsed * 1000))
      drag.velocity += (sample - drag.velocity) * (1 - Math.exp(-elapsed / 45))
    }
    drag.last = value; drag.time = event.timeStamp
    // Keep release velocity at pointer rate; present only the latest point per frame.
    spring.snap(value); pendingDrag = value
    if (!dragFrame) dragFrame = requestAnimationFrame(flushDragPaint)
  }
  function pointerEnd(event: PointerEvent, cancelled = false) {
    if (!drag || drag.id !== event.pointerId) return
    const wasDragging = dragging.value
    const velocity = event.timeStamp - drag.time > 80 ? 0 : drag.velocity
    releasePointer()
    if (!wasDragging) { moveTo(options.index()); return }
    if (cancelled) { spring.velocity = 0; moveTo(options.index()); return }
    // Free travel decelerates first, then the cover docks with the same velocity.
    // At either end, skip free travel and let the bounded spring rebound directly.
    const target = clamp(Math.round(position + Math.max(-2, Math.min(2, velocity / COAST_DECAY))))
    let coast = reduced.value || position !== clamp(position) || Math.abs(velocity) < .3 ? 0 : COAST_SECONDS
    const distance = velocity > 0 ? options.count() - 1 - position : position
    if (coast && distance < Math.abs(velocity) / COAST_DECAY) {
      coast = Math.min(coast, -Math.log(1 - distance * COAST_DECAY / Math.abs(velocity)) / COAST_DECAY)
    }
    spring.velocity = velocity; moveTo(target, true, coast); commit(target)
    suppressClick = true
    clickTimer = setTimeout(() => { suppressClick = false }, 0)
  }
  function wheel(event: WheelEvent) {
    if (event.defaultPrevented || !options.active() || options.count() < 2 || dragging.value || event.ctrlKey || event.metaKey) return
    if (event.target instanceof Element && event.target.closest('.zoom-toolbar, .zoom-recovery, .gallery-orbit-caption')) return
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
    if (!delta) return
    event.preventDefault(); event.stopPropagation()
    const pixels = delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? width.value : 1)
    wheelPosition = clamp((wheelPosition ?? spring.target) + Math.max(-1, Math.min(1, pixels / stepWidth.value)))
    moveTo(wheelPosition,false); commit(wheelPosition)
    clearTimeout(wheelTimer)
    wheelTimer = setTimeout(() => { wheelPosition = null; moveTo(options.index()) }, 120)
  }
  useEventListener(host, 'pointerdown', pointerDown)
  useEventListener(host, 'pointermove', pointerMove)
  useEventListener(host, 'pointerup', event => pointerEnd(event))
  useEventListener(host, 'pointercancel', event => pointerEnd(event, true))
  // Promoting a real drag from its pressed image to the stage releases the
  // image's capture too; only losing the stage capture cancels that gesture.
  useEventListener(host, 'lostpointercapture', event => { if (event.target === host.value || !dragging.value) pointerEnd(event, true) })
  useEventListener(host, 'click', event => { if (suppressClick) { event.preventDefault(); event.stopPropagation(); suppressClick = false } }, { capture: true })
  // The current picture consumes wheel zoom first; its letterboxing and the
  // surrounding covers keep the gallery's existing navigation gesture.
  useEventListener(host, 'wheel', wheel, { passive: false })
  useEventListener(window, 'blur', () => { if (drag) { releasePointer(); moveTo(options.index()) } })
  useResizeObserver(host, entries => {
    width.value = entries[0]?.contentRect.width || width.value
    const painted = flushDragPaint()
    if(travel.value){const target=travel.value.to;captureTravel();moveTo(target)}
    else if (!painted) options.present(position)
  })
  watch(options.index, index => {
    if (!options.active()) return
    if (index !== requestedIndex) { clearWheel(); releasePointer(); moveTo(index); requestedIndex = index }
    else if (wheelPosition === null && !dragging.value) moveTo(index)
  })
  watch(options.active, reset)
  watch(options.count, (count, previous) => { if (count < previous) reset() })
  function preference() { reduced.value = prefersReducedMotion(); if (reduced.value || document.hidden) reset() }
  function activate() { reduced.value = prefersReducedMotion(); stopPreference ??= listenMotionChanges(preference); reset() }
  function deactivate() { stop(); stopPreference?.(); stopPreference = undefined }
  onMounted(activate); onActivated(activate); onDeactivated(deactivate); onBeforeUnmount(deactivate)
  return { getPosition: () => position, liveAt, travelTime, windowCenter, width, reduced, dragging, travel, select, reset, startTravel, finishTravel, resumeTravel }
}
</script>

<script setup lang="ts" generic="T extends Pick<ArtworkRecord, 'id' | 'width' | 'height' | 'image_width' | 'image_height' | 'actual'>">
import { galleryViewerText as t } from '@/i18n/galleryViewer'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ZoomableImageViewer from '@/components/visual/ZoomableImageViewer.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'
import type { ArtworkRecord } from '@/types/artwork'

const props = defineProps<{
  total?: number; items: T[]; index: number; active: boolean; currentSrc: string; previewSrc: string
  cardUrls: ReadonlyMap<string, string>; thumbUrls: ReadonlyMap<string, string>; neighborUrls: Record<string, string>
  thumbnailFor?: (item: T) => string; requestCovers?: (ids: string[]) => void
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
const { getPosition, liveAt, travelTime, windowCenter, width, reduced, dragging, travel, select, reset, startTravel, finishTravel, resumeTravel } = useGalleryCoverFlow(host, {
  index: () => props.index, count: () => props.items.length, active: () => props.active, select: index => emit('select', index),
  present: paint,
})
// Keep the established desktop depth proportions as the stage grows: fixed
// perspective would magnify a rotated cover's near edge on a 4K viewport.
const depthScale = computed(() => Math.max(1, width.value / 1100))
const currentTitle = computed(() => props.items[props.index] ? props.title(props.items[props.index]) : '')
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
// An on-demand history can follow the actual drag / animation window. Its
// center already owns the original; the single-image view needs no neighbors.
if (props.requestCovers) {
  watch([cards, () => props.index, () => props.active], ([covers, center, active]) => {
    props.requestCovers?.(active ? covers.filter(card => card.index !== center).map(card => String(card.item.id)) : [])
  }, { immediate: true })
  onBeforeUnmount(() => props.requestCovers?.([]))
}
function preview(item: T) { return props.cardUrls.get(String(item.id)) || props.neighborUrls[item.id] || props.thumbUrls.get(String(item.id)) || props.thumbnailFor?.(item) || '' }
function imageRatio(item: T) {
  const width = Number(item.width || item.image_width || item.actual?.width), height = Number(item.height || item.image_height || item.actual?.height)
  return imageRatios.get(String(item.id)) || (width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : .75)
}
function measurePreview(item: T, event: Event) {
  const image = event.target as HTMLImageElement
  const id = String(item.id)
  if (!imageRatios.has(id) && image.complete && image.naturalWidth && image.naturalHeight) imageRatios.set(id, image.naturalWidth / image.naturalHeight)
}
function onCurrentLoad(item: T) {
  if (item.id !== props.items[props.index]?.id) return
  const image = host.value?.querySelector<HTMLImageElement>('.gallery-orbit-card.is-current .zoomable-img')
  if (image?.naturalWidth && image.naturalHeight) imageRatios.set(String(item.id), image.naturalWidth / image.naturalHeight)
  currentReady.value = true
  emit('load')
}
function cardStyle(index: number, at: number) {
  if (reduced.value) return { transform: 'none', shade: 0, visibility: 'visible' }
  const distance = index - at, depth = Math.abs(distance)
  return {
    transform: `translateX(${Math.sign(distance) * (Math.min(depth, 1) * width.value * .34 + Math.max(0, depth - 1) * width.value * .12)}px) translateZ(${-Math.min(depth, 3) * 150 * depthScale.value}px) rotateY(${-Math.max(-1, Math.min(1, distance)) * 58}deg) scale(${Math.max(.78, 1 - depth * .045)})`,
    shade: Math.min(.45, depth * .18), visibility: depth > 3 ? 'hidden' : 'visible',
  }
}
function paintCard({ card, index, shade }: typeof cardNodes[number], at: number) {
  const style = cardStyle(index, at)
  card.style.transform = style.transform
  card.style.opacity = style.visibility === 'hidden' ? '0' : '1'
  card.style.visibility = style.visibility
  if (shade) shade.style.opacity = String(style.shade)
}
function paint(at: number) {
  if (!host.value?.isConnected) return
  for (const node of cardNodes) paintCard(node, at)
}
let animations: Animation[] = []
const cardAnimations = new Map<HTMLElement, Animation>()
const shadeAnimations = new Set<HTMLElement>()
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
function cancelTravel() {
  animations.forEach(animation => animation.cancel())
  animations = []; cardAnimations.clear(); shadeAnimations.clear()
}
function animateCard({ card, index, shade }: typeof cardNodes[number], motion: CoverFlowTravel, time?: number) {
  const styles = motion.samples.map(at => cardStyle(index, at))
  const timing: KeyframeAnimationOptions = { duration: motion.duration, fill: 'both', easing: 'linear' }
  function attach(element: HTMLElement, frames: Keyframe[]) {
    const animation = element.animate(frames, timing)
    animations.push(animation)
    void animation.finished.catch(() => {})
    if (time !== undefined) animation.currentTime = time
    return animation
  }
  if (!cardAnimations.has(card)) {
    // Discrete visibility keeps fully transparent edge covers out of hit testing.
    const animation = attach(card, styles.map(({ transform, visibility }) => ({ transform, opacity: visibility === 'hidden' ? 0 : 1, visibility })))
    animation.id = 'gallery-cover-flow'
    cardAnimations.set(card, animation)
  }
  if (shade && !shadeAnimations.has(shade)) {
    attach(shade, styles.map(style => ({ opacity: style.shade })))
    shadeAnimations.add(shade)
  }
}
watch(travel, async motion => {
  if (!motion) {
    cancelTravel()
    return
  }
  await nextTick()
  if (travel.value !== motion || !host.value) return
  cancelTravel()
  refreshCards()
  try {
    paint(motion.from)
    for (const node of cardNodes) animateCard(node, motion)
    const target = cardNodes.find(node => node.index === props.index) ?? cardNodes[0]
    const sentinel = target && cardAnimations.get(target.card)
    if (!sentinel) { finishTravel(motion); return }
    startTravel(motion, sentinel)
    paint(motion.to)
    void sentinel.finished.then(() => finishTravel(motion), () => resumeTravel(motion))
  } catch {
    // The same private spring continues if an optional native timeline fails.
    resumeTravel(motion)
  }
}, { flush:'sync' })
onUpdated(() => {
  refreshCards()
  const motion = travel.value
  if (!motion) { paint(getPosition()); return }
  const time = travelTime(motion)
  if (time === null) { paint(motion.from); return }
  for (const node of cardNodes) {
    if (!cardAnimations.has(node.card)) paintCard(node, liveAt())
    else if (!node.shade || shadeAnimations.has(node.shade)) continue
    try { animateCard(node, motion, time) }
    catch { resumeTravel(motion); break }
  }
})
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
:is(.art-viewer,.showcase-viewer) .gallery-orbit:not(.is-reduced) .gallery-orbit-card.is-current > .gallery-orbit-neighbor { transition:opacity var(--motion-hover) var(--ease-out); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-neighbor.is-covered { opacity:0; pointer-events:none; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-picture { position:relative; display:block; width:min(100%,calc((100cqh - 56px) * var(--orbit-image-ratio))); aspect-ratio:var(--orbit-image-ratio); max-height:100%; min-width:0; overflow:hidden; border:1px solid var(--art-frame-line); border-radius:var(--r-md); box-shadow:var(--art-frame-shadow); background:var(--art-stage); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-card.is-current .gallery-orbit-picture { border-color:transparent; box-shadow:none; background:transparent; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-shade { position:absolute; inset:0; border-radius:inherit; pointer-events:none; background:var(--art-stage); opacity:0; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-preview { display:block; width:100%; height:100%; min-width:0; min-height:0; object-fit:contain; pointer-events:auto; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-card.is-current { z-index:var(--z-raised); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit :is(.gallery-orbit-neighbor,.zoomable-image-viewer:not(.is-zoomed)) { cursor:var(--cursor-grab, grab); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit.is-dragging :is(.gallery-orbit-surface,.gallery-orbit-neighbor,.zoomable-image-viewer) { cursor:var(--cursor-grabbing, grabbing); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-caption { display:grid; justify-items:center; gap:var(--s-1); min-width:0; padding-inline:var(--s-2); color:var(--text-secondary); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-title { width:min(100%,560px); margin:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:center; color:var(--text-primary); font:600 var(--fs-body)/var(--lh-tight) var(--font-serif); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-navigation { display:flex; align-items:center; gap:var(--s-3); width:min(100%,480px); box-sizing:border-box; padding:var(--s-1) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-navigation span { flex:0 0 auto; font:500 var(--fs-mono-xs)/var(--lh-label) var(--font-mono); font-variant-numeric:tabular-nums; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-navigation .gallery-orbit-slider { flex:1; min-width:0; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hints { display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:var(--s-3); color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint { display:inline-flex; align-items:center; gap:var(--s-1); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint .archive-icon { width:13px; height:13px; color:var(--text-muted); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint .hint-arrow { transform:rotate(-90deg); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint.is-active { color:var(--text-primary); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit-hint.is-active .archive-icon { color:var(--accent); }
:is(.art-viewer,.showcase-viewer) .gallery-orbit.is-reduced .gallery-orbit-surface { perspective:none; }
:is(.art-viewer,.showcase-viewer) .gallery-orbit.is-reduced .gallery-orbit-card > .zoomable-image-viewer { width:100%; }
</style>
