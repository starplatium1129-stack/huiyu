<!-- Lucian UX/UI Prompt #001 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#001 -->
<script setup lang="ts">
import { computed, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useMotionPreference } from '@/composables/useMotionPreference'
import { tUiControls } from '@/i18n/uiControls'

const props = withDefaults(defineProps<{
  label: string
  busy: boolean
  complete: boolean
  disabled?: boolean
  busyLabel?: string
  completeLabel?: string
}>(), {
  disabled: false,
})

const resolvedBusyLabel = computed(() => props.busyLabel ?? tUiControls('saving'))
const resolvedCompleteLabel = computed(() => props.completeLabel ?? tUiControls('saved'))

const reduced = useMotionPreference()
const shownComplete = ref(false), glint = ref<HTMLElement | null>(null)
let timer: ReturnType<typeof setTimeout> | undefined
let bounds: DOMRect | undefined
let transform = '', paintFrame = 0
function clear() { clearTimeout(timer); shownComplete.value = false; leave() }
function paint() { paintFrame = 0; if (bounds && glint.value) glint.value.style.transform = transform }
function leave() {
  bounds = undefined; cancelAnimationFrame(paintFrame); paintFrame = 0
  if (glint.value) glint.value.style.transform = 'translate(-50%, -50%)'
  document.removeEventListener('scroll', leave, true)
  document.removeEventListener('keydown', leave, true)
  document.removeEventListener('visibilitychange', leave)
  window.removeEventListener('resize', leave)
  window.removeEventListener('blur', leave)
}
function enter(event: PointerEvent) {
  leave()
  if (event.pointerType !== 'mouse' || document.hidden || reduced.value || props.busy || props.disabled
    || !matchMedia('(hover: hover) and (pointer: fine)').matches) return
  bounds = (event.currentTarget as HTMLElement).getBoundingClientRect()
  document.addEventListener('scroll', leave, { capture: true, passive: true })
  document.addEventListener('keydown', leave, true)
  document.addEventListener('visibilitychange', leave)
  window.addEventListener('resize', leave)
  window.addEventListener('blur', leave)
}
function move(event: PointerEvent) {
  if (!bounds || event.pointerType !== 'mouse' || reduced.value || props.busy || props.disabled) return
  transform = `translate(${event.clientX - bounds.left - 65}px, ${event.clientY - bounds.top - 35}px)`
  if (!paintFrame) paintFrame = requestAnimationFrame(paint)
}
watch([() => props.busy, () => props.complete], ([busy, complete]) => {
  clear()
  if (!busy && complete) { shownComplete.value = true; timer = setTimeout(() => { shownComplete.value = false }, 3600) }
})
watch(reduced, leave)
watch(() => props.disabled, leave)
onDeactivated(clear)
onScopeDispose(clear)
</script>

<template>
  <button
    class="u001"
    type="button"
    :data-loading="busy"
    :data-complete="shownComplete"
    :data-reduced-motion="reduced"
    :disabled="disabled || busy"
    :aria-busy="busy"
    :aria-label="busy ? resolvedBusyLabel : label"
    @pointerenter="enter"
    @pointermove="move"
    @pointerleave="leave"
    @pointercancel="leave"
    @focus="leave"
  >
    <span class="u001-surface" aria-hidden="true"><span class="u001-middle" /><span class="u001-cap u001-left" /><span class="u001-cap u001-right" /></span>
    <span class="u001-highlight" aria-hidden="true"><i ref="glint" /><span class="u001-sheen" /></span>
    <span class="u001-text">{{ label }}</span>
    <span class="u001-spinner" aria-hidden="true"><ArchiveIcon name="refresh" /></span>
    <span class="u001-done" aria-hidden="true"><ArchiveIcon name="success" />{{ resolvedCompleteLabel }}</span>
    <span class="u001-live" role="status">{{ shownComplete ? resolvedCompleteLabel : busy ? resolvedBusyLabel : '' }}</span>
  </button>
</template>

