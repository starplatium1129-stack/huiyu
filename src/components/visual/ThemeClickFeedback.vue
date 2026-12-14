<template>
  <Teleport to="body">
    <svg
      v-if="mark"
      :key="mark.id"
      :data-spark-id="mark.id"
      class="theme-click-spark"
      :class="`theme-click-spark--${mark.style}`"
      :style="{ left: mark.x + 'px', top: mark.y + 'px' }"
      viewBox="-48 -48 96 96"
      :shape-rendering="mark.style === 'terraria' ? 'crispEdges' : undefined"
      aria-hidden="true"
      @animationend.self="onMarkEnd"
      @animationcancel.self="onMarkEnd"
    >
      <template v-if="mark.style === 'manga'">
        <path
          fill="currentColor"
          d="M21 -40 Q23 -28 33 -27 Q23 -25 21 -14 Q19 -25 9 -27 Q19 -29 21 -40Z M-23 12 Q-22 20 -14 21 Q-22 22 -23 31 Q-25 22 -32 21 Q-25 20 -23 12Z"
        />
        <path
          stroke="currentColor"
          fill="none"
          stroke-width="2.4"
          stroke-linecap="round"
          d="M-19 -16l-8 -7 M-11 -23l-2 -7 M21 11l10 5 M17 18l4 6"
        />
      </template>

      <template v-else-if="mark.style === 'terraria'">
        <g class="pixel-spark-core">
          <rect x="-26" y="-26" width="6" height="6" fill="var(--spark-pixel-a, var(--natsume-amber))" />
          <rect x="20" y="-28" width="6" height="6" fill="var(--spark-pixel-b, var(--accent))" />
          <rect x="-30" y="14" width="5" height="5" fill="var(--spark-pixel-b, var(--accent))" />
          <rect x="22" y="16" width="6" height="6" fill="var(--spark-pixel-a, var(--natsume-amber))" />
          <rect x="-3" y="-36" width="6" height="6" fill="var(--spark-pixel-b, var(--accent))" />
          <rect x="30" y="-4" width="5" height="5" fill="var(--spark-pixel-a, var(--natsume-amber))" />
          <rect x="-35" y="-6" width="5" height="5" fill="var(--spark-pixel-a, var(--natsume-amber))" />
          <rect x="-4" y="28" width="5" height="5" fill="var(--spark-pixel-b, var(--accent))" />
        </g>
      </template>

      <template v-else>
        <circle class="atelier-spark-ring" cx="0" cy="0" r="24" fill="none" stroke="currentColor" stroke-width="1.35" />
        <path
          class="atelier-spark-stars"
          fill="currentColor"
          d="M20 -34 Q21.6 -24.5 30 -23 Q21.6 -21.5 20 -12 Q18.4 -21.5 10 -23 Q18.4 -24.5 20 -34Z M-24 10 Q-23 16.5 -16.5 17.5 Q-23 18.5 -24 25 Q-25 18.5 -31.5 17.5 Q-25 16.5 -24 10Z"
        />
        <path
          class="atelier-spark-petals"
          fill="var(--spark-accent, var(--editorial-gold))"
          d="M-21 -18 C-17 -26 -9 -24 -12 -16 C-15 -11 -23 -12 -21 -18Z M19 16 C25 13 30 20 23 24 C17 26 14 19 19 16Z"
        />
      </template>
    </svg>
  </Teleport>
</template>

<script setup lang="ts">
import { onScopeDispose, shallowRef } from 'vue'
import { useEventListener } from '@vueuse/core'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

type SparkStyle = 'atelier' | 'terraria' | 'manga'
type SparkMark = { id: number; x: number; y: number; style: SparkStyle }

// One short-lived tactile spark for deliberate choices. Never intercept drawing gestures.
const TARGET_SELECTOR = [
  '.manga-chapters a',
  '.illustrated-card',
  '.hero-muses button',
  '.size-ratio-chip',
  '.studio-segments button',
  '.btn-primary',
  '.room-starter',
  '.nav-links > a',
  '.appearance-style-choices button',
  '.workbench-preset',
  '.recent-card',
  '.pop-card-mini',
].join(', ')

