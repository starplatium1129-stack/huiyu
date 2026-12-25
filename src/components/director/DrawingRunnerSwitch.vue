<script setup lang="ts">
import { availableDrawingModelsText } from '@/i18n/availableDrawingModels'
import { drawingInspectorText as panelText } from '@/i18n/drawingInspector'
import { computed } from 'vue'
import { findRunnerCounterpart, isSdCppModelId, type NativeRunnerMode } from '@/storage/nativeRunnerMode'

const props = defineProps<{
  modelId: string
  models: ReadonlyArray<{ id: string; available?: boolean }>
  busy?: boolean
}>()
const emit = defineEmits<{ select: [id: string, mode: NativeRunnerMode] }>()
const currentMode = computed<NativeRunnerMode>(() => isSdCppModelId(props.modelId) ? 'sdcpp' : 'python')
const alternateMode = computed<NativeRunnerMode>(() => currentMode.value === 'sdcpp' ? 'python' : 'sdcpp')
const alternate = computed(() => findRunnerCounterpart(props.modelId, props.models, alternateMode.value))
const label = computed(() => ({ sdcpp: availableDrawingModelsText('native'), python: 'Python' }))
function selectCounterpart() {
  const target = alternate.value
  if (!props.busy && target?.available === true) emit('select', target.id, alternateMode.value)
}
</script>

<template>
  <div class="drawing-runner-settings" role="group" :aria-label="panelText('runner')">
    <div class="drawing-runner-current">
      <span class="drawing-runner-label">{{ panelText('runner') }}</span>
      <code class="drawing-runner-pill">{{ label[currentMode] }}</code>
    </div>
    <button v-if="alternate?.available === true" type="button" class="btn btn-quiet btn-sm drawing-runner-action" :disabled="busy" @click="selectCounterpart">
      {{ panelText('useRunner', { value1: label[alternateMode] }) }}
    </button>
    <RouterLink v-else-if="alternate?.available === false" class="btn btn-quiet btn-sm drawing-runner-action"
      :to="{ path: '/control', query: { engine: 'native', model: alternate.id } }">
      {{ panelText('prepareRunner', { value1: label[alternateMode] }) }}
    </RouterLink>
    <small v-else class="drawing-runner-note">{{ alternate ? panelText('unconfirmed') : panelText('notAvailable') }}</small>
  </div>
</template>

<style scoped>
.drawing-runner-settings {
  display: flex; align-items: center; justify-content: space-between;
  gap: var(--s-2); color: var(--text-secondary); font-size: var(--fs-label-sm); min-inline-size: 0;
}
.drawing-runner-current { display: grid; gap: 2px; min-inline-size: 0; }
.drawing-runner-label { color: var(--text-secondary); line-height: var(--lh-tight); }
.drawing-runner-pill {
  width: fit-content; color: var(--text-muted); font-family: var(--font-mono);
  font-size: var(--fs-label-xs);
}
.drawing-runner-action { flex-shrink: 0; white-space: nowrap; }
.drawing-runner-note { color: var(--text-muted); font-size: var(--fs-label-xs); text-align: right; }
</style>
