<template>
  <section v-if="store.draftWriteIssue" class="video-draft-notice" role="alert">
    <p>{{ t('draftWriteIssueNotice', { issue: store.draftWriteIssue }) }}</p>
    <div class="tw:flex tw:flex-wrap tw:gap-s-2">
      <button class="btn btn-ghost btn-sm" type="button" :disabled="retrying" @click="retrySave">{{ t('draftRetrySave') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" @click="downloadUnsaved">{{ t('draftExportUnsaved') }}</button>
    </div>
    <p v-if="writeError">{{ writeError }}</p>
  </section>
  <section v-if="store.draftReadIssue" class="video-draft-notice" role="alert">
    <p>{{ t('draftReadIssueNotice', { issue: store.draftReadIssue }) }}</p>
    <div class="tw:flex tw:flex-wrap tw:gap-s-2">
      <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="store.reloadDamagedDrafts">{{ t('commonReload') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" @click="download">{{ t('draftExportDamaged') }}</button>
      <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="discard">{{ t('draftDiscardDamaged') }}</button>
    </div>
    <p v-if="error">{{ error }}</p>
  </section>
</template>
<script setup lang="ts">
import { ref, onScopeDispose, onDeactivated } from 'vue'
import { useVideoStore } from '@/stores/videoStore'
import { downloadBlob } from '@/utils/artworkDownload'
import { confirmAction } from '@/composables/useConfirm'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'
const store = useVideoStore(), busy = ref(false), error = ref('')
const retrying = ref(false), writeError = ref('')
let confirmation: AbortController | undefined
onScopeDispose(() => confirmation?.abort())
onDeactivated(() => confirmation?.abort())
function download() { downloadBlob(store.exportDamagedDrafts(), t('draftDamagedFilename')) }
async function retrySave() {
  if (retrying.value) return
  retrying.value = true; writeError.value = ''
  try { await store.retryDraftWrites() }
  catch (cause) { writeError.value = cause instanceof Error ? cause.message : t('draftSaveUnconfirmed') }
  finally { retrying.value = false }
}
function downloadUnsaved() {
  writeError.value = ''
  try { downloadBlob(store.exportUnsavedDrafts(), t('draftUnsavedFilename')) }
  catch (cause) { writeError.value = cause instanceof Error ? cause.message : t('draftExportUnsavedFailed') }
}
async function discard() {
  if (busy.value) return
  busy.value = true; error.value = ''; confirmation = new AbortController()
  try {
    if (!await confirmAction({ title: t('draftDiscardConfirmTitle'), message: t('draftDiscardConfirmMessage'), confirmLabel: t('draftDiscardDamaged'), signal: confirmation.signal })) return
    await store.discardDamagedDrafts()
  }
  catch (cause) { error.value = cause instanceof Error ? cause.message : t('draftDiscardUnconfirmed') }
  finally { busy.value = false }
}
</script>
<style scoped>
.video-draft-notice { padding:var(--s-4); margin-bottom:var(--s-4); border:1px solid var(--border-strong); border-radius:var(--r-md); background:var(--bg-surface); color:var(--text-primary); }
.video-draft-notice p { margin:0 0 var(--s-3); }
</style>
