<template>
  <div class="studio-video-log">
    <section v-if="active.length" aria-labelledby="studio-video-active" class="studio-video-group">
      <h3 id="studio-video-active">{{ shotHistoryText('running', { length: active.length }) }}</h3>
      <ul class="studio-video-runs">
        <li v-for="run in active" :key="run.id">
          <div class="studio-heading">
            <strong>{{ run.shotTitle }}</strong>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="busy || run.cancelRequested"
              :aria-label="shotHistoryText('cancelShot', { shotTitle: run.shotTitle })"
              @click="$emit('cancel', run)"
            >
              {{ run.cancelRequested ? (awaitingCheck(run) ? shotHistoryText('requested') : shotHistoryText('cancelling')) : shotHistoryText('cancel') }}
            </button>
          </div>
          <p class="studio-caption">{{ awaitingCheck(run) ? shotHistoryText('pending') : run.statusLabel || runStatuses[run.status] }} · {{ recipe(run) }}</p>
          <p v-if="run.preparation?.tasks?.length" class="studio-caption">{{ frameStatus(run) }}</p>
          <p v-if="awaitingCheck(run)" class="studio-feedback">
            {{ run.error || shotHistoryText('verifyHint') }}
          </p>
          <template v-else-if="isWorking(run) || run.liveProgress">
            <p>
              {{ run.liveProgress?.message || shotHistoryText('processing') }}
              <span v-if="run.liveProgress?.value != null">{{ Math.round(run.liveProgress.value * 100) }}%</span>
            </p>
            <progress
              :value="run.liveProgress?.value ?? undefined"
              :max="1"
              :aria-label="shotHistoryText('progress', { shotTitle: run.shotTitle })"
            />
            <p v-if="run.gpuRetry?.reason === 'oom'" class="studio-caption">{{ shotHistoryText('memoryRetry', { width: run.gpuRetry.width, height: run.gpuRetry.height }) }}</p>
            <img
              v-if="run.id === live?.id && previewUrl"
              class="studio-video-preview"
              :src="previewUrl"
              :alt="shotHistoryText('intermediate')"
            />
            <small v-else-if="run.id === live?.id && previewError">{{ previewError }}</small>
          </template>
        </li>
      </ul>
    </section>
    <section class="studio-video-group" aria-labelledby="studio-video-history">
      <header class="studio-heading">
        <h3 id="studio-video-history">{{ shotHistoryText('history') }}</h3>
        <label class="studio-video-check"><input v-model="allShots" type="checkbox" />{{ shotHistoryText('all') }}</label>
      </header>
      <p v-if="!history.length" class="studio-caption">
        {{ allShots ? shotHistoryText('emptyProject') : shotHistoryText('emptyShot') }}
      </p>
      <ol v-else class="studio-video-runs">
        <li v-for="run in history.slice(0, limit)" :key="run.id">
          <div class="studio-heading">
            <strong>{{ run.shotTitle }} · {{ runStatuses[run.status] }}</strong>
            <small
              ><time :datetime="new Date(run.createdAt).toISOString()">{{
                time.format(run.createdAt)
              }}</time></small
            >
          </div>
          <p class="studio-caption">
            {{ recipe(run)
            }}<template v-if="run.settings.mode !== 'dialogue'">{{ shotHistoryText('seed', { value: run.settings.seed ?? shotHistoryText('unknown') }) }}</template
            >
          </p>
          <p v-if="run.error" class="studio-feedback">{{ run.error }}</p>
          <div class="studio-actions">
            <small v-if="run.clipVersionId && selected.get(run.shotId) === run.clipVersionId">{{ shotHistoryText('current') }}</small>
            <button
              v-else-if="run.clipVersionId && run.status === 'succeeded'"
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="busy"
              @click="$emit('select', run)"
            >{{ shotHistoryText('choose') }}</button>
            <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="$emit('rework', run)">{{ shotHistoryText('rework') }}</button>
            <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="$emit('reuse', run)">{{ shotHistoryText('reuse') }}</button>
          </div>
          <StudioVersionMedia
            v-if="run.clipVersionId"
            :version-id="run.clipVersionId"
            :data="data"
            :repo="repo"
            :label="run.shotTitle"
            :open="playingId === run.id"
            @update:open="playingId = $event ? run.id : ''"
            save
          />
          <details class="studio-video-source">
            <StudioDisclosureSummary>{{
              run.gpuRetry?.reason === 'oom' ? shotHistoryText('inputsFallback') : shotHistoryText('inputs')
            }}</StudioDisclosureSummary>
            <div data-disclosure-content>
              <p>{{ shotHistoryText('firstVersion', { value: run.firstVersionId ? versionLabel(data, run.firstVersionId) : shotHistoryText('unbound') }) }}</p>
              <p v-if="run.lastVersionId">{{ shotHistoryText('lastVersion', { value: versionLabel(data, run.lastVersionId) }) }}</p>
              <p v-if="run.audioVersionId">{{ shotHistoryText('voiceVersion', { value: versionLabel(data, run.audioVersionId) }) }}</p>
              <p>{{ shotHistoryText('template', { templateId: run.templateId, templateVersion: run.templateVersion }) }}</p>
              <template v-if="run.preparation">
                <p>{{ shotHistoryText('model', { modelId: run.preparation.modelId ?? '' }) }}</p>
                <p v-for="(id, index) in run.preparation.referenceVersionIds" :key="id">{{ shotHistoryText('reference', { value: index + 1, value2: versionLabel(data, id) }) }}
                </p>
                <p v-for="child in run.preparation.tasks" :key="child.slot">
                  {{ child.slot === 'first' ? shotHistoryText('first') : shotHistoryText('last') }} · {{ runStatuses[child.status] }} ·
                  {{ child.error || child.prompt }}
                </p>
              </template>
              <p v-if="run.settings.prompt">{{ run.settings.prompt }}</p>
              <p v-if="run.gpuRetry?.reason === 'oom'">{{ shotHistoryText('fallback', { width: run.gpuRetry.width, height: run.gpuRetry.height }) }}
              </p>
              <div v-if="run.gpuRetry?.reason === 'oom' && run.gpuRetry.cause?.trim()">
                <strong>{{ shotHistoryText('reason') }}</strong>
                <p class="studio-video-cause">{{ run.gpuRetry.cause }}</p>
              </div>
            </div>
          </details>
        </li>
      </ol>
      <button v-if="history.length > limit" type="button" class="btn btn-ghost btn-sm" @click="limit += 8">{{ shotHistoryText('more') }}</button>
    </section>
  </div>
