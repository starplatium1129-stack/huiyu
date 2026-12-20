<template>
  <section v-if="visited" v-show="active" class="studio-panel studio-keyframes" aria-labelledby="studio-keyframe-title">
    <header class="studio-heading">
      <h2 id="studio-keyframe-title">{{ keyframeStudioText('title') }}</h2>
      <span class="studio-caption" role="status">{{ saving ? keyframeStudioText('saving') : '' }}</span>
    </header>
    <p v-if="writeError" class="studio-feedback" role="alert">
      {{ writeError }} <button type="button" class="btn btn-ghost btn-sm" @click="$emit('reload')">{{ keyframeStudioText('reload') }}</button>
    </p>
    <KeyframeGuide ref="guideView" :tools="guideTools" :locked="locked || importing" :importing="importing" @import="pickGuidedFile" />
    <input ref="guidePicker" type="file" :accept="imageAccept" hidden @change="pickedGuidedFile" />
    <div v-if="!remaining" class="studio-guide-submit">
      <button class="btn btn-primary" type="button" :disabled="locked || importing || !preferredModel || !!guideIssue" @click="generateGuided">
        <ArchiveIcon name="spark" />{{ guideAction }}
      </button>
      <span v-if="!writeError" class="studio-caption">{{ guideIssue || (plan?.prepare ? keyframeStudioText('prepare') : '') }}</span>
    </div>
    <div v-if="loadingModels || modelError || !preferredModel" class="studio-model-state">
      <span>{{ modelError || (loadingModels ? keyframeStudioText('detecting') : keyframeStudioText('notReady')) }}</span>
      <button v-if="!loadingModels" class="btn btn-ghost btn-sm" type="button" @click="loadModels">{{ keyframeStudioText('recheck') }}</button>
    </div>
    <details ref="advanced" class="studio-keyframe-advanced">
      <StudioDisclosureSummary>{{ keyframeStudioText('advanced') }}</StudioDisclosureSummary>
      <div data-disclosure-content>
        <div v-if="character && guide.mode === 'outfit'" class="studio-guide-selection">
          <div>
            <label for="studio-outfit-reference">{{ keyframeStudioText('outfitRef') }}</label>
            <StudioSelect id="studio-outfit-reference" :model-value="guide.garmentVersionId" :options="garmentOptions"
              :disabled="locked || importing" searchable @update:model-value="guideTools.update({ garmentVersionId: String($event) })" />
          </div>
          <button type="button" class="btn btn-ghost btn-sm" :disabled="locked || importing" @click="pickGuidedFile('outfit')">{{ keyframeStudioText('importOutfit') }}</button>
        </div>
        <div v-if="character && guide.mode === 'scene'" class="studio-guide-selection">
          <div>
            <label for="studio-face-reference">{{ keyframeStudioText('faceRef') }}</label>
            <StudioSelect id="studio-face-reference" :model-value="guide.faceVersionId" :options="faceOptions"
              :disabled="locked || importing" searchable @update:model-value="guideTools.update({ faceVersionId: String($event) })" />
          </div>
          <button type="button" class="btn btn-ghost btn-sm" :disabled="locked || importing" @click="pickGuidedFile('expression')">{{ keyframeStudioText('importFace') }}</button>
        </div>
        <form :aria-label="keyframeStudioText('manual')" @submit.prevent="generateManual">
          <fieldset :disabled="locked" class="studio-references" @dragover="allowDrop" @drop="drop">
            <legend>{{ keyframeStudioText('refOrder') }}</legend>
            <ol v-if="draft.form.references.length" class="studio-ref-list">
              <li v-for="(id, i) in draft.form.references" :key="id">
                <StudioAssetThumb :version="byId(id)" />
                <span class="studio-ref-name">{{ i + 1 }}. {{ versionLabel(data, id) }}</span>
                <div class="studio-actions">
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-order="previous"
                    :aria-label="keyframeStudioText('moveEarlier', { value: (i + 1) })"
                    :disabled="i === 0"
                    @click="move($event, i, -1)"
                  >{{ keyframeStudioText('earlier') }}</button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-order="next"
                    :aria-label="keyframeStudioText('moveLater', { value: (i + 1) })"
                    :disabled="i === draft.form.references.length - 1"
                    @click="move($event, i, 1)"
                  >{{ keyframeStudioText('later') }}</button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :aria-label="keyframeStudioText('removeRef', { value: (i + 1) })"
                    @click="draft.form.references.splice(i, 1)"
                  >{{ keyframeStudioText('remove') }}</button>
                </div>
              </li>
            </ol>
            <p v-else class="studio-caption">{{ keyframeStudioText('dropRefs') }}</p>
            <input ref="filePicker" type="file" :accept="imageAccept" multiple hidden @change="pickedFiles" />
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :disabled="importing || draft.form.references.length >= referenceLimit"
              @click="filePicker?.click()"
            >{{ keyframeStudioText('addRefs') }}</button>
          </fieldset>
          <div class="studio-field-grid">
            <div>
              <label for="studio-model">{{ keyframeStudioText('localModel') }}</label
              ><StudioSelect id="studio-model" :model-value="draft.form.modelId" :options="modelOptions" :disabled="locked"
                @update:model-value="setModel(String($event))" />
            </div>
            <div>
              <label for="studio-canvas">{{ keyframeStudioText('canvas') }}</label
              ><StudioSelect id="studio-canvas" v-model="draft.form.canvas" :options="canvasOptions" :disabled="locked || !canvasOptions.length" />
            </div>
            <div v-if="model">
              <label for="studio-keyframe-steps">{{ keyframeStudioText('steps') }}</label>
              <input v-if="model.id === fluxModelId" id="studio-keyframe-steps" class="input" type="number" min="1" max="100" step="1"
                :value="draft.form.steps" :placeholder="model.defaultSteps ? String(model.defaultSteps) : keyframeStudioText('defaultSteps')"
                :disabled="locked" @input="changeSteps" />
              <input v-else id="studio-keyframe-steps" class="input" :value="model.defaultSteps ?? keyframeStudioText('fixed')" readonly :disabled="locked" />
            </div>
          </div>
          <div class="studio-model-state">
            <span role="status">{{
              modelError ||
              (loadingModels
                ? keyframeStudioText('checking')
                : model?.available
                  ? keyframeStudioText('ready')
                  : model?.reason || keyframeStudioText('modelMissing'))
            }}</span>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="loadingModels" @click="loadModels">{{ keyframeStudioText('recheck') }}</button>
          </div>
          <label for="studio-directive">{{ keyframeStudioText('instruction') }}</label>
          <textarea
            id="studio-directive"
            v-model="draft.form.prompt"
            class="textarea"
            rows="3"
            maxlength="4000"
            required
            :disabled="locked"
            :placeholder="keyframeStudioText('instructionHint')"
          />
          <label for="studio-variations">{{ keyframeStudioText('variants') }}</label>
          <textarea
            id="studio-variations"
            v-model="draft.form.variations"
            class="textarea"
            rows="2"
            maxlength="3500"
            :disabled="locked"
            :placeholder="keyframeStudioText('variantExample')"
          />
          <div class="studio-field-grid">
            <div>
              <label for="studio-output-kind">{{ keyframeStudioText('output') }}</label
              ><StudioSelect id="studio-output-kind" v-model="draft.form.kind" :options="outputKinds" :disabled="locked" />
            </div>
            <div>
              <label for="studio-output-title">{{ keyframeStudioText('name') }}</label
              ><input
                id="studio-output-title"
                v-model="draft.form.title"
                class="input"
                maxlength="100"
                :disabled="locked"
                :placeholder="assetLabels[draft.form.kind]"
              />
            </div>
            <div>
              <label for="studio-count">{{ keyframeStudioText('candidates') }}</label
              ><StudioSelect
                id="studio-count"
                :model-value="variationCount || draft.form.count"
                :options="countOptions"
                :disabled="locked || !!variationCount"
                @update:model-value="draft.form.count = Number($event)"
              />
            </div>
            <div>
              <label for="studio-seed">{{ keyframeStudioText('seed') }}</label
              ><input
                id="studio-seed"
                v-model="draft.form.seedText"
                class="input"
                inputmode="numeric"
                maxlength="10"
                :placeholder="keyframeStudioText('random')"
                :disabled="locked"
              />
            </div>
          </div>
          <div class="studio-actions">
            <button
              v-if="!remaining"
              class="btn btn-primary"
              type="submit"
              :disabled="
                locked || importing || !model?.available || !draft.form.references.length || !draft.form.prompt.trim()
              "
            >
              <ArchiveIcon name="spark" />{{ keyframeStudioText('generate') }}</button>
          </div>
        </form>
      </div>
    </details>
    <div v-if="remaining" class="studio-actions">
      <button v-if="!busy" class="btn btn-primary" type="button" :disabled="cancelling || !!writeError" @click="run">{{ keyframeStudioText('resume') }}</button>
      <button class="btn btn-ghost" type="button" :disabled="cancelling || !!writeError" @click="cancelBatch">
        {{ cancelling ? keyframeStudioText('cancelling') : keyframeStudioText('cancelRemaining') }}
      </button>
    </div>
    <p role="status" :class="notice ? 'studio-feedback' : 'sr-only'">{{ notice }}</p>
    <div v-if="completed.length" class="studio-results">
      <div class="studio-heading">
        <h3>{{ keyframeStudioText('batch') }}</h3>
        <span v-if="frameActions && targetTitle" class="studio-caption">{{ keyframeStudioText('bind', { targetTitle }) }}</span>
      </div>
      <ul class="studio-candidates">
        <li v-for="item in completed" :key="item.id">
          <StudioAssetThumb :version="item" /><span>{{ versionLabel(data, item.id) }}</span>
          <div v-if="draft.batch?.form.kind === 'outfit'" class="studio-actions">
            <button class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="reuseLook(item.id, 'scene')">{{ keyframeStudioText('useScene') }}</button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="locked" @click="reuseLook(item.id, 'difference')">{{ keyframeStudioText('moreExpressions') }}</button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="locked || guide.lookVersionId === item.id" @click="reuseLook(item.id)">
              {{ guide.lookVersionId === item.id ? keyframeStudioText('currentLook') : keyframeStudioText('selectLook') }}
            </button>
          </div>
          <div v-if="frameActions" class="studio-actions">
            <button
              v-for="slot in slots"
              :key="slot.id"
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="!targetTitle || shotBusy"
              @click="$emit('bind', item.id, slot.id)"
            >
              {{ slot.label }}
            </button>
            <button v-if="draft.batch?.form.kind === 'keyframe'" class="btn btn-ghost btn-sm" type="button" :disabled="shotBusy" @click="$emit('add-shot', item.id)">{{ keyframeStudioText('addShot') }}</button>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>
