<script setup lang="ts">
import { engineParameters } from '../../../types/engine-manifest.mts'
const engineLimits = engineParameters.nativeImage
import { computed, useId } from 'vue'
import GenerationSizePicker from './GenerationSizePicker.vue'
import DrawingRunnerSwitch from './DrawingRunnerSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { NativeDrawing } from '@/composables/prompt/useNativeDrawing'
import { useDrawingNavigation } from '@/composables/prompt/promptPanelBindings'
import { useRoute, useRouter } from 'vue-router'
import { ANIMA_PIXEL_UPSCALERS } from '@/config/animaHires'
import type { MossMemoryMode, MossMemoryTierId } from '@/config/directImageModels'
import { isSdCppModelId, setNativeRunnerMode, type NativeRunnerMode } from '@/storage/nativeRunnerMode'

const props = defineProps<{ drawing: NativeDrawing; busy: boolean }>()
const emit = defineEmits<{ sizeTouched: [] }>()
const state = computed(() => props.drawing.session.value)
const navigation = useDrawingNavigation(), route = useRoute(), router = useRouter()
const uid = useId()
const idOf = (field: string) => `${uid}-${field}`

const isMoss = computed(() => props.drawing.mode.value === 'moss')
const hasDualRunnerModes = computed(() => isMoss.value
  && Boolean(state.value?.modelOptions.some(option => isSdCppModelId(option.value)))
  && Boolean(state.value?.modelOptions.some(option => !isSdCppModelId(option.value))))
const runnerModels = computed(() => (state.value?.modelOptions ?? []).map(option => ({
  id: option.value,
  available: state.value?.models.value.find(model => model.id === option.value)?.available,
})))
const visibleModelOptions = computed(() => (state.value?.modelOptions ?? []).map(option => ({
  ...option,
  available: runnerModels.value.find(model => model.id === option.value)?.available,
})).sort((a, b) => Number(a.available === false) - Number(b.available === false))
  .map(option => ({ value: option.value, label: option.label + (option.available === false ? ' · 未就绪' : '') })))
function chooseRunnerModel(id: string, mode: NativeRunnerMode) {
  const current = state.value
  if (!current || props.drawing.locked.value || !current.models.value.some(model => model.id === id && model.available)) return
  current.form.modelId = id
  setNativeRunnerMode(mode)
}

interface SegmentOption<T extends string> {
  value: T
  label: string
  sub?: string
  tip: string
  disabled?: boolean
}

const mossSamplerOptions = computed<SegmentOption<'euler' | 'er-sde'>[]>(() => [
  { value: 'euler', label: 'Euler', sub: '标准 50 步', tip: '标准 50 步推荐起步（30 步同样稳定快速）；切换时自动记住各配方已调参数' },
  { value: 'er-sde', label: 'ER-SDE', sub: '预览 25 步', tip: '预览 25 步推荐起步；切换时自动记住各配方已调参数', disabled: !state.value?.selected.value?.mossErSde },
])

const mossMemoryOptions: SegmentOption<MossMemoryMode>[] = [
  { value: 'auto', label: '自动', sub: '共存语音', tip: '按系统显存策略运行，16 GB 及以上显卡保留本地语音共存' },
  { value: 'max', label: '满速', sub: '退让语音', tip: '出图前自动退让本地语音显存，并优先申请全常驻或最高分阶段预算以保持 Ada 加速核开启' },
  { value: 'eco', label: '省显存', sub: '保语音', tip: '不申请全常驻，为语音、游戏或其他显卡程序留出更多空闲显存' },
]

function tierDisplay(tier: MossMemoryTierId, budgetGiB?: number, adaKernels?: boolean) {
  if (tier === 'resident') {
    return { label: adaKernels === false ? '极速常驻' : '极速常驻 · Ada', tone: 'fast' as const }
  }
  if (tier === 'staged') {
    const budget = budgetGiB ? ` ${budgetGiB}G` : ''
    return { label: `高速分阶段${budget}${adaKernels === false ? '' : ' · Ada'}`, tone: 'fast' as const }
  }
  if (tier === 'compact') {
    return { label: '慢速降档 · 6G · 已关加速核', tone: 'slow' as const }
  }
  return { label: '流式兜底 · 最慢', tone: 'disk' as const }
}

