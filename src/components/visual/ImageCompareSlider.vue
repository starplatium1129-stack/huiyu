<template>
  <div class="image-compare-slider" role="group" :aria-label="tUiControls('compareGroupAria', { before: resolvedBeforeLabel, after: resolvedAfterLabel })">
  <div
    ref="containerRef"
    class="compare-surface tw:[container-type:inline-size] tw:relative tw:block tw:w-full tw:h-full tw:overflow-hidden tw:select-none tw:cursor-ew-resize tw:touch-none tw:rounded-md tw:[outline:0]"
    :class="{ 'is-dragging': isDragging }"
    role="slider"
    :aria-valuenow="Math.round(splitPos)"
    :aria-valuetext="tUiControls('compareValueText', { value: Math.round(splitPos), before: resolvedBeforeLabel, after: resolvedAfterLabel })"
    aria-valuemin="0"
    aria-valuemax="100"
    :aria-label="tUiControls('compareSliderAria')"
    aria-orientation="horizontal"
    tabindex="0"
    @keydown="onKeydown"
    @pointerdown="startDrag"
    @pointermove="onDrag"
    @pointerup="stopDrag"
    @pointercancel="stopDrag"
    @lostpointercapture="stopDrag"
  >
    <!-- 底层 (After: 高清/修复后) -->
    <img v-if="after.src.value && !after.failed.value" v-bind="after.image.value" class="compare-img after-img tw:absolute tw:inset-0 tw:w-full tw:h-full tw:object-contain tw:pointer-events-none" :alt="resolvedAfterLabel" decoding="async" draggable="false" />
    <span class="compare-badge badge-after" data-fluid-glass="clear" data-liquid-only v-glass-optics>{{ resolvedAfterLabel }}</span>

    <!-- 顶层 (Before: 原图，根据 splitRatio 裁剪) -->
    <div ref="clippedLayer" class="compare-overlay tw:absolute tw:inset-0 tw:w-full tw:h-full tw:pointer-events-none">
      <div ref="clippedContent" class="compare-content tw:absolute tw:inset-0">
      <img v-if="before.src.value && !before.failed.value" v-bind="before.image.value" class="compare-img before-img tw:absolute tw:inset-0 tw:w-full tw:h-full tw:object-contain tw:pointer-events-none" :alt="resolvedBeforeLabel" decoding="async" draggable="false" />
      <span class="compare-badge badge-before" data-fluid-glass="clear" data-liquid-only v-glass-optics>{{ resolvedBeforeLabel }}</span>
      </div>
    </div>

    <!-- 分割线与拖拽手柄 -->
    <div ref="divider" class="compare-divider tw:absolute tw:top-0 tw:bottom-0 tw:left-0 tw:w-[2px] tw:[background:color-mix(in_srgb,_var(--accent)_80%,_var(--text-primary))] tw:shadow-(--shadow-md) tw:pointer-events-none tw:[z-index:var(--z-overlay)]">
      <div class="compare-handle tw:absolute tw:top-1/2 tw:left-1/2 tw:flex tw:items-center tw:justify-center tw:gap-[2px] tw:w-[28px] tw:h-[28px] tw:rounded-full tw:bg-elevated tw:[border:1px_solid_var(--accent)] tw:text-accent tw:shadow-(--shadow-md) tw:text-body-sm tw:font-bold" data-fluid-glass="clear" :data-glass-droplet="isDragging ? '' : undefined" data-liquid-only v-glass-optics aria-hidden="true">
        <ArchiveIcon name="compare" />
      </div>
    </div>
  </div>
  <!-- Recovery controls are outside the slider's presentational descendants. -->
  <div v-if="feedback.length" class="compare-feedback" role="status">
    <p v-for="item in feedback" :key="item.side">
      <span>{{ item.message }}</span>
      <button v-if="item.failed" type="button" @click="retry(item.side)">{{ tUiControls('compareRetry', { label: item.label }) }}</button>
    </p>
  </div>
  </div>
