<script setup lang="ts">
import { drawingNativeText as t } from '@/i18n/drawingNative'
import { engineParameters } from '../../../types/engine-manifest.mts'
const engineLimits = engineParameters.nativeImage
import { computed, onScopeDispose, shallowRef, useId, watch } from 'vue'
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
import type { MossMemoryMode, MossMemoryTierId, MossRuntimeStatus } from '@/config/directImageModels'
import { isSdCppModelId, setNativeRunnerMode, stripSdCppLabelSuffix, type NativeRunnerMode } from '@/storage/nativeRunnerMode'

const props = defineProps<{ drawing: NativeDrawing; busy: boolean }>()
const emit = defineEmits<{ sizeTouched: [] }>()
const state = computed(() => props.drawing.session.value)
const navigation = useDrawingNavigation(), route = useRoute(), router = useRouter()
const uid = useId()
const idOf = (field: string) => `${uid}-${field}`

const isMoss = computed(() => props.drawing.mode.value === 'moss')
const runnerModels = computed(() => (state.value?.modelOptions ?? []).map(option => ({
  id: option.value,
  available: state.value?.models.value.find(model => model.id === option.value)?.available,
})))
const hasDualRunnerModes = computed(() => isMoss.value
  && runnerModels.value.some(model => model.available === true && isSdCppModelId(model.id))
  && runnerModels.value.some(model => model.available === true && !isSdCppModelId(model.id)))
const visibleModelOptions = computed(() => (state.value?.modelOptions ?? []).map(option => ({
  ...option,
  label: stripSdCppLabelSuffix(option.label),
  available: runnerModels.value.find(model => model.id === option.value)?.available,
})).sort((a, b) => Number(a.available === false) - Number(b.available === false))
  .map(option => ({ value: option.value, label: option.available === false ? t('unreadyModel', { label: option.label }) : option.label })))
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
  { value: 'euler', label: 'Euler', sub: t('standardSteps'), tip: t('standardHint') },
  { value: 'er-sde', label: 'ER-SDE', sub: t('previewSteps'), tip: t('previewHint'), disabled: !state.value?.selected.value?.mossErSde },
])

const mossMemoryOptions = computed<SegmentOption<MossMemoryMode>[]>(() => [
  { value: 'auto', label: t('auto'), sub: t('voiceCoexist'), tip: t('autoHint') },
  { value: 'max', label: t('fullSpeed'), sub: t('yieldVoice'), tip: t('maxHint') },
  { value: 'eco', label: t('lowVram'), sub: t('keepVoice'), tip: t('ecoHint') },
])

function tierDisplay(tier: MossMemoryTierId, budgetGiB?: number, adaKernels?: boolean) {
  if (tier === 'resident') {
    return { label: adaKernels === false ? t('resident') : t('residentAda'), tone: 'fast' as const }
  }
  if (tier === 'staged') {
    const budget = budgetGiB ? ` ${budgetGiB}G` : ''
    return { label: t('staged', { budget, value2: adaKernels === false ? '' : ' · Ada' }), tone: 'fast' as const }
  }
  if (tier === 'compact') {
    return { label: adaKernels === false ? t('compact') : t('compactAda'), tone: 'slow' as const }
  }
  return { label: t('streaming'), tone: 'disk' as const }
}