const mossVramBusy = computed(() => {
  const current = state.value
  if (!current) return false
  return props.busy
    || props.drawing.prewarming.value
    || current.busy.value
    || current.unresolved.value
    || current.observing.value
    || current.mossRuntime.value?.gpuBusy === true
})

const mossPredictedTier = computed(() => {
  const current = state.value
  const rt = current?.mossRuntime.value
  if (!isMoss.value || !current?.selected.value?.zeroPython || !rt || mossVramBusy.value) return null
  const large = current.form.width * current.form.height > 1536 * 1024
  const mode = current.form.mossMemoryMode
  const snap = (large ? rt.largeTiers : rt.tiers)[mode]
  const display = tierDisplay(snap.tier, snap.budgetGiB, snap.adaKernels)
  const freeGiB = rt.freeVramMiB !== null ? (rt.freeVramMiB / 1024).toFixed(1) : null
  const totalGiB = rt.totalVramMiB !== null ? (rt.totalVramMiB / 1024).toFixed(1) : null
  const vramText = rt.mossWarm
    ? (totalGiB ? `MOSS 已热驻留 · ${totalGiB} GB` : 'MOSS 已热驻留')
    : (freeGiB && totalGiB ? `空闲 ${freeGiB} / ${totalGiB} GB` : '')
  return {
    ...snap,
    ...display,
    vramText,
    voiceActive: rt.voiceActive,
    willYieldVoice: mode === 'max' && rt.voiceActive,
  }
})

const mossLastRunTier = computed(() => {
  const rt = state.value?.result.value?.metadata?.nativeRuntime as Record<string, unknown> | undefined
  if (!isMoss.value || !rt || typeof rt.mossWeightPlacement !== 'string') return null
  const raw = rt.mossWeightPlacement
  const tier: MossMemoryTierId = raw === 'resident' ? 'resident' : raw === 'staged' ? 'staged' : raw === 'compact' ? 'compact' : 'disk'
  const budget = typeof rt.vramBudgetGiB === 'number' ? rt.vramBudgetGiB : undefined
  const ada = typeof rt.mossAdaKernels === 'boolean' ? rt.mossAdaKernels : tier === 'resident' || tier === 'staged'
  return tierDisplay(tier, budget, ada)
})

const mossAccelerationOptions = computed<SegmentOption<'off' | 'spectrum' | 'spectrum-adaptive'>[]>(() => {
  const base: SegmentOption<'off' | 'spectrum' | 'spectrum-adaptive'>[] = [
    { value: 'off', label: '完整', sub: '无预测', tip: '每一步都完整计算，画质完全忠实原始轨迹' },
    { value: 'spectrum', label: 'Spectrum', sub: '提速', tip: '用前几步结果预测后续步骤，显著提速，局部细节可能微调', disabled: !state.value?.selected.value?.mossSpectrum },
  ]
  if (!state.value?.selected.value?.zeroPython) {
    base.push({ value: 'spectrum-adaptive', label: '自适应', sub: '实验', tip: '绘制中抽查局部偏差，偏差较大时自动增加完整计算', disabled: !state.value?.selected.value?.mossAdaptiveSpectrum })
  }
  return base
})

const mossWeightOptions = computed<SegmentOption<'auto' | 'fp16' | 'int8'>[]>(() => {
  const int8Ready = Boolean(state.value?.selected.value?.mossInt8Ready)
  const fp16Ready = Boolean(state.value?.selected.value?.mossFp16Ready)
  return [
    { value: 'auto', label: '自动', sub: int8Ready ? 'INT8' : 'FP16', tip: int8Ready ? '已导入作者 INT8，自动优先使用' : '尚未导入 INT8，自动使用 FP16' },
    { value: 'fp16', label: 'FP16', sub: '原始', tip: '作者 FP16 主模型权重；切换后需重新准备', disabled: !fp16Ready },
    { value: 'int8', label: 'INT8', sub: '省显存', tip: '作者 INT8 主模型权重，显存占用更低；切换后需重新准备', disabled: !int8Ready },
  ]
})

