<template>
  <section class="manga-models" :aria-label="t('mangaModelsAria')">
    <StudioCheckbox v-model:checked="redraw" :disabled="disabled || externalLines" :label="t('qwenMangaRedraw')">{{ t('qwenMangaRedraw') }}</StudioCheckbox>
    <p v-if="externalLines" class="manga-hint">{{ t('externalLinesBlockRedraw') }}</p>
    <p v-if="redraw" class="manga-hint">{{ t('redrawDetailWarning') }}</p>
    <div v-if="redraw" class="manga-fields">
      <p v-if="reuseRedraw" class="manga-hint">{{ t('reuseRedrawHint') }}</p>
      <button v-if="reuseRedraw && randomSeed" class="btn btn-ghost btn-sm" type="button" :disabled="disabled || !canRedraw" @click="emit('redraw')">{{ t('redrawAnotherVariant') }}</button>
      <div class="manga-field"><span>{{ t('redrawModelLabel') }}</span><StudioSelect v-model="rewrite.modelId" :label="t('redrawModelAria')" :disabled="disabled" :options="models" /></div>
      <p v-if="selected && !selected.available && !issue" class="manga-error" role="status">{{ selected.unavailableReason }}</p>
      <RouterLink v-if="selected && !selected.available && !disabled" class="btn btn-quiet btn-sm" :to="{ path: '/control', query: { engine: 'native', model: selected.setupModelId ?? mangaManifest.rewrite.defaultModel }, hash: '#control-setup' }">{{ t('prepareQwenMangaLink') }}</RouterLink>
      <details><StudioDisclosureSummary>{{ t('sizeAndPromptSummary') }}</StudioDisclosureSummary>
        <div class="manga-fields" data-disclosure-content>
          <div class="manga-dimensions">
            <label class="manga-field"><span>{{ t('redrawWidth') }}</span><input class="input" v-model.number="rewrite.width" type="number" min="512" max="2816" step="32" :disabled="disabled" /></label>
            <label class="manga-field"><span>{{ t('redrawHeight') }}</span><input class="input" v-model.number="rewrite.height" type="number" min="512" max="2816" step="32" :disabled="disabled" /></label>
          </div>
          <p class="manga-hint">{{ t('redrawSizeHint') }}</p>
          <label class="manga-field"><span>{{ t('redrawPromptLabel') }}</span><textarea class="input" v-model="rewrite.prompt" rows="6" maxlength="12000" :disabled="disabled" spellcheck="false" autocorrect="off" autocapitalize="off" /></label>
          <StudioCheckbox v-model:checked="randomSeed" :disabled="disabled" :label="t('redrawRandomSeed')">{{ t('redrawRandomSeed') }}</StudioCheckbox>
          <label v-if="!randomSeed" class="manga-field"><span>{{ t('seedLabel') }}</span><input class="input" v-model.number="rewrite.seed" type="number" min="0" max="2147483647" step="1" :disabled="disabled" spellcheck="false" autocorrect="off" autocapitalize="off" /></label>
        </div>
      </details>
      <details><StudioDisclosureSummary>{{ t('modelLicenseSummary') }}</StudioDisclosureSummary><p class="manga-hint" data-disclosure-content>{{ t('modelLicensePrefix') }}<a v-if="selected" :href="selected.licenseUrl" target="_blank" rel="noopener noreferrer">{{ t('viewLicenseTerms') }}</a></p></details>
    </div>
    <p v-if="issue" class="manga-error" role="status">{{ issue }}</p>
  </section>
</template>
<script setup lang="ts">
import { mangaToolsText as t, type MangaToolsMessageKey } from '@/i18n/mangaTools'
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { mangaManifest, type MangaRewrite, type MangaStatus } from '@/api/mangaApi'
const props = defineProps<{ disabled: boolean; externalLines: boolean; reuseRedraw: boolean; canRedraw: boolean; status: MangaStatus | null; issue: string }>()
const emit = defineEmits<{ redraw: [] }>()
const redraw = defineModel<boolean>('redraw', {required:true})
const randomSeed = defineModel<boolean>('randomSeed', {required:true})
const rewrite = defineModel<MangaRewrite>('rewrite', {required:true})
const modelLabelKeys: Record<string, MangaToolsMessageKey> = {
  'qwen-image-2.1-manga-int8': 'modelMangaInt8',
  'qwen-image-2.1-turbo': 'modelTurboBf16',
  'qwen-image-2.1': 'modelBaseBf16',
}
const models = computed(() => [mangaManifest.rewrite.defaultModel, ...mangaManifest.rewrite.models
  .filter(value => value === rewrite.value.modelId && value !== mangaManifest.rewrite.defaultModel)]
  .map(value => ({ value, label: modelLabelKeys[value] ? t(modelLabelKeys[value]) : value })))
const selected = computed(() => props.status?.rewrite.find(model => model.id === rewrite.value.modelId))
</script>
