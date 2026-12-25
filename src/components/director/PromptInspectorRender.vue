<template>
  <div class="result-frame step-panel">
    <section v-if="drawEngine !== 'sd' && (animaState.errorReport || animaState.errorMsg)" class="inspector-generation-error" role="alert" :aria-label="panelText('recovery')">
      <strong>{{ generationPresentation.needsReview ? panelText('checkTask') : generationPresentation.phase === 'cancelling' ? panelText('cancelUnknown') : animaState.errorReport?.title || panelText('unfinished') }}</strong>
      <p>{{ generationPresentation.needsReview || generationPresentation.phase === 'cancelling' ? generationPresentation.message : animaState.errorReport?.message || animaState.errorMsg }}</p>
      <button v-if="generationPresentation.needsReview" class="btn btn-ghost btn-sm" type="button" @click="generationPresentation.review">{{ panelText('query') }}</button>
      <button v-else-if="generationPresentation.phase !== 'cancelling'" class="btn btn-ghost btn-sm anima-retry" type="button" :disabled="generationBusy" @click="retryAnima">{{ panelText('retry') }}</button>
      <details v-if="animaState.errorReport?.details"><StudioDisclosureSummary>{{ panelText('details') }}</StudioDisclosureSummary><code>{{ animaState.errorReport.details }}</code></details>
    </section>
    <div class="inspector-engine-settings" role="group" :aria-label="panelText('modelEngine')">
    <div v-content-motion:fade="drawEngine" class="base-model-picker">
      <div class="base-model-header">
        <label for="baseModel">{{ panelText('baseModel') }}</label>
        <span v-if="isCustomAnimaModel(selectedAnimaModel)" class="base-model-badge">{{ panelText('customBadge') }}</span>
      </div>
      <StudioSelect id="baseModel" size="sm" :label="panelText('baseModel')" :model-value="animaState.modelId"
        :disabled="generationBusy" :hint="generationBusy ? BUSY_HINT : undefined"
        :options="animaModelOptions" @update:model-value="onAnimaModelSelected" />
    </div>
    <div v-if="drawEngine === 'anima' && currentCapabilities.lora && !pb.castRequiresNoLora && !pb.isPopular && (pb.char === 'nene' || pb.char === 'natsume')" class="character-lora-setting">
      <ToggleSwitch :model-value="animaState.characterLoraEnabled !== false"
        :disabled="generationBusy || (!supportsNoLora && animaState.characterLoraEnabled !== false)"
        :label="panelText('useLora')" @update:model-value="setCharacterLoraEnabled">
        <span>{{ panelText('useLora') }}</span>
      </ToggleSwitch>
      <small v-if="!supportsNoLora">{{ panelText('loraUnknown') }}</small>
    </div>
    </div>
    <details v-if="drawEngine === 'anima' && pb.directorMode !== 'pro'" class="inspector-route inspector-custom-assets" @toggle="onCustomAssetsToggle">
      <StudioDisclosureSummary>
        <span>{{ panelText('customAssets') }}</span>
        <span class="anima-summary-pill">{{ panelText('customAssetsSummary') }}</span>
      </StudioDisclosureSummary>
      <AsyncPanel v-if="customAssetsLoaded" :loader="loadAnimaCustomAssets" :label="panelText('customAssets')" v-slot="{ component }">
        <component :is="component" :models="animaState.models" :loras="animaState.loras" :model-id="animaState.modelId" :lora-id="animaState.loraId" />
      </AsyncPanel>
    </details>
    <section class="inspector-size-section"><slot name="size" /></section>
    <section class="inspector-style-section"><slot name="style" /></section>
    <details class="inspector-route inspector-advanced" @toggle="onAdvancedToggle">
      <StudioDisclosureSummary data-spring-button><span data-press-content class="inspector-detail-label"><span><ArchiveIcon name="gear" />{{ pb.directorMode === 'pro' ? panelText('sampling') : panelText('tuning') }}</span><small>{{ generationPresetSummary || panelText('stepsCfg', { steps: animaState.steps, cfg: animaState.cfg }) }}</small></span></StudioDisclosureSummary>
      <div data-disclosure-content class="inspector-advanced-body">
        <template v-if="advancedLoaded">
          <template v-if="pb.directorMode !== 'pro'">
            <AsyncPanel :loader="loadCreativeSliders" :label="panelText('samplingTuning')" v-slot="{ component }">
              <component :is="component" :draw-engine="drawEngine" :disabled="generationBusy"
                v-model:sd-params="pb.sdParams" :anima-state="animaState" @touch-sd="pb.markParamTouched" @patch-anima="patchAnimaState" @reset-anima="resetAnimaDefaults" />
            </AsyncPanel>
            <details v-if="hasDualRunnerModes" class="inspector-route inspector-runner-disclosure">
              <StudioDisclosureSummary>
                <span>{{ panelText('runner') }}</span>
              </StudioDisclosureSummary>
              <div data-disclosure-content class="inspector-runner-body">
                <DrawingRunnerSwitch :model-id="animaState.modelId" :models="animaState.models"
                  :busy="generationBusy" @select="chooseRunnerModel" />
              </div>
            </details>
          </template>
          <AsyncPanel v-else :loader="loadAnimaQuickPanel" :label="panelText('engineParams')" v-slot="{ component }">
            <component :is="component" :state="animaState" :no-lora="animaNoLoraMode" :studio-lora-disabled="!pb.isPopular && animaState.characterLoraEnabled === false" @update:state="patchAnimaState" @reset-defaults="resetAnimaDefaults">
              <template v-if="hasDualRunnerModes" #runner>
                <DrawingRunnerSwitch :model-id="animaState.modelId" :models="animaState.models"
                  :busy="generationBusy" @select="chooseRunnerModel" />
              </template>
            </component>
          </AsyncPanel>
        </template>
      </div>
    </details>
    <ManagedDrawingRouteCard v-if="managedRoute" :route="managedRoute" :history="pb.history" :subject="pb.subject"
      :busy="generationBusy" @apply="applyManagedRoute" @reuse="reuseSuccessfulRecipe" />
  </div>