const mossTextOptions = computed<SegmentOption<'auto' | 'bf16' | 'fp8' | 'int8'>[]>(() => {
  const s = state.value?.selected.value
  return [
    { value: 'auto', label: '自动', sub: s?.mossTextInt8Ready ? 'INT8' : 'BF16', tip: '自动选择最省显存的可用文本编码精度' },
    { value: 'bf16', label: 'BF16', sub: '原始', tip: '原始文本编码精度，切换后会重新准备模型', disabled: s?.mossTextBf16Ready === false },
    { value: 'fp8', label: 'FP8', sub: '实验', tip: '降低文本编码器显存占用，可能微调画面细节', disabled: !s?.mossFp8 },
    { value: 'int8', label: 'INT8', sub: '省显存', tip: '使用独立量化文本编码器，切换后会重新准备模型', disabled: !s?.mossTextInt8Ready },
  ]
})

const readinessState = computed<'checking' | 'ready' | 'error' | 'unavailable'>(() => {
  if (!state.value?.modelsChecked.value) return 'checking'
  if (state.value.statusError.value) return 'error'
  return state.value?.selected.value?.available ? 'ready' : 'unavailable'
})

const mossSpeedSummary = computed(() => {
  if (!state.value) return ''
  if (state.value.turbo.value) return 'Turbo · 8 步'
  if (!isMoss.value) return `${state.value.form.steps} 步 · CFG ${state.value.form.cfg}`
  const acc = state.value.form.mossAcceleration === 'off' ? '完整计算' : state.value.form.mossAcceleration === 'spectrum-adaptive' ? '自适应加速' : 'Spectrum'
  return `${acc} · ${state.value.form.steps} 步`
})

function onRadioKeydown<T extends string>(event: KeyboardEvent, options: SegmentOption<T>[], current: T, apply: (value: T) => void) {
  if (props.drawing.locked.value) return
  const enabled = options.filter(option => !option.disabled)
  if (enabled.length < 2) return
  const index = enabled.findIndex(option => option.value === current)
  let nextIndex = -1
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1 + enabled.length) % enabled.length
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + enabled.length) % enabled.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = enabled.length - 1
  if (nextIndex < 0) return
  event.preventDefault()
  const next = enabled[nextIndex]
  if (!next) return
  apply(next.value)
  const group = event.currentTarget as HTMLElement | null
  group?.querySelector<HTMLButtonElement>(`button[data-value="${next.value}"]`)?.focus()
}

function setSize(value: string) {
  props.drawing.setSize(value)
  emit('sizeTouched')
}
function editOriginal() {
  if (state.value?.task.value) void router.push({ path: '/prompt-builder', query: { ...route.query, editor: 'qwen', job: state.value.task.value.taskId } })
  else void navigation.editImage(state.value?.sourceUrl.value || '')
}
</script>

