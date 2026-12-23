<template>
  <fieldset class="model-calibration-fields" :disabled="disabled || !parameters.length">
    <legend>{{ title }}</legend>
    <label>{{ tStageAvatarControls('calibrationParamLabel', { title }) }}
      <StudioSelect :model-value="binding.id" :disabled="disabled || !parameters.length" :label="tStageAvatarControls('calibrationParamLabel', { title })"
        :options="parameterOptions"
        @update:model-value="(value) => $emit('update', { ...binding, id: String(value) }, true)" />
    </label>
    <template v-if="binding.id">
      <p v-if="range">{{ tStageAvatarControls('calibrationRange', { min: range.min, max: range.max, default: range.default }) }}</p>
      <div class="model-endpoints">
        <label>{{ tStageAvatarControls('calibrationClosed') }} <input class="input" :value="binding.closed" type="number" step="any" :min="range?.min" :max="range?.max" :aria-label="tStageAvatarControls('calibrationClosedAria', { title })" @input="$emit('update', { ...binding, closed: ($event.target as HTMLInputElement).valueAsNumber }, false)" /></label>
        <label>{{ tStageAvatarControls('calibrationOpen') }} <input class="input" :value="binding.open" type="number" step="any" :min="range?.min" :max="range?.max" :aria-label="tStageAvatarControls('calibrationOpenAria', { title })" @input="$emit('update', { ...binding, open: ($event.target as HTMLInputElement).valueAsNumber }, false)" /></label>
      </div>
    </template>
  </fieldset>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import type { CalibrationBinding, ModelParameter } from '@/live2d/modelInspector'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import { tStageAvatarControls } from '@/i18n/stageAvatarControls'
const props = defineProps<{ title: string; binding: CalibrationBinding; parameters: ModelParameter[]; disabled?: boolean }>()
defineEmits<{ update: [value: CalibrationBinding, select: boolean] }>()
const parameterOptions = computed(() => [{ value: '', label: tStageAvatarControls('calibrationKeepAuthor') },
  ...props.parameters.map(parameter => ({ value: parameter.id, label: parameter.id }))])
const range = computed(() => props.parameters.find(item => item.id === props.binding.id))
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
/* 原生 <select> 已迁移为 StudioSelect：外观由组件统一提供；布局（宽度/最小高度）落在 wrapper。 */
.model-calibration-fields .studio-select-wrapper { @apply tw:w-full tw:min-h-[40px]; }
</style>
