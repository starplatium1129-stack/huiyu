<template>
  <section class="studio-video-group studio-export" aria-labelledby="studio-export-title">
    <header class="studio-heading"><h3 id="studio-export-title">{{ filmExportText('title') }}</h3></header>
    <p v-if="records === undefined" class="studio-caption">
      {{
        desktop
          ? filmExportText('update')
          : filmExportText('desktop')
      }}
    </p>
    <template v-else>
      <form class="studio-video-form" :aria-label="filmExportText('timeline')" @submit.prevent="start">
        <fieldset class="studio-video-selection">
          <legend>{{ filmExportText('shots') }}</legend>
          <div class="studio-actions">
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="busy || !data.shots.length"
              @click="excluded = []"
            >{{ filmExportText('all') }}</button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="busy || !chosen.length"
              @click="excluded = data.shots.map((shot) => shot.id)"
            >{{ filmExportText('clear') }}</button>
          </div>
          <label v-for="shot in data.shots" :key="shot.id" class="studio-video-check">
            <input
              type="checkbox"
              :checked="!excluded.includes(shot.id)"
              :disabled="busy"
              @change="toggle(shot.id)"
            />
            <span
              >{{ shot.position + 1 }}. {{ shot.title
              }}<small
                >{{ shot.currentClipVersionId ? versionLabel(data, shot.currentClipVersionId) : filmExportText('missing')
                }}<template v-if="options.useShotAudio && shot.audioVersionId">
                  · {{ versionLabel(data, shot.audioVersionId) }}</template
                ></small
              ></span
            >
          </label>
        </fieldset>
        <fieldset class="studio-video-selection">
          <legend>{{ filmExportText('tracks') }}</legend>
          <label class="studio-video-check"
            ><input v-model="options.upscale" type="checkbox" :disabled="busy" />{{ filmExportText('upscale') }}</label
          >
          <label class="studio-video-check"
            ><input v-model="options.interpolate" type="checkbox" :disabled="busy" />{{ filmExportText('interpolate') }}</label
          >
          <label class="studio-video-check"
            ><input v-model="options.useShotAudio" type="checkbox" :disabled="busy" />{{ filmExportText('voice') }}</label
          >
          <small>{{ filmExportText('settingsHint') }}</small>
          <label class="studio-video-check">
            <input v-model="options.preferNvenc" type="checkbox" :disabled="busy" />{{ filmExportText('nvidia') }}</label>
          <small>{{ filmExportText('nvidiaHint') }}</small>
        </fieldset>
        <p v-if="issue" id="studio-export-issue" class="studio-caption">{{ issue }}</p>
        <button
          type="submit"
          class="btn btn-primary"
          :disabled="!!issue"
          :aria-describedby="issue ? 'studio-export-issue' : undefined"
        >
          <ArchiveIcon name="clap" />{{ filmExportText('exportCount', { length: chosen.length }) }}</button>
      </form>
      <ol v-if="ordered.length" class="studio-video-runs" :aria-label="filmExportText('history')">
        <li v-for="record in ordered.slice(0, limit)" :key="record.id">
          <div class="studio-heading">
            <strong>{{ filmExportText('summary', { length: record.shots.length, value: runStatuses[record.status] }) }}</strong>
            <small>{{ time.format(record.createdAt) }}</small>
          </div>
          <p v-if="record.message">{{ record.message }}</p>
          <small v-if="record.status === 'succeeded' && encodingLabel(record)">
            {{ encodingLabel(record) }}
            <template v-if="typeof record.metadata?.exportSeconds === 'number'">{{ filmExportText('elapsed', { value: record.metadata.exportSeconds.toFixed(2) }) }}</template>
          </small>
          <template v-if="working(record)">
            <progress :max="1" :value="record.progress ?? undefined" :aria-label="filmExportText('progress')" />
            <small v-if="record.progress !== null">{{ Math.round(record.progress * 100) }}%</small>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="busy || record.cancelRequested"
              @click="$emit('cancel', record)"
            >
              {{ record.cancelRequested ? filmExportText('cancelling') : filmExportText('cancel') }}
            </button>
          </template>
          <p v-if="record.error" class="studio-feedback">{{ record.error }}</p>
          <StudioVersionMedia
            v-if="record.status === 'succeeded' && record.clipVersionId"
            :version-id="record.clipVersionId"
            :native-export-id="record.id"
            :data="data"
            :repo="repo"
            :label="filmExportText('film', { title: data.project.title })"
            :file-label="originalFilmTitle(data.project.title)"
            save
            :open="playing === record.id"
            @update:open="playing = $event ? record.id : ''"
          />
          <details class="studio-video-source">
            <StudioDisclosureSummary>{{ filmExportText('versions') }}</StudioDisclosureSummary>
            <div data-disclosure-content>
              <p>
                {{ record.options.upscale ? filmExportText('upscale') : filmExportText('keepSize') }} ·
                {{ record.options.interpolate ? filmExportText('doubleRate') : filmExportText('keepRate') }} ·
                {{ record.options.useShotAudio ? filmExportText('useVoice') : filmExportText('keepAudio') }}
              </p>
              <ol>
                <li v-for="shot in record.shots" :key="shot.shotId">
                  {{ shot.shotTitle || names.get(shot.shotId) || filmExportText('shot') }} ·
                  {{ versionLabel(data, shot.clipVersionId)
                  }}<span v-if="shot.audioVersionId"> · {{ versionLabel(data, shot.audioVersionId) }}</span>
                </li>
              </ol>
            </div>
          </details>
        </li>
      </ol>
      <button v-if="ordered.length > limit" class="btn btn-ghost btn-sm" type="button" @click="limit += 6">{{ filmExportText('more') }}</button>
    </template>
    <RouterLink class="studio-caption" to="/gallery?panel=backup">{{
      desktop ? filmExportText('backup') : filmExportText('data')
    }}</RouterLink>
  </section>
