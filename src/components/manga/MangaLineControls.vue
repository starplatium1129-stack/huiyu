<template>
  <section class="manga-line-controls" :aria-label="t('lineSettingsAria')">
    <div class="manga-field"><span>{{ t('lineSource') }}</span><StudioSelect v-model="mode" :label="t('lineSource')" :disabled="disabled" :options="sources" /></div>
    <template v-if="mode === 'auto'">
      <p v-if="!status?.lineart.available" class="manga-hint">{{ status?.lineart.unavailableReason || t('lineModelNotReady') }}</p>
      <RouterLink v-if="status && !status.lineart.available && !disabled" class="btn btn-quiet btn-sm" :to="{ path: '/control', query: { resource: status.lineart.resourceId }, hash: '#control-image-resources' }">{{ t('prepareLineartLink') }}</RouterLink>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="disabled || !!extractionIssue" @click="emit('extract')"><ArchiveIcon name="spark" />{{ t('extractLineartOnly') }}</button>
      <p v-if="extractionIssue && status?.lineart.available" class="manga-hint" role="status">{{ extractionIssue }}</p>
    </template>
    <template v-else-if="mode === 'external'">
      <div class="manga-line-actions">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="disabled || !targetSize" @click="picker?.click()"><ArchiveIcon name="upload" />{{ imported ? t('replaceLineart') : t('importLineart') }}</button>
        <button v-if="imported" class="btn btn-quiet btn-sm" type="button" :disabled="disabled" @click="removeImported">{{ t('remove') }}</button>
      </div>
      <input ref="picker" type="file" class="manga-file" accept="image/png,image/jpeg,image/webp" @change="pick" />
      <p v-if="!targetSize" class="manga-hint">{{ t('importSourceFirstHint') }}</p>
      <p class="manga-hint">{{ t('lineartFormatHint') }}</p>
      <p v-if="imported" class="manga-hint">{{ imported.name }} · {{ imported.width }} × {{ imported.height }}</p>
      <div class="manga-field"><span>{{ t('polarityLabel') }}</span><StudioSelect v-model="polarity" :label="t('polarityAria')" :disabled="disabled" :options="polarities" /></div>
      <p class="manga-hint">{{ t('polarityHint') }}</p>
      <template v-if="imported">
        <template v-if="mismatch">
          <StudioCheckbox v-model:checked="stretch" :disabled="disabled" :label="t('allowStretchAlign')">{{ t('allowStretchAlign') }}</StudioCheckbox>
          <p class="manga-hint">{{ t('stretchMismatchHint', { width: targetSize?.width ?? 0, height: targetSize?.height ?? 0 }) }}</p>
        </template>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="disabled" @click="inputReady ? emit('preview') : emit('retry')">{{ inputReady ? t('viewImportedLineart') : t('regenerateLineartPreview') }}</button>
      </template>
    </template>
    <p v-if="redraw" class="manga-hint">{{ t('disableRedrawForExternalHint') }}</p>
    <p v-if="issue" class="manga-hint" role="status">{{ issue }}</p>
  </section>
</template>
<script setup lang="ts">
import { mangaToolsText as t } from '@/i18n/mangaTools'
import { computed, ref } from 'vue'
import { RouterLink } from 'vue-router'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { MangaLinePolarity, MangaStatus } from '@/api/mangaApi'
import type { MangaLineMode } from '@/composables/manga/useMangaLines'
import type { DrawingImage } from '@/utils/drawingImage'
const props = defineProps<{ disabled: boolean; redraw: boolean; status: MangaStatus | null; imported: DrawingImage | null;
  targetSize: {width:number; height:number} | null; mismatch: boolean; inputReady: boolean; issue: string; extractionIssue: string }>()
const mode = defineModel<MangaLineMode>('mode', {required:true})
const polarity = defineModel<MangaLinePolarity>('polarity', {required:true})
const stretch = defineModel<boolean>('stretch', {required:true})
const emit = defineEmits<{import: [file: File]; remove: []; preview: []; retry: []; extract: []}>()
const picker = ref<HTMLInputElement | null>(null)
const sources = computed(() => [{value:'none',label:t('sourceNone')}, {value:'auto',label:t('sourceAuto')}, {value:'external',label:t('sourceExternal'),disabled:props.redraw}])
const polarities = computed(() => [{value:'black-on-white',label:t('polarityBlackOnWhite')}, {value:'white-on-black',label:t('polarityWhiteOnBlack')}])
function removeImported(event: MouseEvent) {
  const origin = event.currentTarget
  if (origin instanceof HTMLElement && document.activeElement === origin)
    origin.closest('.manga-line-controls')?.querySelector<HTMLButtonElement>('.studio-select-trigger')?.focus({ preventScroll: true })
  emit('remove')
}
function pick(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0]; input.value = ''
  if (file && !props.disabled && !props.redraw && props.targetSize) emit('import', file)
}
</script>
