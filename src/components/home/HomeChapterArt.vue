<script setup lang="ts">
import { computed } from 'vue'
import type { HomeChapterPicture } from '@/composables/useHomeChapterArt'

const props = withDefaults(defineProps<{ art: HomeChapterPicture; active?: boolean; lead?: boolean; panel?: boolean }>(), { active: true })
// Account for the painted object, not just its grid track: a regular 3:2
// illustration inside a 200px-high contain frame never paints wider than 300px.
const sizes = computed(() => {
  if (props.panel) return props.lead
    ? '(max-width: 960px) 96vw, min(20vw, 340px)'
    : '(max-width: 960px) 47vw, min(20vw, 340px)'
  return props.lead ? '(max-width: 1000px) 46vw, min(34vw, 570px)' : 'min(100vw, 300px)'
})
</script>

<template>
  <picture>
    <source v-if="art.avif" type="image/avif" :srcset="active ? art.avif : undefined" :sizes="sizes" />
    <img :srcset="active ? art.webp : undefined" :sizes="art.webp ? sizes : undefined" :src="active ? art.src : undefined"
      width="1536" height="1024" alt="" :loading="panel ? undefined : 'lazy'" decoding="async" draggable="false" />
  </picture>
</template>

<style scoped>
/* Leave the original img directly in the card's sizing grid / manga panel. */
picture { display:contents; }
</style>
