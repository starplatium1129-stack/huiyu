<script setup lang="ts">
import { computed } from 'vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

export type StudioGlassVariant = 'clear' | 'regular' | 'sidebar'

const props = withDefaults(defineProps<{
  /** Rendered HTML tag (e.g. 'div', 'nav', 'header', 'button', 'span', 'aside'). */
  as?: string
  /** 'clear': optical RGB refraction + Fresnel rim; 'regular': frosted chrome; 'sidebar': steady sidebar frost. */
  variant?: StudioGlassVariant
  /** Opt into tactile liquid squash-and-stretch press rebound for interactive buttons/pills. */
  interactive?: boolean
  /** Disable SVG refraction while keeping clear frost & border (analogous to Glisse data-glisse-refraction="off"). */
  refraction?: boolean
  /** Opt into progressive superellipse (corner-shape: squircle) on non-pill corners. */
  squircle?: boolean
}>(), {
  as: 'div',
  variant: 'clear',
  interactive: false,
  refraction: true,
  squircle: false,
})

const opticsEnabled = computed(() => props.variant === 'clear' && props.refraction)
</script>

<template>
  <component
    :is="as"
    class="studio-glass"
    :class="[
      `studio-glass--${variant}`,
      {
        'studio-glass--interactive': interactive,
        'studio-glass--squircle': squircle,
      },
    ]"
    :data-fluid-glass="variant"
    v-glass-optics="opticsEnabled"
  >
    <slot />
  </component>
</template>
