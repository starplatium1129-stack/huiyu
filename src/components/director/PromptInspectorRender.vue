<template>
  <div class="result-frame step-panel">
    <section v-if="drawEngine !== 'sd' && (animaState.errorReport || animaState.errorMsg)" class="inspector-generation-error" role="alert" aria-label="绘制恢复">
      <strong>{{ generationPresentation.needsReview ? '任务与结果待核对' : generationPresentation.phase === 'cancelling' ? '取消尚未确认' : animaState.errorReport?.title || '绘制未完成' }}</strong>
      <p>{{ generationPresentation.needsReview || generationPresentation.phase === 'cancelling' ? generationPresentation.message : animaState.errorReport?.message || animaState.errorMsg }}</p>
      <button v-if="generationPresentation.needsReview" class="btn btn-ghost btn-sm" type="button" @click="generationPresentation.review">重新查询原请求</button>
      <button v-else-if="generationPresentation.phase !== 'cancelling'" class="btn btn-ghost btn-sm anima-retry" type="button" :disabled="generationBusy" @click="retryAnima">按当前设置重试</button>
      <details v-if="animaState.errorReport?.details"><StudioDisclosureSummary>技术细节</StudioDisclosureSummary><code>{{ animaState.errorReport.details }}</code></details>
    </section>
    <div class="inspector-engine-settings" role="group" aria-label="模型与引擎">
    <div v-content-motion:fade="drawEngine" class="base-model-picker">
      <div class="base-model-header">
        <label for="baseModel">基础模型</label>
        <div v-if="hasDualRunnerModes" class="studio-segments studio-segments--compact runner-mode-toggle" role="group" aria-label="模型运行核心">
          <AnimatedSelection />
          <button type="button" :aria-pressed="nativeRunnerMode === 'sdcpp'" :disabled="generationBusy" @click="chooseRunnerMode('sdcpp')">sd.cpp</button>
          <button type="button" :aria-pressed="nativeRunnerMode === 'python'" :disabled="generationBusy" @click="chooseRunnerMode('python')">Python</button>
        </div>
      </div>
      <StudioSelect id="baseModel" size="sm" label="基础模型" :model-value="animaState.modelId"
        :disabled="generationBusy" :hint="generationBusy ? BUSY_HINT : undefined"
        :options="animaModelOptions" @update:model-value="onAnimaModelSelected" />
    </div>
    <div v-if="drawEngine === 'anima' && currentCapabilities.lora && !pb.castRequiresNoLora && !pb.isPopular && (pb.char === 'nene' || pb.char === 'natsume')" class="character-lora-setting">
      <ToggleSwitch :model-value="animaState.characterLoraEnabled !== false"
        :disabled="generationBusy || (!supportsNoLora && animaState.characterLoraEnabled !== false)"
        label="使用角色 LoRA" @update:model-value="setCharacterLoraEnabled">
        <span>使用角色 LoRA</span>
      </ToggleSwitch>
      <small v-if="!supportsNoLora">当前底模尚未确认支持无角色 LoRA</small>
    </div>
    </div>
    <section class="inspector-size-section"><slot name="size" /></section>
    <section class="inspector-style-section"><slot name="style" /></section>
    <details class="inspector-route inspector-advanced" @toggle="onAdvancedToggle">
      <StudioDisclosureSummary data-spring-button><span data-press-content class="inspector-detail-label"><span><ArchiveIcon name="gear" />{{ pb.directorMode === 'pro' ? '采样与细节' : '高级调整' }}</span><small>{{ generationPresetSummary || `${animaState.steps} 步 · CFG ${animaState.cfg}` }}</small></span></StudioDisclosureSummary>
      <div data-disclosure-content class="inspector-advanced-body">
        <template v-if="advancedLoaded">
          <AsyncPanel v-if="pb.directorMode !== 'pro'" :loader="loadCreativeSliders" label="画面采样微调" v-slot="{ component }">
            <component :is="component" :draw-engine="drawEngine" :disabled="generationBusy"
              v-model:sd-params="pb.sdParams" :anima-state="animaState" @touch-sd="pb.markParamTouched" @patch-anima="patchAnimaState" @reset-anima="resetAnimaDefaults" />
          </AsyncPanel>
          <AsyncPanel v-else :loader="loadAnimaQuickPanel" label="引擎采样参数" v-slot="{ component }">
            <component :is="component" :state="animaState" :no-lora="animaNoLoraMode" :studio-lora-disabled="!pb.isPopular && animaState.characterLoraEnabled === false" @update:state="patchAnimaState" @reset-defaults="resetAnimaDefaults" />
          </AsyncPanel>
        </template>
      </div>
    </details>
    <ManagedDrawingRouteCard v-if="managedRoute" :route="managedRoute" :history="pb.history" :subject="pb.subject"
      :expert="pb.directorMode === 'pro'" :busy="generationBusy" @apply="applyManagedRoute" @reuse="reuseSuccessfulRecipe" />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import { ANIMA_LORA_BY_CHARACTER } from '@/composables/generation/animaSessionContract'
