<script setup lang="ts">
import { animaQuickPanelText as t } from '@/i18n/animaQuickPanel'
import { engineParameters } from '../../types/engine-manifest.mts'
const engineLimits = engineParameters.anima
import { computed, ref, useId } from 'vue'
import { RouterLink } from 'vue-router'
import type { AnimaGenerationState } from '@/types/anima'
import { resolveDrawCapabilities } from '@/utils/drawCapabilities'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import { ANIMA_HIRES_PRESET, ANIMA_PIXEL_UPSCALERS } from '@/config/animaHires'
import { kreaStyleLoraLabel } from '@/config/kreaStyleLoraLabels'
import { KREA_STYLE_RECIPES } from '@/config/kreaStyleRecipes'

const loadAnimaCustomAssets = () => import('@/components/AnimaCustomAssetsPanel.vue')

const props = defineProps<{
  state: AnimaGenerationState
  /** 热门角色无 LoRA 模式（由父级按 subject + capability 判定，面板不做模型 id 猜测）。 */
  noLora?: boolean
  studioLoraDisabled?: boolean
}>()
const state = computed(() => props.state)
const native = computed(() => props.state.provider === 'native')
const emit = defineEmits<{
  (event: 'update:state', patch: Partial<AnimaGenerationState>): void
  (event: 'reset-defaults'): void
}>()

function patch(next: Partial<AnimaGenerationState>) { emit('update:state', next) }

const uid = useId()
function idOf(field: string) { return `${uid}-${field}` }

