<template>
  <header id="control-section-intro" class="control-intro" data-route-arrive>
    <div class="control-intro-copy" v-content-motion:fade="title">
      <p v-if="group" class="control-eyebrow">
        <ArchiveIcon name="folder" aria-hidden="true" />
        <span>{{ group }}</span>
      </p>
      <div class="control-intro-heading">
        <span v-if="icon" class="control-intro-icon" aria-hidden="true"><ArchiveIcon :name="icon" /></span>
        <h1 id="control-section-heading" tabindex="-1">{{ title }}</h1>
      </div>
      <p v-if="description" class="control-description">{{ description }}</p>
    </div>
    <div class="control-intro-actions"><slot name="actions" /></div>
  </header>
</template>
<script setup lang="ts">
import ArchiveIcon, { type ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'

defineProps<{ title: string; description?: string; group: string; icon?: ArchiveIconName }>()
</script>
