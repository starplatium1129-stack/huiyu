<template>
  <details ref="section" class="studio-video-source">
    <StudioDisclosureSummary
      >{{ shotInputsText('title', { value: shot.audioVersionId ? shotInputsText('boundVoice') : '' }) }}</StudioDisclosureSummary
    >
    <div data-disclosure-content class="studio-video-form">
      <div class="studio-video-fields">
        <div>
          <label for="studio-dialogue-portrait">{{ shotInputsText('first') }}</label>
          <StudioSelect
            id="studio-dialogue-portrait"
            :model-value="shot.firstVersionId || ''"
            :options="portraits"
            searchable
            :disabled="busy"
            :placeholder="shotInputsText('choosePortrait')"
            @update:model-value="bind('firstVersionId', $event)"
          />
        </div>
        <div>
          <label for="studio-dialogue-audio">{{ shotInputsText('audio') }}</label>
          <StudioSelect
            id="studio-dialogue-audio"
            :model-value="shot.audioVersionId || ''"
            :options="voices"
            searchable
            :disabled="busy"
            :placeholder="shotInputsText('chooseAudio')"
            @update:model-value="bind('audioVersionId', $event)"
          />
        </div>
      </div>
      <p class="studio-caption">{{ shotInputsText('constraints') }}</p>
      <p v-if="voices.length === 1" class="studio-caption">{{ shotInputsText('importHelp') }}</p>
      <StudioVersionMedia
        v-if="shot.audioVersionId"
        :key="shot.audioVersionId"
        :data="data"
        :repo="repo"
        :version-id="shot.audioVersionId"
        kind="audio"
        :label="shotInputsText('namedVoice', { title: shot.title })"
      />
    </div>
  </details>
</template>
<script setup lang="ts">
import { shotInputsText } from '@/i18n/shotInputs'

import { computed, ref } from 'vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import type { StudioProjectSnapshot, StudioShot, StudioProjectRepository } from '@/storage/studioProjectRepository'
import StudioVersionMedia from './StudioVersionMedia.vue'
const props = defineProps<{
  data: StudioProjectSnapshot
  shot: StudioShot
  repo: StudioProjectRepository
  busy: boolean
}>()
type Slot = 'firstVersionId' | 'audioVersionId'
const emit = defineEmits<{ bind: [slot: Slot, versionId: string | null] }>()
const section = ref<HTMLDetailsElement>()
const assets = computed(() => new Map(props.data.assets.map((a) => [a.id, a])))
const portraits = computed(() => {
  const result = props.data.versions
    .filter(
      (v) =>
        v.id === props.shot.firstVersionId ||
        (['character', 'outfit', 'expression', 'pose', 'keyframe'].includes(assets.value.get(v.assetId)?.kind || '') &&
          ['image/png', 'image/jpeg', 'image/webp'].includes(v.mime) &&
          v.bytes <= 20 * 1024 * 1024)
    )
    .map((v) => ({ value: v.id, label: (assets.value.get(v.assetId)?.title || shotInputsText('asset')) + ' · v' + v.number }))
  return [{ value: '', label: shotInputsText('noFrame') }, ...result]
})
const voices = computed(() => [
  { value: '', label: shotInputsText('noVoice') },
  ...props.data.versions
    .filter((v) => v.mime === 'audio/wav')
    .map((v) => ({ value: v.id, label: (assets.value.get(v.assetId)?.title || shotInputsText('voice')) + ' · v' + v.number })),
])
function bind(slot: Slot, value: string | number | undefined) {
  const id = typeof value === 'string' && value ? value : null
  if (!props.busy && id !== (props.shot[slot] || null)) emit('bind', slot, id)
}
function reveal() {
  if (!section.value) return
  section.value.open = true
  section.value.querySelector('summary')?.focus()
}
defineExpose({ reveal })
</script>
