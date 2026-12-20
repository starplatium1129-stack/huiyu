<script setup lang="ts">
import { characterLibraryText as t } from '@/i18n/characterLibrary'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'

defineProps<{
  characterId: string
  active: 'profile' | 'scenes'
  scenePath?: '/popular-scenes' | '/scene-explorer'
}>()
</script>

<template>
  <nav class="character-context-nav studio-segments" role="navigation" data-fluid-glass :aria-label="t('characterNav')">
    <AnimatedSelection target="[aria-current='page']" />
    <RouterLink :to="{ path: '/character', query: { character: characterId } }" :aria-current="active === 'profile' ? 'page' : undefined">
      <ArchiveIcon name="character" />{{ t('profiles') }}
    </RouterLink>
    <RouterLink :to="{ path: scenePath || '/popular-scenes', query: { character: characterId } }" :aria-current="active === 'scenes' ? 'page' : undefined">
      <ArchiveIcon name="scene" />{{ t('characterScenes') }}
    </RouterLink>
  </nav>
</template>

<style scoped>
.character-context-nav { width:fit-content; flex-wrap:wrap; }
</style>