let sequence = 0
let fallbackTimer: ReturnType<typeof setTimeout> | undefined
const mark = shallowRef<SparkMark | null>(null)

function clearMark(id?: number) {
  if (id !== undefined && mark.value?.id !== id) return
  clearTimeout(fallbackTimer)
  fallbackTimer = undefined
  mark.value = null
}

// The fallback timer or a newer click can win the race with a queued
// animation event. Only the SVG that actually finished owns this clear.
function onMarkEnd(event: AnimationEvent) {
  if (event.currentTarget instanceof SVGSVGElement) clearMark(Number(event.currentTarget.dataset.sparkId))
}

function activeStyle(): SparkStyle {
  const style = document.documentElement.dataset.themeStyle
  return style === 'manga' || style === 'terraria' ? style : 'atelier'
}

onScopeDispose(() => {
  clearMark()
})
onScopeDispose(listenMotionChanges(() => clearMark()))

useEventListener(document, 'click', event => {
  if (event.detail === 0 || !(event.target instanceof Element)) return
  if (document.hidden || prefersReducedMotion()) return
  const choice = event.target.closest(TARGET_SELECTOR)
  if (!choice || choice.matches(':disabled,[aria-disabled="true"]')) return
  if (!choice.closest('.page-main, .nav, .control-page, .appearance-dialog')) return
  const id = ++sequence
  clearTimeout(fallbackTimer)
  mark.value = { id, x: event.clientX, y: event.clientY, style: activeStyle() }
  fallbackTimer = setTimeout(() => clearMark(id), 560)
}, { capture: true, passive: true })
</script>

<style>
.theme-click-spark {
  display: none;
}

:root[data-reduced-motion="false"] .theme-click-spark {
  position: fixed;
  display: block;
  width: 86px;
  height: 86px;
  pointer-events: none;
  z-index: var(--z-toast);
  color: var(--character-accent, var(--accent));
}

@keyframes atelier-bloom-spark {
  0% { transform: translate(-50%, -50%) scale(.42) rotate(-10deg); opacity: 0; }
  24% { transform: translate(-50%, -50%) scale(.92) rotate(0deg); opacity: .92; }
  100% { transform: translate(-50%, -50%) scale(1.18) rotate(12deg); opacity: 0; }
}
@keyframes atelier-spark-ring-expand {
  0% { transform: scale(.38); opacity: .55; }
  100% { transform: scale(1.26); opacity: 0; }
}
:root[data-reduced-motion="false"] .theme-click-spark--atelier {
  animation: atelier-bloom-spark .42s var(--ease-out) both;
}
:root[data-reduced-motion="false"] .theme-click-spark--atelier .atelier-spark-ring {
  transform-box: fill-box;
  transform-origin: center;
  animation: atelier-spark-ring-expand .42s var(--ease-out) both;
}

@keyframes terraria-pixel-burst {
  0% { transform: translate(-50%, -50%) scale(.44); opacity: 0; }
  20% { transform: translate(-50%, -50%) scale(.82); opacity: 1; }
  65% { transform: translate(-50%, -54%) scale(1.06); opacity: 1; }
  100% { transform: translate(-50%, -62%) scale(1.18); opacity: 0; }
}
:root[data-reduced-motion="false"] .theme-click-spark--terraria {
  width: 78px;
  height: 78px;
  animation: terraria-pixel-burst .34s steps(6, end) both;
}

@keyframes theme-manga-spark {
  0% { transform: translate(-50%, -50%) scale(.42) rotate(-14deg); opacity: 0; }
  20%, 32% { transform: translate(-50%, -50%) scale(.88) rotate(-4deg); opacity: 1; }
  100% { transform: translate(-50%, -50%) scale(1.08) rotate(5deg); opacity: 0; }
}
:root[data-reduced-motion="false"] .theme-click-spark--manga {
  animation: theme-manga-spark .36s var(--ease-out) both;
}

@media (forced-colors: active) {
  .theme-click-spark { display: none !important; }
}
</style>