</template>
<script setup lang="ts">
import { originalFilmTitle, filmExportText } from '@/i18n/filmExport'

import { computed, reactive, ref } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { runStatuses } from './videoPresentation'
import {
  type StudioExportRecord,
  type StudioExportOptions,
  type StudioExportInput,
} from '@/api/studioVideoApi'
import type { StudioProjectSnapshot, StudioProjectRepository } from '@/storage/studioProjectRepository'
import StudioVersionMedia from './StudioVersionMedia.vue'
import { versionLabel } from './projectAssets'
const props = defineProps<{
  records?: StudioExportRecord[]
  data: StudioProjectSnapshot
  repo: StudioProjectRepository
  busy: boolean
  pending: boolean
  desktop: boolean
  saveShot: () => Promise<boolean>
  submit: (prepare: () => Promise<Omit<StudioExportInput, 'id'>>) => Promise<void>
}>()
defineEmits<{ cancel: [record: StudioExportRecord] }>()
const options = reactive<StudioExportOptions>({ upscale: false, interpolate: false, useShotAudio: true })
function encodingLabel(record: StudioExportRecord) {
  if (record.metadata?.videoMode === 'stream-copy') return filmExportText('streamCopy')
  if (record.metadata?.videoEncoder === 'h264_nvenc') return filmExportText('nvenc')
  if (record.metadata?.videoEncoder === 'libx264') return record.options.preferNvenc ? filmExportText('cpuFallback') : filmExportText('cpu')
  return ''
}
const excluded = ref<string[]>([]),
  limit = ref(6),
  playing = ref('')
const names = computed(() => new Map(props.data.shots.map((shot) => [shot.id, shot.title])))
const chosen = computed(() =>
  props.data.shots.filter((shot) => !excluded.value.includes(shot.id)).sort((a, b) => a.position - b.position)
)
const ordered = computed(() => [...(props.records || [])].sort((a, b) => b.createdAt - a.createdAt))
const time = new Intl.DateTimeFormat('zh-CN', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})
const working = (record: StudioExportRecord) => record.status === 'running' || record.status === 'queued'
const issue = computed(() => {
  if (props.pending) return filmExportText('verify')
  if (props.busy) return filmExportText('updating')
  if (!chosen.value.length || chosen.value.length > 64) return filmExportText('limit')
  const missing = chosen.value.find((shot) => !shot.currentClipVersionId)
  return missing ? filmExportText('missingClip', { title: missing.title }) : ''
})
function toggle(id: string) {
  excluded.value = excluded.value.includes(id)
    ? excluded.value.filter((item) => item !== id)
    : [...excluded.value, id]
}
function start() {
  if (issue.value) return
  const selected = chosen.value.map((shot) => ({
    id: shot.id,
    version: shot.currentClipVersionId,
    audio: shot.audioVersionId,
  }))
  const settings = { ...options }
  if (!settings.preferNvenc) delete settings.preferNvenc
  void props.submit(async () => {
    if (!(await props.saveShot())) throw new Error(filmExportText('save'))
    const snapshot = await props.repo.getProject(props.data.project.id)
    const rows = new Map(snapshot.shots.map((shot) => [shot.id, shot]))
    const shots = selected.map((item) => {
      const shot = rows.get(item.id)
      if (!shot?.currentClipVersionId || shot.currentClipVersionId !== item.version)
        throw new Error(filmExportText('clipChanged'))
      if (settings.useShotAudio && shot.audioVersionId !== item.audio)
        throw new Error(filmExportText('voiceChanged'))
      return { shotId: shot.id, expectedRevision: shot.revision, clipVersionId: shot.currentClipVersionId }
    })
    return { shots, options: settings }
  })
}
</script>