<script setup lang="ts">
import { keyframeStudioText } from '@/i18n/keyframeStudio'

import { computed, nextTick, ref, watch } from 'vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioAssetThumb from './StudioAssetThumb.vue'
import KeyframeGuide from './KeyframeGuide.vue'
import type {
  captureStudioProjectRepository,
  StudioProjectSnapshot,
  StudioAssetVersion,
  StudioAssetKind,
} from '@/storage/studioProjectRepository'
import { assetLabels, frameDragType, imageAccept, projectAssetIndex, versionLabel } from './projectAssets'
import { candidateKinds, canvasSupported, canvases, variationLines, type GuideMode } from './keyframeDraft'
import { useGuidedKeyframes } from './useGuidedKeyframes'
import { useKeyframeWorkbench } from './useKeyframeWorkbench'
const props = defineProps<{
  active: boolean
  data: StudioProjectSnapshot
  repo: ReturnType<typeof captureStudioProjectRepository>
  targetTitle: string
  shotBusy: boolean
  refresh: () => Promise<void>
  importFiles: (files: File[], kind?: StudioAssetKind) => Promise<string[]>
}>()
defineEmits<{ bind: [versionId: string, slot: 'first' | 'last']; 'add-shot': [versionId: string]; reload: [] }>()
const {
  draft,
  notice,
  writeError,
  modelError,
  models,
  model,
  preferredModel,
  loadingModels,
  saving,
  busy,
  cancelling,
  remaining,
  locked,
  loadModels,
  addReferences,
  moveReference,
  flushDraft,
  start,
  run,
  cancelBatch,
} = useKeyframeWorkbench(props)
// A video deep link still owns its restored batch and references. Load the
// editable keyframe controls and model catalogue on their first visit.
const visited = ref(false)
watch(() => props.active, active => {
  if (active && !visited.value) {
    visited.value = true
    void loadModels()
  }
}, { immediate: true })
const guideTools = useGuidedKeyframes(() => props.data, draft, preferredModel, locked, visited)
const { guide, plan, issue: guideIssue, character, garmentOptions, faceOptions } = guideTools
const guideView = ref<InstanceType<typeof KeyframeGuide>>()
const advanced = ref<HTMLDetailsElement>()
const guideAction = computed(() => ({
  outfit: keyframeStudioText('fourOutfits'),
  difference: guide.value.difference === 'expression' ? keyframeStudioText('fourExpressions') : keyframeStudioText('fourActions'),
  scene: keyframeStudioText('fourScenes'),
  neutral: keyframeStudioText('cleanPortrait'),
})[guide.value.mode])
const byId = (id: string) => projectAssetIndex(props.data).versions.get(id)
const completed = computed(() =>
  (draft.value.batch?.jobs || [])
    .filter((j) => j.state === 'done')
    .map((j) => byId(j.versionId))
    .filter((v): v is StudioAssetVersion => !!v)
)
const canvasOptions = computed(() => (Object.keys(canvases) as (keyof typeof canvases)[])
  .filter(value => !model.value || canvasSupported(model.value, value))
  .map(value => ({ value, label: canvases[value].label })))