function tierRank(tier: MossMemoryTierId): number {
  return tier === 'resident' ? 4 : tier === 'staged' ? 3 : tier === 'compact' ? 2 : 1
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

// Keep the last idle/warm MOSS VRAM snapshot so brief prewarm/generation windows
// do not make the speed-tier strip disappear abruptly, and re-poll once GPU clears.
const stableMossRuntime = shallowRef<MossRuntimeStatus | null>(null)
let busyRetryTimer: ReturnType<typeof setTimeout> | null = null
let busyRetryCount = 0
function clearBusyRetry() {
  if (busyRetryTimer !== null) {
    clearTimeout(busyRetryTimer)
    busyRetryTimer = null
  }
}
onScopeDispose(clearBusyRetry)

watch(isMoss, active => {
  if (!active) {
    stableMossRuntime.value = null
    busyRetryCount = 0
    clearBusyRetry()
  }
})

watch(() => state.value?.mossRuntime.value, rt => {
  if (!isMoss.value || !rt) return
  if (!rt.gpuBusy) {
    stableMossRuntime.value = rt
    busyRetryCount = 0
    clearBusyRetry()
    return
  }
  const current = state.value
  const clientBusy = props.busy || props.drawing.prewarming.value
    || Boolean(current?.busy.value || current?.unresolved.value || current?.observing.value)
  if (!clientBusy && busyRetryCount < 4 && busyRetryTimer === null) {
    busyRetryCount += 1
    busyRetryTimer = setTimeout(() => {
      busyRetryTimer = null
      if (isMoss.value) void state.value?.refresh()
    }, 2500)
  }
}, { immediate: true })

watch(mossVramBusy, (nowBusy, wasBusy) => {
  if (wasBusy && !nowBusy && isMoss.value) {
    busyRetryCount = 0
    clearBusyRetry()
    void state.value?.refresh()
  }
})

const mossPredictedTier = computed(() => {
  const current = state.value
  const liveRt = current?.mossRuntime.value ?? null
  const runningActive = mossVramBusy.value && liveRt?.activeTier != null
  const rt = runningActive ? liveRt : (mossVramBusy.value ? (stableMossRuntime.value ?? liveRt) : liveRt)
  if (!isMoss.value || !current?.selected.value?.zeroPython || !rt) return null
  const px = current.form.width * current.form.height
  const mode = current.form.mossMemoryMode
  const tierMap = px > 1280 * 1280
    ? rt.largeTiers
    : px > 1536 * 1024
      ? (rt.mediumTiers ?? rt.largeTiers)
      : rt.tiers
  const predicted = tierMap[mode]
  let snap = predicted
  if (runningActive && rt.activeTier) {
    snap = rt.activeTier
  } else if (rt.mossWarm && rt.activeTier && !(mode === 'eco' && rt.activeTier.tier === 'resident')) {
    const activeRank = tierRank(rt.activeTier.tier)
    const predictedRank = tierRank(predicted.tier)
    if (activeRank > predictedRank || (activeRank === predictedRank && rt.activeTier.budgetGiB >= predicted.budgetGiB)) {
      snap = rt.activeTier
    }
  }
  const display = tierDisplay(snap.tier, snap.budgetGiB, snap.adaKernels)
  const rawFreeMiB = rt.freeVramMiB
  const effFreeMiB = rt.effectiveFreeVramMiB ?? rawFreeMiB
  const effFreeGiB = effFreeMiB !== null ? (effFreeMiB / 1024).toFixed(1) : null
  const totalGiB = rt.totalVramMiB !== null ? (rt.totalVramMiB / 1024).toFixed(1) : null
  const hasReclaimable = rawFreeMiB !== null && effFreeMiB !== null && effFreeMiB - rawFreeMiB >= 512
  const vramText = runningActive
    ? (totalGiB ? t('runningSize', { totalGiB }) : t('running'))
    : rt.mossWarm
      ? (totalGiB ? t('warmSize', { totalGiB }) : t('warm'))
      : (effFreeGiB && totalGiB ? t(hasReclaimable ? 'vramAvailable' : 'vramFree', { freeGiB: effFreeGiB, totalGiB }) : '')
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
  const ada = typeof rt.mossAdaKernels === 'boolean' ? rt.mossAdaKernels : tier !== 'disk'
  return tierDisplay(tier, budget, ada)
})

const mossAccelerationOptions = computed<SegmentOption<'off' | 'spectrum' | 'spectrum-adaptive'>[]>(() => {
  const base: SegmentOption<'off' | 'spectrum' | 'spectrum-adaptive'>[] = [
    { value: 'off', label: t('full'), sub: t('noPredict'), tip: t('fullHint') },
    { value: 'spectrum', label: 'Spectrum', sub: t('faster'), tip: t('spectrumHint'), disabled: !state.value?.selected.value?.mossSpectrum },
  ]
  if (!state.value?.selected.value?.zeroPython) {
    base.push({ value: 'spectrum-adaptive', label: t('adaptive'), sub: t('experimental'), tip: t('adaptiveHint'), disabled: !state.value?.selected.value?.mossAdaptiveSpectrum })
  }
  return base
})

const mossWeightOptions = computed<SegmentOption<'auto' | 'fp16' | 'int8'>[]>(() => {
  const int8Ready = Boolean(state.value?.selected.value?.mossInt8Ready)
  const fp16Ready = Boolean(state.value?.selected.value?.mossFp16Ready)
  return [
    { value: 'auto', label: t('auto'), sub: int8Ready ? 'INT8' : 'FP16', tip: int8Ready ? t('autoInt8') : t('autoFp16') },
    { value: 'fp16', label: 'FP16', sub: t('original'), tip: t('fp16Hint'), disabled: !fp16Ready },
    { value: 'int8', label: 'INT8', sub: t('lowVram'), tip: t('int8Hint'), disabled: !int8Ready },
  ]
})

const mossTextOptions = computed<SegmentOption<'auto' | 'bf16' | 'fp8' | 'int8'>[]>(() => {
  const s = state.value?.selected.value
  return [
    { value: 'auto', label: t('auto'), sub: s?.mossTextInt8Ready ? 'INT8' : 'BF16', tip: t('autoEncoder') },
    { value: 'bf16', label: 'BF16', sub: t('original'), tip: t('bf16Hint'), disabled: s?.mossTextBf16Ready === false },
    { value: 'fp8', label: 'FP8', sub: t('experimental'), tip: t('fp8Hint'), disabled: !s?.mossFp8 },
    { value: 'int8', label: 'INT8', sub: t('lowVram'), tip: t('int8Encoder'), disabled: !s?.mossTextInt8Ready },
  ]
})

const readinessState = computed<'checking' | 'ready' | 'error' | 'unavailable'>(() => {
  if (!state.value?.modelsChecked.value) return 'checking'
  if (state.value.statusError.value) return 'error'
  return state.value?.selected.value?.available ? 'ready' : 'unavailable'
})

const mossSpeedSummary = computed(() => {
  if (!state.value) return ''
  if (state.value.turbo.value) return t('turbo')
  if (!isMoss.value) return t('stepsCfg', { steps: state.value.form.steps, cfg: state.value.form.cfg })
  const acc = state.value.form.mossAcceleration === 'off' ? t('fullCompute') : state.value.form.mossAcceleration === 'spectrum-adaptive' ? t('adaptiveAccel') : 'Spectrum'
  return t('accelSteps', { acc, steps: state.value.form.steps })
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
          <label :for="idOf('model')">{{ t('baseModel') }}</label>
        </div>
        <StudioSelect :id="idOf('model')" v-model="state.form.modelId" :label="t('baseModel')" size="sm" :options="visibleModelOptions" :disabled="drawing.locked.value" />
      </div>

      <section class="native-readiness" :data-state="readinessState" :aria-label="t('readiness')">
        <div class="native-readiness-head">
          <span class="native-status-pill" :data-state="readinessState" role="status">
            <span class="native-status-dot" aria-hidden="true"></span>
            {{ readinessState === 'ready' ? (drawing.prewarming.value ? t('warming') : t('ready')) : readinessState === 'checking' ? t('checking') : readinessState === 'error' ? t('checkFailed') : t('notReady') }}
          </span>
          <span v-if="readinessState === 'ready'" class="native-speed-tag">{{ drawing.prewarming.value ? t('canGenerate') : mossSpeedSummary }}</span>
          <div class="native-readiness-actions">
            <RouterLink v-if="readinessState === 'unavailable'" class="btn btn-ghost btn-sm" :to="{ path: '/control', query: { engine: 'native', model: state.form.modelId } }">{{ t('prepare') }}</RouterLink>
            <StudioTooltip :content="t('recheck')" anchor>
              <button class="btn btn-quiet btn-icon btn-sm" type="button" :aria-label="t('recheck')" :disabled="state.checking.value || busy" @click="state.refresh()"><ArchiveIcon name="refresh" /></button>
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
              {{ state.releasingVoice.value ? t('releasing') : t('releaseVoice') }}
            </button>
          </div>
          <p v-if="mossPredictedTier.voiceActive || mossLastRunTier" class="native-micro-hint">
            <template v-if="mossPredictedTier.willYieldVoice">{{ t('voiceAutoYield') }}</template>
            <template v-else-if="mossPredictedTier.voiceActive">{{ t('voiceManualYield') }}</template>
            <template v-if="mossPredictedTier.voiceActive && mossLastRunTier"> · </template>
            <template v-if="mossLastRunTier">{{ t('lastRun', { label: mossLastRunTier.label }) }}</template>
          </p>
        </div>
      </section>

      <GenerationSizePicker :engine="drawing.mode.value || ''" :size="drawing.size.value" :anima-sizes="drawing.sizes.value" :busy="drawing.sizeLocked.value" @update:size="setSize" />

      <div v-if="isMoss && !state.turbo.value" class="native-moss-quick">
        <div class="native-segment-block">
          <span :id="idOf('sampler-label')" class="native-field-label">{{ t('samplerRecipe') }}</span>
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
          <span :id="idOf('cache-label')" class="native-field-label">{{ t('cacheAcceleration') }}</span>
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
          <span :id="idOf('memory-mode-label')" class="native-field-label">{{ t('vramMode') }}</span>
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

      <section v-if="isMoss && state.result.value && ((state.selected.value?.mossUpscalers?.length ?? 0) > 0 || state.result.value.input.mossUpscaleScale)" class="native-upscale-card" :aria-label="t('upscaleRegion')">
        <div class="native-upscale-head">
          <strong>{{ t('upscale') }}</strong>
          <span class="native-micro-badge">{{ state.result.value.input.mossUpscaleScale ? t('scaledCopy', { mossUpscaleScale: String(state.result.value.input.mossUpscaleScale) }) : t('keepOriginal') }}</span>
        </div>
        <div class="native-buttons">
          <template v-if="(state.selected.value?.mossUpscalers?.length ?? 0) > 0 && !state.result.value.input.mossUpscaleScale">
            <template v-if="!state.selected.value?.mossUpscalers?.length || state.selected.value.mossUpscalers.includes('2x-AnimeSharpV2_MoSR_Sharp')">
              <button class="btn btn-quiet btn-sm" type="button" :disabled="!state.canUpscale.value" @click="state.upscaleResult(1.5, '2x-AnimeSharpV2_MoSR_Sharp')">{{ t('upscaleHalf') }}</button>
              <button class="btn btn-quiet btn-sm" type="button" :disabled="!state.canUpscale.value" @click="state.upscaleResult(2, '2x-AnimeSharpV2_MoSR_Sharp')">{{ t('upscaleDouble') }}</button>
            </template>
            <button v-if="state.selected.value?.mossUpscalers?.includes('kandinsky-imagesr-2b')" class="btn btn-quiet btn-sm" type="button" :disabled="!state.canUpscale.value" @click="state.upscaleResult(2, 'kandinsky-imagesr-2b')">{{ t('upscaleKandinsky') }}</button>
          </template>
          <button v-if="typeof state.result.value.input.mossUpscaleSourceTaskId === 'string'" class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="router.push({ path: '/prompt-builder', query: { ...route.query, job: state.result.value.input.mossUpscaleSourceTaskId } })">{{ t('viewOriginal') }}</button>
        </div>
      </section>

      <div v-if="state.source.value || state.restoredInputMissing.value" class="native-buttons">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="editOriginal">{{ t('editOriginal') }}</button>
        <button class="btn btn-quiet btn-sm" type="button" :disabled="drawing.locked.value" @click="state.removeSource()">{{ t('textToImage') }}</button>
      </div>

      <details class="inspector-route">
        <StudioDisclosureSummary>
          <span>{{ state.turbo.value ? t('sizeSeed') : t('sizeSampler') }}</span>
          <span class="native-summary-meta">{{ state.turbo.value ? t('fixedSteps', { steps: state.form.steps }) : t('stepsCfg', { steps: state.form.steps, cfg: state.form.cfg }) }} · {{ state.randomSeed.value ? t('random') : t('fixed') }}</span>
        </StudioDisclosureSummary>
        <div class="native-advanced" data-disclosure-content>
          <DrawingRunnerSwitch v-if="hasDualRunnerModes" :model-id="state.form.modelId" :models="runnerModels"
            :busy="drawing.locked.value" @select="chooseRunnerModel" />
          <div class="native-pair">
            <div class="native-field"><label :for="idOf('width')">{{ t('width') }}</label><input :id="idOf('width')" v-model.number="state.form.width" class="input input-sm native-num" type="number" min="512" :max="state.maxSize" :step="state.alignment" :disabled="drawing.locked.value" :aria-describedby="idOf('size-help')" @input="emit('sizeTouched')" /></div>
            <div class="native-field"><label :for="idOf('height')">{{ t('height') }}</label><input :id="idOf('height')" v-model.number="state.form.height" class="input input-sm native-num" type="number" min="512" :max="state.maxSize" :step="state.alignment" :disabled="drawing.locked.value" :aria-describedby="idOf('size-help')" @input="emit('sizeTouched')" /></div>
          </div>
          <p :id="idOf('size-help')" class="native-micro-hint">{{ t('sizeHelp', { maxSize: state.maxSize, alignment: state.alignment }) }}</p>

          <template v-if="!state.turbo.value">
            <div class="native-slider-field">
              <label :for="idOf('steps')">{{ t('samplingSteps') }}</label>
              <StudioSlider v-model="state.form.steps" :min="engineLimits.steps.min" :max="engineLimits.steps.max" :step="1" compact :show-value="false" :aria-label="t('stepsSlider')" :disabled="drawing.locked.value" />
              <input :id="idOf('steps')" v-model.number="state.form.steps" class="input input-sm native-num" type="number" :min="engineLimits.steps.min" :max="engineLimits.steps.max" :disabled="drawing.locked.value" />
            </div>

            <div class="native-slider-field">
              <label :for="idOf('cfg')">CFG</label>
              <StudioSlider v-model="state.form.cfg" :min="isMoss ? engineLimits.cfg.min : engineLimits.controls.qwenNegativeCfgMin" :max="engineLimits.cfg.max" :step="0.1" compact :show-value="false" :aria-label="t('cfgSlider')" :disabled="drawing.locked.value" />
              <input :id="idOf('cfg')" v-model.number="state.form.cfg" class="input input-sm native-num" type="number" :min="isMoss ? engineLimits.cfg.min : engineLimits.controls.qwenNegativeCfgMin" :max="engineLimits.cfg.max" step="0.1" :disabled="drawing.locked.value" />
            </div>

            <div v-if="isMoss && state.form.mossAcceleration !== 'off'" class="native-slider-field">
              <StudioTooltip :content="t('skipHint')" anchor>
                <label :for="idOf('spectrum-flex')">{{ t('skipIncrement') }}</label>
              </StudioTooltip>
              <StudioSlider v-model="state.form.mossSpectrumFlexWindow" :min="0" :max="2" :step="0.05" compact :show-value="false" :aria-label="t('skipSlider')" :disabled="drawing.locked.value || !state.selected.value?.mossFlexWindow" />
              <input :id="idOf('spectrum-flex')" v-model.number="state.form.mossSpectrumFlexWindow" class="input input-sm native-num" type="number" min="0" max="2" step="0.05" :disabled="drawing.locked.value || !state.selected.value?.mossFlexWindow" />
            </div>

            <template v-if="isMoss && !state.selected.value?.zeroPython">
              <div class="native-segment-block">
                <span :id="idOf('weight-label')" class="native-field-label">{{ t('mainWeights') }}</span>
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
                <span :id="idOf('text-label')" class="native-field-label">{{ t('encoderPrecision') }}</span>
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
                <ToggleSwitch v-model="state.form.mossCompile" :disabled="drawing.locked.value || !state.selected.value?.mossCompile && !state.form.mossCompile" :label="t('compileKernels')">
                  <span>{{ t('compileKernels') }}</span>
                </ToggleSwitch>
                <span class="native-micro-badge">{{ t('compileHint') }}</span>
              </div>
            </template>

            <div class="native-field">
              <label :for="idOf('negative')">{{ t('negative') }}</label>
              <textarea :id="idOf('negative')" v-model="state.form.negative" class="textarea" rows="3" maxlength="8000" :disabled="drawing.locked.value" spellcheck="false" autocorrect="off" autocapitalize="off" />
            </div>
          </template>
          <p v-else class="native-micro-hint">{{ t('turboHint') }}</p>

          <div class="native-switch-row">
            <ToggleSwitch v-model="state.randomSeed.value" :disabled="drawing.locked.value" :label="t('randomSeed')">
              <span>{{ t('randomSeed') }}</span>
            </ToggleSwitch>
          </div>
          <div v-if="!state.randomSeed.value" class="native-field">
            <label :for="idOf('seed')">{{ t('fixedSeed') }}</label>
            <input :id="idOf('seed')" v-model.number="state.form.seed" class="input input-sm native-num native-mono" type="number" min="0" max="2147483647" step="1" :disabled="drawing.locked.value" spellcheck="false" autocorrect="off" />
          </div>
          <div class="native-memory-bar">
            <span class="native-micro-hint">{{ isMoss ? t('savedPerRecipe') : t('savedPerModel') }}</span>
            <button type="button" class="btn btn-quiet btn-sm" :disabled="drawing.locked.value" @click="state.resetModelDefaults()">
              <ArchiveIcon name="refresh" />{{ t('restoreDefaults') }}
            </button>
          </div>
        </div>
      </details>

      <div class="native-feedback" aria-live="polite">
        <p v-if="!state.ready.value">{{ state.initializing.value ? t('restoring') : state.error.value }}</p>
        <button v-if="!state.ready.value && !state.initializing.value" class="btn btn-ghost btn-sm" type="button" @click="drawing.initialize()">{{ t('restoreSettings') }}</button>
        <template v-if="state.draftRecoveryNeeded.value">
          <p role="alert">{{ state.draftRecoveryError.value }}</p>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.recoverDraft()">{{ t('retryRestore') }}</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.preserveAndSaveDraft()">{{ t('saveCurrent') }}</button>
        </template>
        <p v-if="state.notice.value">{{ state.notice.value }}</p>
        <button v-if="state.pendingDraftResult.value && !state.observing.value" class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.observe()">{{ t('reloadResult') }}</button>
        <p v-if="state.draftFailed.value" role="alert">{{ state.draftStatus.value }}</p>
        <button v-if="state.draftFailed.value" class="btn btn-ghost btn-sm" type="button" @click="state.persistDraft()">{{ t('retrySave') }}</button>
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
