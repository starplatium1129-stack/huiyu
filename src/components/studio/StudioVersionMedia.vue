<template>
  <div class="studio-version-media">
    <div class="studio-actions">
      <button class="btn btn-ghost btn-sm" type="button" :aria-expanded="open" @click="open = !open">
        <ArchiveIcon :name="kind === 'audio' ? 'speaker' : 'play'" />{{
          open ? '收起播放器' : kind === 'audio' ? '试听配音' : '播放成片'
        }}
      </button>
      <button v-if="save" class="btn btn-ghost btn-sm" type="button" :disabled="saving" @click="download">
        <ArchiveIcon name="download" />{{ saving ? (saveProgress || '正在读取原件…') : '保存视频文件' }}
      </button>
      <button v-if="nativeExportId && saving && hasNativeStudioVideoSave()" class="btn btn-ghost btn-sm" type="button" @click="cancelSave">取消保存</button>
    </div>
    <StudioMediaPlayer v-if="open && url" :src="url" :kind="kind" :label="label" />
    <p v-else-if="open && playbackError" class="studio-feedback" role="alert">
      播放失败：<span>{{ playbackError }}</span>
      <button class="btn btn-ghost btn-sm" type="button" @click="loadPlayback">重新读取原件</button>
    </p>
    <p v-else-if="open" class="studio-caption" role="status">正在读取素材原件…</p>
    <p v-if="saveError" class="studio-feedback" role="alert">保存失败：{{ saveError }}</p>
    <p v-if="notice" class="studio-caption" role="status">{{ notice }}</p>
  </div>
</template>
<script setup lang="ts">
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
  if (!version || !version.mime.startsWith(kind + '/')) throw new Error('这个素材版本的原件无法读取。')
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
    playbackError.value = '无法打开播放器。'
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
      ? '读取已中断。' : e instanceof Error ? e.message : '无法读取素材原件。'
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
  saveProgress.value = '正在取消…'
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
      saveProgress.value = '请选择保存位置…'
      const saved = await saveStudioVideo(props.data.project.id, props.nativeExportId, version, request.signal, (done, total) => {
        saveProgress.value = total ? `正在保存 ${Math.min(100, Math.floor(done / total * 100))}%…` : '正在校验成片…'
      })
      if (report()) notice.value = saved ? '成片已保存。' : '已取消保存。'
      return
    }
    const blob = playingBlob || (await original(request.signal))
    request.signal.throwIfAborted()
    props.repo.assertCurrent()
    // A successful save can also recover a still-open player without another read.
    if (open.value && playbackError.value) showOriginal(blob)
    downloadBlob(blob, runtimeResultFilename(props.label, blob.type))
    notice.value = '文件已交给本机下载。'
  } catch (e) {
    if (report()) saveError.value = e instanceof Error ? e.message : '无法保存原件。'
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