const outputKinds = [...candidateKinds, 'character'].map((value) => ({
  value,
  get label() { return assetLabels[value as keyof typeof assetLabels] },
}))
const frameActions = computed(() => draft.value.batch?.form.kind === 'keyframe' || !draft.value.batch?.form.keyframe)
const countOptions = [1, 2, 3, 4].map((value) => ({ value, get label() { return keyframeStudioText(value === 1 ? 'countOne' : 'count', { value }) } }))
const variationCount = computed(() => variationLines(draft.value.form).length)
const slots = [
  { id: 'first', get label() { return keyframeStudioText('first') } },
  { id: 'last', get label() { return keyframeStudioText('last') } },
] as const
const modelOptions = computed(() =>
  models.value.map((m) => ({ value: m.id, label: m.label + (m.available ? '' : keyframeStudioText('pending')) }))
)
const referenceLimit = computed(() => model.value?.maxReferences ?? 4)
const fluxModelId = 'flux-kontext-dev'
const filePicker = ref<HTMLInputElement>(),
  importing = ref(false)
const guidePicker = ref<HTMLInputElement>()
let guideImportKind: 'character' | 'scene' | 'outfit' | 'expression' = 'character'
function pickGuidedFile(kind: typeof guideImportKind) {
  if (locked.value || importing.value) return
  guideImportKind = kind
  guidePicker.value?.click()
}
async function pickedGuidedFile(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || locked.value || importing.value) return
  importing.value = true
  notice.value = ''
  try {
    const [id] = await props.importFiles([file], guideImportKind)
    if (!id) return
    if (guideImportKind === 'character') guideTools.update({ characterVersionId: id })
    else if (guideImportKind === 'scene') guideTools.update({ scene: 'scene/' + id })
    else if (guideImportKind === 'outfit') guideTools.update({ garmentVersionId: id })
    else guideTools.update({ faceVersionId: id })
  } catch (e) {
    notice.value = e instanceof Error ? e.message : keyframeStudioText('importFailed')
  } finally {
    importing.value = false
  }
}
function generateGuided() {
  const selected = plan.value
  if (selected && !guideIssue.value && preferredModel.value && !importing.value) void start(selected.form, selected.prepare)
}
function generateManual() {
  if (importing.value) return
  const { form, prepare } = guideTools.advancedPlan()
  void start(form, prepare)
}
function setModel(id: string) {
  if (locked.value || draft.value.form.modelId === id) return
  const form = draft.value.form
  form.modelId = id
  delete form.steps
  const canvas = canvasOptions.value[0]
  if (canvas && !canvasOptions.value.some(option => option.value === form.canvas)) form.canvas = canvas.value
}
function changeSteps(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  if (!input.value) delete draft.value.form.steps
  else if (input.validity.valid) draft.value.form.steps = input.valueAsNumber
}
async function reuseLook(id: string, mode?: GuideMode) {
  if (locked.value) {
    notice.value = keyframeStudioText('finishBatch')
    return
  }
  guideTools.useLook(id, mode)
  if (mode) {
    await nextTick()
    guideView.value?.focus()
  } else notice.value = keyframeStudioText('selected', { value: versionLabel(props.data, id) })
}
async function addFiles(files: File[]) {
  if (!files.length || locked.value || importing.value) return
  if (files.length + draft.value.form.references.length > referenceLimit.value) {
    notice.value = keyframeStudioText('maxReferences', { referenceLimit: referenceLimit.value })
    return
  }
  importing.value = true
  notice.value = ''
  try {
    const ids = await props.importFiles(files)
    addReferences(ids)
  } catch (e) {
    notice.value = e instanceof Error ? e.message : keyframeStudioText('refImportFailed')
  } finally {
    importing.value = false
  }
}
async function move(event: MouseEvent, index: number, step: number) {
  const button = event.currentTarget as HTMLButtonElement,
    row = button.closest('li'),
    id = draft.value.form.references[index]
  moveReference(index, step)
  await nextTick()
  const liveButton = button.disabled ? row?.querySelector<HTMLButtonElement>('[data-order]:not(:disabled)') : button
  liveButton?.focus({ preventScroll: true })
  row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (id) notice.value = keyframeStudioText('moved', { value: versionLabel(props.data, id), value2: index + step + 1 })
}
function pickedFiles(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  void addFiles(files)
}
function allowDrop(event: DragEvent) {
  if (event.dataTransfer?.types.some((t) => t === frameDragType || t === 'Files')) event.preventDefault()
}
function drop(event: DragEvent) {
  const drag = event.dataTransfer
  if (!drag) return
  event.preventDefault()
  notice.value = ''
  const id = drag.getData(frameDragType)
  if (id) addReferences([id])
  else void addFiles(Array.from(drag.files))
}
function openReferences(ids: string[]) {
  if (advanced.value) advanced.value.open = true
  addReferences(ids)
}
defineExpose({
  addReferences: openReferences, reuseLook, flushDraft,
  currentReferences: () => draft.value.form.references.filter(id => byId(id)),
})
</script>
