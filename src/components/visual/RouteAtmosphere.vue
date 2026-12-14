<template>
  <div
    class="route-atmosphere tw:fixed tw:inset-x-0 tw:top-0 tw:[z-index:var(--z-below)] tw:pointer-events-none tw:[contain:strict]"
    :data-paused="ambientPaused ? 'true' : undefined"
    aria-hidden="true"
  >
    <div
      v-for="(slot, index) in slots"
      :key="index"
      class="atmosphere-layer"
      :class="{ 'is-active': activeSlot === index }"
      :style="slot.style"
    >
      <span class="atmosphere-orb atmosphere-orb-primary" />
      <span class="atmosphere-orb atmosphere-orb-secondary" />
      <span class="atmosphere-veil" />
    </div>
    <div class="atmosphere-motes">
      <span
        v-for="mote in MOTES"
        :key="mote.id"
        class="atmosphere-mote"
        :class="mote.tone"
        :style="mote.style"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, type CSSProperties } from 'vue'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

interface AuraSnapshot {
  key: string
  style: CSSProperties
}

interface AmbientMote {
  id: number
  tone: 'is-primary' | 'is-secondary' | 'is-spark'
  style: CSSProperties
}

const MOTES: readonly AmbientMote[] = [
  { id: 1, tone: 'is-primary', style: { '--mote-x': '8%', '--mote-y': '24%', '--mote-size': '4px', '--mote-duration': '15s', '--mote-delay': '-2s', '--mote-dx': '18px', '--mote-dy': '-42px' } as CSSProperties },
  { id: 2, tone: 'is-secondary', style: { '--mote-x': '19%', '--mote-y': '62%', '--mote-size': '3px', '--mote-duration': '19s', '--mote-delay': '-9s', '--mote-dx': '-14px', '--mote-dy': '-54px' } as CSSProperties },
  { id: 3, tone: 'is-spark', style: { '--mote-x': '31%', '--mote-y': '38%', '--mote-size': '5px', '--mote-duration': '17s', '--mote-delay': '-5s', '--mote-dx': '22px', '--mote-dy': '-48px' } as CSSProperties },
  { id: 4, tone: 'is-primary', style: { '--mote-x': '44%', '--mote-y': '74%', '--mote-size': '3px', '--mote-duration': '21s', '--mote-delay': '-13s', '--mote-dx': '-16px', '--mote-dy': '-58px' } as CSSProperties },
  { id: 5, tone: 'is-secondary', style: { '--mote-x': '56%', '--mote-y': '28%', '--mote-size': '4px', '--mote-duration': '16s', '--mote-delay': '-3s', '--mote-dx': '14px', '--mote-dy': '-44px' } as CSSProperties },
  { id: 6, tone: 'is-spark', style: { '--mote-x': '67%', '--mote-y': '66%', '--mote-size': '3px', '--mote-duration': '20s', '--mote-delay': '-11s', '--mote-dx': '-20px', '--mote-dy': '-50px' } as CSSProperties },
  { id: 7, tone: 'is-primary', style: { '--mote-x': '78%', '--mote-y': '34%', '--mote-size': '5px', '--mote-duration': '18s', '--mote-delay': '-7s', '--mote-dx': '16px', '--mote-dy': '-46px' } as CSSProperties },
  { id: 8, tone: 'is-secondary', style: { '--mote-x': '89%', '--mote-y': '58%', '--mote-size': '4px', '--mote-duration': '22s', '--mote-delay': '-15s', '--mote-dx': '-18px', '--mote-dy': '-52px' } as CSSProperties },
  { id: 9, tone: 'is-spark', style: { '--mote-x': '94%', '--mote-y': '22%', '--mote-size': '3px', '--mote-duration': '14s', '--mote-delay': '-6s', '--mote-dx': '-12px', '--mote-dy': '-38px' } as CSSProperties },
]

function readAtmosphere(): AuraSnapshot {
  if (typeof document === 'undefined') {
    return {
      key: 'default',
      style: {
        '--layer-aura': 'var(--accent-glow)',
        '--layer-aura-secondary': 'var(--archive-blue-soft)',
      } as CSSProperties,
    }
  }
  const rootStyle = document.documentElement.style
  const accent = rootStyle.getPropertyValue('--active-character-accent').trim()
    || rootStyle.getPropertyValue('--character-accent').trim()
  const primary = rootStyle.getPropertyValue('--character-aura').trim()
    || (accent ? `color-mix(in srgb, ${accent} 24%, transparent)` : 'var(--accent-glow)')
  const secondary = rootStyle.getPropertyValue('--character-aura-secondary').trim()
    || (accent ? `color-mix(in srgb, ${accent} 14%, transparent)` : 'var(--archive-blue-soft)')
  return {
    key: `${primary}|${secondary}`,
    style: {
      '--layer-aura': primary,
      '--layer-aura-secondary': secondary,
    } as CSSProperties,
  }
}

const initial = readAtmosphere()
const slots = reactive<[AuraSnapshot, AuraSnapshot]>([
  { ...initial },
  { ...initial },
])
const activeSlot = ref<0 | 1>(0)
const windowVisible = ref(typeof document === 'undefined' ? true : !document.hidden)
const reducedMotion = ref(prefersReducedMotion())
const ambientPaused = computed(() => !windowVisible.value || reducedMotion.value)

let currentKey = initial.key
let pendingFrame = 0
let observer: MutationObserver | undefined
let stopVisibility: (() => void) | undefined
let releaseMotion: (() => void) | undefined

function crossfadeIfChanged() {
  const next = readAtmosphere()
  if (next.key === currentKey) return
  currentKey = next.key
  const target: 0 | 1 = activeSlot.value === 0 ? 1 : 0
  slots[target] = next
  if (pendingFrame) cancelAnimationFrame(pendingFrame)
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0
    activeSlot.value = target
  })
}

