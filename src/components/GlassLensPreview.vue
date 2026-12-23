<template>
  <figure class="glass-preview">
    <component :is="liquid ? 'button' : 'div'" ref="stage" class="glass-preview-stage"
      :class="{ 'is-webgl': liquid && webglReady }"
      :type="liquid ? 'button' : undefined" :aria-label="liquid ? appearanceText('moveGlassLens') : undefined"
      :aria-describedby="liquid ? helpId : undefined" @pointerdown="start" @pointermove="move"
      @pointerup="finish" @pointercancel="cancel" @lostpointercapture="cancel" @keydown="key" @click="activate">
      <canvas v-if="liquid" ref="canvasRef" class="glass-preview-canvas" aria-hidden="true" />
      <span v-if="!liquid || !webglReady" ref="holder" class="glass-preview-holder" aria-hidden="true">
        <StudioGlass v-if="liquid" as="span" variant="clear" data-glass-lens class="glass-preview-lens" />
        <span v-else class="glass-preview-painted" />
      </span>
    </component>
    <figcaption v-if="liquid" :id="helpId">{{ appearanceText('glassLensHint') }}</figcaption>
  </figure>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import StudioGlass from '@/components/ui/StudioGlass.vue'
import { listenGlassChanges } from '@/utils/fluidGlass'
import { prefersReducedMotion } from '@/utils/motionPreference'
import { createLiquidLensSurface, type LiquidLensController } from '@/utils/liquidGlassShader'
import { appearanceText } from '@/i18n/appearance'
import cafeBackdropUrl from '@/assets/illustrations/natsume-rainy-cafe-header-1024.webp'

const props = defineProps<{ liquid: boolean }>()
const helpId = useId()
const stage = ref<HTMLElement | null>(null)
const holder = ref<HTMLElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const webglReady = ref(false)

const initialX = 0.28
let x = initialX, y = 0.5
let travelX = 0, travelY = 0, diameter = 0
let frame = 0, pendingX = initialX, pendingY = 0.5
type Drag = { id: number; offsetX: number; offsetY: number; startX: number; startY: number; rect: DOMRect }
let drag: Drag | undefined
let lens: LiquidLensController | null = null
let backdropImg: HTMLImageElement | null = null
let stopAppearance: (() => void) | undefined

function isReduced() {
  return prefersReducedMotion() || document.documentElement.dataset.reducedMotion === 'true'
}

function syncAppearance() {
  if (!lens) return
  const root = document.documentElement
  const rawTint = Number.parseFloat(getComputedStyle(root).getPropertyValue('--glass-tint'))
  const tint = Number.isFinite(rawTint) ? rawTint : 0.35
  lens.setAppearance(tint, root.dataset.theme !== 'light')
}

function mountLens() {
  if (!props.liquid || lens) return
  const canvas = canvasRef.value
  if (!canvas) return
  const created = createLiquidLensSurface(canvas)
  if (!created) { webglReady.value = false; return }
  lens = created
  webglReady.value = true
  syncAppearance()
  lens.setTarget(x, y, true)
  if (!backdropImg) {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => { lens?.setImage(img) }
    img.src = cafeBackdropUrl
    backdropImg = img
  } else if (backdropImg.complete && backdropImg.naturalWidth > 0) {
    lens.setImage(backdropImg)
  }
}

function unmountLens() {
  lens?.dispose()
  lens = null
  webglReady.value = false
}

function place(nextX: number, nextY: number, instant = false) {
  x = Math.max(0, Math.min(1, nextX))
  y = Math.max(0, Math.min(1, nextY))
  if (lens) {
    lens.setTarget(x, y, instant || isReduced())
    return
  }
  if (holder.value) holder.value.style.transform = `translate3d(${x * travelX}px,${y * travelY}px,0)`
}

function measure() {
  if (!stage.value) return
  if (lens) {
    lens.resize()
    const w = stage.value.clientWidth, h = stage.value.clientHeight
    const r = Math.min(w * 0.22, h * 0.42, 74)
    diameter = r * 2
    travelX = Math.max(0, w - (r + 8) * 2)
    travelY = Math.max(0, h - (r + 6) * 2)
    return
  }
  if (!holder.value) return
  diameter = holder.value.offsetWidth
  travelX = Math.max(0, stage.value.clientWidth - diameter)
  travelY = Math.max(0, stage.value.clientHeight - diameter)
  place(x, y, true)
}

useResizeObserver(stage, measure)

onMounted(() => {
  stopAppearance = listenGlassChanges(syncAppearance)
  if (props.liquid) {
    mountLens()
    measure()
  }
})

watch(() => props.liquid, async value => {
  finish()
  unmountLens()
  x = initialX; y = 0.5
  await nextTick()
  if (value) mountLens()
  measure()
  place(initialX, 0.5, true)
})

onBeforeUnmount(() => {
  cancelAnimationFrame(frame); frame = 0
  finish()
  stopAppearance?.()
  unmountLens()
})