const loraId = computed({ get: () => props.state.loraId, set: value => patch({ loraId: value }) })
function recommendedStyleStrength(id: string): number {
  const found = props.state.styleLoras.find(style => style.id === id)
  return found && Number.isFinite(found.recommendedStrength) ? found.recommendedStrength : 1
}
const styleLoraId = computed({
  get: () => props.state.styleLoraId,
  set: value => patch(value ? { styleLoraId: value, styleLoraStrength: recommendedStyleStrength(value) } : { styleLoraId: '' }),
})
const secondaryStyleLoraId = computed({
  get: () => props.state.secondaryStyleLoraId,
  set: value => patch(value ? { secondaryStyleLoraId: value, secondaryStyleLoraStrength: recommendedStyleStrength(value) } : { secondaryStyleLoraId: '' }),
})
const styleLoraStrength = computed({ get: () => props.state.styleLoraStrength, set: value => patch({ styleLoraStrength: value }) })
const secondaryStyleLoraStrength = computed({ get: () => props.state.secondaryStyleLoraStrength, set: value => patch({ secondaryStyleLoraStrength: value }) })
const styleOptions = computed(() => props.state.styleLoras.map(style => ({
  value: style.id, label: style.available ? kreaStyleLoraLabel(style.id, style.label) : t('notInstalled', { value: kreaStyleLoraLabel(style.id, style.label) }), disabled: !style.available,
})))
const styleRecipeId = computed({ get: () => props.state.kreaStyleRecipeId, set: value => patch({ kreaStyleRecipeId: value }) })
const recipeOptions = computed(() => [{ value: '', label: t('useScene') }, ...KREA_STYLE_RECIPES.map(recipe => ({ value: recipe.id, label: recipe.name }))])
const loraStrength = computed({ get: () => props.state.loraStrength, set: value => patch({ loraStrength: value }) })
const maxSeed = computed(() => (native.value || isSdCppModel.value) ? 2_147_483_647 : 9_007_199_254_740_991)
const seed = computed({
  get: () => props.state.seed ?? '',
  set: value => {
    if (value === '' || value === null || value === undefined) {
      patch({ seed: null })
      return
    }
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed < 0) {
      patch({ seed: null })
      return
    }
    patch({ seed: Math.min(Math.floor(parsed), maxSeed.value) })
  },
})
const steps = computed({ get: () => props.state.steps, set: value => patch({ steps: value }) })
const cfg = computed({ get: () => props.state.cfg, set: value => patch({ cfg: value }) })
const sampler = computed({ get: () => props.state.sampler || 'euler', set: value => patch({ sampler: value }) })
const scheduler = computed({ get: () => props.state.scheduler || 'normal', set: value => patch({ scheduler: value }) })
const isSdCppModel = computed(() => props.state.modelId.endsWith('-sdcpp'))
const sdCppSamplerOptions = [
  { value: 'euler', label: 'Euler' },
  { value: 'euler_a', label: 'Euler a' },
  { value: 'res_multistep', label: 'Res Multistep' },
  { value: 'er_sde', label: 'ER-SDE' },
  { value: 'dpm++2m', label: 'DPM++ 2M' },
  { value: 'dpm++2m_sde', label: 'DPM++ 2M SDE' },
] as const
const sdCppSchedulerOptions = [
  { value: 'normal', label: 'Normal' },
  { value: 'sgm_uniform', label: 'SGM Uniform' },
  { value: 'simple', label: 'Simple' },
  { value: 'karras', label: 'Karras' },
  { value: 'beta', label: 'Beta' },
] as const
const samplerLabel = computed(() => sdCppSamplerOptions.find(option => option.value === sampler.value)?.label ?? sampler.value)
const schedulerLabel = computed(() => sdCppSchedulerOptions.find(option => option.value === scheduler.value)?.label ?? scheduler.value)
const cacheName = computed(() => isSdCppModel.value && props.state.family !== 'anima' ? 'EasyCache' : 'TeaCache')
const teaCache = computed({
  get: () => props.state.teaCache !== false,
  set: value => patch({ teaCache: value }),
})
const cacheThreshold = computed(() => props.state.teaCacheThresh ?? 0.10)
function updateCacheThreshold(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.validity.valid && Number.isFinite(input.valueAsNumber)) patch({ teaCacheThresh: input.valueAsNumber })
  else input.value = String(cacheThreshold.value)
}
const hiresFix = computed({ get: () => Boolean(props.state.hiresFix), set: value => patch({ hiresFix: value }) })
const hiresScale = computed({ get: () => props.state.hiresScale ?? 1.5, set: value => patch({ hiresScale: value }) })
const hiresDenoise = computed({ get: () => props.state.hiresDenoise ?? 0.8, set: value => patch({ hiresDenoise: value }) })
const hiresSteps = computed({ get: () => props.state.hiresSteps ?? 10, set: value => patch({ hiresSteps: value }) })
const hiresCfg = computed({ get: () => props.state.hiresCfg ?? 5.5, set: value => patch({ hiresCfg: value }) })
const hiresUpscaler = computed(() => props.state.hiresUpscaler || '4x-UltraSharp')
const hiresMode = computed({
  get: () => hiresFix.value ? hiresUpscaler.value : '',
  set: (value: NonNullable<AnimaGenerationState['hiresUpscaler']> | '') => {
    if (!value) patch({ hiresFix: false })
    else if (value === '4x-UltraSharp') patch({ ...ANIMA_HIRES_PRESET })
    else patch({ hiresFix: true, hiresUpscaler: value })
  },
})
const canEnableHires = computed(() => native.value ? selectedModel.value?.capabilities?.hires === true : capabilities.value.hires)
function toggleHiresSwitch(enabled: boolean) {
  if (!enabled) {
    patch({ hiresFix: false })
    return
  }
  const list = selectedModel.value?.capabilities?.hiresUpscalers
  if (native.value && list?.includes('2x-AnimeSharpV2_MoSR_Sharp')) {
    patch({ hiresFix: true, hiresScale: 1.5, hiresUpscaler: '2x-AnimeSharpV2_MoSR_Sharp' })
    return
  }
  if (native.value && list?.includes('4xNomos2_hq_mosr')) {
    patch({ hiresFix: true, hiresScale: 1.5, hiresUpscaler: '4xNomos2_hq_mosr' })
    return
  }
  const supportsUltra = !native.value || Boolean(list?.includes('4x-UltraSharp'))
  if (supportsUltra) patch({ ...ANIMA_HIRES_PRESET })
  else patch({ hiresFix: true, hiresUpscaler: 'Auto' })
}
const comfyHiresPath = computed(() => {
  if (hiresUpscaler.value === '4x-UltraSharp') return 'refine'
  if (hiresUpscaler.value === 'Latent') return 'latent'
  if (hiresUpscaler.value === 'Remacri' || hiresUpscaler.value === '2x-AnimeSharpV2_MoSR_Sharp' || hiresUpscaler.value === '4xNomos2_hq_mosr') return 'pixel'
  if (props.state.autoHiresModel === undefined) return 'unknown'
  return props.state.autoHiresModel ? 'pixel' : 'latent'
})
const hiresModes = computed(() => [
  { value: '', label: t('offLevel') },
  { value: '2x-AnimeSharpV2_MoSR_Sharp', label: t('animeSharpFast'), disabled: native.value && !selectedModel.value?.capabilities?.hiresUpscalers?.includes('2x-AnimeSharpV2_MoSR_Sharp') },
  { value: '4xNomos2_hq_mosr', label: t('mosrFast'), disabled: native.value && !selectedModel.value?.capabilities?.hiresUpscalers?.includes('4xNomos2_hq_mosr') },
  { value: 'seedvr2-7b-int8', label: t('seedVr2'), disabled: native.value && !selectedModel.value?.capabilities?.hiresUpscalers?.includes('seedvr2-7b-int8') },
  { value: '4x-UltraSharp', label: t('ultraSharp'), disabled: native.value && !selectedModel.value?.capabilities?.hiresUpscalers?.includes('4x-UltraSharp') },
  { value: 'Auto', label: t('auto') }, { value: 'Latent', label: t('latent') },
])
const busy = computed(() => props.state.phase === 'submitting' || props.state.phase === 'running')
const outputSize = computed(() => {
  const scale = props.state.hiresFix ? (props.state.hiresScale ?? 1.5) : 1
  return `${Math.round(props.state.width * scale / 8) * 8} × ${Math.round(props.state.height * scale / 8) * 8}`
})
const selectedModel = computed(() => props.state.models.find(model => model.id === props.state.modelId) ?? null)
const selectedLora = computed(() => props.state.loras.find(lora => lora.id === props.state.loraId) ?? null)
const customAssetsOpen = ref(false)
const customAssetsLoaded = ref(false)
function toggleCustomAssets() {
  customAssetsOpen.value = !customAssetsOpen.value
  if (customAssetsOpen.value) customAssetsLoaded.value = true
}
const rawPromptsOpen = ref(false)

