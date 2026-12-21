<script setup lang="ts">
import { onActivated, onDeactivated, ref } from 'vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { VIDEO_REFERENCE_IMAGE_REQUEST_KEY } from '@/utils/storageKeys'
import { readRequestDraft } from '@/storage/requestDraft'
import type { VideoReferenceImage } from '@/stores/videoStore'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'

defineProps<{
  images: VideoReferenceImage[]
  modelId: string
  disabled: boolean
  append(expected: VideoReferenceImage[], entry: VideoReferenceImage, validated: Blob): Promise<void>
}>()
const loadCreator = () => import('./VideoReferenceCreator.vue')
function needsRecovery() {
  try { return !!readRequestDraft(VIDEO_REFERENCE_IMAGE_REQUEST_KEY) }
  catch { return true }
}
const generation = ref(0), recoveryNote = ref('')
function recovered(note: string) {
  // A migrated job only has read/cancel access. Remount on the active transport.
  recoveryNote.value = note
  generation.value++
}
const active = ref(true), open = ref(needsRecovery()), loaded = ref(open.value)
onDeactivated(() => { active.value = false })
onActivated(() => {
  active.value = true
  if (needsRecovery()) open.value = loaded.value = true
})
function toggle(event: Event) {
  open.value = (event.currentTarget as HTMLDetailsElement).open
  if (open.value) loaded.value = true
}
</script>

<template>
  <details class="reference-tools" :open="open" @toggle="toggle">
    <StudioDisclosureSummary class="reference-summary">{{ t('refToolsSummary') }}</StudioDisclosureSummary>
    <div v-if="active && loaded" data-disclosure-content>
      <AsyncPanel :loader="loadCreator" cache-key="video:reference-images" :label="t('refToolsPanelLabel')" v-slot="{ component }">
        <p v-if="recoveryNote" class="field-hint" role="status">{{ recoveryNote }}</p>
        <component :is="component" :key="generation" @recovered="recovered" :images="images" :model-id="modelId" :disabled="disabled" :append="append" :open="open" />
      </AsyncPanel>
    </div>
  </details>
</template>

<style scoped>
.reference-tools { margin-block-end: var(--s-3); border-block-end: 1px solid var(--border-soft); padding-block-end: var(--s-2); }
.reference-summary { color: var(--text-secondary); font-weight: 600; min-block-size: var(--control-height-sm); font-size: var(--fs-label); }
</style>
