<template>
  <span class="rolling-number" :data-animated="animated || undefined" :data-bouncing="bouncing || undefined"
    @animationend.self="bouncing = false" @animationcancel.self="bouncing = false">
    <span v-if="!decorative" class="sr-only">{{ accessibleText }}</span>
    <span class="rolling-number-track" aria-hidden="true">
      <span v-if="prefix" class="rolling-char">{{ prefix }}</span>
      <template v-for="slot in slots" :key="slot.key">
        <span v-if="slot.digit !== null" class="rolling-digit-slot">
          <span class="rolling-digit-reel" :style="{ '--rolling-digit': slot.digit }">
            <span v-for="n in DIGITS" :key="n" class="rolling-digit-glyph">{{ n }}</span>
          </span>
        </span>
        <span v-else class="rolling-char">{{ slot.char }}</span>
      </template>
      <span v-if="suffix" class="rolling-char">{{ suffix }}</span>
    </span>
  </span>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { prefersReducedMotion } from '@/utils/motionPreference'

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const

const props = withDefaults(defineProps<{
  value: number | string
  prefix?: string
  suffix?: string
  /** Optional override for screen readers; defaults to prefix + value + suffix. */
  srLabel?: string
  /** Omit inner .sr-only text when host element is already aria-hidden. */
  decorative?: boolean
  /** Increment to trigger a gentle macOS-style completion pulse. */
  bounceKey?: number
}>(), {
  prefix: '',
  suffix: '',
  srLabel: undefined,
  decorative: false,
  bounceKey: 0,
})

const animated = ref(false)
const bouncing = ref(false)
let frameId = 0

onMounted(() => {
  frameId = requestAnimationFrame(() => {
    frameId = 0
    animated.value = true
  })
})
onUnmounted(() => {
  if (frameId) cancelAnimationFrame(frameId)
})

watch(() => props.bounceKey, (next, prev) => {
  if (!next || next === prev || !animated.value || document.hidden || prefersReducedMotion()) return
  bouncing.value = false
  requestAnimationFrame(() => { bouncing.value = true })
})

const accessibleText = computed(() => props.srLabel ?? `${props.prefix}${props.value}${props.suffix}`)

const slots = computed(() => {
  const chars = Array.from(String(props.value))
  let digitPlace = chars.filter(ch => ch >= '0' && ch <= '9').length
  return chars.map((char, index) => {
    if (char >= '0' && char <= '9') {
      const place = --digitPlace
      return { key: `d-${place}`, char, digit: Number(char) }
    }
    return { key: `c-${index}-${char}`, char, digit: null as number | null }
  })
})
</script>