onMounted(() => {
  crossfadeIfChanged()
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(crossfadeIfChanged)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
  }
  stopVisibility = observeWindowVisibility(visible => {
    windowVisible.value = visible
  })
  releaseMotion = listenMotionChanges(() => {
    reducedMotion.value = prefersReducedMotion()
  })
})

onUnmounted(() => {
  observer?.disconnect()
  observer = undefined
  stopVisibility?.()
  stopVisibility = undefined
  releaseMotion?.()
  releaseMotion = undefined
  if (pendingFrame) {
    cancelAnimationFrame(pendingFrame)
    pendingFrame = 0
  }
})
</script>

<style scoped>
/* Dual-layer living atmosphere: each buffer freezes its character aura
   snapshot and crossfades via opacity while compositor-only transforms
   give the workspace a slow, calm sense of air and light. */
.route-atmosphere {
  display: var(--glass-atmosphere-display);
  height: min(76vh, 56rem);
  overflow: clip;
}
.atmosphere-layer {
  position: absolute;
  inset: 0;
  opacity: 0;
  transition: opacity 480ms var(--ease-out);
}
.atmosphere-layer.is-active {
  opacity: 1;
}
.atmosphere-orb,
.atmosphere-veil {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.atmosphere-orb-primary {
  --orb-x0: -1.5%; --orb-y0: -1%; --orb-x1: 3.2%; --orb-y1: 2.4%; --orb-s1: 1.06;
  background: radial-gradient(
    ellipse min(50vw, 48rem) min(40vh, 32rem) at 10% 4%,
    color-mix(in srgb, var(--layer-aura, var(--accent-glow)) var(--glass-atmosphere-aura), transparent),
    transparent 74%
  );
  animation: atmosphere-drift 18s var(--atmosphere-drift-timing, var(--ease-in-out)) infinite alternate;
}
.atmosphere-orb-secondary {
  --orb-x0: 1.8%; --orb-y0: -1.2%; --orb-x1: -3.4%; --orb-y1: 2.8%; --orb-s1: 1.07;
  background: radial-gradient(
    ellipse min(42vw, 38rem) min(36vh, 28rem) at 92% 10%,
    color-mix(in srgb, var(--layer-aura-secondary, var(--archive-blue-soft)) var(--glass-atmosphere-aura-secondary), transparent),
    transparent 74%
  );
  animation: atmosphere-drift 24s var(--atmosphere-drift-timing, var(--ease-in-out)) infinite alternate;
}
.atmosphere-veil {
  --orb-x0: 0%; --orb-y0: 0%; --orb-x1: 0%; --orb-y1: 1.5%; --orb-s1: 1.04;
  background: radial-gradient(
    ellipse min(66vw, 58rem) min(24vh, 18rem) at 50% -2%,
    var(--glass-atmosphere-highlight),
    transparent var(--glass-atmosphere-highlight-stop)
  );
  animation: atmosphere-drift 15s var(--atmosphere-drift-timing, var(--ease-in-out)) infinite alternate;
}
.atmosphere-motes {
  display: var(--atmosphere-mote-display, block);
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.atmosphere-mote {
  position: absolute;
  left: var(--mote-x);
  top: var(--mote-y);
  width: var(--mote-size);
  height: var(--mote-size);
  border-radius: var(--atmosphere-mote-radius, 50%);
  opacity: 0;
  animation: atmosphere-mote-float var(--mote-duration) var(--atmosphere-mote-timing, var(--ease-in-out)) var(--mote-delay) infinite;
}
.atmosphere-mote.is-primary { background: color-mix(in srgb, var(--character-accent, var(--accent)) 72%, var(--on-art-primary)); }
.atmosphere-mote.is-secondary { background: color-mix(in srgb, var(--archive-blue) 62%, var(--on-art-primary)); }
.atmosphere-mote.is-spark { background: color-mix(in srgb, var(--editorial-gold) 68%, var(--on-art-primary)); }
.route-atmosphere[data-paused="true"] :is(.atmosphere-orb, .atmosphere-veil, .atmosphere-mote) {
  animation-play-state: paused;
}
@keyframes atmosphere-drift {
  0% { opacity: 0.78; transform: translate3d(var(--orb-x0), var(--orb-y0), 0) scale(1); }
  100% { opacity: 1; transform: translate3d(var(--orb-x1), var(--orb-y1), 0) scale(var(--orb-s1)); }
}
@keyframes atmosphere-mote-float {
  0% { opacity: 0; transform: translate3d(0, 14px, 0) scale(0.55); }
  22% { opacity: var(--atmosphere-mote-opacity, 0.62); transform: translate3d(calc(var(--mote-dx) * 0.25), calc(var(--mote-dy) * 0.2), 0) scale(1); }
  70% { opacity: calc(var(--atmosphere-mote-opacity, 0.62) * 0.8); transform: translate3d(calc(var(--mote-dx) * 0.8), calc(var(--mote-dy) * 0.75), 0) scale(1.06); }
  100% { opacity: 0; transform: translate3d(var(--mote-dx), var(--mote-dy), 0) scale(0.6); }
}
@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion="full"]) .atmosphere-layer { transition-duration: 120ms; }
  :root:not([data-motion="full"]) .atmosphere-motes { display: none; }
}
:root:is([data-motion="reduce"], [data-motion="reduced"], [data-reduced-motion="true"]) .atmosphere-layer { transition-duration: 120ms; }
:root:is([data-motion="reduce"], [data-motion="reduced"], [data-reduced-motion="true"]) .atmosphere-motes { display: none; }
@media (prefers-reduced-transparency: reduce), (forced-colors: active) {
  .route-atmosphere { display: none; }
}
</style>
