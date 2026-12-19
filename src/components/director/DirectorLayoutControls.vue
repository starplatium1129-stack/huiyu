<template>
  <div class="director-layout-controls" role="group" :aria-label="t('sidebarVisibility')">
    <button id="director-materials-toggle" class="btn btn-ghost btn-sm" type="button" :aria-pressed="!collapsed.materials" :aria-expanded="!collapsed.materials" aria-controls="drawing-materials" @click="$emit('toggle', 'materials')"><ArchiveIcon name="manager" /><span class="studio-control-label">{{ t('materialsShort') }}</span></button>
    <button class="btn btn-ghost btn-sm" type="button" :aria-pressed="!collapsed.inspector" :aria-expanded="!collapsed.inspector" aria-controls="drawing-inspector" @click="$emit('toggle', 'inspector')"><ArchiveIcon name="gear" /><span class="studio-control-label">{{ t('settingsShort') }}</span></button>
  </div>
</template>
<script setup lang="ts">
import { drawingText as t } from '@/i18n/drawing'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
defineProps<{ collapsed: { materials: boolean; inspector: boolean } }>()
defineEmits<{ toggle: [side: 'materials' | 'inspector'] }>()
</script>
<style scoped>
.director-layout-controls { display:none; gap:8px; }
button[aria-pressed=true] { color:var(--text-primary); border-color:var(--border-strong); }
@media (min-width:1024px) { .director-layout-controls { display:flex; } }
</style>
