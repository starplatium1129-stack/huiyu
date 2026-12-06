<template>
  <div
    ref="containerRef"
    class="border-beam-wrap tw:relative tw:[border-radius:inherit]"
    :class="{
      'is-active': active,
      'is-running': running,
      'is-reduced': reducedMotion,
      'is-low-effects': lowEffects,
      'is-standalone': !hasSlotContent,
      [`variant-${colorVariant}`]: true,
      [`size-${size}`]: true,
    }"
    :data-reduced-motion="reducedMotion"
    :style="beamStyle"
  >
    <slot />
    <div v-if="active" class="border-beam-track" aria-hidden="true">
      <div v-if="glow && !lowEffects && !reducedMotion" class="border-beam-ray border-beam-bloom" />
      <div class="border-beam-ray border-beam-primary" />
      <div v-if="colorVariant === 'dual' && !lowEffects && !reducedMotion" class="border-beam-ray border-beam-echo" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useSlots } from 'vue'
import { useVisualActivity } from '@/composables/useVisualActivity'

const props = withDefaults(defineProps<{
  active?: boolean
  duration?: number
  borderWidth?: number
  size?: 'sm' | 'md' | 'lg'
  colorVariant?: 'dual' | 'accent' | 'violet' | 'crystal'
  glow?: boolean
  borderRadius?: string
}>(), { active: true, duration: 4.2, borderWidth: 1.2, size: 'md', colorVariant: 'dual', glow: true, borderRadius: 'inherit' })

const slots = useSlots()
const hasSlotContent = computed(() => Boolean(slots.default))
const containerRef = ref<HTMLElement | null>(null)
const { canAnimate, reducedMotion, lowEffects } = useVisualActivity(containerRef)
const running = computed(() => props.active && canAnimate.value)

const beamStyle = computed(() => {
  const width = Number.isFinite(props.borderWidth) ? Math.max(0.5, Math.min(3, props.borderWidth)) : 1.2
  const duration = Number.isFinite(props.duration) ? Math.max(0.5, Math.min(20, props.duration)) : 4.2
  return {
    '--beam-radius': props.borderRadius,
    '--beam-border-width': `${width}px`,
    '--beam-duration': `${duration}s`,
    '--beam-echo-delay': `${-duration / 2}s`,
    // A geometry box reads the track's computed corner radii when they are inherited.
    '--beam-path': props.borderRadius === 'inherit'
      ? 'border-box'
      : 'inset(calc(var(--beam-border-width) * 0.5) round var(--beam-radius))',
    '--beam-anchor-y': props.borderRadius === 'inherit' ? '0%' : '50%',
  }
})
</script>

<style scoped>
.border-beam-wrap.is-standalone {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: var(--z-canvas);
}
.border-beam-wrap {
  --beam-first: var(--accent);
  --beam-second: var(--beam-first);
}
.variant-dual { --beam-second: var(--accent-violet, var(--accent)); }
.variant-violet { --beam-first: var(--accent-violet, var(--accent)); }
.variant-crystal { --beam-first: var(--text-primary); }
.border-beam-track {
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow: hidden;
  border-radius: var(--beam-radius, inherit);
  pointer-events: none;
  contain: layout paint;
}
.border-beam-track::before {
  content: "";
  position: absolute;
  inset: 0;
  border: var(--beam-border-width) solid color-mix(in srgb, var(--beam-first) 42%, transparent);
  border-radius: inherit;
}
.border-beam-ray { display: none; }
@supports (offset-path: inset(0 round 1px)) {
  .border-beam-wrap:not(.is-reduced) .border-beam-track::before { content: none; }
  .border-beam-ray {
    display: block;
    position: absolute;
    width: 128px;
    height: var(--beam-border-width);
    border-radius: var(--r-pill);
    offset-path: var(--beam-path);
    offset-anchor: 82% var(--beam-anchor-y);
    offset-rotate: auto;
    background: linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--beam-first) 28%, transparent) 32%, var(--beam-first) 66%, var(--text-primary) 82%, var(--beam-second) 92%, transparent 100%);
    opacity: var(--beam-primary-opacity, 0.92);
    animation: border-beam-orbit var(--beam-duration) linear infinite paused;
  }
  .is-running .border-beam-ray { will-change: transform; }
  .border-beam-wrap.is-running .border-beam-ray { animation-play-state: running; }
  .border-beam-wrap .border-beam-echo {
    width: 104px;
    opacity: var(--beam-echo-opacity, 0.42);
    animation-delay: var(--beam-echo-delay);
  }
  .border-beam-wrap .border-beam-bloom {
    width: 156px;
    height: 6px;
    offset-anchor: 62% var(--beam-anchor-y);
    opacity: var(--beam-bloom-opacity, 0.24);
    background: radial-gradient(ellipse closest-side at 62% 50%, color-mix(in srgb, var(--beam-second) 68%, var(--beam-first)) 12%, transparent 100%);
  }
  .size-sm { --beam-bloom-opacity: 0.2; }
  .size-lg { --beam-bloom-opacity: 0.22; }
  .border-beam-wrap.is-low-effects .border-beam-primary { opacity: 0.7; }
  .border-beam-wrap.is-reduced .border-beam-ray { display: none; }
}
@keyframes border-beam-orbit {
  from { offset-distance: 0%; }
  to { offset-distance: 100%; }
}
@media (forced-colors: active) {
  .border-beam-wrap .border-beam-ray { display: none; }
  .border-beam-wrap .border-beam-track::before,
  .border-beam-wrap:not(.is-reduced) .border-beam-track::before {
    content: "";
    border-color: Highlight;
  }
}
</style>