</template>

<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { computed, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useRuntimeImage } from '@/composables/useRuntimeImage'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import { tUiControls } from '@/i18n/uiControls'

function clampPosition(value: number) {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 50
}

/** Both comparison views translate a clipped image and its content in opposite
 * directions. Images retain their fit; dragging never changes layout or clip-path. */
function useImageComparison(initialPosition: number, side: 'left' | 'right', describe: (value: number) => string) {
  const position = ref(clampPosition(initialPosition))
  const container = ref<HTMLElement | null>(null)
  const clippedLayer = ref<HTMLElement | null>(null)
  const clippedContent = ref<HTMLElement | null>(null)
  const divider = ref<HTMLElement | null>(null)
  const isDragging = ref(false)
  let pointer: { id: number; left: number; width: number } | null = null
  let displayed = position.value
  let pending = displayed
  let frame = 0

  function paint(value: number) {
    displayed = value
    const offset = side === 'left' ? value - 100 : value
    if (clippedLayer.value) clippedLayer.value.style.transform = `translateX(${offset}%)`
    if (clippedContent.value) clippedContent.value.style.transform = `translateX(${-offset}%)`
    if (divider.value) divider.value.style.transform = `translateX(calc(${value}cqw - 50%))`
    container.value?.setAttribute('aria-valuenow', String(Math.round(value)))
    container.value?.setAttribute('aria-valuetext', describe(Math.round(value)))
  }
  function flush() {
    cancelAnimationFrame(frame); frame = 0
    paint(pending)
  }
  function updateFromPointer(event: PointerEvent) {
    if (!pointer || pointer.width <= 0) return
    pending = clampPosition((event.clientX - pointer.left) / pointer.width * 100)
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(pending) })
  }
  function startDrag(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || pointer || !container.value) return
    const rect = container.value.getBoundingClientRect()
    if (rect.width <= 0) return
    event.preventDefault()
    container.value.focus({ preventScroll: true })
    pointer = { id: event.pointerId, left: rect.left, width: rect.width }
    isDragging.value = true
    container.value.setPointerCapture(event.pointerId)
    updateFromPointer(event)
  }
  function onDrag(event: PointerEvent) {
    if (pointer?.id === event.pointerId) updateFromPointer(event)
  }
  function stopDrag(event?: PointerEvent) {
    if (!pointer || (event && pointer.id !== event.pointerId)) return
    if (event?.type === 'pointerup') updateFromPointer(event)
    const id = pointer.id
    pointer = null
    flush()
    // Only the settled semantic value enters Vue. Continuous presentation and
    // accessible slider values are written to the owning nodes once per frame.
    position.value = displayed
    isDragging.value = false
    if (container.value?.hasPointerCapture(id)) container.value.releasePointerCapture(id)
  }
  function onKeydown(event: KeyboardEvent) {
    let next: number
    if (event.key === 'ArrowLeft') next = displayed - 1
    else if (event.key === 'ArrowRight') next = displayed + 1
    else if (event.key === 'PageDown') next = displayed - 10
    else if (event.key === 'PageUp') next = displayed + 10
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = 100
    else return
    event.preventDefault()
    stopDrag()
    pending = clampPosition(next)
    flush()
    position.value = displayed
  }
  function release() { stopDrag(); cancelAnimationFrame(frame); frame = 0 }
  useEventListener(window, 'blur', release)
  useEventListener(window, 'resize', release)
  useEventListener(window, 'scroll', release, { passive: true, capture: true })
  useEventListener(document, 'visibilitychange', release)
  onMounted(() => paint(displayed))
  onDeactivated(release)
  onBeforeUnmount(release)
  return { position, container, clippedLayer, clippedContent, divider, isDragging, startDrag, onDrag, stopDrag, onKeydown }
}

