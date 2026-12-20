<template>
  <section class="studio-panel studio-timeline" aria-labelledby="studio-shot-list">
    <header class="studio-heading">
      <h2 id="studio-shot-list">{{ shotTimelineText('title') }}</h2>
      <span class="studio-caption">{{ shotTimelineText('count', { length: data.shots.length }) }}</span>
    </header>
    <div class="studio-actions">
      <button type="button" class="btn btn-ghost btn-sm" :disabled="busy || needsRead" @click="add()">
        <ArchiveIcon name="plus" />{{ shotTimelineText('add') }}</button>
      <button v-if="legacyCount" type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="copyDraft">{{ shotTimelineText('importOld', { legacyCount }) }}</button>
    </div>
    <p v-if="!data.shots.length" class="studio-caption">{{ shotTimelineText('empty') }}</p>
    <div v-else class="studio-shot-strip" role="group" :aria-label="shotTimelineText('select')">
      <button
        v-for="(item, i) in data.shots"
        :key="item.id"
        type="button"
        class="studio-shot-tab"
        :aria-pressed="item.id === target"
        :disabled="busy"
        @click="choose(item.id)"
      >
        <span>{{ String(i + 1).padStart(2, '0') }}</span> {{ item.title }}
        <small v-if="item.currentClipVersionId">{{ shotTimelineText('hasFilm') }}</small>
      </button>
    </div>
    <template v-if="shot">
      <form class="studio-shot-form" :aria-label="shotTimelineText('details')" @submit.prevent="saveShot">
        <div>
          <label for="studio-shot-title">{{ shotTimelineText('name') }}</label
          ><input id="studio-shot-title" v-model="title" class="input" maxlength="120" required />
        </div>
        <div>
          <label for="studio-shot-prompt">{{ shotTimelineText('description') }}</label
          ><textarea id="studio-shot-prompt" v-model="prompt" class="textarea" maxlength="4000" rows="2" />
        </div>
        <button class="btn btn-ghost btn-sm" :disabled="busy || !edited || !title.trim()" type="submit">{{ shotTimelineText('save') }}</button>
        <button v-if="conflicted" class="btn btn-ghost btn-sm" type="button" @click="adopt(shot)">{{ shotTimelineText('useLatest') }}</button>
      </form>
      <div class="studio-frame-slots">
        <div
          v-for="slot in slots"
          :key="slot.id"
          class="studio-frame-slot"
          @dragover="allowDrop"
          @drop="dropFrame($event, slot.id)"
        >
          <StudioAssetThumb :version="versionAt(slot.id)" />
          <div>
            <strong>{{ slot.name }}</strong
            ><small>{{ versionAt(slot.id) ? versionLabel(data, versionAt(slot.id)!.id) : shotTimelineText('unbound') }}</small>
          </div>
          <div class="studio-actions">
            <button
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="busy || !validSelection || versionAt(slot.id)?.id === selected"
              @click="bind(selected, slot.id)"
            >{{ shotTimelineText('bind') }}</button>
            <button
              v-if="versionAt(slot.id)"
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="busy"
              @click="bind(null, slot.id)"
            >{{ shotTimelineText('clear', { name: slot.name }) }}
            </button>
          </div>
        </div>
      </div>
      <StudioShotInputs ref="inputs" :data="data" :shot="shot" :repo="repo" :busy="busy" @bind="changeInput" />
      <section class="studio-video-group" aria-labelledby="studio-timeline-current">
        <h3 id="studio-timeline-current">{{ shotTimelineText('current') }}</h3>
        <template v-if="shot.currentClipVersionId">
          <p class="studio-caption">{{ versionLabel(data, shot.currentClipVersionId) }}</p>
          <StudioVersionMedia
            :key="shot.id + ':' + shot.currentClipVersionId"
            :version-id="shot.currentClipVersionId"
            :data="data"
            :repo="repo"
            :label="shot.title"
            save
          />
        </template>
        <p v-else class="studio-caption">{{ shotTimelineText('generateHint') }}</p>
      </section>
    </template>
    <p v-if="needsRead" class="studio-feedback" role="status">{{ shotTimelineText('addedStale') }}<button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="act()">{{ shotTimelineText('reload') }}</button>
    </p>
    <p v-if="message" class="studio-feedback" role="status">{{ message }}</p>
  </section>
</template>
<script setup lang="ts">
import { shotTimelineText } from '@/i18n/shotTimeline'

import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useVideoStore } from '@/stores/videoStore'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioAssetThumb from './StudioAssetThumb.vue'
import StudioShotInputs from './StudioShotInputs.vue'
import StudioVersionMedia from './StudioVersionMedia.vue'
import { freshShotTitle, importStoryboard } from './importStoryboard'
import { frameDragType, imageVersion, versionLabel } from './projectAssets'
import type {
  captureStudioProjectRepository,
  StudioProjectSnapshot,
  StudioShot,
} from '@/storage/studioProjectRepository'
const props = defineProps<{
  data: StudioProjectSnapshot
  repo: ReturnType<typeof captureStudioProjectRepository>
  target: string
  selected: string
  refresh: () => Promise<void>
}>()
const emit = defineEmits<{ target: [id: string] }>()
const shot = computed(() => props.data.shots.find((item) => item.id === props.target))
const validSelection = computed(() => imageVersion(props.data.versions.find((item) => item.id === props.selected)))
const videoStore = useVideoStore()
const legacyCount = computed(() => videoStore.shotsDraft?.shots.length || 0)
const slots = [
  { id: 'first', get name() { return shotTimelineText('first') } },
  { id: 'last', get name() { return shotTimelineText('last') } },
] as const
const title = ref(''),
  prompt = ref(''),
  busy = ref(false),
  message = ref(''),
  life = new AbortController()