/** 当前底模能力表：引擎默认值 + 后端模型能力合并（UI 不再按 family 散落判断）。 */
const capabilities = computed(() => resolveDrawCapabilities(props.state.family, null, selectedModel.value?.capabilities ?? null))
const nativeAnima = computed(() => native.value && props.state.family === 'anima')
const fixedSampling = computed(() => selectedModel.value?.capabilities?.fixedSampling ?? false)
/** 热门角色无 LoRA：只在 popular subject + noLora capability 时隐藏 LoRA 选择。 */
const noLoraMode = computed(() => props.noLora === true && selectedModel.value?.capabilities?.noLora === true)
const showBoostCard = computed(() => nativeAnima.value || capabilities.value.teaCache || props.state.teaCache === true)
const showHiresCard = computed(() => nativeAnima.value || capabilities.value.hires || hiresFix.value)
const showQuickPresets = computed(() => !fixedSampling.value && props.state.family !== 'krea2')
const activePreset = computed<'fast' | 'balanced' | 'fine'>(() => {
  if (steps.value <= 26) return 'fast'
  if (steps.value >= 48) return 'fine'
  return 'balanced'
})
function applyQuickPreset(preset: 'fast' | 'balanced' | 'fine') {
  if (busy.value) return
  if (preset === 'balanced') {
    emit('reset-defaults')
    return
  }
  const cachePatch = showBoostCard.value ? { teaCache: preset === 'fast' } : {}
  if (preset === 'fast') {
    patch({ steps: Math.max(engineLimits.steps.min, 24), cfg: 4, ...cachePatch })
  } else {
    patch({ steps: Math.min(engineLimits.steps.max, 50), cfg: 5, ...cachePatch })
  }
}

const hiresScaleOptions = [{ value: 1.5, label: '1.5×' }, { value: 2.0, label: '2.0×' }] as const
function onHiresScaleKeydown(event: KeyboardEvent) {
  if (busy.value) return
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Home' && event.key !== 'End') return
  event.preventDefault()
  const next = event.key === 'Home' ? 1.5 : event.key === 'End' ? 2.0 : (hiresScale.value === 1.5 ? 2.0 : 1.5)
  hiresScale.value = next
  const group = event.currentTarget as HTMLElement | null
  group?.querySelector<HTMLButtonElement>(`button[data-scale="${next}"]`)?.focus()
}
const promptSummaryPill = computed(() => {
  const pos = props.state.prompt.trim().length
  const neg = capabilities.value.negative ? props.state.negative.trim().length : 0
  if (pos === 0 && neg === 0) return t('emptyPrompt')
  if (capabilities.value.negative && neg > 0) return t('bothLengths', { pos, neg })
  return t('positiveLength', { pos })
})
const expertSummaryPill = computed(() => {
  if (!fixedSampling.value && isSdCppModel.value && props.state.family === 'anima') {
    return `${samplerLabel.value} · ${schedulerLabel.value}`
  }
  return promptSummaryPill.value
})
const hasLoraOptions = computed(() => props.state.loras.length > 0)
function randomSeed() { patch({ seed: Math.floor(Math.random() * 1_000_000_000) }) }
</script>

