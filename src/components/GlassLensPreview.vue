<template>
  <figure class="glass-preview">
    <component :is="liquid ? 'button' : 'div'" ref="stage" class="glass-preview-stage"
      :type="liquid ? 'button' : undefined" :aria-label="liquid ? '移动玻璃透镜' : undefined"
      :aria-describedby="liquid ? helpId : undefined" @pointerdown="start" @pointermove="move"
      @pointerup="finish" @pointercancel="cancel" @lostpointercapture="cancel" @keydown="key" @click="activate">
      <span ref="holder" class="glass-preview-holder" aria-hidden="true">
        <StudioGlass v-if="liquid" as="span" variant="clear" data-glass-lens class="glass-preview-lens" />
        <span v-else class="glass-preview-painted" />
      </span>
    </component>
    <figcaption v-if="liquid" :id="helpId">拖动透镜，或用方向键移动，观察窗框的弯折。</figcaption>
  </figure>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, useId, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import StudioGlass from '@/components/ui/StudioGlass.vue'

const props = defineProps<{ liquid: boolean }>()
const helpId = useId()
const stage = ref<HTMLElement | null>(null)
const holder = ref<HTMLElement | null>(null)
const initialX = 0.24
let x = initialX, y = 0.5
let travelX = 0, travelY = 0, diameter = 0
let frame = 0, pendingX = initialX, pendingY = 0.5
type Drag = { id: number; offsetX: number; offsetY: number; startX: number; startY: number; rect: DOMRect }
let drag: Drag | undefined

function place(nextX: number, nextY: number) {
  x = Math.max(0, Math.min(1, nextX))
  y = Math.max(0, Math.min(1, nextY))
  if (holder.value) holder.value.style.transform = `translate3d(${x * travelX}px,${y * travelY}px,0)`
}
function measure() {
  if (!holder.value || !stage.value) return
  diameter = holder.value.offsetWidth
  travelX = Math.max(0, stage.value.clientWidth - diameter)
  travelY = Math.max(0, stage.value.clientHeight - diameter)
  place(x, y)
}
useResizeObserver(stage, measure)
watch(() => props.liquid, () => { finish(); place(initialX, 0.5) })
onBeforeUnmount(() => { cancelAnimationFrame(frame); frame = 0; finish() })

function pointerNormalized(event: PointerEvent, state: Drag) {
  const dx = event.clientX - state.rect.x - state.offsetX - diameter / 2
  const dy = event.clientY - state.rect.y - state.offsetY - diameter / 2
  return [travelX ? dx / travelX : 0.5, travelY ? dy / travelY : 0.5] as const
}
function start(event: PointerEvent) {
  const area = stage.value
  if (!props.liquid || !area || !event.isPrimary || event.button !== 0 || drag) return
  measure()
  const rect = area.getBoundingClientRect()
  const dx = event.clientX - rect.x - x * travelX - diameter / 2
  const dy = event.clientY - rect.y - y * travelY - diameter / 2
  const grabbed = Math.hypot(dx, dy) <= diameter / 2
  drag = { id: event.pointerId, rect, startX: x, startY: y, offsetX: grabbed ? dx : 0, offsetY: grabbed ? dy : 0 }
  area.setPointerCapture(event.pointerId)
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
  const step = event.shiftKey ? 25 : 10
  switch (event.key) {
    case 'ArrowLeft': place(x - step / Math.max(1, travelX), y); break
    case 'ArrowRight': place(x + step / Math.max(1, travelX), y); break
    case 'ArrowUp': place(x, y - step / Math.max(1, travelY)); break
    case 'ArrowDown': place(x, y + step / Math.max(1, travelY)); break
    case 'Home': place(initialX, 0.5); break
    case 'Escape': if (drag) cancel(); else return; break
    default: return
  }
  event.preventDefault()
  event.stopPropagation()
}
function activate(event: MouseEvent) {
  if (props.liquid && event.detail === 0) place(initialX, 0.5)
}
</script>

<style scoped>
.glass-preview { margin:0 0 var(--s-3); }
.glass-preview-stage {
  display:block; position:relative; isolation:isolate; overflow:hidden; inline-size:100%; block-size:clamp(164px,18vw,192px);
  padding:0; border:0; border-radius:var(--r-md);
  background:var(--bg-elevated) url('../assets/illustrations/natsume-rainy-cafe-header-1024.webp') center 39% / cover no-repeat;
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
