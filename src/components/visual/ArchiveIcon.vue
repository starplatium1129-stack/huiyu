<template>
  <svg
    class="archive-icon"
    :data-icon="name"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.65"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path v-for="(path, index) in def.paths" :key="index" :d="path" />
  </svg>
</template>

<script lang="ts">
import type { ArchiveIconDef } from './icons/types.ts'
import { navDefs } from './icons/nav.ts'
import { statusDefs } from './icons/status.ts'
import { emotionDefs } from './icons/emotion.ts'
import { characterDefs } from './icons/character.ts'
import { cameraDefs } from './icons/camera.ts'
import { lightingDefs } from './icons/lighting.ts'
import { compositionDefs } from './icons/composition.ts'
import { motifDefs } from './icons/motif.ts'
import { toolDefs } from './icons/tool.ts'

const ICON_DEFS = {
  ...navDefs,
  ...statusDefs,
  ...emotionDefs,
  ...characterDefs,
  ...cameraDefs,
  ...lightingDefs,
  ...compositionDefs,
  ...motifDefs,
  ...toolDefs,
} satisfies Record<string, ArchiveIconDef>

export type { ArchiveIconName } from './icons/types.ts'
</script>

<script setup lang="ts">
import { computed } from 'vue'
import type { ArchiveIconName } from './icons/types.ts'
const props = defineProps<{ name: ArchiveIconName; definition?: ArchiveIconDef }>()
// 老存档中的图标名可能已失效；文字和操作仍应正常呈现。
const def = computed(() => props.definition ?? (Object.hasOwn(ICON_DEFS, props.name) ? ICON_DEFS[props.name] : statusDefs.info))
</script>


<style scoped>
@reference "../../assets/css/tailwind.css";
/* Retain the primitive's scoped defaults: parent icon rules rely on this cascade. */
.archive-icon { @apply tw:inline-block tw:w-[1em] tw:h-[1em] tw:flex-none tw:[vertical-align:-.14em] tw:pointer-events-none; stroke-width:var(--icon-stroke,1.65); }
</style>
