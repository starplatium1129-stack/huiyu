<!-- Lucian UX/UI Prompt #005 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#005 -->
<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useMotionPreference } from '@/composables/useMotionPreference'
import { cssTimeToMilliseconds } from '@/utils/motionPreference'
import { suppressAccidentalStop } from '@/utils/drawingFeedback'
import { tUiControls } from '@/i18n/uiControls'

const props = withDefaults(defineProps<{
  busy: boolean
  disabled?: boolean
  turnId?: string
  completed?: boolean
  context?: string
  messageHost?: HTMLElement | null
  sendLabel?: string
  stopLabel?: string
}>(), {
  disabled: false,
  turnId: '',
  completed: false,
  context: 'chat',
  messageHost: null,
})

const resolvedSendLabel = computed(() => props.sendLabel ?? tUiControls('sendMessage'))
const resolvedStopLabel = computed(() => props.stopLabel ?? tUiControls('stopReplyOrVoice'))

const emit = defineEmits<{ send: []; stop: [] }>()

type Point = [number, number]
const curves: [Point, Point, Point, Point][] = [
  [[0, 0], [-30, -60], [-150, -70], [-150, -140]],
  [[-150, -140], [-150, -205], [-70, -215], [-60, -165]],
  [[-60, -165], [-50, -120], [-125, -110], [-120, -170]],
  [[-120, -170], [-115, -235], [-10, -280], [90, -330]],
]
function flightFrames(): Keyframe[] {
  const points = curves.flatMap(([a, b, c, d], segment) => Array.from({ length: 25 }, (_, index) => {
    const t = index / 24, s = 1 - t
    const x = s * s * s * a[0] + 3 * s * s * t * b[0] + 3 * s * t * t * c[0] + t * t * t * d[0]
    const y = s * s * s * a[1] + 3 * s * s * t * b[1] + 3 * s * t * t * c[1] + t * t * t * d[1]
    const dx = 3 * s * s * (b[0] - a[0]) + 6 * s * t * (c[0] - b[0]) + 3 * t * t * (d[0] - c[0])
    const dy = 3 * s * s * (b[1] - a[1]) + 6 * s * t * (c[1] - b[1]) + 3 * t * t * (d[1] - c[1])
    return { x, y, angle: Math.atan2(dy, dx) * 180 / Math.PI + 45, segment, index }
  })).filter(point => point.segment === 0 || point.index > 0)
  let length = 0
  const distances = points.map((point, index) => {
    if (index) length += Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y)
    return length
  })
  return points.map((point, index) => {
    const offset = distances[index] / length
    const scale = offset < .35 ? .75 + offset / .35 * .5 : 1.25 - (offset - .35) / .65 * .55
    return { offset, transform: `translate(${point.x}px,${point.y}px) rotate(${point.angle}deg) scale(${scale})`, opacity: index === points.length - 1 ? 0 : 1 }
  })
}

