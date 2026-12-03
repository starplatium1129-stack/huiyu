<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useAttrs, useId } from 'vue'
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import '@/assets/css/components/studio-slider.css'

defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  min?: number
  max?: number
  step?: number
  label?: string
  ariaLabel?: string
  unit?: string
  formatValue?: (value: number) => string
  valueText?: string
  showValue?: boolean
  minLabel?: string
  maxLabel?: string
  disabled?: boolean
  id?: string
  compact?: boolean
  character?: string
}>(), {
  min: 0,
  max: 100,
  step: 1,
  label: '',
  ariaLabel: '',
  unit: '',
  formatValue: undefined,
  valueText: undefined,
  showValue: undefined,
  minLabel: '',
  maxLabel: '',
  disabled: false,
  id: '',
  compact: false,
  character: '',
})

const modelValue = defineModel<number>({ required: true })
const emit = defineEmits<{ change: [value: number] }>()

const attrs = useAttrs()
const generatedId = useId()
const inputId = computed(() => props.id || generatedId)
const labelId = computed(() => `${inputId.value}-label`)
const thumbRef = ref<{ $el?: HTMLElement } | HTMLElement | null>(null)
const dragging = ref(false)

const wrapperClass = computed(() => attrs.class)
const wrapperStyle = computed(() => attrs.style as Record<string, string> | string | undefined)
const thumbAttrs = computed(() => {
  const { class: _class, style: _style, id: _id, ...rest } = attrs
  return rest
})

const sliderValues = computed(() => [modelValue.value])

const displayValue = computed(() => {
  if (props.formatValue) return props.formatValue(modelValue.value)
  return `${modelValue.value}${props.unit}`
})

const computedValueText = computed(() => props.valueText ?? (props.unit || props.formatValue ? displayValue.value : undefined))
const shouldShowValue = computed(() => props.showValue ?? Boolean(props.label || props.unit || props.formatValue))

function onSliderUpdate(values: number[] | undefined) {
  const next = values?.[0]
  if (typeof next === 'number' && Number.isFinite(next)) modelValue.value = next
}

function onSliderCommit(values: number[]) {
  const next = values[0]
  if (typeof next === 'number' && Number.isFinite(next)) emit('change', next)
}

function endDrag() {
  dragging.value = false
  window.removeEventListener('pointerup', endDrag)
  window.removeEventListener('pointercancel', endDrag)
}

function startDrag(event: PointerEvent) {
  if (props.disabled || event.button !== 0) return
  dragging.value = true
  window.addEventListener('pointerup', endDrag, { once: true })
  window.addEventListener('pointercancel', endDrag, { once: true })
}

function focusThumb() {
  if (props.disabled) return
  const raw = thumbRef.value
  const el = raw instanceof HTMLElement ? raw : raw?.$el
  el?.focus()
}

onBeforeUnmount(endDrag)
</script>

<template>
  <div
    class="studio-slider"
    :class="[wrapperClass, { 'is-disabled': disabled, 'is-compact': compact, 'is-dragging': dragging }]"
    :style="wrapperStyle"
    :data-character="character || undefined"
  >
    <div v-if="label || $slots.label || shouldShowValue || $slots.value" class="studio-slider-header">
      <label v-if="label || $slots.label" :id="labelId" class="studio-slider-label" :for="inputId" @click.prevent="focusThumb">
        <slot name="label">{{ label }}</slot>
      </label>
      <output v-if="shouldShowValue || $slots.value" class="studio-slider-value" :for="inputId">
        <slot name="value" :value="modelValue" :formatted="displayValue">{{ displayValue }}</slot>
      </output>
    </div>

    <div class="studio-slider-row">
      <SliderRoot
        class="studio-slider-root"
        :class="{ 'studio-slider-compact': compact, 'is-dragging': dragging }"
        :model-value="sliderValues"
        :min="min"
        :max="max"
        :step="step"
        :disabled="disabled"
        @update:model-value="onSliderUpdate"
        @value-commit="onSliderCommit"
        @pointerdown="startDrag"
      >
        <SliderTrack class="studio-slider-track">
          <SliderRange class="studio-slider-range" />
        </SliderTrack>
        <SliderThumb
          ref="thumbRef"
          :id="inputId"
          v-bind="thumbAttrs"
          class="studio-slider-thumb"
          :class="{ 'is-dragging': dragging }"
          :data-fluid-glass="dragging && !disabled ? 'clear' : undefined"
          :data-glass-droplet="dragging && !disabled ? '' : undefined"
          data-liquid-only
          v-glass-optics="dragging && !disabled"
          :aria-label="!label && !$slots.label ? (ariaLabel || undefined) : undefined"
          :aria-labelledby="label || $slots.label ? labelId : undefined"
          :aria-valuetext="computedValueText"
        />
      </SliderRoot>
      <slot name="actions" />
    </div>

    <div v-if="minLabel || maxLabel" class="studio-slider-ends" aria-hidden="true">
      <span>{{ minLabel }}</span>
      <span>{{ maxLabel }}</span>
    </div>
  </div>
</template>
