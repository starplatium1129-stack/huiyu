<script setup lang="ts">
import { drawingHistoryText as panelText } from '@/i18n/drawingHistory'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { exportDirectorBlueprint } from '@/utils/artworkDownload'

defineProps<{ getBlueprint: () => Record<string, unknown>; linkError: string; linkRetrying: boolean; generationBusy: boolean }>()
defineEmits<{ retryLink: [] }>()
const pb = usePromptBuilderStore()
const desktop = Boolean(getDesktopCapabilities())
</script>

<template>
  <section v-if="linkError" class="draft-save-notice" data-state="failed" :aria-label="panelText('sceneLoad')">
    <p role="alert">{{ linkError }}</p>
    <button class="btn btn-ghost btn-sm" type="button" :disabled="linkRetrying || generationBusy" :aria-busy="linkRetrying" @click="$emit('retryLink')">{{ linkRetrying ? panelText('reloading') : panelText('reload') }}</button>
    <span>{{ panelText('replaceHint') }}</span>
  </section>
  <section v-if="pb.draftSaveState === 'failed' || !desktop && pb.draftSaveState !== 'idle'" class="draft-save-notice" :data-state="pb.draftSaveState" :aria-label="panelText('draftStatus')">
    <p role="status" aria-live="polite">{{ pb.draftSaveState === 'failed' ? pb.draftSaveError : pb.draftSaveState === 'pending' ? panelText('saving') : panelText('draftSaved') }}</p>
    <template v-if="pb.draftSaveState === 'failed'">
      <button class="btn btn-ghost btn-sm" type="button" @click="pb.retryDraftSave()">{{ panelText('retrySave') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" @click="exportDirectorBlueprint(getBlueprint())">{{ panelText('export') }}</button>
      <span>{{ panelText('importHint') }}</span>
    </template>
  </section>
</template>

<style scoped>
.draft-save-notice { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); margin-bottom:var(--s-2); font-size:var(--fs-label-sm); color:var(--text-secondary); flex-shrink:0; }
.draft-save-notice p { margin:0; }
.draft-save-notice[data-state='failed'] { padding:var(--s-3); border:1px solid var(--danger-text); border-radius:var(--r-md); background:var(--bg-surface); }
.draft-save-notice[data-state='failed'] p { color:var(--danger-text); flex-basis:100%; }
</style>
