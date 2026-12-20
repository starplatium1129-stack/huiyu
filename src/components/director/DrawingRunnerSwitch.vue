<script setup lang="ts">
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
const label = { sdcpp: 'sd.cpp', python: 'Python' }
function selectCounterpart() {
  const target = alternate.value
  if (!props.busy && target?.available === true) emit('select', target.id, alternateMode.value)
}
</script>

<template>
  <div class="drawing-runner-settings" role="group" :aria-label="panelText('runner')">
    <span>{{ panelText('currentRunner', { value1: label[currentMode] }) }}</span>
    <button v-if="alternate?.available === true" type="button" class="btn btn-quiet btn-sm" :disabled="busy" @click="selectCounterpart">
      {{ panelText('useRunner', { value1: label[alternateMode] }) }}
    </button>
    <RouterLink v-else-if="alternate?.available === false" class="btn btn-quiet btn-sm"
      :to="{ path: '/control', query: { engine: 'native', model: alternate.id } }">
      {{ panelText('prepareRunner', { value1: label[alternateMode] }) }}
    </RouterLink>
    <small v-else>{{ alternate ? panelText('unconfirmed') : panelText('notAvailable') }}</small>
  </div>
</template>

<style scoped>
.drawing-runner-settings { display: grid; justify-items: start; gap: var(--s-2); color: var(--text-secondary); }
</style>