const reduced = useMotionPreference(), plane = ref<HTMLElement | null>(null)
function readMotionToken(name: string, fallback: string) {
  if (typeof document === 'undefined') return fallback
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}
function readMotionMs(name: string, fallbackMs: number) {
  const parsed = cssTimeToMilliseconds(readMotionToken(name, `${fallbackMs}ms`))
  return Number.isFinite(parsed) ? parsed : fallbackMs
}
const flying = ref(false), feedback = ref<'idle' | 'done' | 'back'>('idle')
let active = true, revision = 0, flightId = '', busyStartedAt = props.busy ? Date.now() : 0
let animations: Animation[] = []
let flightTimer: ReturnType<typeof setTimeout> | undefined, resetTimer: ReturnType<typeof setTimeout> | undefined
function handleClick(event: MouseEvent) {
  if (!props.busy) { emit('send'); return }
  if (busyStartedAt > 0 && suppressAccidentalStop(event.detail, Date.now() - busyStartedAt)) return
  emit('stop')
}
function stopMotion() {
  revision++; clearTimeout(flightTimer); clearTimeout(resetTimer)
  for (const animation of animations) animation.cancel()
  animations = []; flying.value = false; feedback.value = 'idle'
}
watch(() => props.turnId, async (id, previous) => {
  if (!id || id === previous || !props.busy || !active) return
  stopMotion(); flightId = id
  if (reduced.value || document.hidden) return
  const request = revision
  await nextTick()
  if (!active || request !== revision || !plane.value || reduced.value) return
  flying.value = true
  const flightDuration = 1500
  animations.push(plane.value.animate(flightFrames(), { duration: flightDuration, easing: readMotionToken('--ease-in-out', 'ease-in-out'), fill: 'both' }))
  const bubble = [...(props.messageHost?.querySelectorAll<HTMLElement>('[data-mid]') ?? [])].find(element => element.dataset.mid === id)
  if (bubble) animations.push(bubble.animate([
    { opacity: 0, transform: 'translate(10px,18px) scale(.6)', transformOrigin: '100% 100%' },
    { opacity: 1, transform: 'none', transformOrigin: '100% 100%' },
  ], { duration: readMotionMs('--motion-route-cut', 520), easing: readMotionToken('--spring-bounce', 'ease-out') }))
  flightTimer = setTimeout(() => {
    if (request !== revision) return
    flying.value = false
    for (const animation of animations) animation.cancel()
    animations = []
  }, flightDuration + readMotionMs('--motion-press-in', 80))
})
watch(() => props.busy, busy => {
  busyStartedAt = busy ? Date.now() : 0
  if (busy || !flightId) return
  const confirmed = props.completed && flightId === props.turnId
  stopMotion(); flightId = ''
  if (confirmed) {
    feedback.value = 'done'
    resetTimer = setTimeout(() => {
      feedback.value = 'back'
      resetTimer = setTimeout(() => { feedback.value = 'idle' }, readMotionMs('--motion-atmosphere', 620))
    }, 900)
  }
})
watch(() => props.context, () => { stopMotion(); flightId = '' })
watch(reduced, value => { if (value) stopMotion() })
function visibility() { if (document.hidden) stopMotion() }
function activate() { active = true; document.addEventListener('visibilitychange', visibility) }
function deactivate() { active = false; stopMotion(); flightId = ''; document.removeEventListener('visibilitychange', visibility) }
onActivated(activate)
// This component may also be used outside a cached route.
document.addEventListener('visibilitychange', visibility)
onDeactivated(deactivate)
onScopeDispose(deactivate)
</script>

<template>
  <button
    class="u005"
    type="button"
    :data-busy="busy"
    :data-flying="flying"
    :data-feedback="feedback"
    :data-reduced-motion="reduced"
    :disabled="!busy && disabled"
    :aria-label="busy ? resolvedStopLabel : resolvedSendLabel"
    @click="handleClick"
  >
    <span class="u005-idle" aria-hidden="true"><ArchiveIcon name="send" /></span>
    <span class="u005-ring" aria-hidden="true" />
    <ArchiveIcon v-if="busy" class="u005-stop" name="stop" />
    <ArchiveIcon class="u005-check" name="success" />
    <svg class="u005-trail" viewBox="0 0 340 340" aria-hidden="true"><path d="M200 330 C170 270 50 260 50 190 C50 125 130 115 140 165 C150 210 75 220 80 160 C85 95 190 50 290 0" /></svg>
    <span ref="plane" class="u005-plane" aria-hidden="true"><ArchiveIcon name="send" /></span>
  </button>
</template>

