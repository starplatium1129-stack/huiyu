<template>
  <form class="inference-perf-card" aria-labelledby="inference-perf-title" @submit.prevent="emit('save')">
    <div class="inference-card-head">
      <h3 id="inference-perf-title">{{ inferencePerformanceFormText('title') }}</h3>
      <button class="btn btn-quiet btn-sm" type="button" :disabled="probing || loading" @click="emit('diagnose')">
        <ArchiveIcon name="health" />
        {{ probing ? inferencePerformanceFormText('probing') : probe ? inferencePerformanceFormText('reprobe') : inferencePerformanceFormText('detect') }}
      </button>
    </div>

    <div class="inference-memory-grid">
      <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('memoryPolicy')">
        <legend class="inference-legend">{{ inferencePerformanceFormText('animaMemory') }}</legend>
        <div class="studio-segments studio-segments--compact" role="radiogroup" :aria-label="inferencePerformanceFormText('animaPolicy')">
          <AnimatedSelection target="[aria-checked='true']" />
          <button
            v-for="opt in animaMemorySegments"
            :key="opt.value"
            type="button"
            role="radio"
            :tabindex="memoryPolicy === opt.value ? 0 : -1"
            :aria-checked="memoryPolicy === opt.value"
            :disabled="controlsLocked || isOverridden('memoryPolicy')"
            @click="memoryPolicy = opt.value"
          >{{ opt.label }}</button>
        </div>
      </fieldset>

      <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('adapterMemoryPolicy')">
        <legend class="inference-legend">{{ inferencePerformanceFormText('otherMemory') }}</legend>
        <div class="studio-segments studio-segments--compact" role="radiogroup" :aria-label="inferencePerformanceFormText('otherPolicy')">
          <AnimatedSelection target="[aria-checked='true']" />
          <button
            v-for="opt in adapterMemorySegments"
            :key="opt.value"
            type="button"
            role="radio"
            :tabindex="adapterMemoryPolicy === opt.value ? 0 : -1"
            :aria-checked="adapterMemoryPolicy === opt.value"
            :disabled="controlsLocked || isOverridden('adapterMemoryPolicy')"
            @click="adapterMemoryPolicy = opt.value"
          >{{ opt.label }}</button>
        </div>
      </fieldset>
    </div>

    <div v-if="probe" class="inference-probe-strip" role="status">
      <span class="inference-chip">
        <ArchiveIcon name="success" />
        {{ inferenceDeviceLabel(probe) }}
      </span>
      <span v-if="probe.probe.accelerationCapabilities" class="inference-chip">{{ inferencePerformanceFormText('recommendation', { value: accelerationShortLabel(probe.probe.accelerationCapabilities.recommended) }) }}
      </span>
    </div>
    <p v-if="probeError" role="alert" class="inference-inline-error">{{ probeError }}</p>

    <details class="inference-acceleration" :open="showPythonAcceleration">
      <StudioDisclosureSummary>
        <span>{{ inferencePerformanceFormText('pythonTiers') }}</span>
        <span class="inference-chip inference-summary-meta">{{ accelerationShortLabel(acceleration) }}</span>
      </StudioDisclosureSummary>
      <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('acceleration')">
        <legend class="inference-legend">{{ inferencePerformanceFormText('animaAcceleration') }}</legend>
        <div class="studio-segments inference-accel-grid" role="radiogroup" :aria-label="inferencePerformanceFormText('animaTiers')">
          <AnimatedSelection target="[aria-checked='true']" />
          <StudioTooltip v-for="tier in accelerationTiers" :key="tier.value" :content="tierDisabledReason(tier.value) || tier.tooltip" anchor>
            <button
              type="button"
              role="radio"
              class="inference-tier-btn"
              :tabindex="accelerationTabindex(tier.value)"
              :aria-checked="acceleration === tier.value"
              :disabled="controlsLocked || isOverridden('acceleration') || !!tierDisabledReason(tier.value)"
              @click="acceleration = tier.value"
            >
              <span class="inference-tier-name">{{ tier.label }}</span>
              <span class="inference-tier-tag">{{ tierTag(tier) }}</span>
            </button>
          </StudioTooltip>
        </div>
        <p class="inference-core-note">{{ inferencePerformanceFormText('scope') }}</p>
        <div v-if="isLegacyAcceleration" class="inference-legacy-row">
          <span>{{ inferencePerformanceFormText('legacy') }}<code>{{ accelerationShortLabel(acceleration) }}</code></span>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="controlsLocked || isOverridden('acceleration')" @click="acceleration = 'auto'">{{ inferencePerformanceFormText('switchAuto') }}</button>
        </div>
      </fieldset>
    </details>
  </form>
</template>

<script setup lang="ts">
import { inferencePerformanceFormText } from '@/i18n/inferencePerformanceForm'

import { computed } from 'vue'
import type { AnimaAcceleration } from '@/types/anima'
import type { InferenceProbeResponse, InferenceSettings } from '@/types/generation'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { accelerationShortLabel, inferenceDeviceLabel } from './inferenceHardwareLabels'

const props = defineProps<{
  controlsLocked: boolean
  overrides: string[]
  showPythonAcceleration: boolean
  probe: InferenceProbeResponse | null
  probing: boolean
  loading: boolean
  probeError: string
}>()
const memoryPolicy = defineModel<InferenceSettings['memoryPolicy']>('memoryPolicy', { required: true })
const adapterMemoryPolicy = defineModel<InferenceSettings['adapterMemoryPolicy']>('adapterMemoryPolicy', { required: true })
const acceleration = defineModel<AnimaAcceleration>('acceleration', { required: true })
const emit = defineEmits<{ save: []; diagnose: [] }>()
const isOverridden = (key: string) => props.overrides.includes(key)

