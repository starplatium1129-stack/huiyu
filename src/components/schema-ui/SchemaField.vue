<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RadioGroupItem, RadioGroupRoot, ToggleGroupItem, ToggleGroupRoot } from 'reka-ui'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import type { UiField, UiFieldValue } from '../../../types/uiSchema'
import { uiFieldError } from './schemaForm'

const props = defineProps<{ field: UiField; id: string; value: UiFieldValue; disabled: boolean }>()
const emit = defineEmits<{ change: [value: UiFieldValue] }>()
const editError = ref<string>()
watch(() => props.value, () => { editError.value = undefined })
const error = computed(() => editError.value || uiFieldError(props.field, props.value))
const disabled = computed(() => props.disabled || props.field.disabled === true)
const describedBy = computed(() => [
  props.field.description && `${props.id}-help`, props.field.badge && `${props.id}-badge`, error.value && `${props.id}-error`,
].filter(Boolean).join(' ') || undefined)

function change(value: unknown) {
  if (disabled.value) return
  const message = uiFieldError(props.field, value)
  editError.value = message
  if (!message) emit('change', value as UiFieldValue)
}

const textValue = computed({
  get: () => typeof props.value === 'string' ? props.value : '',
  set: change,
})
const numberValue = computed(() => typeof props.value === 'number' && Number.isFinite(props.value) ? props.value : undefined)
const choiceValue = computed(() => typeof props.value === 'string' || typeof props.value === 'number' ? props.value : '')
const chipsValue = computed(() => Array.isArray(props.value) ? [...props.value] : [])
</script>

<template>
  <ToggleSwitch v-if="field.kind === 'toggle'" :id="id" :model-value="value === true" :disabled="disabled"
    :aria-describedby="describedBy" :aria-invalid="error ? 'true' : undefined" @update:model-value="change">
    {{ field.label }}
  </ToggleSwitch>
  <StudioSlider v-else-if="field.kind === 'slider'" :id="id" :label="field.label" :model-value="numberValue ?? field.defaultValue"
    :min="field.min" :max="field.max" :step="field.step" :unit="field.unit" :disabled="disabled"
    :aria-describedby="describedBy" :aria-invalid="error ? 'true' : undefined" @update:model-value="change" />
  <template v-else-if="field.kind === 'segmented'">
    <span :id="`${id}-label`" class="field-label">{{ field.label }}</span>
    <RadioGroupRoot :id="id" :model-value="choiceValue" :disabled="disabled" class="studio-segments schema-choice"
      :aria-labelledby="`${id}-label`" :aria-describedby="describedBy" :aria-invalid="error ? 'true' : undefined"
      @update:model-value="change">
      <RadioGroupItem v-for="option in field.options" :key="option.value" :value="option.value"
        :disabled="option.disabled" class="studio-segment">{{ option.label }}</RadioGroupItem>
    </RadioGroupRoot>
  </template>
  <template v-else-if="field.kind === 'chips'">
    <span :id="`${id}-label`" class="field-label">{{ field.label }}</span>
    <ToggleGroupRoot :id="id" type="multiple" :model-value="chipsValue" :disabled="disabled" class="schema-choice"
      :aria-labelledby="`${id}-label`" :aria-describedby="describedBy" :aria-invalid="error ? 'true' : undefined"
      @update:model-value="change">
      <ToggleGroupItem v-for="option in field.options" :key="option.value" :value="option.value"
        :disabled="option.disabled" class="btn btn-quiet btn-sm schema-chip">{{ option.label }}</ToggleGroupItem>
    </ToggleGroupRoot>
  </template>
  <template v-else>
    <label :for="id">{{ field.label }}</label>
    <StudioSelect v-if="field.kind === 'select'" :id="id" :label="field.label" :options="field.options" :model-value="choiceValue"
      :disabled="disabled" :aria-describedby="describedBy" :aria-invalid="error ? 'true' : undefined" @update:model-value="change" />
    <input v-else-if="field.kind === 'number'" :id="id" class="input" type="number" :value="numberValue" :disabled="disabled"
      :min="field.min" :max="field.max" :step="field.step" :aria-describedby="describedBy"
      :aria-invalid="error ? 'true' : undefined" @change="change(($event.target as HTMLInputElement).valueAsNumber)" />
    <textarea v-else-if="field.kind === 'textarea'" :id="id" v-model="textValue" class="input" :placeholder="field.placeholder"
      :maxlength="field.maxLength" :disabled="disabled" :aria-describedby="describedBy" :aria-invalid="error ? 'true' : undefined" />
    <input v-else-if="field.kind === 'text'" :id="id" v-model="textValue" class="input" :placeholder="field.placeholder"
      :maxlength="field.maxLength" :disabled="disabled" :aria-describedby="describedBy" :aria-invalid="error ? 'true' : undefined" />
  </template>
  <span v-if="field.badge" :id="`${id}-badge`" class="schema-badge" :data-tone="field.badge.kind">{{ field.badge.label }}</span>
  <p v-if="field.description" :id="`${id}-help`" class="field-help">{{ field.description }}</p>
  <p v-if="error" :id="`${id}-error`" class="schema-field-error" role="status">{{ error }}</p>
</template>

<style scoped>
.schema-choice { display: flex; flex-wrap: wrap; gap: var(--s-1); }
.schema-choice .studio-segment[data-state='checked'] { background: var(--bg-elevated); color: var(--text-primary); box-shadow: var(--selection-shadow); }
.schema-chip[data-state='on'] { border-color: var(--accent); background: var(--accent-soft); color: var(--text-primary); }
.schema-field-error { color: var(--danger-text); font-size: var(--fs-label); margin: 0; }
.schema-badge { justify-self: start; border-radius: var(--r-pill); padding: var(--s-1) var(--s-2); background: var(--bg-elevated); color: var(--info-text); font-size: var(--fs-label-xs); }
.schema-badge[data-tone='danger'] { color: var(--danger-text); }
</style>