function pointerNormalized(event: PointerEvent, state: Drag) {
  const padX = lens ? (state.rect.width - travelX) / 2 : diameter / 2
  const padY = lens ? (state.rect.height - travelY) / 2 : diameter / 2
  const dx = event.clientX - state.rect.x - state.offsetX - padX
  const dy = event.clientY - state.rect.y - state.offsetY - padY
  return [travelX ? dx / travelX : 0.5, travelY ? dy / travelY : 0.5] as const
}

function start(event: PointerEvent) {
  const area = stage.value
  if (!props.liquid || !area || !event.isPrimary || event.button !== 0 || drag) return
  measure()
  const rect = area.getBoundingClientRect()
  const padX = lens ? (rect.width - travelX) / 2 : diameter / 2
  const padY = lens ? (rect.height - travelY) / 2 : diameter / 2
  const dx = event.clientX - rect.x - (padX + x * travelX)
  const dy = event.clientY - rect.y - (padY + y * travelY)
  const grabbed = Math.hypot(dx, dy) <= diameter / 2
  drag = { id: event.pointerId, rect, startX: x, startY: y, offsetX: grabbed ? dx : 0, offsetY: grabbed ? dy : 0 }
  area.setPointerCapture(event.pointerId)
  lens?.setGrabbed(true)
  cancelAnimationFrame(frame); frame = 0
  const [nx, ny] = pointerNormalized(event, drag)
  place(nx, ny)
}

function move(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return
  ;[pendingX, pendingY] = pointerNormalized(event, drag)
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(pendingX, pendingY) })
}

function finish(event?: PointerEvent) {
  if (!drag || (event && event.pointerId !== drag.id)) return
  cancelAnimationFrame(frame); frame = 0
  const { id } = drag
  drag = undefined
  lens?.setGrabbed(false)
  if (stage.value?.hasPointerCapture(id)) stage.value.releasePointerCapture(id)
}

function cancel(event?: PointerEvent) {
  if (!drag || (event && event.pointerId !== drag.id)) return
  cancelAnimationFrame(frame); frame = 0
  place(drag.startX, drag.startY)
  finish(event)
}

function key(event: KeyboardEvent) {
  if (!props.liquid) return
  const step = event.shiftKey ? 28 : 12
  switch (event.key) {
    case 'ArrowLeft': place(x - step / Math.max(1, travelX), y); break
    case 'ArrowRight': place(x + step / Math.max(1, travelX), y); break
    case 'ArrowUp': place(x, y - step / Math.max(1, travelY)); break
    case 'ArrowDown': place(x, y + step / Math.max(1, travelY)); break
    case 'Home': place(initialX, 0.5); break
    case 'Escape': if (drag) cancel(); else return; break
    default: return
  }
  lens?.impulseRipple(2.4)
  event.preventDefault()
  event.stopPropagation()
}

function activate(event: MouseEvent) {
  if (props.liquid && event.detail === 0) {
    place(initialX, 0.5)
    lens?.impulseRipple(2.8)
  }
}
</script>

<style scoped>
.glass-preview { margin:0 0 var(--s-3); }
.glass-preview-stage {
  display:block; position:relative; isolation:isolate; overflow:hidden; inline-size:100%; block-size:clamp(164px,18vw,192px);
  padding:0; border:0; border-radius:var(--r-md);
  background:var(--bg-elevated) url('../assets/illustrations/natsume-rainy-cafe-header-1024.webp') center 39% / cover no-repeat;
}
.glass-preview-canvas {
  display:block; position:absolute; inset:0; inline-size:100%; block-size:100%; pointer-events:none; border-radius:inherit;
}
button.glass-preview-stage { cursor:var(--cursor-grab, pointer); touch-action:none; }
button.glass-preview-stage:active { cursor:var(--cursor-grabbing, pointer); }
button.glass-preview-stage:focus-visible { outline:2px solid var(--focus-color); outline-offset:2px; }
.glass-preview-holder { position:absolute; inset:0 auto auto 0; inline-size:min(150px,44%); aspect-ratio:1; pointer-events:none; }
.glass-preview-lens,.glass-preview-painted { display:block; inline-size:100%; block-size:100%; box-sizing:border-box; border-radius:50%; }
.glass-preview-lens {
  --liquid-clear-fill:color-mix(in oklab,var(--bg-surface) calc(var(--glass-tint,.35) * 16%),transparent);
  --liquid-clear-sheen-a:transparent; --liquid-clear-sheen-b:transparent;
  --liquid-clear-edge:color-mix(in oklab,var(--on-art-primary) 80%,transparent);
  border:1px solid var(--liquid-clear-edge);
}
.glass-preview-painted { border:1px solid var(--glass-edge); background:var(--bg-surface); box-shadow:var(--shadow-glass-sm); }
.glass-preview figcaption { margin-block-start:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label-sm); }
@media (forced-colors:active) { .glass-preview { display:none; } }
</style>