interface AccelerationTier {
  value: AnimaAcceleration
  label: string
  tag: string
  tooltip: string
}
const accelerationTiers = computed<readonly AccelerationTier[]>(() => [
  { value: 'auto', label: inferencePerformanceFormText('auto'), tag: inferencePerformanceFormText('recommended'), tooltip: inferencePerformanceFormText('autoHint') },
  { value: 'compiled-fused-sage', label: inferencePerformanceFormText('fast'), tag: inferencePerformanceFormText('fastTag'), tooltip: inferencePerformanceFormText('fastHint') },
  { value: 'compiled-fused', label: inferencePerformanceFormText('compiled'), tag: inferencePerformanceFormText('general'), tooltip: inferencePerformanceFormText('compileHint') },
  { value: 'native', label: inferencePerformanceFormText('compatible'), tag: inferencePerformanceFormText('sketch'), tooltip: inferencePerformanceFormText('nativeHint') },
])

const isLegacyAcceleration = computed(() => acceleration.value === 'sage' || acceleration.value === 'compiled-sage')

function accelerationTabindex(value: AnimaAcceleration): number {
  if (acceleration.value === value) return 0
  if (isLegacyAcceleration.value && value === 'auto') return 0
  return -1
}

function tierDisabledReason(value: AnimaAcceleration): string {
  const caps = props.probe?.probe.accelerationCapabilities
  if (!caps || value === 'auto' || value === 'native') return ''
  if (value === 'compiled-fused-sage' && !caps.sage) {
    return caps.computeCapability && (caps.computeCapability[0] !== 8 || caps.computeCapability[1] !== 9)
      ? inferencePerformanceFormText('notSm89')
      : inferencePerformanceFormText('missingSage')
  }
  if (value === 'compiled-fused' && !caps.compiledFused) {
    return !caps.triton ? inferencePerformanceFormText('missingTriton') : inferencePerformanceFormText('ampereRequired')
  }
  return ''
}

function tierTag(tier: AccelerationTier): string {
  if (tier.value === 'auto') {
    const rec = props.probe?.probe.accelerationCapabilities?.recommended
    if (rec === 'compiled-fused-sage') return inferencePerformanceFormText('autoFast')
    if (rec === 'compiled-fused') return inferencePerformanceFormText('autoCompiled')
    if (rec === 'native') return inferencePerformanceFormText('autoCompatible')
  }
  return tier.tag
}

const animaMemorySegments = computed(() => [
  { value: 'auto', label: inferencePerformanceFormText('auto') },
  { value: 'resident', label: inferencePerformanceFormText('resident') },
  { value: 'offload', label: inferencePerformanceFormText('offload') },
] as const)
const adapterMemorySegments = computed(() => [
  { value: 'offload', label: inferencePerformanceFormText('offload') },
  { value: 'resident', label: inferencePerformanceFormText('resident') },
] as const)
</script>

<style scoped>
.inference-group > .inference-core-note { margin-block-start: var(--s-2); }
.inference-acceleration {
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  transition: border-color var(--motion-hover) var(--ease-out);
}
.inference-acceleration:hover,
.inference-acceleration[open] { border-color: var(--border-strong); }
.inference-acceleration > summary {
  cursor: pointer;
  min-height: var(--control-height-sm);
  padding: var(--s-2) var(--s-3);
  font-size: var(--fs-label-sm);
  font-weight: 500;
  color: var(--text-secondary);
}
.inference-acceleration[open] > summary { color: var(--text-primary); }
.inference-acceleration > fieldset {
  margin: 0;
  padding: var(--s-3);
  border-top: 1px solid var(--border-soft);
}
.inference-settings .inference-acceleration::details-content { transition: none; }

.inference-settings .inference-accel-grid.studio-segments[role] {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.inference-accel-grid :deep(.studio-tooltip-anchor[data-anchor]) {
  display: flex;
  align-items: stretch;
  width: 100%;
}
.inference-settings .inference-accel-grid.studio-segments[role] button.inference-tier-btn {
  flex-direction: column;
  gap: 2px;
  padding: var(--s-2);
  min-height: var(--s-7);
  width: 100%;
}
.inference-tier-name { font-size: var(--fs-label-sm); font-weight: 600; line-height: var(--lh-tight); }
.inference-tier-tag { font-size: var(--fs-label-xs); font-weight: 400; color: var(--text-secondary); line-height: var(--lh-tight); font-variant-numeric: tabular-nums; }
.inference-tier-btn[aria-checked='true'] .inference-tier-tag { color: var(--text-primary); }
.inference-tier-btn:disabled .inference-tier-name,
.inference-tier-btn:disabled .inference-tier-tag { color: var(--text-disabled); }

.inference-legacy-row {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2);
  padding: var(--s-2) var(--s-3); border-radius: var(--r-sm);
  background: var(--bg-surface); border: 1px solid var(--border-soft);
  font-size: var(--fs-label-xs); color: var(--text-secondary);
}
.inference-legacy-row code { font-family: var(--font-mono); color: var(--text-primary); }

.inference-memory-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-4); }
.inference-probe-strip { display: flex; flex-wrap: wrap; gap: var(--s-2); padding-top: var(--s-2); border-top: 1px solid var(--border-soft); }

summary { cursor: pointer; min-height: var(--control-height); align-content: center; color: var(--text-primary); }
.inference-settings .btn { flex-shrink: 0; white-space: nowrap; }

@container (max-width: 640px) {
  .inference-settings .inference-accel-grid.studio-segments[role] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .inference-memory-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
