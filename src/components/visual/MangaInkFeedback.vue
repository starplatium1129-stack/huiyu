<template>
  <Teleport to="body">
    <svg v-if="mark" :key="mark.id" class="manga-ink-spark" :style="{ left: mark.x + 'px', top: mark.y + 'px' }"
      viewBox="-48 -48 96 96" aria-hidden="true" @animationend.self="mark = null">
      <path fill="currentColor" d="M21 -40 Q23 -28 33 -27 Q23 -25 21 -14 Q19 -25 9 -27 Q19 -29 21 -40Z M-23 12 Q-22 20 -14 21 Q-22 22 -23 31 Q-25 22 -32 21 Q-25 20 -23 12Z" />
      <path stroke="currentColor" fill="none" stroke-width="2.4" stroke-linecap="round" d="M-19 -16l-8 -7 M-11 -23l-2 -7 M21 11l10 5 M17 18l4 6"/>
    </svg>
  </Teleport>
</template>

<script setup lang="ts">
import { onScopeDispose, shallowRef } from 'vue'
import { useEventListener } from '@vueuse/core'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

// One short-lived ink mark for deliberate choices. Never intercept drawing gestures.
let sequence = 0
const mark = shallowRef<{ id: number; x: number; y: number } | null>(null)
onScopeDispose(listenMotionChanges(() => { mark.value = null }))
useEventListener(document, 'click', event => {
  if (event.detail === 0 || !(event.target instanceof Element)) return
  const choice = event.target.closest('.manga-chapters a, .hero-muses button, .size-ratio-chip, .studio-segments button, .btn-primary, .room-starter')
  if (!choice || !choice.closest('.page-main') || choice.matches(':disabled,[aria-disabled="true"]') || prefersReducedMotion()) return
  mark.value = { id: ++sequence, x: event.clientX, y: event.clientY }
}, { capture: true, passive: true })
</script>