import {
  counterpartModelId, isSdCppModelId, nativeRunnerMode, setNativeRunnerMode,
  stripSdCppLabelSuffix, syncNativeRunnerModeFromModel, type NativeRunnerMode,
} from '@/storage/nativeRunnerMode'
const loadCreativeSliders = () => import('@/components/director/CasualCreativeSliders.vue')
const loadAnimaQuickPanel = () => import('@/components/AnimaQuickPanel.vue')
import type { StudioSelectOption } from '@/components/ui/StudioSelect.vue'
import type { PromptRenderBindings } from '@/composables/prompt/promptPanelBindings'
const ManagedDrawingRouteCard = defineAsyncComponent(() => import('@/components/ManagedDrawingRouteCard.vue'))
const props = defineProps<{ bindings: PromptRenderBindings }>()
const advancedLoaded = ref(false)
function onAdvancedToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) advancedLoaded.value = true
}
const { pb, generationBusy, generationPresentation, animaState, drawEngine, generationPresetSummary, managedRoute, applyManagedRoute,
  reuseSuccessfulRecipe, BUSY_HINT, selectAnimaModel,
  animaNoLoraMode, currentCapabilities, patchAnimaState, resetAnimaDefaults, refreshAnimaBackend, retryAnima } = props.bindings
const hasDualRunnerModes = computed(() => animaState.value.provider === 'native'
  && animaState.value.models.some(model => isSdCppModelId(model.id))
  && animaState.value.models.some(model => !isSdCppModelId(model.id)))
const visibleAnimaModels = computed(() => !hasDualRunnerModes.value
  ? animaState.value.models
  : animaState.value.models.filter(model => isSdCppModelId(model.id) === (nativeRunnerMode.value === 'sdcpp')))
const animaModelOptions = computed<StudioSelectOption[]>(() => [...visibleAnimaModels.value]
  .sort((a, b) => Number(a.available === false) - Number(b.available === false))
  .map(model => {
    const baseLabel = hasDualRunnerModes.value && nativeRunnerMode.value === 'sdcpp'
      ? stripSdCppLabelSuffix(model.label || model.id)
      : (model.label || model.id)
    return {
      value: model.id,
      label: baseLabel + (model.available === false ? animaState.value.provider === 'native' ? ' · 原生未就绪' : ' · 暂不可用' : ''),
      disabled: model.available === false,
    }
  }))
