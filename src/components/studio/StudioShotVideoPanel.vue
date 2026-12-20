<template>
  <section class="studio-panel studio-video-panel" aria-labelledby="studio-video-title">
    <header class="studio-heading">
      <h2 id="studio-video-title" ref="director" tabindex="-1">{{ shotVideoText('title') }}</h2>
      <span v-if="api" class="studio-caption">{{ dialogue ? shotVideoText('audioDriven') : shotVideoText('local') }}</span>
    </header>
    <template v-if="!api">
      <p role="status">{{ shotVideoText('offline') }}</p>
    </template>
    <template v-else>
      <p v-if="api.kind === 'browser'" class="studio-caption">{{ shotVideoText('browserHint') }}<RouterLink to="/gallery?panel=backup">{{ shotVideoText('migration') }}</RouterLink>
      </p>
      <details v-if="board?.templateWarnings?.length" class="studio-video-source">
        <StudioDisclosureSummary
          >{{ shotVideoText('invalidTemplates', { length: board.templateWarnings.length }) }}</StudioDisclosureSummary
        >
        <ul data-disclosure-content>
          <li v-for="warning in board.templateWarnings" :key="warning">{{ warning }}</li>
        </ul>
      </details>
      <form
        v-if="data.shots.length"
        class="studio-video-form"
        :aria-label="shotVideoText('settings')"
        @submit.prevent="generate"
      >
        <div class="studio-heading">
          <strong>{{ multiple ? shotVideoText('batch') : currentShot?.title }}</strong>
          <label v-if="api.kind === 'desktop'" class="studio-video-check"
            ><input v-model="multiple" type="checkbox" :disabled="busy" />{{ shotVideoText('multiSelect') }}</label
          >
        </div>
        <fieldset v-if="multiple" class="studio-video-selection">
          <legend>{{ shotVideoText('shots') }}</legend>
          <div class="studio-actions">
            <button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="chooseReady">{{ shotVideoText('eligible') }}</button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="busy || !selectedIds.length"
              @click="selectedIds = []"
            >{{ shotVideoText('clear') }}</button>
          </div>
          <div class="studio-video-shot-options">
            <label v-for="(shot, index) in data.shots" :key="shot.id" class="studio-video-check">
              <input v-model="selectedIds" type="checkbox" :value="shot.id" :disabled="busy" />
              <span
                >{{ index + 1 }}. {{ shot.title }}<small v-if="shotIssue(shot)">{{ shotIssue(shot) }}</small></span
              >
            </label>
          </div>
          <small>{{ shotVideoText('directorHint') }}</small>
        </fieldset>
        <div class="studio-video-fields">
          <div>
            <label for="studio-video-mode">{{ shotVideoText('inputs') }}</label
            ><StudioSelect id="studio-video-mode" v-model="form.mode" :options="modeOptions" :disabled="busy" />
          </div>
          <div v-if="!dialogue">
            <label for="studio-video-camera">{{ shotVideoText('camera') }}</label
            ><StudioSelect
              id="studio-video-camera"
              v-model="form.camera"
              :options="cameraOptions"
              :disabled="busy"
            />
          </div>
          <div v-if="!dialogue">
            <label for="studio-video-motion">{{ shotVideoText('motion') }}</label
            ><StudioSelect
              id="studio-video-motion"
              v-model="form.motion"
              :options="motionOptions"
              :disabled="busy"
            />
          </div>
          <div v-if="!dialogue">
            <label for="studio-video-quality">{{ shotVideoText('quality') }}</label
            ><StudioSelect
              id="studio-video-quality"
              v-model="form.quality"
              :options="qualityOptions"
              :disabled="busy"
            />
          </div>
          <div v-if="!dialogue">
            <label for="studio-video-resolution">{{ shotVideoText('resolution') }}</label
            ><StudioSelect
              id="studio-video-resolution"
              v-model="form.resolution"
              :options="resolutions"
              :disabled="busy"
            />
          </div>
          <div v-if="!dialogue">
            <label for="studio-video-seconds">{{ shotVideoText('duration') }}</label
            ><StudioSelect id="studio-video-seconds" v-model="form.seconds" :options="durations" :disabled="busy" />
          </div>
          <div v-if="templates.length > 1">
            <label for="studio-video-template">{{ shotVideoText('template') }}</label>
            <StudioSelect
              id="studio-video-template"
              v-model="templateId"
              :options="templates.map((t) => ({ value: t.id, label: t.label + ' · v' + t.version }))"
              :disabled="busy"
            />
          </div>
        </div>
        <p v-if="!dialogue && form.resolution === 720" class="studio-caption" role="status">{{ WAN_720_DURATION_LIMIT }}</p>
        <div v-if="dialogue" class="studio-actions">
          <span class="studio-caption">{{ shotVideoText('dialogueHint') }}</span>
          <button type="button" class="btn btn-ghost btn-sm" :disabled="busy || !inputShot" @click="editInputs">{{ shotVideoText('chooseInputs') }}</button>
        </div>
        <fieldset
          v-else-if="api.kind === 'desktop' && (missingFirst || missingLast)"
          class="studio-video-selection"
        >
          <legend>{{ shotVideoText('prepare') }}</legend>
          <label class="studio-video-check"
            ><input v-model="fillFrames" type="checkbox" :disabled="busy" />{{ shotVideoText('fill') }}</label
          >
          <template v-if="fillFrames">
            <small>{{ shotVideoText('fillHint') }}</small>
            <StudioVideoFramePlan
              v-model="framePlan"
              :data="data"
              :busy="busy"
              :missing-first="missingFirst"
              :missing-last="missingLast"
              :workbench-references="workbenchReferences"
            />
          </template>
        </fieldset>
        <div v-if="!dialogue" class="studio-actions">
          <label class="studio-video-check"
            ><input v-model="locked" type="checkbox" :disabled="busy" />{{ shotVideoText('lock') }}</label
          >
          <template v-if="locked">
            <label for="studio-video-seed">{{ shotVideoText('seed') }}</label>
            <input
              id="studio-video-seed"
              v-model="seedText"
              class="input studio-video-seed"
              inputmode="numeric"
              pattern="[0-9]+"
              maxlength="10"
              required
              :disabled="busy"
              :aria-invalid="!validSeed"
              :aria-describedby="!validSeed ? 'studio-video-admission' : undefined"
            />
          </template>
        </div>
        <p v-if="issue" id="studio-video-admission" class="studio-caption">{{ issue }}</p>
        <div class="studio-actions">
          <button
            class="btn btn-primary"
            type="submit"
            :disabled="busy || !!issue"
            :aria-describedby="issue ? 'studio-video-admission' : undefined"
          >
            <ArchiveIcon name="clap" />{{
              multiple
                ? shotVideoText('generateSelected', { length: selectedShots.length })
                : currentShot?.currentClipVersionId
                  ? shotVideoText('regenerate')
                  : shotVideoText('generate')
            }}
          </button>
          <small v-if="chosenTemplate">{{ chosenTemplate.label }} · v{{ chosenTemplate.version }}</small>
        </div>
      </form>
      <p v-else class="studio-caption">{{ shotVideoText('addShots') }}</p>
      <div class="studio-video-queue">
        <div>
          <strong>{{ shotVideoText('gpuQueue') }}</strong>
          <p v-if="queue" class="studio-caption">
            {{ shotVideoText('waiting', { value: queue.blocked ? shotVideoText('blocked') : queue.paused ? shotVideoText('paused') : shotVideoText('rotation'), waiting: queue.waiting }) }}<span v-if="queue.activeModel"> · {{ queue.activeRunMs === null ? shotVideoText('preparing') : shotVideoText('running') }} {{ queue.activeModel }}</span>
            <span v-if="queue.nextModel">{{ shotVideoText('next', { nextModel: queue.nextModel }) }}</span>
          </p>
          <p v-else class="studio-caption">{{ queueError || shotVideoText('readingQueue') }}</p>
        </div>
        <div class="studio-actions">
          <button v-if="queue" type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="pause">
            <ArchiveIcon :name="queue.paused ? 'play' : 'pause'" />{{
              queue.paused ? shotVideoText('resume') : shotVideoText('pause')
            }}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" :disabled="busy || reading" @click="refreshBoard">
            <ArchiveIcon name="refresh" />{{ shotVideoText('refresh') }}</button>
        </div>
      </div>
      <p v-if="readError" class="studio-feedback" role="alert">{{ readError }}</p>
      <p v-if="journalError" class="studio-feedback" role="alert">{{ journalError }}</p>
      <p v-if="error" class="studio-feedback" role="alert">{{ error }}</p>
      <p v-if="pending" class="studio-feedback" role="status">{{ shotVideoText('checking', { value: 'options' in pending ? shotVideoText('export') : shotVideoText('shotCount', { length: pending.shots.length }) }) }}<button type="button" class="btn btn-ghost btn-sm" :disabled="busy" @click="retry">{{ shotVideoText('retry') }}</button>
      </p>
      <p v-if="notice" class="studio-feedback" role="status">{{ notice }}</p>
      <StudioVideoHistory
        v-if="board"
        :data="data"
        :repo="repo"
        :api="api"
        :runs="board.runs"
        :target="target"
        :busy="busy"
        @cancel="cancel"
        @reuse="reuse"
        @select="selectCurrent"
        @rework="rework"
      />
      <StudioExportPanel
        v-if="board"
        :records="board.exports"
        :desktop="api.kind === 'desktop'"
        :data="data"
        :repo="repo"
        :busy="busy"
        :pending="!!pending || !!journalError || !!readError"
        :save-shot="saveShot"
        :submit="submitExport"
        @cancel="cancelExport"
      />
    </template>
  </section>