<template>
  <section class="panel step-panel anima-quick-panel" :aria-label="t('engineParams')">
    <div class="anima-body">
      <RouterLink v-if="state.family === 'krea2' && !state.online" class="btn btn-ghost anima-setup-link" :to="{ path: '/control', query: { engine: 'krea2' } }">{{ t('kreaSetup') }}</RouterLink>
      <p v-if="capabilities.promptFormat === 'natural-language'" class="anima-preview-note tw:m-0 tw:text-warning-text tw:text-label-xs tw:leading-label"><strong>Krea 2</strong> {{ t('naturalLanguage') }}</p>
      <p v-else-if="selectedLora?.preview" class="anima-preview-note tw:m-0 tw:text-warning-text tw:text-label-xs tw:leading-label"><strong>{{ t('experimental') }}</strong> {{ t('experimentalLora') }}</p>

      <!-- Tier 1: Quick Quality Presets + quiet Reset -->
      <div class="anima-top-bar">
        <div v-if="showQuickPresets" class="studio-segments studio-segments--compact anima-preset-segments" role="radiogroup" :aria-label="t('presetTitle')">
          <AnimatedSelection target="button[aria-checked='true']" />
          <button type="button" role="radio" :aria-checked="activePreset === 'fast'" :disabled="busy" @click="applyQuickPreset('fast')">{{ t('presetFast') }}</button>
          <button type="button" role="radio" :aria-checked="activePreset === 'balanced'" :disabled="busy" @click="applyQuickPreset('balanced')">{{ t('presetBalanced') }}</button>
          <button type="button" role="radio" :aria-checked="activePreset === 'fine'" :disabled="busy" @click="applyQuickPreset('fine')">{{ t('presetFine') }}</button>
        </div>
        <button type="button" class="btn btn-quiet btn-sm anima-reset-btn" :disabled="busy || !selectedModel" @click="emit('reset-defaults')">
          <ArchiveIcon name="refresh" />{{ t('restoreDefaults') }}
        </button>
      </div>

      <!-- Tier 2: 2-Column Visual Bento Feature Cards (Speed Boost + Hires Upscale) -->
      <div v-if="showBoostCard || showHiresCard" class="anima-feature-bento" :data-single="!(showBoostCard && showHiresCard)">
        <div v-if="showBoostCard" class="anima-feature-card" :data-active="teaCache">
          <ToggleSwitch v-model="teaCache" :disabled="busy || (!capabilities.teaCache && !teaCache)" :label="t('featureCacheName', { cacheName })" class="anima-feature-toggle">
            <span class="anima-feature-title">{{ t('speedBoost') }}</span>
          </ToggleSwitch>
          <span class="anima-feature-meta">{{ teaCache ? `${cacheName} · ${cacheThreshold}` : t('offLevel') }}</span>
        </div>

        <div v-if="showHiresCard" class="anima-feature-card" :data-active="hiresFix">
          <ToggleSwitch :model-value="hiresFix" :disabled="busy || (!canEnableHires && !hiresFix)" :label="t('upscale')" class="anima-feature-toggle" @update:model-value="toggleHiresSwitch">
            <span class="anima-feature-title">{{ t('hiresShort') }}</span>
          </ToggleSwitch>
          <span class="anima-feature-meta">{{ hiresFix ? `${hiresScale}×` : t('offLevel') }}</span>
        </div>
      </div>

      <!-- Contextual Hires Controls (only visible when Hires is ON) -->
      <div v-if="showHiresCard && hiresFix" class="anima-subcard anima-parameter-grid">
        <div class="anima-hires-scale-row">
          <span :id="idOf('scale-label')" class="anima-label-inline">{{ t('scale') }}</span>
          <div class="anima-scale-segments studio-segments studio-segments--compact" role="radiogroup" :aria-labelledby="idOf('scale-label')" @keydown="onHiresScaleKeydown">
            <AnimatedSelection target="button[aria-checked='true']" />
            <button v-for="option in hiresScaleOptions" :key="option.value" type="button" role="radio" :data-scale="option.value" :aria-checked="hiresScale === option.value" :tabindex="hiresScale === option.value ? 0 : -1" :disabled="busy" @click="hiresScale = option.value">{{ option.label }}</button>
          </div>
          <output class="anima-output-pill" :aria-label="t('outputSize')">{{ outputSize }}</output>
        </div>
        <div class="anima-field anima-form-field">
          <label :for="idOf('upscaler')">{{ t('upscale') }}</label>
          <StudioSelect :id="idOf('upscaler')" v-model="hiresMode" :label="t('upscale')" :disabled="busy || (!canEnableHires && !hiresFix)" :options="hiresModes" />
        </div>
        <template v-if="hiresUpscaler !== 'Remacri' && hiresUpscaler !== '2x-AnimeSharpV2_MoSR_Sharp' && hiresUpscaler !== '4xNomos2_hq_mosr' && hiresUpscaler !== 'seedvr2-7b-int8'">
          <div class="anima-field anima-field--slider">
            <label :for="idOf('denoise')">{{ t('redrawStrength') }}</label>
            <StudioSlider v-model="hiresDenoise" :min="0.1" :max="1" :step="0.05" compact :show-value="false"
              class="anima-slider" :aria-label="t('redrawSlider')" :disabled="busy || (!native && comfyHiresPath === 'pixel')" />
            <input :id="idOf('denoise')" v-model.number="hiresDenoise" type="number" min="0.1" max="1" step="0.05" class="input input-sm anima-num" :disabled="busy || (!native && comfyHiresPath === 'pixel')" />
          </div>
          <div class="anima-pair">
            <div class="anima-field anima-form-field">
              <label :for="idOf('hires-steps')">{{ t('hiresSteps') }}</label>
              <input :id="idOf('hires-steps')" v-model.number="hiresSteps" type="number" min="1" max="60" step="1" class="input input-sm anima-num" :disabled="busy || hiresUpscaler === 'Auto'" />
            </div>
            <div class="anima-field anima-form-field">
              <label :for="idOf('hires-cfg')">{{ t('hiresCfg') }}</label>
              <input :id="idOf('hires-cfg')" v-model.number="hiresCfg" type="number" min="0.5" max="10" step="0.5" class="input input-sm anima-num" :disabled="busy || hiresUpscaler === 'Auto'" />
            </div>
          </div>
        </template>
        <p v-if="!native" class="anima-hint tw:text-label-xs tw:text-secondary tw:m-0">
          <template v-if="comfyHiresPath === 'refine'">{{ t('upscaleRefine') }}</template>
          <template v-else-if="comfyHiresPath === 'unknown'">{{ t('unknownPath') }}</template>
          <template v-else-if="comfyHiresPath === 'pixel'">{{ hiresUpscaler === 'Auto' && state.autoHiresModel ? t('pixelModel', { autoHiresModel: state.autoHiresModel }) : t('pixel') }}</template>
          <template v-else>{{ t('latentActive') }}</template>
        </p>
        <p v-if="native && hiresUpscaler === '4x-UltraSharp'" class="anima-hint tw:text-label-xs tw:text-secondary tw:m-0">{{ t('upscaleRefine') }}</p>
        <p v-if="native && hiresUpscaler === 'Auto'" class="anima-hint tw:text-label-xs tw:text-secondary tw:m-0">{{ t('autoUpscale') }}</p>
        <RouterLink v-if="native && hiresUpscaler === '2x-AnimeSharpV2_MoSR_Sharp' && !selectedModel?.capabilities?.hiresUpscalers?.includes('2x-AnimeSharpV2_MoSR_Sharp')" class="btn btn-quiet btn-sm" :to="{ path: '/control', query: { resource: ANIMA_PIXEL_UPSCALERS['2x-AnimeSharpV2_MoSR_Sharp'].resource }, hash: '#control-image-resources' }">{{ t('setupAnimeSharp') }}</RouterLink>
        <RouterLink v-if="native && hiresUpscaler === '4xNomos2_hq_mosr' && !selectedModel?.capabilities?.hiresUpscalers?.includes('4xNomos2_hq_mosr')" class="btn btn-quiet btn-sm" :to="{ path: '/control', query: { resource: ANIMA_PIXEL_UPSCALERS['4xNomos2_hq_mosr'].resource }, hash: '#control-image-resources' }">{{ t('setupMosr') }}</RouterLink>
        <RouterLink v-if="native && hiresUpscaler === 'seedvr2-7b-int8' && !selectedModel?.capabilities?.hiresUpscalers?.includes('seedvr2-7b-int8')" class="btn btn-quiet btn-sm" :to="{ path: '/control', query: { resource: ANIMA_PIXEL_UPSCALERS['seedvr2-7b-int8'].resource }, hash: '#control-image-resources' }">{{ t('setupSeedVr2') }}</RouterLink>
        <RouterLink v-if="hiresUpscaler === '4x-UltraSharp' && (!native || !selectedModel?.capabilities?.hiresUpscalers?.includes('4x-UltraSharp'))" class="btn btn-quiet btn-sm" :to="{ path: '/control', query: { resource: ANIMA_PIXEL_UPSCALERS['4x-UltraSharp'].resource }, hash: '#control-image-resources' }">{{ t('setupUltra') }}</RouterLink>
      </div>

      <!-- Tier 3: Core Parameter Card (LoRA + Steps / CFG + Seed) -->
      <div class="anima-subcard anima-parameter-grid">
        <div v-if="capabilities.lora && !noLoraMode && !studioLoraDisabled && hasLoraOptions" class="anima-lora-group">
          <div class="anima-field anima-form-field">
            <label :for="idOf('lora')">{{ t('characterLora') }}</label>
            <StudioSelect :id="idOf('lora')" v-model="loraId" :label="t('characterLora')" :disabled="busy"
              :options="state.loras.map(l => ({ value: l.id, label: l.name || l.id }))" />
          </div>
          <div class="anima-field anima-field--slider">
            <label :for="idOf('strength')">{{ t('loraStrength') }}</label>
            <StudioSlider v-model="loraStrength" :min="0.65" :max="1" :step="0.05" compact :show-value="false"
              class="anima-slider" :aria-label="t('loraSlider')" :disabled="busy" />
            <input :id="idOf('strength')" v-model.number="loraStrength" type="number" min="0.65" max="1" step="0.05" class="input input-sm anima-num" :disabled="busy" />
          </div>
        </div>
        <template v-if="state.family === 'krea2'">
          <div class="anima-field">
            <label :for="idOf('recipe')">{{ t('styleRecipe') }}</label>
            <StudioSelect :id="idOf('recipe')" v-model="styleRecipeId" :label="t('styleRecipe')" :options="recipeOptions" :disabled="busy" />
          </div>
          <div v-if="styleOptions.length" class="anima-field">
            <label :for="idOf('style')">{{ t('styleLora') }}</label>
            <StudioSelect :id="idOf('style')" v-model="styleLoraId" :label="t('styleLora')" :disabled="busy"
              :options="[{ value: '', label: t('noStyle') }, ...styleOptions]" />
            <span v-if="!styleLoraId" class="anima-field-hint">{{ t('styleFilesPrefix') }}<code>krea2/</code>{{ t('styleFilesMiddle') }}<code>.json</code>{{ t('styleFilesSuffix') }}</span>
            <template v-if="styleLoraId">
              <StudioSlider v-model="styleLoraStrength" :label="t('styleStrength')" :min="-2" :max="2" :step="0.05" compact :disabled="busy" />
              <label :for="idOf('second-style')">{{ t('secondLora') }}</label>
              <StudioSelect :id="idOf('second-style')" v-model="secondaryStyleLoraId" :label="t('secondLora')" :disabled="busy"
                :options="[{ value: '', label: t('noSecond') }, ...styleOptions.filter(option => option.value !== styleLoraId)]" />
              <StudioSlider v-if="secondaryStyleLoraId" v-model="secondaryStyleLoraStrength" :label="t('secondStrength')" :min="-2" :max="2" :step="0.05" compact :disabled="busy" />
            </template>
          </div>
        </template>

        <p v-if="fixedSampling" class="anima-fixed-recipe">
          <strong>{{ t('fixedSampling') }}</strong>
          <span>{{ t('stepsCfg', { steps, cfg }) }}</span>
          <span v-if="isSdCppModel && state.family === 'anima'">{{ samplerLabel }} · {{ schedulerLabel }}</span>
        </p>
        <template v-else>
          <div class="anima-field anima-field--slider">
            <label :for="idOf('steps')">{{ t('samplingSteps') }}</label>
            <StudioSlider v-model="steps" :min="engineLimits.steps.min" :max="engineLimits.steps.max" :step="1" compact :show-value="false"
              class="anima-slider" :aria-label="t('stepsSlider')" :disabled="busy" />
            <input :id="idOf('steps')" v-model.number="steps" type="number" :min="engineLimits.steps.min" :max="engineLimits.steps.max" class="input input-sm anima-num" :disabled="busy" />
          </div>
          <div class="anima-field anima-field--slider">
            <label :for="idOf('cfg')">{{ t('guidance') }} <small>CFG</small></label>
            <StudioSlider v-model="cfg" :min="state.family === 'krea2' ? engineLimits.controls.kreaCfgMin : engineLimits.cfg.min" :max="engineLimits.cfg.max" :step="0.5" compact :show-value="false"
              class="anima-slider" :aria-label="t('guidanceSlider')" :disabled="busy" />
            <input :id="idOf('cfg')" v-model.number="cfg" type="number" :min="state.family === 'krea2' ? engineLimits.controls.kreaCfgMin : engineLimits.cfg.min" :max="engineLimits.cfg.max" step="0.5" class="input input-sm anima-num" :disabled="busy" />
          </div>
        </template>

        <div class="anima-field anima-seed-field">
          <label :for="idOf('seed')">{{ t('randomSeed') }}</label>
          <div class="anima-seed-control">
            <input :id="idOf('seed')" v-model.number="seed" type="number" min="0" :max="maxSeed" step="1" :placeholder="t('random')" class="input input-sm anima-num" :disabled="busy" spellcheck="false" autocorrect="off" />
            <StudioTooltip :content="t('randomizeSeed')" anchor><button type="button" class="btn btn-ghost btn-icon btn-sm" :aria-label="t('randomizeSeed')" :disabled="busy" @click="randomSeed"><ArchiveIcon name="refresh" /></button></StudioTooltip>
          </div>
        </div>
      </div>

      <!-- Tier 4: SINGLE Progressive Disclosure for ALL Expert & Engineering Controls -->
      <details class="anima-expert-drawer">
        <StudioDisclosureSummary>
          <span>{{ t('expertDrawer') }}</span>
          <span class="anima-summary-pill">{{ expertSummaryPill }}</span>
        </StudioDisclosureSummary>
        <div data-disclosure-content class="anima-expert-body">
          <!-- Sampler & Scheduler -->
          <div v-if="!fixedSampling && isSdCppModel && state.family === 'anima'" class="anima-expert-block">
            <span class="anima-expert-kicker">{{ t('samplerScheduler') }}</span>
            <div class="anima-pair">
              <div class="anima-field anima-form-field">
                <label :for="idOf('sampler')">{{ t('sampler') }}</label>
                <StudioSelect :id="idOf('sampler')" v-model="sampler" :label="t('sampler')" :disabled="busy" :options="sdCppSamplerOptions" />
              </div>
              <div class="anima-field anima-form-field">
                <label :for="idOf('scheduler')">{{ t('scheduler') }}</label>
                <StudioSelect :id="idOf('scheduler')" v-model="scheduler" :label="t('scheduler')" :disabled="busy" :options="sdCppSchedulerOptions" />
              </div>
            </div>
          </div>

          <!-- Cache Threshold -->
          <div v-if="teaCache && (nativeAnima || capabilities.teaCache)" class="anima-expert-block">
            <div class="anima-field anima-field--slider">
              <label :for="idOf('cache-threshold')">{{ t('cacheThreshold') }} <small>{{ cacheName }}</small></label>
              <StudioSlider :model-value="cacheThreshold" :min="0" :max="0.25" :step="0.01" compact :show-value="false" class="anima-slider" :aria-label="t('thresholdSlider')" :aria-describedby="idOf('cache-threshold-hint')" :disabled="busy" @update:model-value="patch({ teaCacheThresh: $event })" />
              <input :id="idOf('cache-threshold')" type="number" min="0" max="0.25" step="0.01" :value="cacheThreshold" class="input input-sm anima-num" :disabled="busy" :aria-describedby="idOf('cache-threshold-hint')" @change="updateCacheThreshold" />
              <span :id="idOf('cache-threshold-hint')" class="anima-field-hint">{{ isSdCppModel ? t('thresholdNative') : t('thresholdDefault') }}</span>
            </div>
          </div>

          <!-- Custom Assets (demoted into expert drawer) -->
          <div v-if="state.family === 'anima'" class="anima-expert-block">
            <div class="anima-expert-row">
              <span>{{ t('customAssets') }}</span>
              <button type="button" class="btn btn-quiet btn-sm" @click="toggleCustomAssets">
                {{ customAssetsOpen ? t('rawPromptHide') : t('customBadge') }}
              </button>
            </div>
            <AsyncPanel v-if="customAssetsOpen && customAssetsLoaded" :loader="loadAnimaCustomAssets" :label="t('customAssets')" v-slot="{ component }">
              <component :is="component" :models="state.models" :loras="state.loras" :model-id="state.modelId" :lora-id="state.loraId" />
            </AsyncPanel>
          </div>

          <!-- Runner Switch (relocated from top of inspector) -->
          <div v-if="$slots.runner" class="anima-expert-block">
            <slot name="runner" />
          </div>

          <!-- Raw Prompts preview -->
          <div class="anima-expert-block">
            <div class="anima-expert-row">
              <div class="anima-expert-row-copy">
                <span class="anima-expert-row-title">{{ t('rawPrompts') }}</span>
                <small class="anima-expert-row-sub">{{ promptSummaryPill }}</small>
              </div>
              <button type="button" class="btn btn-quiet btn-sm" @click="rawPromptsOpen = !rawPromptsOpen">
                {{ rawPromptsOpen ? t('rawPromptHide') : t('rawPromptToggle') }}
              </button>
            </div>
            <div v-if="rawPromptsOpen" class="anima-raw-prompts">
              <label :for="idOf('prompt')" class="anima-label">{{ t('positive') }}</label>
              <textarea :id="idOf('prompt')" :value="state.prompt" rows="4" class="input anima-textarea" readonly spellcheck="false" autocorrect="off"></textarea>
              <template v-if="capabilities.negative">
                <label :for="idOf('negative')" class="anima-label">{{ t('negative') }}</label>
                <textarea :id="idOf('negative')" :value="state.negative" rows="2" class="input anima-textarea" readonly spellcheck="false" autocorrect="off"></textarea>
              </template>
            </div>
          </div>
        </div>
      </details>
    </div>
  </section>
