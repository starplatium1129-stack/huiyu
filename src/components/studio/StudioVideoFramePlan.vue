<template>
  <div class="studio-video-form">
    <div class="studio-video-fields">
      <div>
        <label for="studio-frameplan-model">{{ framePlanText('model') }}</label>
        <StudioSelect id="studio-frameplan-model" v-model="plan.modelId" :options="models" :disabled="busy" />
      </div>
      <div>
        <label for="studio-frameplan-canvas">{{ framePlanText('canvas') }}</label>
        <StudioSelect
          id="studio-frameplan-canvas"
          v-model="plan.canvas"
          :options="canvasOptions"
          :disabled="busy"
        />
      </div>
      <div>
        <label for="studio-frameplan-asset">{{ framePlanText('images') }}</label>
        <StudioSelect
          id="studio-frameplan-asset"
          v-model="picked"
          :options="versions"
          searchable
          :placeholder="framePlanText('version')"
          :disabled="busy || !versions.length || plan.referenceVersionIds.length >= 4"
        />
      </div>
    </div>
    <div class="studio-actions">
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        :disabled="busy || !picked || full || plan.referenceVersionIds.includes(picked)"
        @click="add"
      >
        <ArchiveIcon name="plus" />{{ framePlanText('add') }}</button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        :disabled="busy || !workbenchReferences().length"
        @click="useWorkbench"
      >{{ framePlanText('reuse') }}</button>
    </div>
    <ol v-if="plan.referenceVersionIds.length" class="studio-ref-list" :aria-label="framePlanText('order')">
      <li v-for="(id, index) in plan.referenceVersionIds" :key="id">
        <StudioAssetThumb :version="data.versions.find((v) => v.id === id)" />
        <span class="studio-ref-name">{{ index + 1 }}. {{ versionLabel(data, id) }}</span>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          :disabled="busy || index === 0"
          :aria-label="framePlanText('raise', { value: (index + 1) })"
          @click="move(index, -1)"
        >{{ framePlanText('up') }}</button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          :disabled="busy || index === plan.referenceVersionIds.length - 1"
          :aria-label="framePlanText('lower', { value: (index + 1) })"
          @click="move(index, 1)"
        >{{ framePlanText('down') }}</button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          :disabled="busy"
          :aria-label="framePlanText('removeRef', { value: (index + 1) })"
          @click="plan.referenceVersionIds.splice(index, 1)"
        >{{ framePlanText('remove') }}</button>
      </li>
    </ol>
    <div v-if="missingFirst">
      <label for="studio-frameplan-first">{{ framePlanText('first') }}</label>
      <textarea
        id="studio-frameplan-first"
        v-model="plan.firstPrompt"
        class="textarea"
        rows="2"
        maxlength="2000"
        :disabled="busy"
        :placeholder="framePlanText('firstHint')"
      />
    </div>
    <div v-if="missingLast">
      <label for="studio-frameplan-last">{{ framePlanText('last') }}</label>
      <textarea
        id="studio-frameplan-last"
        v-model="plan.lastPrompt"
        class="textarea"
        rows="2"
        maxlength="2000"
        :disabled="busy"
        :placeholder="framePlanText('lastHint')"
      />
    </div>
    <p v-if="feedback" role="status" class="studio-caption">{{ feedback }}</p>
  </div>
</template>
<script setup lang="ts">
import { framePlanText } from '@/i18n/framePlan'

import { computed, ref } from 'vue'
import type { StudioFramePlan } from '@/api/studioVideoApi'
import type { StudioProjectSnapshot } from '@/storage/studioProjectRepository'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioAssetThumb from './StudioAssetThumb.vue'
import { imageVersion, referenceIssue, versionLabel } from './projectAssets'
import { canvases } from './keyframeDraft'
const props = defineProps<{
  data: StudioProjectSnapshot
  busy: boolean
  missingFirst: boolean
  missingLast: boolean
  workbenchReferences: () => string[]
}>()
const plan = defineModel<StudioFramePlan>({ required: true })
const picked = ref(''),
  feedback = ref('')
const models = [
  { value: 'flux-kontext-dev', label: 'FLUX.1 Kontext' },
  { value: 'minimax-h3-image-q4', label: 'MiniMax H3 Image Q4' },
]
const canvasOptions = computed(() => Object.entries(canvases).map(([value, item]) => ({ value, label: item.label })))
const versions = computed(() => {
  const titles = new Map(props.data.assets.map((asset) => [asset.id, asset.title]))
  return props.data.versions
    .filter((v) => imageVersion(v) && !referenceIssue(v))
    .map((v) => ({ value: v.id, label: (titles.get(v.assetId) || framePlanText('asset')) + ' · v' + v.number }))
})
const full = computed(() => plan.value.referenceVersionIds.length >= 4)
function add() {
  if (
    full.value ||
    !versions.value.some((v) => v.value === picked.value) ||
    plan.value.referenceVersionIds.includes(picked.value)
  )
    return
  plan.value.referenceVersionIds.push(picked.value)
  picked.value = ''
  feedback.value = ''
}
function useWorkbench() {
  const ids = props.workbenchReferences()
  if (ids.length < 1 || ids.length > 4 || ids.some((id) => !versions.value.some((v) => v.value === id))) {
    feedback.value = framePlanText('select')
    return
  }
  plan.value.referenceVersionIds = [...ids]
  feedback.value = framePlanText('reused')
}
function move(index: number, direction: number) {
  const refs = plan.value.referenceVersionIds
  const [item] = refs.splice(index, 1)
  if (item) refs.splice(index + direction, 0, item)
  feedback.value = framePlanText('moved', { value: index + direction + 1 })
}
</script>
