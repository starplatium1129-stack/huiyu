<template>
  <div class="studio-version-media">
    <div class="studio-actions">
      <button class="btn btn-ghost btn-sm" type="button" :aria-expanded="open" @click="open = !open">
        <ArchiveIcon :name="kind === 'audio' ? 'speaker' : 'play'" />{{
          open ? versionPlayerText('close') : kind === 'audio' ? versionPlayerText('listen') : versionPlayerText('play')
        }}
      </button>
      <button v-if="save" class="btn btn-ghost btn-sm" type="button" :disabled="saving" @click="download">
        <ArchiveIcon name="download" />{{ saving ? (saveProgress || versionPlayerText('reading')) : versionPlayerText('save') }}
      </button>
      <button v-if="nativeExportId && saving && hasNativeStudioVideoSave()" class="btn btn-ghost btn-sm" type="button" @click="cancelSave">{{ versionPlayerText('cancel') }}</button>
    </div>
    <StudioMediaPlayer v-if="open && url" :src="url" :kind="kind" :label="label" />
    <p v-else-if="open && playbackError" class="studio-feedback" role="alert">{{ versionPlayerText('playError') }}<span>{{ playbackError }}</span>
      <button class="btn btn-ghost btn-sm" type="button" @click="loadPlayback">{{ versionPlayerText('retry') }}</button>
    </p>
    <p v-else-if="open" class="studio-caption" role="status">{{ versionPlayerText('loading') }}</p>
    <p v-if="saveError" class="studio-feedback" role="alert">{{ versionPlayerText('saveError', { saveError }) }}</p>
    <p v-if="notice" class="studio-caption" role="status">{{ notice }}</p>
  </div>
</template>
<script setup lang="ts">
import { versionPlayerText } from '@/i18n/versionPlayer'

import { onDeactivated, onScopeDispose, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import { runtimeResultFilename } from '@/api/runtimeTasks'
import { downloadBlob } from '@/utils/artworkDownload'
import { hasNativeStudioVideoSave, saveStudioVideo } from '@/platform/desktop/studioVideoSave'
import type { StudioProjectRepository, StudioProjectSnapshot } from '@/storage/studioProjectRepository'
const props = withDefaults(
  defineProps<{
    data: StudioProjectSnapshot
    repo: StudioProjectRepository
    versionId: string
    label: string
    fileLabel?: string
    kind?: 'audio' | 'video'
    save?: boolean
    nativeExportId?: string
  }>(),
  { kind: 'video' }
)
const open = defineModel<boolean>('open', { default: false })
const url = ref(''),
  playbackError = ref(''),
  saveError = ref(''),
  notice = ref(''),
  saving = ref(false),
  saveProgress = ref('')
let playback: AbortController | undefined, savingFile: AbortController | undefined, playingBlob: Blob | undefined
let cancelClicked: AbortController | undefined
function release() {
  playback?.abort()
  playback = undefined
  if (url.value) URL.revokeObjectURL(url.value)
  url.value = ''
  playingBlob = undefined
}
async function original(signal: AbortSignal) {
  const { versionId, repo, data, kind } = props
  repo.assertCurrent()
  let version = data.versions.find((item) => item.id === versionId)
  if (!version) version = (await repo.getProject(data.project.id)).versions.find((item) => item.id === versionId)
  signal.throwIfAborted()
  if (!version || !version.mime.startsWith(kind + '/')) throw new Error(versionPlayerText('missing'))
  const blob = await repo.readOriginal(version, signal)
  signal.throwIfAborted()
  repo.assertCurrent()
  return blob
}
function showOriginal(blob: Blob) {
  try {
    url.value = URL.createObjectURL(blob)
    playingBlob = blob
    playbackError.value = ''
  } catch {
    playbackError.value = versionPlayerText('openFailed')
  }
}
async function loadPlayback() {
  release()
  playbackError.value = ''
  if (!open.value) return
  const request = new AbortController()
  playback = request
  try {
    const blob = await original(request.signal)
    request.signal.throwIfAborted()
    showOriginal(blob)
  } catch (e) {
    if (request.signal.aborted) return
    playbackError.value = e instanceof DOMException && e.name === 'AbortError'
      ? versionPlayerText('interrupted') : e instanceof Error ? e.message : versionPlayerText('loadError')
  }
}
watch(
  [open, () => props.versionId],
  ([, id], previous) => {
    if (previous?.[1] && previous[1] !== id) {
      savingFile?.abort()
      saveError.value = ''
      notice.value = ''
    }
    void loadPlayback()
  },
  { immediate: true, flush: 'sync' }
)
function cancelSave() {
  cancelClicked = savingFile
  saveProgress.value = versionPlayerText('cancelling')
  savingFile?.abort()
}
async function download() {
  if (!props.save || saving.value) return
  const request = new AbortController()
  savingFile = request
  const version = props.versionId
  const report = () => !request.signal.aborted || (cancelClicked === request && props.versionId === version)
  saving.value = true
  saveError.value = ''
  notice.value = ''
  saveProgress.value = ''
  try {
    if (props.nativeExportId && hasNativeStudioVideoSave()) {
      props.repo.assertCurrent()
      saveProgress.value = versionPlayerText('destination')
      const saved = await saveStudioVideo(props.data.project.id, props.nativeExportId, version, request.signal, (done, total) => {
        saveProgress.value = total ? versionPlayerText('progress', { value: Math.min(100, Math.floor(done / total * 100)) }) : versionPlayerText('verifying')
      })
      if (report()) notice.value = saved ? versionPlayerText('saved') : versionPlayerText('cancelled')
      return
    }
    const blob = playingBlob || (await original(request.signal))
    request.signal.throwIfAborted()
    props.repo.assertCurrent()
    // A successful save can also recover a still-open player without another read.
    if (open.value && playbackError.value) showOriginal(blob)
    downloadBlob(blob, runtimeResultFilename(props.fileLabel ?? props.label, blob.type))
    notice.value = versionPlayerText('download')
  } catch (e) {
    if (report()) saveError.value = e instanceof Error ? e.message : versionPlayerText('cannotSave')
  } finally {
    if (cancelClicked === request) cancelClicked = undefined
    if (savingFile === request) {
      savingFile = undefined
      saving.value = false
      saveProgress.value = ''
    }
  }
}
function stop() {
  release()
  savingFile?.abort()
}
onDeactivated(() => {
  open.value = false
  stop()
})
onScopeDispose(stop)
</script>
