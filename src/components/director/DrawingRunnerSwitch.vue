<script setup lang="ts">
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
  <div class="drawing-runner-settings" role="group" aria-label="模型运行核心">
    <span>当前核心：{{ label[currentMode] }}</span>
    <button v-if="alternate?.available === true" type="button" class="btn btn-quiet btn-sm" :disabled="busy" @click="selectCounterpart">
      用 {{ label[alternateMode] }} 运行同款模型
    </button>
    <RouterLink v-else-if="alternate?.available === false" class="btn btn-quiet btn-sm"
      :to="{ path: '/control', query: { engine: 'native', model: alternate.id } }">
      准备同款 {{ label[alternateMode] }} 模型
    </RouterLink>
    <small v-else>{{ alternate ? '同款模型的就绪状态尚未确认。' : '没有另一核心的同款模型，可在基础模型中另选。' }}</small>
  </div>
</template>

<style scoped>
.drawing-runner-settings { display: grid; justify-items: start; gap: var(--s-2); color: var(--text-secondary); }
</style>