</template>
<script setup lang="ts">
import { shotVideoText } from '@/i18n/shotVideo'

import { computed, nextTick, reactive, ref, watch } from 'vue'
import { WAN_720_DURATION_LIMIT, WAN_720_MAX_SECONDS } from '@/api/videoApi'
import { videoModes, videoCameras, videoMotions, videoQualities } from './videoPresentation'
import {
  type StudioFramePlan,
  type StudioVideoRun,
  type StudioVideoSettings,
} from '@/api/studioVideoApi'
import type { StudioProjectRepository, StudioProjectSnapshot, StudioShot } from '@/storage/studioProjectRepository'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioVideoHistory from './StudioVideoHistory.vue'
import StudioVideoFramePlan from './StudioVideoFramePlan.vue'
import StudioExportPanel from './StudioExportPanel.vue'
import { referenceIssue } from './projectAssets'
import { useStudioVideoBoard } from './useStudioVideoBoard'

const props = defineProps<{
  data: StudioProjectSnapshot
  repo: StudioProjectRepository
  target: string
  refresh: () => Promise<void>
  saveShot: () => Promise<boolean>
  workbenchReferences: () => string[]
  chooseShot: (id: string) => Promise<boolean>
  openInputs: () => void
}>()
const director = ref<HTMLElement>()
const {
  api,
  board,
  queue,
  activeShots,
  pending,
  busy,
  reading,
  notice,
  error,
  readError,
  queueError,
  journalError,
  refreshBoard,
  submitExport,
  cancelExport,
  selectCurrent,
  retry,
  submit,
  cancel,
  pause,
} = useStudioVideoBoard(props)
const form = reactive<StudioVideoSettings>({
  mode: 'first-last',
  camera: 'fixed',
  motion: 'medium',
  quality: 'standard',
  resolution: 480,
  seconds: 3,
  seed: null,
})
const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }))
const dialogue = computed(() => form.mode === 'dialogue')
const modeOptions = computed(() =>
    options(videoModes).filter(
      (option) => option.value !== 'dialogue' || board.value?.templates.some((t) => t.mode === 'dialogue')
    )
  ),
  cameraOptions = computed(() => options(videoCameras)),
  motionOptions = computed(() => options(videoMotions))
