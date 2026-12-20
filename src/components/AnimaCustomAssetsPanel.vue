<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import { animaQuickPanelText as t } from '@/i18n/animaQuickPanel'
import type { AnimaOption } from '@/types/anima'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'

const props = defineProps<{
  models: readonly AnimaOption[]
  loras: readonly AnimaOption[]
  modelId: string
  loraId: string
}>()

function isCustomAsset(asset: AnimaOption | null | undefined): boolean {
  if (!asset) return false
  if (asset.custom === true || asset.source === 'custom') return true
  return /(?:^|[-_:. ])(?:custom|user|local)(?:[-_:. ]|$)/i.test(`${asset.id} ${asset.label ?? ''} ${asset.name ?? ''}`)
}

function assetText(asset: AnimaOption | null | undefined): string {
  return asset ? `${asset.id} ${asset.label ?? ''} ${asset.name ?? ''} ${asset.parameterCount ?? ''}` : ''
}

function numberValue(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const localHost = computed(() => isLocalStudioHost())
const selectedModel = computed(() => props.models.find(model => model.id === props.modelId) ?? null)
const selectedLora = computed(() => props.loras.find(lora => lora.id === props.loraId) ?? null)
const customModels = computed(() => props.models.filter(isCustomAsset))
const customLoras = computed(() => props.loras.filter(isCustomAsset))
const modelIsCustom = computed(() => isCustomAsset(selectedModel.value))
const loraIsCustom = computed(() => isCustomAsset(selectedLora.value))
const modelText = computed(() => assetText(selectedModel.value))
const modelIs29B = computed(() => /2[._-]?9\s*b/i.test(modelText.value))
const modelIs2B = computed(() => /(?:^|[\s._-])2(?:\.0)?\s*b(?:$|[\s._-])/i.test(modelText.value))
const noLora29B = computed(() =>
  Boolean(selectedModel.value && (modelIs29B.value
    || (selectedModel.value.capabilities?.noLora === true && selectedModel.value.capabilities?.lora === false))))
const loraCompatible2B = computed(() =>
  Boolean(selectedModel.value && !noLora29B.value && selectedModel.value.capabilities?.lora === true
    && (modelIs2B.value || modelIsCustom.value)))
const defaultSteps = computed(() => numberValue(selectedModel.value?.defaults?.steps))
const defaultCfg = computed(() => numberValue(selectedModel.value?.defaults?.cfg))
const triggerWords = computed(() => (selectedLora.value?.triggerWords ?? selectedLora.value?.trigger_words ?? [])
  .filter(word => typeof word === 'string' && word.trim())
  .map(word => word.trim()))
const resourceRoute = computed(() => ({
  path: '/control',
  query: { engine: 'native', model: selectedModel.value?.id ?? '' },
  hash: '#control-image-resources',
}))
</script>

<template>
  <section class="anima-custom-assets" :aria-label="t('customAssets')">
    <p class="anima-custom-assets-hint">{{ t('customAssetsHint') }}</p>

    <div class="anima-custom-assets-counts" aria-live="polite">
      <span>{{ t('customModelCount', { count: customModels.length }) }}</span>
      <span>{{ t('customLoraCount', { count: customLoras.length }) }}</span>
    </div>

    <div v-if="selectedModel" class="anima-custom-asset-card">
      <div class="anima-custom-asset-heading">
        <strong>{{ t('customModel') }}</strong>
        <span class="anima-custom-badge">{{ modelIsCustom ? t('customBadge') : t('builtinBadge') }}</span>
      </div>
      <div class="anima-custom-asset-name">{{ selectedModel.label || selectedModel.name || selectedModel.id }}</div>
      <div v-if="defaultSteps !== null || defaultCfg !== null" class="anima-custom-asset-meta">
        <span>{{ t('modelDefaults') }}</span>
        <span>{{ defaultSteps ?? '—' }} {{ t('samplingSteps') }} · CFG {{ defaultCfg ?? '—' }}</span>
      </div>
      <p v-if="loraCompatible2B" class="anima-custom-asset-note">
        <strong>{{ t('loraCompatible2b') }}</strong>
        <span>{{ t('loraCompatible2bHint') }}</span>
      </p>
      <p v-if="noLora29B" class="anima-custom-asset-note">
        <strong>{{ t('noLora29b') }}</strong>
        <span>{{ t('noLora29bHint') }}</span>
      </p>
    </div>

    <div v-if="selectedLora" class="anima-custom-asset-card">
      <div class="anima-custom-asset-heading">
        <strong>{{ t('characterLora') }}</strong>
        <span class="anima-custom-badge">{{ loraIsCustom ? t('customBadge') : t('builtinBadge') }}</span>
      </div>
      <div class="anima-custom-asset-name">{{ selectedLora.label || selectedLora.name || selectedLora.id }}</div>
      <div class="anima-custom-asset-trigger">
        <span class="anima-custom-asset-meta-label">{{ t('triggerWords') }}</span>
        <div v-if="triggerWords.length" class="anima-custom-trigger-list">
          <code v-for="word in triggerWords" :key="word">{{ word }}</code>
        </div>
        <span v-else class="anima-custom-asset-empty">{{ t('noTriggerWords') }}</span>
      </div>
      <p v-if="triggerWords.length" class="anima-custom-asset-note">{{ t('triggerWordsHint') }}</p>
    </div>

    <div class="anima-custom-assets-actions">
      <RouterLink v-if="localHost && selectedModel" class="btn btn-quiet btn-sm" :to="resourceRoute">
        {{ t('manageResources') }}
      </RouterLink>
      <span v-else class="anima-custom-asset-empty">{{ t('desktopOnly') }}</span>
    </div>
  </section>
</template>

<style scoped>
.anima-custom-assets { display:grid; gap:var(--s-3); min-width:0; }
.anima-custom-assets-hint,.anima-custom-asset-note,.anima-custom-asset-empty { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); overflow-wrap:anywhere; }
.anima-custom-assets-counts { display:flex; flex-wrap:wrap; gap:var(--s-2); color:var(--text-muted); font-size:var(--fs-label-xs); }
.anima-custom-asset-card { display:grid; gap:var(--s-2); min-width:0; padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); }
.anima-custom-asset-heading { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); color:var(--text-primary); font-size:var(--fs-label); }
.anima-custom-badge { flex:none; padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); color:var(--accent); font-size:var(--fs-label-xs); font-weight:600; }
.anima-custom-asset-name { color:var(--text-primary); overflow-wrap:anywhere; font-family:var(--font-mono); font-size:var(--fs-label-xs); }
.anima-custom-asset-meta,.anima-custom-asset-trigger { display:grid; gap:var(--s-1); color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); }
.anima-custom-asset-meta-label { color:var(--text-muted); }
.anima-custom-asset-note { display:grid; gap:2px; }
.anima-custom-asset-note strong { color:var(--text-primary); font-weight:600; }
.anima-custom-trigger-list { display:flex; flex-wrap:wrap; gap:var(--s-1); }
.anima-custom-trigger-list code { padding:2px var(--s-1); border-radius:var(--r-sm); background:var(--bg-deep); color:var(--text-primary); font-family:var(--font-mono); font-size:var(--fs-label-xs); overflow-wrap:anywhere; }
.anima-custom-assets-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); }
</style>