<template>
  <div class="native-drawing-controls">
    <template v-if="state">
      <div class="native-field">
        <div class="native-model-header">
          <label :for="idOf('model')">基础模型</label>
        </div>
        <StudioSelect :id="idOf('model')" v-model="state.form.modelId" label="基础模型" size="sm" :options="visibleModelOptions" :disabled="drawing.locked.value" />
      </div>

      <section class="native-readiness" :data-state="readinessState" aria-label="模型准备状态">
        <div class="native-readiness-head">
          <span class="native-status-pill" :data-state="readinessState" role="status">
            <span class="native-status-dot" aria-hidden="true"></span>
            {{ readinessState === 'ready' ? (drawing.prewarming.value ? '预热中' : '已就绪') : readinessState === 'checking' ? '正在检查…' : readinessState === 'error' ? '检查异常' : '未就绪' }}
          </span>
          <span v-if="readinessState === 'ready'" class="native-speed-tag">{{ drawing.prewarming.value ? '可直接生成' : mossSpeedSummary }}</span>
          <div class="native-readiness-actions">
            <RouterLink v-if="readinessState === 'unavailable'" class="btn btn-ghost btn-sm" :to="{ path: '/control', query: { engine: 'native', model: state.form.modelId } }">准备模型</RouterLink>
            <StudioTooltip content="重新检查模型状态" anchor>
              <button class="btn btn-quiet btn-icon btn-sm" type="button" aria-label="重新检查模型状态" :disabled="state.checking.value || busy" @click="state.refresh()"><ArchiveIcon name="refresh" /></button>
            </StudioTooltip>
          </div>
        </div>
        <p v-if="state.statusError.value || state.selected.value?.unavailableReason" class="native-readiness-note">{{ state.statusError.value || state.selected.value?.unavailableReason }}</p>
        <div v-if="mossPredictedTier" class="native-moss-tier-strip" role="status">
          <div class="native-moss-tier-row">
            <span class="native-tier-badge" :data-tone="mossPredictedTier.tone">
              <span class="native-status-dot" aria-hidden="true"></span>
              {{ mossPredictedTier.label }}
            </span>
            <span v-if="mossPredictedTier.vramText" class="native-micro-hint">{{ mossPredictedTier.vramText }}</span>
            <button v-if="mossPredictedTier.voiceActive" class="btn btn-quiet btn-sm native-release-voice" type="button"
              :disabled="drawing.locked.value || state.releasingVoice.value" @click="state.releaseVoiceForSpeed()">
              {{ state.releasingVoice.value ? '释放中…' : '释放语音' }}
            </button>
          </div>
          <p v-if="mossPredictedTier.voiceActive || mossLastRunTier" class="native-micro-hint">
            <template v-if="mossPredictedTier.willYieldVoice">语音占显存中 · 出图时自动退让以争取最高档</template>
            <template v-else-if="mossPredictedTier.voiceActive">语音占显存中 · 切到「满速」或点释放可腾出约 2 GB 显存</template>
            <template v-if="mossPredictedTier.voiceActive && mossLastRunTier"> · </template>
            <template v-if="mossLastRunTier">上张实跑：{{ mossLastRunTier.label }}</template>
          </p>
        </div>
      </section>

      <GenerationSizePicker :engine="drawing.mode.value || ''" :size="drawing.size.value" :anima-sizes="drawing.sizes.value" :busy="drawing.sizeLocked.value" @update:size="setSize" />

      <div v-if="isMoss && !state.turbo.value" class="native-moss-quick">
        <div class="native-segment-block">
          <span :id="idOf('sampler-label')" class="native-field-label">采样配方</span>
          <div class="native-segments studio-segments studio-segments--compact" role="radiogroup" :aria-labelledby="idOf('sampler-label')" @keydown="onRadioKeydown($event, mossSamplerOptions, state.form.mossSampler, v => state?.selectMossSampler(v))">
            <AnimatedSelection target="button[aria-checked='true']" />
            <StudioTooltip v-for="option in mossSamplerOptions" :key="option.value" :content="option.tip" anchor>
              <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossSampler === option.value" :tabindex="state.form.mossSampler === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.selectMossSampler(option.value)">
                <span class="seg-main">{{ option.label }}</span>
                <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
              </button>
            </StudioTooltip>
          </div>
        </div>

        <div class="native-segment-block">
          <span :id="idOf('cache-label')" class="native-field-label">缓存加速</span>
          <div class="native-segments studio-segments studio-segments--compact" :class="{ 'native-segments--3': mossAccelerationOptions.length === 3 }" role="radiogroup" :aria-labelledby="idOf('cache-label')" @keydown="onRadioKeydown($event, mossAccelerationOptions, state.form.mossAcceleration, v => { if (state) state.form.mossAcceleration = v })">
            <AnimatedSelection target="button[aria-checked='true']" />
            <StudioTooltip v-for="option in mossAccelerationOptions" :key="option.value" :content="option.tip" anchor>
              <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossAcceleration === option.value" :tabindex="state.form.mossAcceleration === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.form.mossAcceleration = option.value">
                <span class="seg-main">{{ option.label }}</span>
                <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
              </button>
            </StudioTooltip>
          </div>
        </div>
        <div v-if="state.selected.value?.zeroPython" class="native-segment-block">
          <span :id="idOf('memory-mode-label')" class="native-field-label">显存档位</span>
          <div class="native-segments native-segments--3 studio-segments studio-segments--compact" role="radiogroup" :aria-labelledby="idOf('memory-mode-label')" @keydown="onRadioKeydown($event, mossMemoryOptions, state.form.mossMemoryMode, v => { if (state) state.form.mossMemoryMode = v })">
            <AnimatedSelection target="button[aria-checked='true']" />
            <StudioTooltip v-for="option in mossMemoryOptions" :key="option.value" :content="option.tip" anchor>
              <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossMemoryMode === option.value" :tabindex="state.form.mossMemoryMode === option.value ? 0 : -1" :disabled="drawing.locked.value" @click="state.form.mossMemoryMode = option.value">
                <span class="seg-main">{{ option.label }}</span>
                <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
              </button>
            </StudioTooltip>
          </div>
        </div>
      </div>

      <slot v-if="isMoss" name="style" />

      <section v-if="isMoss && state.result.value" class="native-upscale-card" aria-label="Remacri 结果放大">
        <div class="native-upscale-head">
          <strong>Remacri 放大</strong>
          <span class="native-micro-badge">{{ state.result.value.input.mossUpscaleScale ? `${state.result.value.input.mossUpscaleScale}× 副本` : !state.selected.value?.mossRemacri ? '缺少权重' : '保留原图' }}</span>
        </div>
        <div class="native-buttons">
          <RouterLink v-if="!state.selected.value?.mossRemacri && !state.result.value.input.mossUpscaleScale" class="btn btn-quiet btn-sm" :to="{ path: '/control', query: { resource: ANIMA_PIXEL_UPSCALERS.Remacri.resource }, hash: '#control-image-resources' }">准备 Remacri 权重</RouterLink>
          <template v-else-if="!state.result.value.input.mossUpscaleScale">
            <button class="btn btn-quiet btn-sm" type="button" :disabled="!state.canUpscale.value" @click="state.upscaleResult(1.5)">1.5× 纯放大</button>
            <button class="btn btn-quiet btn-sm" type="button" :disabled="!state.canUpscale.value" @click="state.upscaleResult(2)">2× 纯放大</button>
          </template>
          <button v-if="typeof state.result.value.input.mossUpscaleSourceTaskId === 'string'" class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="router.push({ path: '/prompt-builder', query: { ...route.query, job: state.result.value.input.mossUpscaleSourceTaskId } })">查看原图</button>
        </div>
      </section>

      <div v-if="state.source.value || state.restoredInputMissing.value" class="native-buttons">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="editOriginal">继续编辑原图</button>
        <button class="btn btn-quiet btn-sm" type="button" :disabled="drawing.locked.value" @click="state.removeSource()">转为文生图</button>
      </div>

      <details class="inspector-route">
        <StudioDisclosureSummary>
          <span>{{ state.turbo.value ? '尺寸与种子' : '尺寸与采样' }}</span>
          <span class="native-summary-meta">{{ state.turbo.value ? '固定 ' + state.form.steps + ' 步' : `${state.form.steps} 步 · CFG ${state.form.cfg}` }} · {{ state.randomSeed.value ? '随机' : '固定' }}</span>
        </StudioDisclosureSummary>
        <div class="native-advanced" data-disclosure-content>
          <DrawingRunnerSwitch v-if="hasDualRunnerModes" :model-id="state.form.modelId" :models="runnerModels"
            :busy="drawing.locked.value" @select="chooseRunnerModel" />
          <div class="native-pair">
            <div class="native-field"><label :for="idOf('width')">宽度</label><input :id="idOf('width')" v-model.number="state.form.width" class="input input-sm native-num" type="number" min="512" :max="state.maxSize" :step="state.alignment" :disabled="drawing.locked.value" :aria-describedby="idOf('size-help')" @input="emit('sizeTouched')" /></div>
            <div class="native-field"><label :for="idOf('height')">高度</label><input :id="idOf('height')" v-model.number="state.form.height" class="input input-sm native-num" type="number" min="512" :max="state.maxSize" :step="state.alignment" :disabled="drawing.locked.value" :aria-describedby="idOf('size-help')" @input="emit('sizeTouched')" /></div>
          </div>
          <p :id="idOf('size-help')" class="native-micro-hint">512–{{ state.maxSize }} px · {{ state.alignment }} 倍数</p>

          <template v-if="!state.turbo.value">
            <div class="native-slider-field">
              <label :for="idOf('steps')">采样步数</label>
              <StudioSlider v-model="state.form.steps" :min="engineLimits.steps.min" :max="engineLimits.steps.max" :step="1" compact :show-value="false" aria-label="采样步数滑块" :disabled="drawing.locked.value" />
              <input :id="idOf('steps')" v-model.number="state.form.steps" class="input input-sm native-num" type="number" :min="engineLimits.steps.min" :max="engineLimits.steps.max" :disabled="drawing.locked.value" />
            </div>

            <div class="native-slider-field">
              <label :for="idOf('cfg')">CFG</label>
              <StudioSlider v-model="state.form.cfg" :min="isMoss ? engineLimits.cfg.min : engineLimits.controls.qwenNegativeCfgMin" :max="engineLimits.cfg.max" :step="0.1" compact :show-value="false" aria-label="CFG 引导强度滑块" :disabled="drawing.locked.value" />
              <input :id="idOf('cfg')" v-model.number="state.form.cfg" class="input input-sm native-num" type="number" :min="isMoss ? engineLimits.cfg.min : engineLimits.controls.qwenNegativeCfgMin" :max="engineLimits.cfg.max" step="0.1" :disabled="drawing.locked.value" />
            </div>

            <div v-if="isMoss && state.form.mossAcceleration !== 'off'" class="native-slider-field">
              <StudioTooltip content="默认 0（隔步预测，高保真提速）；调大到 0.25–0.5 会逐步增加连续跳步以进一步提速，但细节会略柔和" anchor>
                <label :for="idOf('spectrum-flex')">跳步增量</label>
              </StudioTooltip>
              <StudioSlider v-model="state.form.mossSpectrumFlexWindow" :min="0" :max="2" :step="0.05" compact :show-value="false" aria-label="Spectrum 跳步增量滑块" :disabled="drawing.locked.value || !state.selected.value?.mossFlexWindow" />
              <input :id="idOf('spectrum-flex')" v-model.number="state.form.mossSpectrumFlexWindow" class="input input-sm native-num" type="number" min="0" max="2" step="0.05" :disabled="drawing.locked.value || !state.selected.value?.mossFlexWindow" />
            </div>

            <template v-if="isMoss && !state.selected.value?.zeroPython">
              <div class="native-segment-block">
                <span :id="idOf('weight-label')" class="native-field-label">主模型权重</span>
                <div class="native-segments native-segments--3 studio-segments studio-segments--compact" role="radiogroup" :aria-labelledby="idOf('weight-label')" @keydown="onRadioKeydown($event, mossWeightOptions, state.form.mossWeightPrecision, v => { if (state) state.form.mossWeightPrecision = v })">
                  <AnimatedSelection target="button[aria-checked='true']" />
                  <StudioTooltip v-for="option in mossWeightOptions" :key="option.value" :content="option.tip" anchor>
                    <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossWeightPrecision === option.value" :tabindex="state.form.mossWeightPrecision === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.form.mossWeightPrecision = option.value">
                      <span class="seg-main">{{ option.label }}</span>
                      <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
                    </button>
                  </StudioTooltip>
                </div>
              </div>

              <div class="native-segment-block">
                <span :id="idOf('text-label')" class="native-field-label">文本编码精度</span>
                <div class="native-segments native-segments--4 studio-segments studio-segments--compact" role="radiogroup" :aria-labelledby="idOf('text-label')" @keydown="onRadioKeydown($event, mossTextOptions, state.form.mossTextPrecision, v => { if (state) state.form.mossTextPrecision = v })">
                  <AnimatedSelection target="button[aria-checked='true']" />
                  <StudioTooltip v-for="option in mossTextOptions" :key="option.value" :content="option.tip" anchor>
                    <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossTextPrecision === option.value" :tabindex="state.form.mossTextPrecision === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.form.mossTextPrecision = option.value">
                      <span class="seg-main">{{ option.label }}</span>
                      <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
                    </button>
                  </StudioTooltip>
                </div>
              </div>

              <div class="native-switch-row">
                <ToggleSwitch v-model="state.form.mossCompile" :disabled="drawing.locked.value || !state.selected.value?.mossCompile && !state.form.mossCompile" label="编译推理内核">
                  <span>编译推理内核</span>
                </ToggleSwitch>
                <span class="native-micro-badge">首次较慢 · 后续复用</span>
              </div>
            </template>

            <div class="native-field">
              <label :for="idOf('negative')">模型负向描述</label>
              <textarea :id="idOf('negative')" v-model="state.form.negative" class="textarea" rows="3" maxlength="8000" :disabled="drawing.locked.value" spellcheck="false" autocorrect="off" autocapitalize="off" />
            </div>
          </template>
          <p v-else class="native-micro-hint">Turbo 固定 8 步 · CFG 1 · 无负向描述</p>

          <div class="native-switch-row">
            <ToggleSwitch v-model="state.randomSeed.value" :disabled="drawing.locked.value" label="每次随机种子">
              <span>每次随机种子</span>
            </ToggleSwitch>
          </div>
          <div v-if="!state.randomSeed.value" class="native-field">
            <label :for="idOf('seed')">固定种子</label>
            <input :id="idOf('seed')" v-model.number="state.form.seed" class="input input-sm native-num native-mono" type="number" min="0" max="2147483647" step="1" :disabled="drawing.locked.value" spellcheck="false" autocorrect="off" />
          </div>
          <div class="native-memory-bar">
            <span class="native-micro-hint">{{ isMoss ? '已按模型与采样配方自动记忆' : '已按当前模型自动记忆' }}</span>
            <button type="button" class="btn btn-quiet btn-sm" :disabled="drawing.locked.value" @click="state.resetModelDefaults()">
              <ArchiveIcon name="refresh" />恢复推荐
            </button>
          </div>
        </div>
      </details>

      <div class="native-feedback" aria-live="polite">
        <p v-if="!state.ready.value">{{ state.initializing.value ? '参数恢复中…' : state.error.value }}</p>
        <button v-if="!state.ready.value && !state.initializing.value" class="btn btn-ghost btn-sm" type="button" @click="drawing.initialize()">恢复参数</button>
        <template v-if="state.draftRecoveryNeeded.value">
          <p role="alert">{{ state.draftRecoveryError.value }}</p>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.recoverDraft()">重试恢复</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.preserveAndSaveDraft()">保存当前参数</button>
        </template>
        <p v-if="state.notice.value">{{ state.notice.value }}</p>
        <button v-if="state.pendingDraftResult.value && !state.observing.value" class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.observe()">重新读取上次成片</button>
        <p v-if="state.draftFailed.value" role="alert">{{ state.draftStatus.value }}</p>
        <button v-if="state.draftFailed.value" class="btn btn-ghost btn-sm" type="button" @click="state.persistDraft()">重试保存</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.native-drawing-controls,.native-field,.native-advanced,.native-feedback,.native-moss-quick,.native-segment-block { display:grid; gap:var(--s-3); min-width:0; }
