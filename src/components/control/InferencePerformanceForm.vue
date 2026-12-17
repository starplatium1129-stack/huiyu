<template>
  <form class="inference-perf-card" aria-labelledby="inference-perf-title" @submit.prevent="emit('save')">
    <div class="inference-card-head">
      <h3 id="inference-perf-title">性能与加速</h3>
      <button class="btn btn-quiet btn-sm" type="button" :disabled="probing || loading" @click="emit('diagnose')">
        <ArchiveIcon name="health" />
        {{ probing ? '探测中…' : probe ? '重测硬件' : '探测显卡' }}
      </button>
    </div>

    <div class="inference-memory-grid">
      <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('memoryPolicy')">
        <legend class="inference-legend">Anima 显存</legend>
        <div class="studio-segments studio-segments--compact" role="radiogroup" aria-label="Anima 显存策略">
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
        <legend class="inference-legend">MOSS / Qwen / 视频显存</legend>
        <div class="studio-segments studio-segments--compact" role="radiogroup" aria-label="其他模型显存策略">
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
      <span v-if="probe.probe.accelerationCapabilities" class="inference-chip">
        Python Anima 推荐：{{ accelerationShortLabel(probe.probe.accelerationCapabilities.recommended) }}
      </span>
    </div>
    <p v-if="probeError" role="alert" class="inference-inline-error">{{ probeError }}</p>

    <details class="inference-acceleration" :open="showPythonAcceleration">
      <StudioDisclosureSummary>
        <span>Python 版 Anima 加速档位</span>
        <span class="inference-chip inference-summary-meta">{{ accelerationShortLabel(acceleration) }}</span>
      </StudioDisclosureSummary>
      <fieldset class="inference-group" :disabled="controlsLocked || isOverridden('acceleration')">
        <legend class="inference-legend">Anima 加速</legend>
        <div class="studio-segments inference-accel-grid" role="radiogroup" aria-label="Anima 加速档位">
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
        <p class="inference-core-note">这些 PyTorch 档位用于 Python 版 Anima。零 Python 模型用 sd.cpp 原生运行，支持 CUDA SageAttention、MOSS Spectrum 与 Anima EasyCache。</p>
        <div v-if="isLegacyAcceleration" class="inference-legacy-row">
          <span>当前沿用旧档位：<code>{{ accelerationShortLabel(acceleration) }}</code></span>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="controlsLocked || isOverridden('acceleration')" @click="acceleration = 'auto'">
            切到自动优选
          </button>
        </div>
      </fieldset>
    </details>
  </form>
</template>

<script setup lang="ts">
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
const accelerationTiers: readonly AccelerationTier[] = [
  { value: 'auto', label: '自动', tag: '推荐', tooltip: '自动检测显卡与内核，匹配本机最快档位' },
  { value: 'compiled-fused-sage', label: '极速', tag: '40系 · ~2×', tooltip: '编译 + SageAttention + LoRA 融合（需 RTX 40 系）' },
  { value: 'compiled-fused', label: '编译', tag: '通用加速', tooltip: '编译 + LoRA 融合（30/40/50 系 CUDA + Triton）' },
  { value: 'native', label: '兼容', tag: '构图/草图', tooltip: '原生计算；使用草图控制或 AMD/Intel 显卡时选择' },
]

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
      ? '当前显卡非 RTX 40 系（SM89）'
      : '当前运行库未安装 SageAttention / Triton'
  }
  if (value === 'compiled-fused' && !caps.compiledFused) {
    return !caps.triton ? '当前运行库未安装 Triton' : '需要 Ampere（SM80）及以上 NVIDIA 显卡'
  }
  return ''
}

function tierTag(tier: AccelerationTier): string {
  if (tier.value === 'auto') {
    const rec = props.probe?.probe.accelerationCapabilities?.recommended
    if (rec === 'compiled-fused-sage') return '自动 · 极速'
    if (rec === 'compiled-fused') return '自动 · 编译'
    if (rec === 'native') return '自动 · 兼容'
  }
  return tier.tag
}

const animaMemorySegments = [
  { value: 'auto', label: '自动' },
  { value: 'resident', label: '常驻' },
  { value: 'offload', label: '分阶段' },
] as const
const adapterMemorySegments = [
  { value: 'offload', label: '分阶段' },
  { value: 'resident', label: '常驻' },
] as const
</script>

<style scoped>
.inference-group > .inference-core-note { margin-block-start: var(--s-2); }
.inference-acceleration { border-top: 1px solid var(--border-soft); padding-block-start: var(--s-1); }
.inference-acceleration > summary { cursor: pointer; color: var(--text-secondary); }
.inference-acceleration > fieldset { margin-block-start: var(--s-2); }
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