</template>

<style scoped>
.anima-quick-panel { min-width: 0; margin: 0; }
.anima-body { display: grid; gap: var(--s-3); min-width: 0; container-type: inline-size; }
.anima-setup-link { justify-self: start; white-space: normal; text-align: left; }

/* Tier 1: Top preset bar */
.anima-top-bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2); min-inline-size: 0; }
.anima-preset-segments.studio-segments[role] { flex: 1 1 11rem; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.anima-preset-segments button { padding-inline: var(--s-2); white-space: nowrap; }
.anima-reset-btn { flex-shrink: 0; margin-inline-start: auto; }

/* Tier 2: 2-column Bento feature toggle cards */
.anima-feature-bento { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-2); min-inline-size: 0; }
.anima-feature-bento[data-single='true'] { grid-template-columns: minmax(0, 1fr); }
.anima-feature-card {
  display: grid; gap: var(--s-1); min-inline-size: 0;
  padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-base);
}
.anima-feature-card[data-active='true'] { border-color: color-mix(in srgb, var(--accent) 45%, var(--border-soft)); }
.anima-feature-toggle { width: 100%; min-width: 0; color: var(--text-primary); font: 600 var(--fs-label-sm)/var(--lh-tight) var(--font-sans); }
.anima-feature-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.anima-feature-meta { color: var(--text-muted); font-family: var(--font-mono); font-size: var(--fs-label-xs); font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Tier 3: Subcard container for contextual hires and core sliders */
.anima-subcard {
  padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-base);
}

