<template>
  <div class="director-resize-handle" :class="side" role="separator" tabindex="0" aria-orientation="vertical"
    :aria-label="side === 'materials' ? panelText('resizeAssets') : panelText('resizeInspector')" :aria-valuemin="side === 'materials' ? 240 : 280"
    :aria-valuemax="560" :aria-valuenow="Math.round(width)" :aria-valuetext="panelText('pixels', { value1: Math.round(width) })"
    @pointerdown="emit('start', $event)" @pointermove="emit('move', $event)" @pointerup="emit('finish', $event)"
    @pointercancel="emit('finish', $event)" @lostpointercapture="emit('finish', $event)" @keydown="emit('key', $event)"
    @click="emit('click', $event)" @dblclick="emit('reset', $event)" />
</template>
<script setup lang="ts">
import { drawingCanvasActionsText as panelText } from '@/i18n/drawingCanvasActions'
import { onBeforeUnmount } from 'vue'
defineProps<{ side: 'materials' | 'inspector'; width: number }>()
const emit = defineEmits<{ start: [event: PointerEvent]; move: [event: PointerEvent]; finish: [event?: PointerEvent]; click: [event: MouseEvent]; key: [event: KeyboardEvent]; reset: [event: MouseEvent] }>()
onBeforeUnmount(() => emit('finish'))
</script>
<style scoped>
.director-resize-handle { display: none; }
@media (min-width: 1024px) {
  .director-resize-handle { display: block; position: absolute; z-index: var(--z-raised); top: 0; bottom: 0; width: 16px; cursor: col-resize; touch-action: none; }
  .director-resize-handle.materials { --director-material-width: inherit; left: var(--director-material-width, 336px); }
  .director-resize-handle.inspector { --director-inspector-width: inherit; right: var(--director-inspector-width, 368px); }
  .director-resize-handle::after { content: ''; position: absolute; inset: 20% 6px; border-radius: var(--r-pill); background: transparent; transition: background var(--motion-hover); }
  .director-resize-handle:hover::after, .director-resize-handle:focus-visible::after { background: var(--text-secondary); }
  .director-resize-handle:focus-visible { outline: none; box-shadow: var(--focus-shadow); border-radius: var(--r-sm); }
}
</style>