<style scoped>
.u005 { --control-press-transform:none; position:relative; display:grid; place-items:center; flex:none; width:var(--control-height); height:var(--control-height); border:0; padding:0; border-radius:var(--r-md); background:linear-gradient(140deg,var(--accent-violet),var(--accent)); color:var(--text-inverse); cursor:pointer; isolation:isolate; }
.u005 .archive-icon { width:20px; height:20px; }
.u005-idle { display:grid; place-items:center; transform:translate(-1px,1px) rotate(-18deg); transition:transform var(--motion-route-cut) var(--spring-bounce),opacity var(--motion-control) var(--ease-out); }
.u005[data-busy='true'] { background:var(--bg-elevated); color:var(--text-primary); }
.u005[data-busy='true'] .u005-idle { opacity:0; transform:translate(10px,-10px) rotate(-30deg) scale(.6); }
.u005-stop,.u005-check { position:absolute; }
.u005-stop { transition:transform var(--motion-route) var(--spring-soft); }
@media (hover:hover) and (pointer:fine) { .u005:where(:hover:not(:focus-visible):not([data-reduced-motion='true'])) .u005-stop { transform:scale(1.14); } }
.u005:where(:active:not(:focus-visible):not([data-reduced-motion='true'])) .u005-stop { transform:scale(.9); transition-duration:var(--motion-press); }
.u005:focus-visible .u005-stop { transform:none; transition:none; }
.u005-ring { position:absolute; inset:-4px; border:2px solid transparent; border-top-color:var(--accent); border-right-color:var(--accent); border-radius:50%; opacity:0; pointer-events:none; }
.u005[data-busy='true'] .u005-ring { opacity:1; animation:u005-ring 1.4s linear infinite; }
.u005-check { opacity:0; }
/* compositor-exempt: One short success stroke in a fixed-size icon; reduced motion disables the transition. */
.u005-check :deep(path) { stroke-dasharray:24; stroke-dashoffset:24; transition:stroke-dashoffset var(--motion-surface) var(--motion-press-in); }
.u005[data-feedback='done']:not([data-busy='true']) { background:var(--success); color:var(--text-inverse); }
.u005[data-feedback='done']:not([data-busy='true']) .u005-check { opacity:1; }
.u005[data-feedback='done'] .u005-check :deep(path) { stroke-dashoffset:0; }
.u005[data-feedback='done'] .u005-idle { opacity:0; }
.u005[data-feedback='back'] .u005-idle { animation:u005-back var(--motion-atmosphere) var(--spring-soft) both; }
.u005-plane { position:absolute; left:calc(50% - 17px); top:calc(50% - 15px); width:34px; height:30px; opacity:0; color:var(--accent); pointer-events:none; }
.u005-plane .archive-icon { width:100%; height:100%; }
.u005-trail { position:absolute; right:calc(50% - 140px); bottom:calc(50% - 10px); width:340px; height:340px; overflow:visible; opacity:0; pointer-events:none; transition:opacity var(--motion-atmosphere) var(--ease-out); }
.u005-trail path { fill:none; stroke:var(--accent); stroke-width:1.6; stroke-linecap:round; stroke-dasharray:1.5 6; }
.u005[data-flying='true'] .u005-trail { opacity:.7; }
@media (hover:hover) and (pointer:fine) { .u005:where(:hover:not(:focus-visible):not(:disabled):not([data-busy='true']):not([data-feedback='done']):not([data-reduced-motion='true'])) .u005-idle { transform:translate(2px,-2px) rotate(-8deg) scale(1.12); } }
.u005:where(:active:not(:focus-visible):not(:disabled):not([data-busy='true']):not([data-feedback='done']):not([data-reduced-motion='true'])) .u005-idle { transform:rotate(-18deg) scale(.9); transition-duration:var(--motion-press); }
.u005:disabled { color:var(--text-disabled); background:var(--bg-elevated); cursor:not-allowed; }
.u005:focus-visible { outline:none; box-shadow:var(--focus-shadow, 0 0 0 2px var(--focus-color, var(--text-secondary))); }
.u005:focus-visible .u005-idle { transition:none; }
@media (pointer:coarse) { .u005 { width:44px; height:44px; } }
@keyframes u005-ring { to { transform:rotate(360deg); } }
@keyframes u005-back { from { opacity:0; transform:translate(-26px,14px) rotate(10deg) scale(.7); } }
.u005[data-reduced-motion='true'],.u005[data-reduced-motion='true'] *,.u005[data-reduced-motion='true'] :deep(path) { animation:none !important; transition:none !important; }
</style>