.anima-fixed-recipe { display: flex; flex-wrap: wrap; gap: var(--s-1) var(--s-2); align-items: center; margin: 0; font-size: var(--fs-label); color: var(--text-secondary); }
.anima-fixed-recipe strong { color: var(--text-primary); }
.anima-parameter-grid { display: grid; gap: var(--s-3); min-width: 0; }
.anima-field { display: grid; align-items: center; gap: var(--s-2); min-width: 0; }
.anima-field--slider { grid-template-columns: minmax(5.5rem, max-content) minmax(48px, 1fr) 4rem; }
.anima-field-hint { grid-column: 1 / -1; color: var(--text-secondary); font-size: var(--fs-label-xs); line-height: var(--lh-label); }
.anima-form-field { display: grid; align-content: start; gap: var(--s-1); min-width: 0; }
.anima-lora-group { display: grid; gap: var(--s-2); min-width: 0; }
.anima-pair { display: grid; grid-template-columns: 1fr 1fr; gap: var(--s-2); min-width: 0; }
.anima-hires-scale-row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); min-width: 0; }
.anima-label-inline { color: var(--text-secondary); font-size: var(--fs-label-sm); line-height: var(--lh-label); }
.anima-hires-scale-row .anima-scale-segments.studio-segments[role] { display: inline-grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.anima-scale-segments button { padding: var(--s-1) var(--s-3); font-variant-numeric: tabular-nums; }
.anima-scale-segments button:disabled { color: var(--text-disabled); }
.anima-output-pill { margin-inline-start: auto; padding: 2px var(--s-2); border: 1px solid var(--border-soft); border-radius: var(--r-pill); background: var(--bg-surface); color: var(--text-primary); font-size: var(--fs-label-xs); font-variant-numeric: tabular-nums; }
.anima-field label, .anima-label { color: var(--text-secondary); font-size: var(--fs-label-sm); line-height: var(--lh-label); }
.anima-field label small { color: var(--text-muted); font-size: var(--fs-label-xs); font-family: var(--font-mono); }
.anima-field .studio-select-wrapper { width: 100%; min-width: 0; }
.anima-num, .anima-textarea { width: 100%; min-width: 0; font-variant-numeric: tabular-nums; }
.anima-slider { width: 100%; }
.anima-seed-field { grid-template-columns: 5.5rem minmax(0, 1fr); }
.anima-seed-control { display: flex; gap: var(--s-2); min-width: 0; }
.anima-seed-control .anima-num { flex: 1; width: 0; font-family: var(--font-mono); }
.anima-seed-control .btn { flex: none; }

/* Tier 4: Single consolidated expert disclosure */
.anima-expert-drawer {
  min-width: 0; border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-base); overflow: hidden;
}
.anima-expert-drawer > :deep(summary) { color: var(--text-secondary); cursor: pointer; font-size: var(--fs-label-sm); padding: var(--s-2) var(--s-3); }
.anima-expert-drawer::details-content { transition: none; }
.anima-expert-body { display: grid; gap: var(--s-3); padding: var(--s-3); border-top: 1px solid var(--border-soft); }
.anima-expert-block { display: grid; gap: var(--s-2); min-inline-size: 0; }
.anima-expert-block + .anima-expert-block { padding-top: var(--s-3); border-top: 1px solid var(--border-soft); }
.anima-expert-kicker { color: var(--text-muted); font-size: var(--fs-label-xs); font-weight: 600; }
.anima-expert-row { display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); font-size: var(--fs-label-sm); color: var(--text-secondary); }
.anima-expert-row > .btn { flex-shrink: 0; white-space: nowrap; }
.anima-expert-row-copy { display: grid; gap: 2px; min-inline-size: 0; }
.anima-expert-row-title { color: var(--text-secondary); font-size: var(--fs-label-sm); line-height: var(--lh-tight); }
.anima-expert-row-sub { color: var(--text-muted); font-family: var(--font-mono); font-size: var(--fs-label-xs); font-variant-numeric: tabular-nums; }
.anima-summary-pill { min-width: 0; margin-inline-start: auto; margin-inline-end: var(--s-1); padding: 2px var(--s-2); border: 1px solid var(--border-soft); border-radius: var(--r-pill); background: var(--bg-surface); color: var(--text-secondary); font-size: var(--fs-label-xs); font-family: var(--font-mono); }
.anima-summary-pill + :deep(.studio-disclosure-chevron) { margin-inline-start: 0; }
.anima-raw-prompts { display: grid; gap: var(--s-2); }
.anima-label { display: block; margin: 0; }
.anima-textarea { font-family: var(--font-mono); }
.anima-quick-panel summary:focus-visible { outline: none; box-shadow: var(--focus-shadow); }

@container (max-width: 260px) {
  .anima-feature-bento { grid-template-columns: minmax(0, 1fr); }
}
@container (max-width: 220px) {
  .anima-field--slider { grid-template-columns: minmax(0, 1fr) 4.25rem; }
  .anima-field--slider .anima-num { grid-column: 2; grid-row: 1; }
  .anima-field--slider .anima-slider { grid-column: 1 / -1; grid-row: 2; }
}
</style>
