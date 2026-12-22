<template>
  <SwitchRoot
    class="toggle-switch"
    data-token-accent
    :class="{ 'toggle-switch-icon-only': !hasSlotContent, 'is-pressing': pressing, 'is-flowing': flowing }"
    :data-character="character || undefined"
    :model-value="modelValue"
    :disabled="disabled"
    :aria-label="label || undefined"
    @pointerdown="startPress"
    @pointerenter="prewarmKnob"
    @click.capture="onClickCapture"
    @update:model-value="onChange"
  >
    <span ref="slider" class="toggle-slider" aria-hidden="true">
      <span ref="fill" class="toggle-fill" />
      <SwitchThumb class="toggle-knob">
        <span
          ref="knobSurface"
          class="toggle-knob-surface"
          :data-fluid-glass="pressing && !disabled ? 'clear' : undefined"
          :data-glass-droplet="pressing && !disabled ? '' : undefined"
          data-liquid-only
          v-glass-optics="pressing && !disabled"
        />
        <ArchiveIcon class="toggle-off" name="minus" />
        <ArchiveIcon class="toggle-on" name="success" />
      </SwitchThumb>
    </span>
    <slot />
  </SwitchRoot>
</template>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, useSlots, watch } from 'vue'
import { SwitchRoot, SwitchThumb } from 'reka-ui'
import ArchiveIcon from './ArchiveIcon.vue'
import { canUseLiquidGlassMotion, glassOptics as vGlassOptics, prewarmGlassSurface } from '@/utils/fluidGlass'
import { createFluidMotion, TOGGLE_SPRING } from '@/utils/fluidSpring'

const slots = useSlots()
const hasSlotContent = computed(() => Boolean(slots.default))

const props = withDefaults(defineProps<{
  modelValue: boolean
  disabled?: boolean
  /** 无文本时的无障碍标签 */
  label?: string
  /** 可选角色语境（nene / natsume） */
  character?: string
}>(), { disabled: false, label: '', character: '' })

const slider = ref<HTMLElement | null>(null)
const fill = ref<HTMLElement | null>(null)
const knobSurface = ref<HTMLElement | null>(null)
const pressing = ref(false)
const flowing = ref(false)
type DragState = {
  id: number; startX: number; baseProgress: number; progress: number; dragged: boolean; rtl: boolean
  lastX: number; lastTime: number; vx: number; rubber: number; liquid: boolean
}
let drag: DragState | undefined
let dragFrame = 0
let motion: ReturnType<typeof createFluidMotion> | undefined
let presentedProgress = Number(props.modelValue)
let suppressClick = false
let suppressTimer: ReturnType<typeof setTimeout> | undefined

function prewarmKnob() {
  if (!props.disabled) prewarmGlassSurface(knobSurface.value)
}

