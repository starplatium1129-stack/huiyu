<template>
  <section class="advanced-decision prompt-health-panel" id="promptMonitor" aria-labelledby="prompt-preview-heading">
    <header class="prompt-preview-heading">
      <div class="prompt-preview-title"><span class="prompt-preview-mark"><ArchiveIcon name="spark" /></span><h3 id="prompt-preview-heading">{{ t('promptPreviewTitle') }}</h3></div>
      <p class="prompt-health-status" :class="report.level">{{ healthLabel }}</p>
    </header>
    <div class="prompt-preview-actions">
      <StudioCopyButton class="btn btn-primary btn-sm" :label="t('copyShort')" :aria-label="t('copyPromptAria')" :action="copyAction" :content-key="prompt" :disabled="!prompt" />
      <button class="btn btn-quiet btn-sm" type="button" :aria-label="t('savePromptDraftAria')" @click="emit('save')">{{ t('saveShort') }}</button>
      <button class="btn btn-quiet btn-sm" type="button" :disabled="!prompt" :aria-label="t('openFullPromptAria')" @click="openReader"><ArchiveIcon name="expand" />{{ t('readShort') }}</button>
    </div>
    <ul v-if="warnings.length" class="prompt-health-warnings" :aria-label="t('promptWarningsAria')">
      <li v-for="warning in warnings" :key="warning">{{ warning }}</li>
    </ul>
    <PromptPreviewContent :prompt="prompt" :scopes="scopes" :negative-text="negativeText" :positive-count="report.positiveCount" :negative-count="report.negativeCount" />
    <details v-if="modelName || loraText" class="prompt-preview-details">
      <StudioDisclosureSummary>{{ t('modelInfoSummary') }}</StudioDisclosureSummary>
      <dl class="prompt-model-info">
        <div v-if="modelName"><dt>{{ t('baseModelTerm') }}</dt><dd>{{ modelName }}</dd></div>
        <div v-if="loraText"><dt>LoRA</dt><dd>{{ loraText }}</dd></div>
      </dl>
    </details>
    <dialog ref="readerDialog" class="prompt-reader" aria-labelledby="prompt-reader-heading" @cancel.prevent="reader.close()" @click="onReaderClick">
      <header class="prompt-reader-heading"><h2 id="prompt-reader-heading">{{ t('fullPromptTitle') }}</h2><button class="btn btn-quiet btn-icon" type="button" :aria-label="t('closePromptReaderAria')" @click="reader.close()"><ArchiveIcon name="close" /></button></header>
      <div class="prompt-reader-content" tabindex="0" role="region" :aria-label="t('promptBodyRegionAria')"><PromptPreviewContent v-if="readerLoaded" :prompt="prompt" :scopes="scopes" :negative-text="negativeText" :positive-count="report.positiveCount" :negative-count="report.negativeCount" /></div>
      <footer class="prompt-reader-actions"><StudioCopyButton class="btn btn-primary" :label="t('copyPromptLabel')" :action="copyAction" :content-key="prompt" :disabled="!prompt" /><button class="btn btn-ghost" type="button" @click="emit('save')">{{ t('saveDraftLabel') }}</button></footer>
    </dialog>
  </section>
</template>

<script setup lang="ts">
import { drawingToolsText as t } from '@/i18n/drawingTools'
import { computed, nextTick, ref } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import PromptPreviewContent from '@/components/director/PromptPreviewContent.vue'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import type { PromptReport } from '@/utils/promptPolicy'
import { promptPreviewScopes, type PromptPreviewContext } from '@/utils/animaPromptOrder'

const props = defineProps<{
  prompt: string
  copyAction: () => Promise<boolean>
  context: PromptPreviewContext
  modelName?: string
  report: PromptReport
  artViolations: string[]
  loraText?: string
}>()

const emit = defineEmits<{
  save: []
}>()

const readerDialog = ref<HTMLDialogElement | null>(null)
const reader = useFluidDialog(readerDialog)
const readerLoaded = ref(false)
async function openReader(event: MouseEvent) {
  const source = event.currentTarget as HTMLElement
  readerLoaded.value = true
  await nextTick()
  if (source.isConnected) reader.open(source)
}
function onReaderClick(event: MouseEvent) { if (isBackdropClick(event, readerDialog.value)) reader.close() }
const splitPrompt = computed(() => {
  const parts = props.prompt.split(/\n\[NEG\]\n/)
  return { positive: parts[0] || '', negative: parts[1] || '' }
})
const scopes = computed(() => props.prompt ? promptPreviewScopes(splitPrompt.value.positive, props.context) : [])
const negativeText = computed(() => splitPrompt.value.negative.trim())
const statusLabelKeys = {
  balanced: 'healthBalanced',
  overloaded: 'healthOverloaded',
  tooLong: 'healthTooLong',
  sparse: 'healthSparse',
} as const
const healthLabel = computed(() => props.report.statusCode ? t(statusLabelKeys[props.report.statusCode]) : props.report.label)
const warnings = computed(() => {
  const result = [...props.report.warnings]
  if (props.artViolations.length && !result.some(item => item.startsWith(t('artViolationPrefix')))) {
    result.push(t('artViolationLine', { items: props.artViolations.join(', ') }))
  }
  return [...new Set(result)]
})
</script>
