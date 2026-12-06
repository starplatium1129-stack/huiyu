<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, useAttrs, useId, watch } from 'vue'
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui'
import { canUseLiquidGlassMotion, glassOptics as vGlassOptics, prewarmGlassSurface } from '@/utils/fluidGlass'
import { prefersReducedMotion } from '@/utils/motionPreference'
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
let pointerId: number | undefined
let dragFrame = 0
let droplet: { thumb: HTMLElement; bounds: DOMRect; x: number; time: number; vx: number } | undefined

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

function thumbElement() {
  const raw = thumbRef.value
  return raw instanceof HTMLElement ? raw : raw?.$el ?? null
}

function prewarmThumb() {
  if (!props.disabled) prewarmGlassSurface(thumbElement())
}

function onDragMove(event: PointerEvent) {
  const state = droplet
  if (!state || event.pointerId !== pointerId) return
  const dt = Math.max(1, event.timeStamp - state.time)
  state.vx = .35 * (event.clientX - state.x) / dt + .65 * state.vx
  state.x = event.clientX
  state.time = event.timeStamp
  if (dragFrame) return
  dragFrame = requestAnimationFrame(() => {
    dragFrame = 0
    if (!canUseLiquidGlassMotion()) { endDrag(); return }
    const { x, bounds, vx } = state
    const over = x - Math.max(bounds.left, Math.min(bounds.right, x))
    const rubber = 4 * over / (4 + Math.abs(over))
    const sx = 1.32 + Math.min(1, Math.abs(vx) / 1.4) * .14
    const sy = 1.20 / Math.sqrt(sx / 1.32)
    state.thumb.style.setProperty('--studio-slider-thumb-pose', `translate3d(${rubber}px,0,0) scale(${sx},${sy})`)
  })
}

function endDrag(event?: PointerEvent) {
  if (event && event.pointerId !== pointerId) return
  pointerId = undefined
  dragging.value = false
  cancelAnimationFrame(dragFrame)
  dragFrame = 0
  droplet?.thumb.style.removeProperty('--studio-slider-thumb-pose')
  droplet = undefined
  window.removeEventListener('pointermove', onDragMove)
  window.removeEventListener('pointerup', endDrag)
  window.removeEventListener('pointercancel', endDrag)
}

function startDrag(event: PointerEvent) {
  if (props.disabled || prefersReducedMotion() || document.documentElement.dataset.reducedMotion === 'true'
    || pointerId !== undefined || event.button !== 0) return
  pointerId = event.pointerId
  dragging.value = true
  if (canUseLiquidGlassMotion()) {
    const thumb = thumbElement()
    const track = event.currentTarget instanceof HTMLElement && event.currentTarget.querySelector('.studio-slider-track')
    if (thumb && track) {
      droplet = { thumb, bounds: track.getBoundingClientRect(), x: event.clientX, time: event.timeStamp, vx: 0 }
      window.addEventListener('pointermove', onDragMove, { passive: true })
    }
  }
  window.addEventListener('pointerup', endDrag)
  window.addEventListener('pointercancel', endDrag)
}

function focusThumb() {
  if (props.disabled) return
  thumbElement()?.focus()
}

onBeforeUnmount(endDrag)
onDeactivated(endDrag)
watch(() => props.disabled, disabled => { if (disabled) endDrag() })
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
        @pointerenter="prewarmThumb"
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