function paintProgress(progress: number) {
  const delta = Math.abs(progress - presentedProgress)
  presentedProgress = progress
  const knob = slider.value?.lastElementChild as HTMLElement | undefined
  const off = knob?.children[1] as SVGElement | undefined
  const on = knob?.children[2] as SVGElement | undefined
  const opacity = Math.max(0, Math.min(1, progress))
  if (knob) knob.style.transform = `translateX(${16 * progress}px)`
  if (fill.value) fill.value.style.opacity = String(opacity)
  if (off) { off.style.opacity = String(1 - opacity); off.style.transform = `scale(${1 - .2 * progress})` }
  if (on) { on.style.opacity = String(opacity); on.style.transform = `scale(${.6 + .4 * progress}) rotate(${-30 * (1 - progress)}deg)` }
  if (flowing.value && !drag?.dragged && knobSurface.value) {
    const stretch = 1 + Math.min(0.32, delta * 3.8)
    knobSurface.value.style.transform = `scale(${stretch.toFixed(4)},${(1 / Math.sqrt(stretch)).toFixed(4)})`
  }
}
function clearFlowing() {
  flowing.value = false
  if (!drag?.dragged) knobSurface.value?.style.removeProperty('transform')
}
function animateProgress(progress: number) {
  flowing.value = canUseLiquidGlassMotion()
  motion ??= createFluidMotion([presentedProgress], ([value]) => paintProgress(value), TOGGLE_SPRING.frequency, TOGGLE_SPRING.damping)
  motion.to([progress], false, clearFlowing)
}
function stopMotion() {
  motion?.dispose()
  motion = undefined
  clearFlowing()
}
function resetProgress() {
  paintProgress(Number(props.modelValue))
}
function onDragMove(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return
  const rawDx = event.clientX - drag.startX
  const dx = drag.rtl ? -rawDx : rawDx
  if (drag.liquid) {
    const dt = Math.max(1, event.timeStamp - drag.lastTime)
    drag.vx = .35 * (event.clientX - drag.lastX) / dt + .65 * drag.vx
    drag.lastX = event.clientX
    drag.lastTime = event.timeStamp
  }
  if (!drag.dragged) {
    if (Math.abs(rawDx) < 6) return
    stopMotion()
    drag.baseProgress = Math.max(0, Math.min(1, presentedProgress))
    drag.dragged = true
  }
  const rawProgress = drag.baseProgress + dx / 16
  drag.progress = Math.max(0, Math.min(1, rawProgress))
  const over = (rawProgress - drag.progress) * (drag.rtl ? -16 : 16)
  drag.rubber = 2.5 * over / (2.5 + Math.abs(over))
  if (!dragFrame) dragFrame = requestAnimationFrame(() => {
    dragFrame = 0
    if (!drag) return
    paintProgress(drag.progress)
    const surface = knobSurface.value
    if (!surface || !drag.liquid) return
    if (!canUseLiquidGlassMotion()) { surface.style.removeProperty('transform'); drag.liquid = false; return }
    const stretch = 1 + Math.min(1, Math.abs(drag.vx) / 1.4) * .14
    surface.style.transform = `translate3d(${drag.rubber}px,0,0) scale(${1.22 * stretch},${1.04 / Math.sqrt(stretch)})`
  })
}
function endPress(event?: PointerEvent) {
  if (event && event.pointerId !== drag?.id) return
  pressing.value = false
  window.removeEventListener('pointermove', onDragMove)
  window.removeEventListener('pointerup', endPress)
  window.removeEventListener('pointercancel', endPress)
  cancelAnimationFrame(dragFrame); dragFrame = 0
  knobSurface.value?.style.removeProperty('transform')
  const current = drag
  drag = undefined
  if (!current?.dragged) return
  if (event?.type !== 'pointerup') {
    if (event) animateProgress(Number(props.modelValue))
    else resetProgress()
    return
  }
  suppressClick = true
  clearTimeout(suppressTimer)
  suppressTimer = setTimeout(() => { suppressClick = false }, 80)
  const target = current.progress >= 0.5
  if (target !== props.modelValue) onChange(target)
  animateProgress(Number(props.modelValue))
}
function startPress(event: PointerEvent) {
  if (props.disabled || drag || event.button !== 0) return
  pressing.value = true
  const rtl = slider.value ? getComputedStyle(slider.value).direction === 'rtl' : false
  const progress = Number(props.modelValue)
  drag = {
    id: event.pointerId, startX: event.clientX, baseProgress: progress, progress, dragged: false, rtl,
    lastX: event.clientX, lastTime: event.timeStamp, vx: 0, rubber: 0, liquid: canUseLiquidGlassMotion(),
  }
  window.addEventListener('pointermove', onDragMove, { passive: true })
  window.addEventListener('pointerup', endPress)
  window.addEventListener('pointercancel', endPress)
}
function onClickCapture(event: MouseEvent) {
  if (!suppressClick) return
  suppressClick = false
  clearTimeout(suppressTimer)
  event.preventDefault()
  event.stopPropagation()
}
function stop() {
  clearTimeout(suppressTimer)
  suppressClick = false
  endPress()
  stopMotion()
}
onMounted(resetProgress)
onActivated(resetProgress)
onBeforeUnmount(stop)
onDeactivated(stop)
watch(() => props.disabled, disabled => { if (disabled) endPress() })
watch(() => props.modelValue, value => {
  if (!drag?.dragged && slider.value?.isConnected) animateProgress(Number(value))
}, { flush: 'post' })

const emit = defineEmits<{
  (event: 'update:modelValue', value: boolean): void
  (event: 'change', value: boolean): void
}>()

function onChange(value: boolean) {
  emit('update:modelValue', value)
  emit('change', value)
}
</script>

<style scoped>
/* Adapted from Lucian #013 · MIT (c) 2026 Seokwoooo.
   Stretch the visual surface with transforms; Reka retains the switch state. */