const resolutions = [480, 720].map((value) => ({ value, label: value + 'p' }))
const durations = computed(() => [2, 3, 5]
  .filter(value => form.resolution !== 720 || value <= WAN_720_MAX_SECONDS)
  .map(value => ({ value, label: shotVideoText('seconds', { value }) })))
watch(() => form.resolution, (resolution) => {
  if (resolution === 720 && form.seconds > WAN_720_MAX_SECONDS) form.seconds = WAN_720_MAX_SECONDS
})
const locked = ref(false),
  seedText = ref(''),
  templateId = ref('')
const multiple = ref(false),
  selectedIds = ref<string[]>([])
const currentShot = computed(() => props.data.shots.find((s) => s.id === props.target))
const selectedShots = computed(() =>
  multiple.value
    ? props.data.shots.filter((s) => selectedIds.value.includes(s.id))
    : currentShot.value
      ? [currentShot.value]
      : []
)
const fillFrames = ref(false),
  framePlan = ref<StudioFramePlan>({ modelId: 'flux-kontext-dev', referenceVersionIds: [], canvas: 'landscape' })
const missingFirst = computed(() => selectedShots.value.some((s) => !s.firstVersionId))
const missingLast = computed(() => form.mode === 'first-last' && selectedShots.value.some((s) => !s.lastVersionId))
const byId = computed(() => new Map(props.data.versions.map((v) => [v.id, v])))
const inputShot = computed(
  () => selectedShots.value.find((shot) => !shot.firstVersionId || !shot.audioVersionId) || selectedShots.value[0]
)
async function editInputs() {
  const shot = inputShot.value
  if (shot && (await props.chooseShot(shot.id))) {
    await nextTick()
    props.openInputs()
  }
}
const templates = computed(() => board.value?.templates.filter((t) => t.mode === form.mode) || [])
const chosenTemplate = computed(
  () =>
    templates.value.find((t) => t.id === templateId.value) ||
    templates.value.find(
      (t) => t.id === (dialogue.value ? 'dialogue-audio' : form.mode === 'first-last' ? 'wan22-flf' : 'wan22-i2v')
    ) ||
    templates.value[0]
)
const qualityOptions = computed(() => {
  const template = chosenTemplate.value
  const builtin = template?.version === 1 && ['wan22-flf', 'wan22-i2v'].includes(template.id)
  return options(videoQualities).map((item) => {
    const steps =
      template?.steps?.[item.value as StudioVideoSettings['quality']] ??
      (builtin ? (item.value === 'quality' ? 8 : 4) : null)
    return { ...item, label: steps ? shotVideoText('steps', { label: item.label, steps }) : item.label }
  })
})
watch(chosenTemplate, (template) => {
  templateId.value = template?.id || ''
})
const validSeed = computed(() => /^\d+$/.test(seedText.value) && Number(seedText.value) <= 2_147_483_647)
watch(locked, (value) => {
  if (value && !seedText.value) seedText.value = String(crypto.getRandomValues(new Uint32Array(1))[0] >>> 1)
})
watch(multiple, (value) => {
  if (value && !selectedIds.value.length && props.target) selectedIds.value = [props.target]
})
function shotIssue(shot: StudioShot) {
  if (activeShots.value.has(shot.id)) return shotVideoText('queued')
  if (dialogue.value) {
    if (!shot.firstVersionId) return shotVideoText('needCharacter')
    if (!shot.audioVersionId) return shotVideoText('needVoice')
    const audio = byId.value.get(shot.audioVersionId)
    if (audio?.mime !== 'audio/wav' || audio.bytes > 20 * 1024 * 1024) return shotVideoText('wavLimit')
  }
  const slots = form.mode === 'first-last' ? [shot.firstVersionId, shot.lastVersionId] : [shot.firstVersionId]
  if (
    slots.some((id) => {
      if (!id) return false
      const version = byId.value.get(id)
      return (
        !version ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(version.mime) ||
        version.bytes > 20 * 1024 * 1024
      )
    })
  )
    return shotVideoText('frameLimit')
  if (!fillFrames.value && !shot.firstVersionId) return shotVideoText('needFirst')
  if (!fillFrames.value && form.mode === 'first-last' && !shot.lastVersionId) return shotVideoText('needLast')
  return ''
}
function chooseReady() {
  selectedIds.value = props.data.shots.filter((shot) => !shotIssue(shot)).map((shot) => shot.id)
}
const issue = computed(() => {
  if (!board.value || readError.value) return shotVideoText('readQueue')
  if (journalError.value || pending.value) return shotVideoText('verifyBatch')
  if (board.value.unavailable) return board.value.unavailable
  if (board.value.modelIssues?.[form.mode]) return board.value.modelIssues[form.mode]
  if (!chosenTemplate.value) return shotVideoText('workflowMissing')
  if (!selectedShots.value.length) return shotVideoText('selectShots')
  if (selectedShots.value.length > 64) return shotVideoText('batchLimit')
  if (!dialogue.value && fillFrames.value && (missingFirst.value || missingLast.value)) {
    const refs = framePlan.value.referenceVersionIds
    if (!refs.length || refs.length > 4 || refs.some((id) => referenceIssue(byId.value.get(id))))
      return shotVideoText('referenceLimit')
  }
  if (!dialogue.value && locked.value && !validSeed.value) return shotVideoText('seedRange')
  const incomplete = selectedShots.value.find((shot) => shotIssue(shot))
  return incomplete ? `「${incomplete.title}」${shotIssue(incomplete)}。` : ''
})
function generate() {
  if (issue.value) return
  const ids = selectedShots.value.map((shot) => shot.id)
  const template = chosenTemplate.value!
  const settings: StudioVideoSettings & { templateId: string } = dialogue.value
    ? {
        mode: 'dialogue',
        camera: 'fixed',
        motion: 'low',
        quality: 'standard',
        resolution: 480,
        seconds: 2,
        seed: null,
        templateId: template.id,
      }
    : { ...form, seed: locked.value ? Number(seedText.value) : null, templateId: template.id }
  const plan = fillFrames.value
    ? { ...framePlan.value, referenceVersionIds: [...framePlan.value.referenceVersionIds] }
    : null
  void submit(async () => {
    if (!(await props.saveShot())) throw new Error(shotVideoText('saveFirst'))
    await nextTick()
    return ids.map((id) => {
      const shot = props.data.shots.find((s) => s.id === id)
      if (!shot || activeShots.value.has(id)) throw new Error(shotVideoText('changed'))
      const first = !shot.firstVersionId,
        last = settings.mode === 'first-last' && !shot.lastVersionId
      const input = { ...settings, shotId: shot.id, expectedRevision: shot.revision }
      if (settings.mode === 'dialogue') {
        if (!shot.firstVersionId || !shot.audioVersionId) throw new Error(shotVideoText('bindDialogue'))
        return input
      }
      if (!first && !last) return input
      if (!plan?.referenceVersionIds.length) throw new Error(shotVideoText('chooseRefs'))
      const prompt = (change: string) => {
        const value = [shot.prompt.trim() || shot.title, change.trim()].join('\n')
        if (value.length > 4000) throw new Error(shotVideoText('textLimit', { title: shot.title }))
        return value
      }
      return {
        ...input,
        framePlan: {
          modelId: plan.modelId,
          referenceVersionIds: plan.referenceVersionIds,
          canvas: plan.canvas,
          ...(first && plan.firstPrompt?.trim() ? { firstPrompt: prompt(plan.firstPrompt) } : {}),
          ...(last && plan.lastPrompt?.trim() ? { lastPrompt: prompt(plan.lastPrompt) } : {}),
        },
      }
    })
  })
}
function reuse(run: StudioVideoRun) {
  const { mode, camera, motion, quality, resolution, seconds, seed } = run.settings
  Object.assign(form, { mode, camera, motion, quality, resolution, seconds })
  templateId.value = run.templateId
  locked.value = seed !== null
  seedText.value = seed === null ? '' : String(seed)
  notice.value = shotVideoText('loaded', { shotTitle: run.shotTitle })
}
async function rework(run: StudioVideoRun) {
  if (busy.value || !(await props.chooseShot(run.shotId))) return
  multiple.value = false
  fillFrames.value = false
  reuse(run)
  await nextTick()
  director.value?.focus()
  notice.value = shotVideoText('selected', { shotTitle: run.shotTitle })
}
</script>
<style>
.studio-projects :is(.studio-video-form,.studio-video-log,.studio-video-group,.studio-video-selection,.studio-video-runs) {
  display: grid;
  gap: var(--s-3);
  min-inline-size: 0;
}
.studio-video-fields,.studio-video-shot-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
  gap: var(--s-3);
}
.studio-projects .studio-video-check {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  min-height: var(--control-height-sm);
  cursor: pointer;
}
.studio-video-check span { min-inline-size: 0; overflow-wrap: anywhere; }
.studio-video-check small { display: block; }
.studio-video-selection,.studio-video-runs > li {
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
}
.studio-video-selection legend { padding-inline: var(--s-1); }
.studio-projects .studio-video-seed { inline-size: min(100%, 10rem); }
.studio-video-queue {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2);
  border-block: 1px solid var(--border-soft);
  padding-block: var(--s-3);
}
.studio-video-runs { margin: 0; padding: 0; list-style: none; }
.studio-video-runs > li,.studio-video-source [data-disclosure-content] { display: grid; gap: var(--s-2); }
.studio-video-runs > li { min-inline-size: 0; overflow-wrap: anywhere; }
.studio-video-runs progress { inline-size: 100%; accent-color: var(--accent); }
.studio-video-preview { max-width: 100%; max-height: 14rem; border-radius: var(--r-sm); object-fit: contain; }
.studio-video-source,.studio-video-source [data-disclosure-content] { color: var(--text-secondary); font-size: var(--fs-label); }
.studio-video-cause { white-space: pre-wrap; overflow-wrap: anywhere; }
.studio-version-media,.studio-export { display: grid; gap: var(--s-2); min-inline-size: 0; }
.studio-export { border-block-start: 1px solid var(--border-soft); padding-block-start: var(--s-3); }
.studio-export form > .btn { justify-self: start; }
</style>