</template>
<script setup lang="ts">
import { shotHistoryText } from '@/i18n/shotHistory'

import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { videoModes, videoCameras, videoMotions, videoQualities, runStatuses } from './videoPresentation'
import {
  type captureStudioVideoApi,
  type StudioVideoRun,
} from '@/api/studioVideoApi'
import type { StudioProjectRepository, StudioProjectSnapshot } from '@/storage/studioProjectRepository'
import StudioVersionMedia from './StudioVersionMedia.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { versionLabel } from './projectAssets'
import { activeRun, videoError } from './useStudioVideoBoard'

const props = defineProps<{
  data: StudioProjectSnapshot
  repo: StudioProjectRepository
  api: NonNullable<ReturnType<typeof captureStudioVideoApi>>
  runs: StudioVideoRun[]
  target: string
  busy: boolean
}>()
defineEmits<{
  cancel: [run: StudioVideoRun]
  reuse: [run: StudioVideoRun]
  rework: [run: StudioVideoRun]
  select: [run: StudioVideoRun]
}>()
const selected = computed(() => new Map(props.data.shots.map((shot) => [shot.id, shot.currentClipVersionId])))
const allShots = ref(false),
  limit = ref(8)
const active = computed(() =>
  props.runs
    .filter(activeRun)
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || a.createdAt - b.createdAt)
)
const history = computed(() =>
  props.runs
    .filter((run) => !activeRun(run) && (allShots.value || run.shotId === props.target))
    .sort((a, b) => b.createdAt - a.createdAt)
)
const time = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})
function recipe(run: StudioVideoRun) {
  const s = run.settings
  if (s.mode === 'dialogue') return shotHistoryText('dialogue')
  return [
    videoModes[s.mode],
    videoCameras[s.camera],
    shotHistoryText('motion', { value: videoMotions[s.motion] }),
    videoQualities[s.quality],
    s.resolution + 'p',
    shotHistoryText('seconds', { seconds: s.seconds }),
  ].join(' · ')
}
const playingId = ref('')
watch([() => props.target, allShots], () => {
  limit.value = 8
  playingId.value = ''
})
function awaitingCheck(run: StudioVideoRun) {
  return run.awaitingCheck === true || run.preparation?.tasks?.some((task) => task.awaitingCheck === true)
}
function isWorking(run: StudioVideoRun) {
  return !awaitingCheck(run) && (run.status === 'running' || run.preparation?.tasks?.some((task) => task.status === 'running'))
}
function frameStatus(run: StudioVideoRun) {
  return run.preparation?.tasks
    ?.map((task) => (task.slot === 'first' ? shotHistoryText('first') : shotHistoryText('last')) + ' ' + (task.awaitingCheck ? shotHistoryText('verify') : runStatuses[task.status]))
    .join(' · ')
}
const live = computed(() => active.value.find(isWorking))
const enabled = ref(true),
  previewUrl = ref(''),
  previewError = ref('')
let previousId = '',
  objectUrl = ''
function clearPreview() {
  if (objectUrl) URL.revokeObjectURL(objectUrl)
  objectUrl = ''
  previewUrl.value = ''
  previewError.value = ''
}
watch(
  [
    enabled,
    () => live.value?.id,
    () => live.value?.liveProgress?.previewDataUrl,
    () => live.value?.liveProgress?.previewUrl,
    () => live.value?.liveProgress?.value,
  ],
  async ([show, id, data, path], _, onCleanup) => {
    if (previousId !== id || !show || (!data && !path)) clearPreview()
    previousId = id ?? ''
    const run = live.value
    if (!show || !run || (!data && !path)) return
    if (
      typeof data === 'string' &&
      data.length <= 768 * 1024 &&
      /^data:image\/jpeg;base64,[a-z\d+/]+={0,2}$/i.test(data)
    ) {
      clearPreview()
      previewUrl.value = data
      return
    }
    if (!path) {
      clearPreview()
      return
    }
    const request = new AbortController()
    onCleanup(() => request.abort())
    try {
      const blob = await props.api.preview(run, request.signal)
      request.signal.throwIfAborted()
      clearPreview()
      objectUrl = URL.createObjectURL(blob)
      previewUrl.value = objectUrl
    } catch (e) {
      if (!request.signal.aborted) previewError.value = videoError(e)
    }
  },
  { immediate: true }
)
onDeactivated(() => {
  enabled.value = false
  playingId.value = ''
  clearPreview()
})
onActivated(() => {
  enabled.value = true
})
onScopeDispose(() => {
  clearPreview()
})
</script>