onScopeDispose(() => life.abort())
const pendingShot = ref('')
const needsRead = computed(() => !!pendingShot.value && !props.data.shots.some((item) => item.id === pendingShot.value))
const baseline = shallowRef<StudioShot>()
const inputs = ref<InstanceType<typeof StudioShotInputs>>()
const edited = computed(
  () => !!baseline.value && (title.value !== baseline.value.title || prompt.value !== baseline.value.prompt)
)
const conflicted = computed(() => edited.value && shot.value?.revision !== baseline.value?.revision)
function adopt(value: StudioShot | undefined) {
  baseline.value = value
  title.value = value?.title || ''
  prompt.value = value?.prompt || ''
}
watch(
  shot,
  (value) => {
    if (!edited.value || value?.id !== baseline.value?.id) adopt(value)
    else if (value?.title === baseline.value?.title && value?.prompt === baseline.value?.prompt)
      baseline.value = value
  },
  { immediate: true }
)
function versionAt(slot: 'first' | 'last') {
  const id = slot === 'first' ? shot.value?.firstVersionId : shot.value?.lastVersionId
  return props.data.versions.find((version) => version.id === id)
}
async function act(work?: () => Promise<string>) {
  if (busy.value) return false
  busy.value = true
  message.value = ''
  try {
    if (work) message.value = await work()
    return true
  } catch (e) {
    if (!life.signal.aborted) message.value = e instanceof Error ? e.message : shotTimelineText('updateFailed')
    return false
  } finally {
    try {
      if (!life.signal.aborted) await props.refresh()
    } catch (e) {
      if (!life.signal.aborted) message.value = e instanceof Error ? e.message : shotTimelineText('loadFailed')
    } finally {
      busy.value = false
    }
  }
}
async function saveShot() {
  // A pending receipt may still commit, even if the user has since typed
  // the old baseline again. Don't leave before we know which draft is saved.
  if (busy.value) {
    message.value = shotTimelineText('wait')
    return false
  }
  const original = baseline.value
  if (!original || !edited.value) return true
  if (!title.value.trim()) {
    message.value = shotTimelineText('enterName')
    return false
  }
  const submitted = { title: title.value, prompt: prompt.value }
  const ok = await act(async () => {
    const saved = await props.repo.updateShot(original, { ...submitted, title: submitted.title.trim() })
    life.signal.throwIfAborted()
    if (baseline.value?.id === original.id && props.target === original.id) {
      // Advance the receipt revision without replacing edits made while saving.
      baseline.value = saved
      if (title.value === submitted.title) title.value = saved.title
      if (prompt.value === submitted.prompt) prompt.value = saved.prompt
    }
    return shotTimelineText('saved')
  })
  if (!ok || life.signal.aborted || props.target !== original.id) return false
  if (edited.value) {
    message.value = shotTimelineText('previousSaved')
    return false
  }
  return true
}
async function choose(id: string) {
  if ((await saveShot()) && !life.signal.aborted) emit('target', id)
}
async function add(firstVersionId?: string) {
  if (needsRead.value || !(await saveShot()) || life.signal.aborted) return
  let id = ''
  const added = await act(async () => {
    const initial = firstVersionId ? { id: crypto.randomUUID(), firstVersionId } : undefined
    const value = await props.repo.createShot(props.data.project.id, freshShotTitle(props.data.shots.length + 1), initial)
    id = value.id
    return firstVersionId ? shotTimelineText('newFirst') : shotTimelineText('added')
  })
  if (!added || life.signal.aborted) return
  // Creation is already committed. A failed refresh can only be retried as a read.
  if (!props.data.shots.some((item) => item.id === id)) {
    pendingShot.value = id
    return
  }
  if (edited.value) {
    message.value += shotTimelineText('unsaved')
    return
  }
  emit('target', id)
}
async function copyDraft() {
  await act(async () => {
    const count = await importStoryboard(props.repo, props.data, life.signal)
    return count ? shotTimelineText('imported', { count }) : shotTimelineText('alreadyImported')
  })
}
async function bind(id: string | null, slot: 'first' | 'last') {
  const original = shot.value
  if (!original) {
    message.value = shotTimelineText('targetRequired')
    return false
  }
  if (id && !imageVersion(props.data.versions.find((v) => v.id === id))) {
    message.value = shotTimelineText('imageRequired')
    return false
  }
  return act(async () => {
    await props.repo.bindFrame(original, slot, id)
    return shotTimelineText('updated', { title: original.title, value: slot === 'first' ? shotTimelineText('first') : shotTimelineText('last'), value2: id ? shotTimelineText('bound') : shotTimelineText('cleared') })
  })
}
async function changeInput(slot: 'firstVersionId' | 'audioVersionId', id: string | null) {
  const original = shot.value
  if (!original) return
  await act(async () => {
    await props.repo.updateShot(original, { [slot]: id })
    return shotTimelineText('updated', { title: original.title, value: slot === 'firstVersionId' ? shotTimelineText('first') : shotTimelineText('voice'), value2: id ? shotTimelineText('bound') : shotTimelineText('cleared') })
  })
}
function allowDrop(event: DragEvent) {
  if (event.dataTransfer?.types.includes(frameDragType)) event.preventDefault()
}
function dropFrame(event: DragEvent, slot: 'first' | 'last') {
  const id = event.dataTransfer?.getData(frameDragType)
  if (id) {
    event.preventDefault()
    void bind(id, slot)
  }
}
async function prepareVideo() {
  if (!busy.value) return saveShot()
  message.value = shotTimelineText('waitForSave')
  return false
}
defineExpose({
  add, bind, busy: computed(() => busy.value || needsRead.value), saveShot, prepareVideo,
  openInputs: () => inputs.value?.reveal(),
})
</script>