.native-drawing-controls { container-type:inline-size; }
.native-field,.native-segment-block { gap:var(--s-2); }
.native-moss-quick { gap:var(--s-2); }
.native-field label,.native-field-label { font-size:var(--fs-label); color:var(--text-secondary); line-height:var(--lh-label); }
.native-model-header { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); min-width:0; }
.native-readiness { display:grid; gap:var(--s-2); padding-block:var(--s-2); border-block:1px solid var(--border-soft); }
.native-readiness-head { display:flex; align-items:center; gap:var(--s-2); flex-wrap:wrap; min-width:0; }
.native-status-pill { display:inline-flex; align-items:center; gap:var(--s-1); font-size:var(--fs-label-xs); font-weight:500; color:var(--text-secondary); }
.native-status-pill[data-state='ready'] { color:var(--success-text); }
.native-status-pill[data-state='unavailable'] { color:var(--warning-text); }
.native-status-pill[data-state='error'] { color:var(--danger-text); }
.native-status-dot { width:6px; height:6px; border-radius:var(--r-pill); background:currentColor; flex:none; }
.native-speed-tag,.native-micro-badge { display:inline-flex; align-items:center; padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); font-variant-numeric:tabular-nums; }
.native-readiness-actions { display:flex; align-items:center; gap:var(--s-1); margin-inline-start:auto; }
.native-readiness-note { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-body); overflow-wrap:anywhere; }
.native-moss-tier-strip { display:grid; gap:var(--s-1); padding-top:var(--s-1); border-top:1px dashed var(--border-soft); }
.native-moss-tier-row { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); min-width:0; }
.native-tier-badge { display:inline-flex; align-items:center; gap:var(--s-1); padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); font-size:var(--fs-label-xs); font-weight:500; line-height:var(--lh-label); font-variant-numeric:tabular-nums; color:var(--text-secondary); }
.native-tier-badge[data-tone='fast'] { color:var(--success-text); }
.native-tier-badge[data-tone='slow'] { color:var(--warning-text); }
.native-tier-badge[data-tone='disk'] { color:var(--danger-text); }
.native-release-voice { margin-inline-start:auto; }
.native-upscale-card { display:grid; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); }
.native-upscale-head { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); font-size:var(--fs-label); color:var(--text-primary); }
.native-drawing-controls p { margin:0; color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); overflow-wrap:anywhere; }
.native-micro-hint { margin:0; color:var(--text-muted); font-size:var(--fs-label-xs); line-height:var(--lh-label); font-variant-numeric:tabular-nums; }
.native-buttons { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.native-pair { display:grid; grid-template-columns:1fr 1fr; gap:var(--s-3); }
.native-advanced { padding-top:var(--s-3); }
.native-summary-meta { margin-inline-start:auto; color:var(--text-muted); font-size:var(--fs-label-xs); font-weight:400; font-variant-numeric:tabular-nums; }
.native-summary-meta + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
.native-slider-field { display:grid; grid-template-columns:minmax(4.5rem,max-content) minmax(48px,1fr) 4.25rem; align-items:center; gap:var(--s-2); min-width:0; }
.native-slider-field label { font-size:var(--fs-label); color:var(--text-secondary); line-height:var(--lh-label); }
.native-num { width:100%; min-width:0; font-variant-numeric:tabular-nums; }
.native-mono { font-family:var(--font-mono); }
.native-switch-row { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.native-memory-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.native-segment-block .native-segments.studio-segments[role] { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); width:100%; }
.native-segment-block .native-segments--3.studio-segments[role] { grid-template-columns:repeat(3,minmax(0,1fr)); }
.native-segment-block .native-segments--4.studio-segments[role] { grid-template-columns:repeat(4,minmax(0,1fr)); }
.native-segments :deep(.studio-tooltip-anchor[data-anchor]) { display:flex; align-items:stretch; width:100%; min-width:0; }
.native-segments button { display:grid; justify-items:center; align-content:center; gap:1px; width:100%; min-width:0; padding:var(--s-1) var(--s-2); }
.native-segments--3 button { padding-inline:var(--s-1); }
.native-segments button:disabled { color:var(--text-disabled); }
.native-segments button:disabled .seg-sub { color:var(--text-disabled); }
.seg-main { font-size:var(--fs-label-sm); font-weight:500; line-height:var(--lh-tight); }
.seg-sub { font-size:var(--fs-label-xs); color:var(--text-muted); line-height:var(--lh-tight); }
.native-segments button[aria-checked='true'] .seg-sub { color:var(--text-secondary); }
@container (max-width:340px) {
  .native-segment-block .native-segments--4.studio-segments[role] { grid-template-columns:repeat(2,minmax(0,1fr)); }
}
@container (max-width:250px) {
  .native-slider-field { grid-template-columns:minmax(0,1fr) 4.25rem; }
  .native-slider-field .native-num { grid-column:2; grid-row:1; }
  .native-slider-field :deep(.studio-slider) { grid-column:1 / -1; grid-row:2; }
}
</style>