</template>

<script setup lang="ts">
import { drawingInspectorText as panelText } from '@/i18n/drawingInspector'
import { computed, defineAsyncComponent, ref } from 'vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import DrawingRunnerSwitch from './DrawingRunnerSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import { ANIMA_LORA_BY_CHARACTER } from '@/composables/generation/animaSessionContract'
import { isSdCppModelId, setNativeRunnerMode, stripSdCppLabelSuffix, type NativeRunnerMode } from '@/storage/nativeRunnerMode'
const loadCreativeSliders = () => import('@/components/director/CasualCreativeSliders.vue')
const loadAnimaQuickPanel = () => import('@/components/AnimaQuickPanel.vue')
const loadAnimaCustomAssets = () => import('@/components/AnimaCustomAssetsPanel.vue')
import type { StudioSelectOption } from '@/components/ui/StudioSelect.vue'
import type { AnimaOption } from '@/types/anima'
import type { PromptRenderBindings } from '@/composables/prompt/promptPanelBindings'
const ManagedDrawingRouteCard = defineAsyncComponent(() => import('@/components/ManagedDrawingRouteCard.vue'))
const props = defineProps<{ bindings: PromptRenderBindings }>()
const advancedLoaded = ref(false)
const customAssetsLoaded = ref(false)
function onAdvancedToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) advancedLoaded.value = true
}
function onCustomAssetsToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) customAssetsLoaded.value = true
}
const { pb, generationBusy, generationPresentation, animaState, drawEngine, generationPresetSummary, managedRoute, applyManagedRoute,
  reuseSuccessfulRecipe, BUSY_HINT, selectAnimaModel,
  animaNoLoraMode, currentCapabilities, patchAnimaState, resetAnimaDefaults, refreshAnimaBackend, retryAnima } = props.bindings
const hasDualRunnerModes = computed(() => animaState.value.provider === 'native'
  && animaState.value.models.some(model => model.available === true && isSdCppModelId(model.id))
  && animaState.value.models.some(model => model.available === true && !isSdCppModelId(model.id)))
function isCustomAnimaModel(model: AnimaOption | null | undefined): boolean {
  if (!model) return false
  if (model.custom === true || model.source === 'custom') return true
  return /(?:^|[-_:. ])(?:custom|user|local)(?:[-_:. ]|$)/i.test([model.id, model.label ?? '', model.name ?? ''].join(' '))
}
const animaModelOptions = computed<StudioSelectOption[]>(() => [...animaState.value.models]
  .sort((a, b) => Number(a.available === false) - Number(b.available === false))
  .map(model => {
    const cleanLabel = stripSdCppLabelSuffix(model.label || model.id)
    return {
      value: model.id,
      label: (model.available === false
        ? animaState.value.provider === 'native' ? panelText('nativeUnready', { value1: cleanLabel }) : panelText('unavailable', { value1: cleanLabel })
        : cleanLabel) + (isCustomAnimaModel(model) ? ' · ' + panelText('customBadge') : ''),
      disabled: model.available === false,
    }
  }))
function chooseRunnerModel(id: string, mode: NativeRunnerMode) {
  if (generationBusy.value || !animaState.value.models.some(model => model.id === id && model.available === true)) return
  selectAnimaModel(id)
  setNativeRunnerMode(mode)
}
const selectedAnimaModel = computed(() => animaState.value.models.find(model => model.id === animaState.value.modelId) ?? null)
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
.pb .base-model-badge { padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); color:var(--accent); font-size:var(--fs-label-xs); font-weight:600; }
.pb .base-model-picker .studio-select-wrapper { @apply tw:w-full tw:min-w-0; }
.pb .character-lora-setting { display:grid; gap:var(--s-2); padding-top:var(--s-2); color:var(--text-secondary); }
.pb .character-lora-setting .toggle-switch { width:100%; font:400 var(--fs-label)/var(--lh-label) var(--font-sans); }
.pb .character-lora-setting small { color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); }


.pb .inspector-advanced-body { @apply tw:grid tw:gap-s-3 tw:pt-s-3; }
.pb .inspector-custom-assets .anima-custom-assets { padding-block:var(--s-2); }
.pb .inspector-advanced-body .panel { margin:0; padding:0; border:0; background:transparent; box-shadow:none; }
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