.toggle-switch { --toggle-press-scale:1.2; --toggle-active-track:var(--accent-contextual, var(--text-primary)); position:relative; display:inline-flex; align-items:center; gap:var(--s-2); min-height:var(--control-height-sm); padding:0; border:0; border-radius:var(--r-sm); background:transparent; color:inherit; text-align:start; cursor:pointer; flex-shrink:0; font:inherit; line-height:1; }
.toggle-switch-icon-only { min-width:44px; min-height:44px; justify-content:center; }
:root .toggle-switch:active { transform:none; }
/* Explicit character tracks use the same token in both atelier palettes. */
.toggle-switch[data-character='nene'] { --accent-contextual-day:var(--nene-violet); --accent-contextual-night:var(--nene-violet); }
.toggle-switch[data-character='natsume'] { --accent-contextual-day:var(--natsume-amber); --accent-contextual-night:var(--natsume-amber); }
.toggle-slider { position:relative; display:inline-block; flex-shrink:0; width:40px; height:24px; border-radius:var(--r-pill); background:var(--bg-elevated); box-shadow:inset 0 0 0 1px var(--border-strong); touch-action:pan-y; }
.toggle-fill { position:absolute; inset:0; border-radius:inherit; background:var(--toggle-active-track); box-shadow:inset 0 1px 0 var(--glass-highlight); opacity:0; }
.toggle-knob { position:absolute; display:grid; place-items:center; width:18px; height:18px; left:3px; top:3px; transform:translateX(0); }
.toggle-knob-surface { position:absolute; inset:0; border-radius:var(--r-pill); background:var(--text-secondary); transform-origin:left center; transition:transform var(--motion-control) var(--ease-out); }
/* contrast-exempt: icon sits on .toggle-knob-surface (--text-secondary), not page surface */
.toggle-knob .archive-icon { position:absolute; width:12px; height:12px; color:var(--bg-surface); --icon-stroke:var(--icon-stroke-xs); }
.toggle-on { opacity:0; transform:scale(.6) rotate(-30deg); }
.toggle-switch[data-state='checked'] .toggle-fill { opacity:1; }
.toggle-knob[data-state='checked'] { transform:translateX(16px); }
.toggle-knob[data-state='checked'] .toggle-knob-surface { background:var(--text-inverse); transform-origin:right center; }
.toggle-knob[data-state='checked'] .archive-icon { color:var(--toggle-active-track); }
.toggle-knob[data-state='checked'] .toggle-off { opacity:0; transform:scale(.8); }
.toggle-knob[data-state='checked'] .toggle-on { opacity:1; transform:none; }
.toggle-switch:active:not([data-disabled]):not(:focus-visible) .toggle-knob-surface { transform:scaleX(var(--toggle-press-scale)); transition-duration:var(--motion-press); }
@media (hover:hover) and (pointer:fine) {
  .toggle-switch:hover:not([data-disabled]) .toggle-slider { outline:1px solid var(--text-secondary); outline-offset:2px; }
}
.toggle-switch:focus-visible { outline:none; box-shadow:var(--focus-shadow, 0 0 0 2px var(--focus-color, var(--text-secondary))); }
.toggle-switch:focus-visible .toggle-knob-surface { transition:none; }
.toggle-switch[data-disabled] { cursor:not-allowed; color:var(--text-disabled); }
.toggle-switch[data-disabled] .toggle-slider { background:var(--bg-elevated); box-shadow:inset 0 0 0 1px var(--border-soft); }
.toggle-switch[data-disabled] .toggle-fill { opacity:0 !important; }
.toggle-switch[data-disabled] .toggle-knob-surface { background:var(--text-disabled); }
/* contrast-exempt: icon sits on .toggle-knob-surface (--text-disabled), not page surface */
.toggle-switch[data-disabled] .archive-icon { color:var(--bg-elevated); }
@media (pointer:coarse) {
  .toggle-switch { min-height:44px; min-width:44px; }
}
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .toggle-switch .toggle-knob-surface { transition:none; }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .toggle-switch { --toggle-press-scale:1; }
@media (prefers-reduced-motion:reduce) {
  :root:not([data-motion='full']) .toggle-switch .toggle-knob-surface { transition:none; }
  :root:not([data-motion='full']) .toggle-switch { --toggle-press-scale:1; }
}
@media (forced-colors:active) {
  .toggle-slider { background:Canvas; outline:1px solid ButtonText; }
  .toggle-fill { background:Highlight; box-shadow:none; }
  .toggle-knob-surface { background:ButtonText; }
  .toggle-knob .archive-icon { color:Canvas; }
  .toggle-knob[data-state='checked'] .toggle-knob-surface { background:HighlightText; }
  .toggle-knob[data-state='checked'] .archive-icon { color:Highlight; }
  .toggle-switch[data-disabled] .toggle-knob-surface { background:GrayText; }
  .toggle-switch:focus-visible { outline:2px solid Highlight; outline-offset:2px; }
}
</style>
