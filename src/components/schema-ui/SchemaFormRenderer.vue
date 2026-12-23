<script setup lang="ts">
import { computed, useId } from 'vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SchemaField from './SchemaField.vue'
import { fillUiFormDefaults, isUiFieldVisible, isUiFormSchema, readFormValue } from './schemaForm'
import type { UiField, UiFieldValue, UiFormSchema, UiFormValues } from '../../../types/uiSchema'
import { tSchemaUi } from '@/i18n/schemaUi'

const props = defineProps<{
  schema: UiFormSchema
  modelValue: UiFormValues
  // Context (e.g. active engine) drives visibility without becoming saved form data.
  context?: UiFormValues
  disabled?: boolean
  groupClass?: string
  groupContentClass?: string
}>()
const emit = defineEmits<{
  'update:modelValue': [value: UiFormValues]
  change: [key: string, value: UiFieldValue]
}>()
const instanceId = useId()
const validSchema = computed(() => isUiFormSchema(props.schema))
const values = computed(() => validSchema.value ? fillUiFormDefaults(props.schema, props.modelValue) : {})
const visibility = computed(() => ({ ...props.context, ...values.value }))
const rows = computed(() => validSchema.value ? props.schema.filter(row => isUiFieldVisible(row.visibleWhen, visibility.value)) : [])
const disabled = computed(() => props.disabled === true)
const fieldId = (field: UiField) => field.id ?? `${instanceId}-${field.key}`
const visibleFields = (fields: readonly UiField[]) => fields.filter(field => isUiFieldVisible(field.visibleWhen, visibility.value))
const valueFor = (field: UiField) => readFormValue(values.value, field.key) ?? field.defaultValue

function change(field: UiField, value: UiFieldValue) {
  const snapshot = { ...values.value, [field.key]: value }
  emit('update:modelValue', snapshot)
  emit('change', field.key, value)
}
</script>

<template>
  <p v-if="!validSchema" class="field-help" role="status">{{ tSchemaUi('invalidSchema') }}</p>
  <template v-for="row in rows" :key="row.key">
    <template v-if="row.kind === 'group'">
      <details v-if="row.collapsible" :class="groupClass" :open="row.initiallyOpen || undefined">
        <StudioDisclosureSummary>{{ row.label }}</StudioDisclosureSummary>
        <div :class="groupContentClass" data-disclosure-content>
          <SchemaField v-for="field in visibleFields(row.fields)" :id="fieldId(field)" :key="field.key"
            :field="field" :value="valueFor(field)" :disabled="disabled" @change="change(field, $event)" />
        </div>
      </details>
      <fieldset v-else :class="groupClass" :disabled="disabled">
        <legend>{{ row.label }}</legend>
        <div :class="groupContentClass">
          <SchemaField v-for="field in visibleFields(row.fields)" :id="fieldId(field)" :key="field.key"
            :field="field" :value="valueFor(field)" :disabled="disabled" @change="change(field, $event)" />
        </div>
      </fieldset>
    </template>
    <SchemaField v-else :id="fieldId(row)" :field="row" :value="valueFor(row)" :disabled="disabled" @change="change(row, $event)" />
  </template>
</template>