function reconcileRunnerModel(mode: NativeRunnerMode) {
  if (!hasDualRunnerModes.value || generationBusy.value) return
  const current = animaState.value.modelId
  const next = counterpartModelId(current, animaState.value.models, mode)
  if (next && next !== current) selectAnimaModel(next)
}
function chooseRunnerMode(mode: NativeRunnerMode) {
  if (generationBusy.value || nativeRunnerMode.value === mode) return
  setNativeRunnerMode(mode)
  reconcileRunnerModel(mode)
}
watch([hasDualRunnerModes, nativeRunnerMode, () => animaState.value.models], ([dual]) => {
  if (!dual) return
  syncNativeRunnerModeFromModel(animaState.value.modelId, false)
  reconcileRunnerModel(nativeRunnerMode.value)
}, { immediate: true })
const supportsNoLora = computed(() => currentCapabilities.value.noLora)
function setCharacterLoraEnabled(enabled: boolean) {
  const character = pb.char
  if (character !== 'nene' && character !== 'natsume') return
  const id = ANIMA_LORA_BY_CHARACTER[character]
  patchAnimaState({ characterLoraEnabled: enabled, loraId: enabled && animaState.value.loras.some(item => item.id === id && item.available !== false) ? id : '' })
  if (enabled) void refreshAnimaBackend()
}
function onAnimaModelSelected(value: string | number) { selectAnimaModel(String(value)) }
</script>

<style>
@reference "../../assets/css/tailwind.css";
/* Engines remain visible as segments; models use the shared selector. */
.pb .inspector-engine-settings { @apply tw:grid tw:gap-s-2; padding-bottom:var(--s-3); }
.pb .base-model-picker { @apply tw:grid tw:min-w-0 tw:gap-s-2; }
.pb .base-model-header { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); min-width:0; }
.pb .base-model-picker label { @apply tw:text-secondary tw:text-label tw:font-semibold; }
.pb .runner-mode-toggle { flex:none; }
.pb .runner-mode-toggle button { padding:2px var(--s-2); font-size:var(--fs-label-xs); line-height:var(--lh-tight); }
.pb .base-model-picker .studio-select-wrapper { @apply tw:w-full tw:min-w-0; }
.pb .character-lora-setting { display:grid; gap:var(--s-2); padding-top:var(--s-2); color:var(--text-secondary); }
.pb .character-lora-setting .toggle-switch { width:100%; font:400 var(--fs-label)/var(--lh-label) var(--font-sans); }
.pb .character-lora-setting small { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); }


.pb .inspector-advanced-body { @apply tw:grid tw:gap-s-3 tw:pt-s-3; }
.pb .inspector-advanced-body .panel { margin:0; }
.pb .inspector-generation-error { @apply tw:grid tw:gap-s-2 tw:p-s-3 tw:rounded-md tw:text-danger-text tw:text-label; border:1px solid var(--border-strong); background:var(--bg-deep); overflow-wrap:anywhere; }
.pb .inspector-generation-error p { margin:0; line-height:var(--lh-body); }
.pb .inspector-generation-error .anima-retry { justify-self:start; }
.pb .inspector-generation-error summary { cursor:pointer; color:var(--text-secondary); }
.pb .inspector-generation-error code { display:block; margin-top:var(--s-2); max-height:140px; overflow:auto; white-space:pre-wrap; color:var(--text-secondary); }

.pb .inspector-workbench #stepResult .result-frame { gap:0; }
.pb .base-model-picker { margin-top:var(--s-1); }
.pb .base-model-picker .studio-select-value { white-space:normal; overflow-wrap:anywhere; text-align:left; }
.pb .inspector-size-section,.pb .inspector-style-section { padding:var(--s-3) 0; border-top:1px solid var(--border-soft); }
.pb .inspector-detail-label { display:grid; gap:var(--s-2); min-width:0; }
.pb .inspector-detail-label>span { display:flex; gap:var(--s-2); align-items:center; }
.pb .inspector-detail-label small { color:var(--text-muted); font-size:var(--fs-label-xs); font-weight:400; line-height:var(--lh-label); overflow-wrap:anywhere; }
@media (min-width:1024px) and (max-width:1440px) {
  .pb .inspector-engine-settings { gap:var(--s-3); }
}
</style>