const props = withDefaults(defineProps<{
  beforeSrc: string
  afterSrc: string
  beforeLabel?: string
  afterLabel?: string
  initialRatio?: number
}>(), {
  initialRatio: 0.5,
})

const resolvedBeforeLabel = computed(() => props.beforeLabel ?? tUiControls('compareBeforeDefault'))
const resolvedAfterLabel = computed(() => props.afterLabel ?? tUiControls('compareAfterDefault'))

const { position: splitPos, container: containerRef, clippedLayer, clippedContent, divider, isDragging, startDrag, onDrag, stopDrag, onKeydown } = useImageComparison(
  props.initialRatio * 100, 'left', value => tUiControls('compareValueText', { value, before: resolvedBeforeLabel.value, after: resolvedAfterLabel.value }),
)
const before = useRuntimeImage(() => props.beforeSrc), after = useRuntimeImage(() => props.afterSrc)
const feedback = computed(() => ([
  { side: 'before' as const, label: resolvedBeforeLabel.value, image: before },
  { side: 'after' as const, label: resolvedAfterLabel.value, image: after },
]).flatMap(({ side, label, image }) => image.loaded.value ? [] : [{
  side, label, failed: image.failed.value,
  message: image.failed.value ? tUiControls('compareLoadFailed', { label }) : image.src.value ? tUiControls('compareLoading', { label }) : tUiControls('compareNoImage', { label }),
}]))
function retry(side: 'before' | 'after') {
  containerRef.value?.focus({ preventScroll: true })
  ;(side === 'before' ? before : after).retry()
}
</script>

<style scoped>
.image-compare-slider { position:relative; width:100%; height:100%; min-width:0; min-height:0; border-radius:var(--r-md); background:var(--art-stage); }
.compare-surface:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}
.image-compare-slider:hover .compare-handle {
  outline: none;
  box-shadow: var(--focus-shadow);
}
.compare-surface.is-dragging .compare-handle {
  transform: translate(-50%, -50%) scale(1.15);
  background: var(--accent);
  color: var(--text-inverse);
}

.compare-overlay {
  overflow: hidden;
  transform: translateX(-50%);
}
.compare-content { transform: translateX(50%); background:var(--art-stage); }

.compare-badge { position:absolute; bottom:var(--s-3); z-index:var(--z-raised); max-width:calc(100% - 2 * var(--s-3)); padding:var(--s-1) var(--s-2); border:1px solid var(--on-art-line); border-radius:var(--r-sm); background:var(--art-scrim); color:var(--on-art-primary); font:600 var(--fs-label-xs)/var(--lh-label) var(--font-sans); overflow-wrap:anywhere; pointer-events:none; }
.badge-before { left:var(--s-3); }
.badge-after { right:var(--s-3); }
.compare-feedback { position:absolute; inset:var(--s-3) var(--s-3) auto; z-index:var(--z-overlay); display:grid; gap:var(--s-2); max-height:calc(100% - 2 * var(--s-3)); overflow:auto; padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); color:var(--text-primary); font:400 var(--fs-label-sm)/var(--lh-body) var(--font-sans); }
.compare-feedback p { display:flex; align-items:center; justify-content:center; flex-wrap:wrap; gap:var(--s-2); margin:0; }
.compare-feedback button { min-height:var(--control-height-sm); padding:var(--s-1) var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-sm); background:var(--bg-elevated); color:var(--text-primary); font:inherit; cursor:pointer; }
.compare-feedback button:focus-visible { outline:none; box-shadow:var(--focus-shadow); }

.compare-divider {
  transform: translateX(calc(50cqw - 50%));
}

.compare-handle {
  transform: translate(-50%, -50%);
}
@media (forced-colors: active) {
  .compare-surface:focus-visible, .image-compare-slider:hover .compare-handle, .compare-feedback button:focus-visible { outline: 2px solid Highlight; outline-offset: -2px; }
  .compare-badge,.compare-feedback { background:Canvas; color:CanvasText; border-color:CanvasText; }
}
</style>