<style scoped>
.u001 { --liquid-h:var(--control-height); --liquid-half:calc(var(--liquid-h) / 2); --ux-ease:var(--ease-out); --ux-spring:var(--ease-out); --control-press-transform:none; position:relative; display:block; width:min(13.333rem,100%); max-width:100%; height:var(--liquid-h); padding:0; border:0; border-radius:var(--r-md); background:transparent; color:var(--text-primary); font:600 var(--fs-label) var(--font-sans); cursor:pointer; isolation:isolate; -webkit-backdrop-filter:var(--glass-action-filter); backdrop-filter:var(--glass-action-filter); }
.u001-surface,.u001-highlight,.u001-text,.u001-done { position:absolute; inset:0; pointer-events:none; }
.u001-middle,.u001-cap::before { position:absolute; top:0; bottom:0; background:linear-gradient(180deg,var(--glass-highlight),transparent 55%,var(--glass-highlight)),var(--glass-action-surface, var(--glass-fill)); box-shadow:inset 0 1px 0 var(--glass-highlight),inset 0 0 0 1px var(--border-strong); }
.u001-surface { transition:transform var(--motion-press) var(--ux-ease); }
.u001:active:not(:disabled):not(:focus-visible):not([data-reduced-motion='true']) .u001-surface { transform:scale(.97); }
.u001-middle { left:var(--liquid-half); right:var(--liquid-half); z-index:var(--z-base); box-shadow:inset 0 1px 0 var(--border-strong),inset 0 -1px 0 var(--border-strong); transition:transform var(--motion-surface) var(--ux-ease); }
.u001-cap { position:absolute; inset:0; transition:transform var(--motion-surface) var(--ux-ease); }
.u001-cap::before { content:''; width:var(--liquid-h); border-radius:var(--r-md); }
.u001-left::before { left:0; }
.u001-right::before { right:0; }
.u001-highlight { overflow:hidden; border-radius:inherit; opacity:0; transition:opacity var(--motion-hover) var(--ux-ease); }
.u001-highlight i { position:absolute; width:130px; height:70px; left:0; top:0; background:radial-gradient(ellipse,var(--glass-highlight),transparent 70%); transform:translate(-50%,-50%); }
.u001-sheen { position:absolute; top:4px; bottom:4px; left:0; width:38%; border-radius:inherit; pointer-events:none; background:linear-gradient(100deg,transparent,var(--glass-highlight) 50%,transparent); transform:translateX(-150%) skewX(-12deg); }
.u001-text,.u001-done { display:flex; align-items:center; justify-content:center; gap:var(--s-2); white-space:nowrap; transition:opacity var(--motion-hover) var(--ux-ease),transform var(--motion-surface) var(--ux-ease); }
/* The ink remains on an opaque surface above the moving light. */
.u001-text { z-index:var(--z-base); }
.u001-done { z-index:var(--z-base); opacity:0; transform:translateY(14px); color:var(--success-text); }
.u001-done .archive-icon { width:20px; height:20px; }
.u001-spinner { position:absolute; left:50%; top:50%; width:24px; height:24px; margin:-12px 0 0 -12px; opacity:0; transform:scale(.5); transition:opacity var(--motion-hover) var(--ux-ease),transform var(--motion-surface) var(--ux-ease); }
.u001-spinner .archive-icon { width:100%; height:100%; }
.u001[data-loading='true'] .u001-left { transform:translateX(calc(50% - var(--liquid-half))); }
.u001[data-loading='true'] .u001-right { transform:translateX(calc(var(--liquid-half) - 50%)); }
.u001[data-loading='true'] .u001-middle { transform:scaleX(0); }
.u001[data-loading='true'] .u001-text,.u001[data-complete='true'] .u001-text { opacity:0; transform:translateY(-14px); }
.u001[data-loading='true'] .u001-spinner { opacity:1; transform:none; }
.u001[data-loading='true'] .u001-spinner .archive-icon { animation:u001-rotate 1s linear infinite; }
.u001[data-complete='true'] .u001-done { opacity:1; transform:none; }
.u001:disabled { color:var(--text-disabled); cursor:not-allowed; }
.u001[data-loading='true'] { cursor:progress; }
.u001:focus-visible { outline:none; box-shadow:var(--focus-shadow, 0 0 0 2px var(--focus-color, var(--text-secondary))); }
.u001-live { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
@media (pointer:coarse) { .u001 { --liquid-h:44px; } }
@media (hover:hover) and (pointer:fine) {
  .u001:hover:not(:disabled):not(:focus-visible) .u001-highlight { opacity:1; }
  .u001:hover:not(:disabled):not(:focus-visible) .u001-sheen { animation:u001-sweep 1.1s var(--ux-ease); }
}
@keyframes u001-rotate { to { transform:rotate(360deg); } }
@keyframes u001-sweep { to { transform:translateX(300%) skewX(-12deg); } }
.u001[data-reduced-motion='true'] * { animation:none !important; transition:none !important; }
@media (prefers-reduced-transparency:reduce), (prefers-contrast:more), (forced-colors:active) {
  .u001 { -webkit-backdrop-filter:none; backdrop-filter:none; --glass-action-surface:var(--bg-elevated); }
}
</style>
