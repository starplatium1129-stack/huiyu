<template>
  <div class="manga-parameters">
    <div class="manga-field"><span>{{ t('operationLabel') }}</span><StudioSelect v-model="operation" :label="t('operationAria')" :disabled="disabled" :options="operations" /></div>
    <p class="manga-hint">{{ t(descriptionKeys[operation]) }}</p>
    <details v-for="group in groups" :key="group" :open="group === 'finish'" class="manga-parameter-group">
      <StudioDisclosureSummary>{{ t(groupNameKeys[group]) }}</StudioDisclosureSummary>
      <div class="manga-fields" data-disclosure-content>
        <template v-for="field in fieldGroups[group]" :key="field.key">
          <div v-if="field.choices" class="manga-field"><span>{{ labelFor(field.key) }}</span>
            <StudioSelect v-model="parameters[group][field.key]" :label="`${t(groupNameKeys[group])} · ${labelFor(field.key)}`" :disabled="disabled"
              :options="field.options" />
          </div>
          <StudioSlider
            v-else
            class="manga-field manga-number"
            compact
            :label="labelFor(field.key)"
            :aria-label="`${t(groupNameKeys[group])} · ${labelFor(field.key)}`"
            :min="field.min"
            :max="field.max"
            :step="field.integer ? 1 : 0.01"
            :disabled="disabled"
            :model-value="Number(parameters[group][field.key])"
            @update:model-value="parameters[group][field.key] = $event"
          />
        </template>
        <p v-if="group === 'panel'" class="manga-hint">{{ t('panelCropHint') }}</p>
      </div>
    </details>
    <button class="btn btn-quiet btn-sm" type="button" :disabled="disabled" @click="emit('reset')"><ArchiveIcon name="refresh" />{{ t('resetParameters') }}</button>
  </div>
</template>
<script setup lang="ts">
import { mangaToolsText as t, type MangaToolsMessageKey } from '@/i18n/mangaTools'
import { computed } from 'vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { mangaManifest, type MangaOperation, type MangaParameters } from '@/api/mangaApi'
defineProps<{ disabled: boolean }>()
const operation = defineModel<MangaOperation>('operation', { required: true })
const parameters = defineModel<MangaParameters>('parameters', { required: true })
const emit = defineEmits<{ reset: [] }>()
const operations = computed(() => [
  { value: 'lite', label: t('opLite') },
  { value: 'comic', label: t('opComic') },
  { value: 'levels', label: t('opLevels') },
  { value: 'finish', label: t('opFinish') },
  { value: 'panel', label: t('opPanel') },
])
const descriptionKeys: Record<MangaOperation, MangaToolsMessageKey> = {
  lite: 'opLiteDesc', comic: 'opComicDesc', levels: 'opLevelsDesc', finish: 'opFinishDesc', panel: 'opPanelDesc',
}
const groupNameKeys: Record<keyof MangaParameters, MangaToolsMessageKey> = {
  levels: 'groupLevels', finish: 'groupFinish', panel: 'groupPanel',
}
const groups = computed(() => mangaManifest.operations[operation.value] as (keyof MangaParameters)[])
const labelKeys: Record<string, MangaToolsMessageKey> = {
  black: 'paramBlack', white: 'paramWhite', gamma: 'paramGamma', screen_lines: 'paramScreenLines',
  white_point: 'paramWhitePoint', black_point: 'paramBlackPoint', light_tone: 'paramLightTone',
  dark_tone: 'paramDarkTone', gradation: 'paramGradation', pen_threshold: 'paramPenThreshold',
  white_lines: 'paramWhiteLines', frame: 'paramFrame', crop_x: 'paramCropX', crop_y: 'paramCropY',
  border: 'paramBorder', margin: 'paramMargin', paper: 'paramPaper', ink: 'paramInk',
}
const choiceLabelKeys: Record<string, MangaToolsMessageKey> = {
  original: 'choiceOriginal', '4:3 wide': 'choice43Wide', '16:9 wide': 'choice169Wide',
  '3:4 tall': 'choice34Tall', '1:1': 'choice11Square', white: 'choiceWhite',
  'off-white': 'choiceOffWhite', cream: 'choiceCream',
}
function labelFor(key: string) { return labelKeys[key] ? t(labelKeys[key]) : key }
const fieldGroups = computed(() => ({ levels: fields('levels'), finish: fields('finish'), panel: fields('panel') }))
function fields(group: keyof MangaParameters) {
  const definitions = Object.entries(mangaManifest.parameters[group]).map(([key, rule]) => ({ key, ...rule })) as
    { key: string; choices?: string[]; min?: number; max?: number; integer?: boolean }[]
  return definitions.map(field => ({
    ...field,
    options: field.choices?.map(value => ({ value, label: choiceLabelKeys[value] ? t(choiceLabelKeys[value]) : value })) ?? [],
  }))
}
</script>
