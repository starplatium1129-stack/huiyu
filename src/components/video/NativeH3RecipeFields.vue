<script setup lang="ts">
import { computed, useId } from 'vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import type { H3StepChoice, H3Steps, VideoModelStatus } from '@/api/videoApi'
import { videoShotEditorText } from '@/i18n/videoShotEditor'

const props = defineProps<{ model: VideoModelStatus; defaultSteps: H3Steps; issue: string; disabled?: boolean; hd?: boolean }>()
const choice = defineModel<H3StepChoice>('choice', { required: true })
const lightVae = defineModel<boolean>('lightVae', { required: true })
const id = useId()
const effective = computed(() => props.hd ? 4 : choice.value === 'auto' ? props.defaultSteps : choice.value)
function stepLabel(value: H3Steps): string {
  if (value === 2) return videoShotEditorText('h3Step2')
  if (value === 4) return videoShotEditorText('h3Step4')
  if (value === 8) return videoShotEditorText('h3Step8')
  return videoShotEditorText('h3Step20')
}
const options = computed(() => [
  { value: 'auto', label: videoShotEditorText('h3RecipeAuto') },
  ...(props.model.h3StandardSteps ? [20, 4, 8] as const : [2, 4, 8] as const).map(value => {
    const ready = value === 2 ? props.model.h3Dwd : value === 20 || props.model.turboSteps?.includes(value)
    const label = stepLabel(value)
    return { value, label: ready ? label : videoShotEditorText('h3StepPending', { label }), disabled: !ready }
  }),
])
function choose(value: string | number) {
  if (value === 'auto' || value === 2 || value === 4 || value === 8 || value === 20) {
    choice.value = value
    if (value === 'auto') lightVae.value = true
  }
}
function chooseDecoder(value: boolean) {
  if (!props.hd) choice.value = effective.value
  lightVae.value = value
}
</script>

<template>
  <div v-if="hd" class="field">
    <span class="field-label">{{ videoShotEditorText('h3HdLabel') }}</span>
    <small class="field-hint">{{ videoShotEditorText('h3HdHint') }}</small>
  </div>
  <div v-else class="field">
    <label :for="id" class="field-label">{{ videoShotEditorText('h3RecipeLabel') }}</label>
    <StudioSelect :id="id" :model-value="choice" :options="options" :disabled="disabled" :label="videoShotEditorText('h3RecipeLabel')"
      :aria-invalid="issue ? 'true' : undefined" :aria-describedby="issue || choice === 'auto' || effective === 2 ? id + '-hint' : undefined"
      @update:model-value="choose" />
    <small v-if="issue" :id="id + '-hint'" class="field-hint" role="status">{{ issue }}</small>
    <small v-else-if="choice === 'auto'" :id="id + '-hint'" class="field-hint">{{ videoShotEditorText('h3RecipeAutoHint') }}</small>
    <small v-else-if="effective === 2" :id="id + '-hint'" class="field-hint">{{ videoShotEditorText('h3RecipeDwdHint') }}</small>
  </div>
  <ToggleSwitch v-if="effective !== 2 && model.h3LightVae" :model-value="lightVae" :disabled="disabled"
    :label="videoShotEditorText('h3LightVaeLabel')" @update:model-value="chooseDecoder">
    <span><strong>{{ videoShotEditorText('h3LightVaeLabel') }}</strong><small>{{ videoShotEditorText('h3LightVaeHint') }}</small></span>
  </ToggleSwitch>
</template>
